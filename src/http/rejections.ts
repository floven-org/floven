import { randomUUID } from 'node:crypto'
import { matchesField, RowMapperError } from '../channel.js'
import type { Binding, ChannelDescription, Field } from '../model.js'
import type { QuarantineOptions } from './replay.js'

export const rejectionCodes = ['invalid_json', 'invalid_event_count', 'invalid_event', 'invalid_row'] as const
export type RejectionCode = typeof rejectionCodes[number]
export type EventReason = 'invalid_envelope' | 'unsupported_version' | 'unknown_event' |
  'unknown_field' | 'missing_field' | 'wrong_type' | 'invalid_value' | 'invalid_id' |
  'invalid_time' | 'expired' | 'validator' | 'mapper'

export interface Rejection {
  app: string
  channel: string
  stage: 'decode' | 'batch' | 'contract' | 'storage'
  code: RejectionCode
  count?: number
  index?: number
  event?: string
  version?: number
  reason?: EventReason
  field?: string
  unknownFields?: number
}

type ValueType = 'number' | 'string' | 'boolean' | 'array' | 'object' | 'null' | 'missing'

export interface RejectionSample extends Rejection {
  capturedAt: number
  expected?: ValueType
  actual?: ValueType
}

interface Selection {
  app: string
  channel: string
  codes: readonly RejectionCode[]
  reasons?: readonly EventReason[]
}

export interface SampleOptions extends Selection {
  percent: number
  perMinute: number
  ttlMs: number
}

export interface RejectionOptions {
  onRejected?: (rejection: Readonly<Rejection>) => void | Promise<void>
  maxPendingRejections?: number
  samples?: readonly SampleOptions[]
  quarantine?: QuarantineOptions
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function valueType(value: unknown): ValueType {
  if (value === undefined) {
    return 'missing'
  }
  if (value === null) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return 'array'
  }
  if (typeof value === 'string') {
    return 'string'
  }
  if (typeof value === 'boolean') {
    return 'boolean'
  }
  if (typeof value === 'number') {
    return 'number'
  }

  return 'object'
}

function expectedType(field: Field): ValueType {
  if (field.kind === 'array' || field.kind === 'boolean') {
    return field.kind
  }
  if (field.kind === 'int') {
    return 'number'
  }

  return 'string'
}

// Construct every output field from bounded types and the receiver's own declaration.
// Never copy an issue path, exception message or unknown property name into diagnostics.
function describe(contract: ChannelDescription, input: unknown, code: RejectionCode, error: unknown):
  Partial<Rejection> & { expected?: ValueType; actual?: ValueType } {
  const result: Partial<Rejection> = {}
  if (!object(input)) {
    return code === 'invalid_event' ? { reason: 'invalid_envelope' } : {}
  }
  const { event, version = 1, properties } = input
  if (typeof event === 'string' && Object.hasOwn(contract.events, event)) {
    result.event = event
  }
  if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 1 && version <= 2147483647) {
    result.version = version
  }
  if (code !== 'invalid_event') {
    return result
  }
  const current = contract.version ?? 1
  if (error instanceof RowMapperError) {
    return { ...result, reason: 'mapper' }
  }
  if (error instanceof Error && error.message === 'invalid_contract') {
    return { ...result, reason: 'validator' }
  }
  if (error instanceof Error && error.message === 'expired') {
    return { ...result, reason: 'expired' }
  }
  if (error instanceof Error && error.message === 'invalid_id') {
    return { ...result, reason: 'invalid_id' }
  }
  if (error instanceof Error && error.message === 'invalid_time') {
    return { ...result, reason: 'invalid_time' }
  }
  if (!result.version || (result.version !== current && !contract.upgrades?.includes(result.version))) {
    return { ...result, reason: 'unsupported_version' }
  }
  const extra = Object.keys(input).filter(key => !['event', 'version', 'id', 'occurredAt', 'properties'].includes(key))
  if (extra.length) {
    return { ...result, reason: 'unknown_field', unknownFields: extra.length }
  }
  if (result.version !== current) {
    return { ...result, reason: 'validator' }
  }
  if (!result.event) {
    return { ...result, reason: 'unknown_event' }
  }
  if (!object(properties)) {
    return { ...result, reason: 'invalid_envelope' }
  }
  const shape = contract.events[result.event]!
  const unknownFields = Object.keys(properties).filter(key => !Object.hasOwn(shape, key)).length
  if (unknownFields) {
    return { ...result, reason: 'unknown_field', unknownFields }
  }

  for (const [field, spec] of Object.entries(shape)) {
    if (spec.kind === 'unknown' || (spec.optional && !Object.hasOwn(properties, field))) {
      continue
    }
    const value = properties[field]
    if (matchesField(spec, value)) {
      continue
    }
    const expected = expectedType(spec)
    const actual = valueType(value)
    let reason: EventReason = 'invalid_value'
    if (actual === 'missing') {
      reason = 'missing_field'
    } else if (expected !== actual) {
      reason = 'wrong_type'
    }

    return { ...result, reason, field, expected, actual }
  }

  return { ...result, reason: 'validator' }
}

function matches(rule: Selection, entry: Rejection) {
  return rule.app === entry.app && rule.channel === entry.channel && rule.codes.includes(entry.code)
    && (!rule.reasons || (entry.reason !== undefined && rule.reasons.includes(entry.reason)))
}

const stages = { invalid_json: 'decode', invalid_event_count: 'batch', invalid_event: 'contract', invalid_row: 'storage' } as const

export class Rejections {
  readonly counts = { invalid_json: 0, invalid_event_count: 0, invalid_event: 0, invalid_row: 0 }
  readonly stats = { dropped: 0, errors: 0, saved: 0, limited: 0, failed: 0 }
  readonly capture: boolean
  private readonly limit: number
  private readonly contract: ChannelDescription
  private pending = 0
  private readonly writes = new Set<Promise<void>>()
  private readonly samples: { rule: SampleOptions; times: number[]; entries: RejectionSample[] }[]
  private timer?: ReturnType<typeof setInterval>

  constructor(private binding: Binding, private options: RejectionOptions, private now: () => Date) {
    this.limit = options.maxPendingRejections ?? 32
    this.contract = binding.channel.describe()
    this.samples = (options.samples ?? []).filter(r => r.app === binding.app && r.channel === binding.channel.name)
      .map(rule => ({ rule, times: [], entries: [] }))
    this.capture = !!options.quarantine?.rules.some(r => r.app === binding.app && r.channel === binding.channel.name)
    const limits = [this.limit]
    if (options.quarantine) {
      limits.push(options.quarantine.ttlMs, options.quarantine.maxRecordBytes, options.quarantine.maxBytes)
    }

    for (const rule of options.samples ?? []) {
      limits.push(rule.perMinute, rule.ttlMs)
      if (!(rule.percent >= 0 && rule.percent <= 100)) {
        throw new Error('invalid_sample_percent')
      }
    }

    if (limits.some(n => !Number.isSafeInteger(n) || n < 1)) {
      throw new Error('invalid_rejection_limit')
    }
    if (this.samples.length) {
      this.timer = setInterval(() => this.prune(this.now().getTime()), Math.min(60000, ...this.samples.map(s => s.rule.ttlMs)))
      this.timer.unref()
    }
  }

  private prune(time: number) {
    for (const sample of this.samples) {
      sample.entries = sample.entries.filter(entry => entry.capturedAt + sample.rule.ttlMs > time)
      sample.times = sample.times.filter(t => t + 60000 > time)
    }
  }

  read() {
    this.prune(this.now().getTime())

    return this.samples.flatMap(s => s.entries.map(entry => ({ ...entry })))
  }

  record(code: RejectionCode, count?: number, index?: number, input?: unknown, error?: unknown) {
    this.counts[code]++
    if (!this.options.onRejected && !this.samples.length && !this.capture) {
      return
    }

    try {
      this.notify(code, count, index, input, error)
    } catch {
      // A malformed or extremely deep input must never change the original response.
      this.stats.errors++
    }
  }

  private notify(code: RejectionCode, count?: number, index?: number, input?: unknown, error?: unknown) {
    const { onRejected, quarantine } = this.options
    const { expected, actual, ...detail } = describe(this.contract, input, code, error)
    const entry: Rejection = { app: this.binding.app, channel: this.binding.channel.name, stage: stages[code], code,
      ...(count !== undefined && { count }), ...(index !== undefined && { index }), ...detail }
    const capturedAt = this.now().getTime()
    this.prune(capturedAt)

    for (const { rule, times, entries } of this.samples) {
      if (matches(rule, entry) && times.length < rule.perMinute && Math.random() * 100 < rule.percent) {
        times.push(capturedAt)
        entries.push({ ...entry, capturedAt, ...(expected && { expected, actual }) })
      }
    }

    if (onRejected) {
      if (this.pending >= this.limit) {
        this.stats.dropped++
      } else {
        this.pending++
        void Promise.resolve().then(() => onRejected(Object.freeze(entry)))
          .catch(() => {
            this.stats.errors++
          }).finally(() => {
            this.pending--
          })
      }
    }
    if (quarantine && (code === 'invalid_event' || code === 'invalid_row')
        && quarantine.rules.some(rule => matches(rule, entry))) {
      const record = { ...entry, code, id: randomUUID(), capturedAt, expiresAt: capturedAt + quarantine.ttlMs, input }
      let bytes: number

      try {
        bytes = Buffer.byteLength(JSON.stringify(record))
      } catch {
        this.stats.failed++

        return
      }

      if (bytes > quarantine.maxRecordBytes || bytes > quarantine.maxBytes || this.writes.size >= this.limit) {
        this.stats.limited++

        return
      }
      const write = Promise.resolve().then(() => quarantine.store.save(record, quarantine.maxBytes))
        .then(result => {
          this.stats[result === 'saved' ? 'saved' : 'limited']++
        })
        .catch(() => {
          this.stats.failed++
        }).finally(() => {
          this.writes.delete(write)
        })
      this.writes.add(write)
    }
  }

  // Flush awaits quarantine writes only; onRejected observers are bounded and detached so a hanging observer cannot block shutdown.
  async flush() {
    await Promise.all(this.writes)
  }

  close() {
    clearInterval(this.timer)

    for (const sample of this.samples) {
      sample.entries = []
    }
  }
}
