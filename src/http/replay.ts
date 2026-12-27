import { prepareRow } from '../channel.js'
import type { BatchWriter } from '../delivery.js'
import type { EventReason, Rejection } from './rejections.js'

type Recoverable = 'invalid_event' | 'invalid_row'

export interface QuarantineScope {
  app: string
  channel: string
  codes: readonly Recoverable[]
  reasons?: readonly EventReason[]
}

export interface ReplaySelection extends QuarantineScope {
  /** Inclusive lower bound and exclusive upper bound, in epoch milliseconds. */
  from?: number
  until?: number
  execute?: boolean
}

export interface QuarantineEntry extends Rejection {
  code: Recoverable
  id: string
  capturedAt: number
  expiresAt: number
}

export interface QuarantineRecord extends QuarantineEntry {
  /** Sensitive, unmasked event. Only a trusted storage adapter receives this. */
  input: unknown
}

type Awaitable<T> = T | Promise<T>

/** Implementations enforce TTL at read time, automatic purge and atomic exclusive claims. */
export interface QuarantineStore {
  save(record: QuarantineRecord, maxBytes: number): Awaitable<'saved' | 'limited'>
  list(app: string, channel: string): Awaitable<readonly QuarantineEntry[]>
  read(app: string, id: string): Awaitable<QuarantineRecord | undefined>
  claim(app: string, id: string): Awaitable<boolean>
  release(app: string, id: string): Awaitable<void>
  remove(app: string, id: string): Awaitable<boolean>
  clear(app: string, channel?: string): Awaitable<number>
}

export interface QuarantineOptions {
  store: QuarantineStore
  rules: readonly QuarantineScope[]
  ttlMs: number
  maxRecordBytes: number
  maxBytes: number
}

function identity(value: unknown): value is { id: string; occurredAt: string } {
  return typeof value === 'object' && value !== null && 'id' in value && 'occurredAt' in value
    && typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value.id)
    && typeof value.occurredAt === 'string'
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value.occurredAt)
    && Number.isFinite(Date.parse(value.occurredAt))
}

export async function replay(
  store: QuarantineStore, writer: BatchWriter, selection: ReplaySelection, now: () => Date,
) {
  const { app, channel, from, until, codes, reasons } = selection
  const execute = selection.execute === true
  if ((from !== undefined && !Number.isSafeInteger(from)) || (until !== undefined && !Number.isSafeInteger(until))
    || (from !== undefined && until !== undefined && from >= until)) {
    throw new Error('invalid_replay_window')
  }
  const report = { dryRun: !execute, selected: 0, eligible: 0, written: 0, invalid: 0, missingIdentity: 0,
    expired: 0, busy: 0, unavailable: 0, storageErrors: 0 }
  const selected = (item: QuarantineEntry) => item.app === app && item.channel === channel
    && codes.includes(item.code) && (!reasons || (!!item.reason && reasons.includes(item.reason)))
    && (from === undefined || item.capturedAt >= from) && (until === undefined || item.capturedAt < until)
  let entries: readonly QuarantineEntry[]

  try {
    entries = await store.list(app, channel)
  } catch {
    report.storageErrors++

    return report
  }

  for (const entry of entries) {
    if (!selected(entry)) {
      continue
    }
    report.selected++
    let claimed = false

    try {
      if (execute) {
        claimed = await store.claim(app, entry.id)
        if (!claimed) {
          report.busy++
          continue
        }
      }
      const item = await store.read(app, entry.id)
      if (!item || !selected(item) || item.id !== entry.id || item.expiresAt <= now().getTime()) {
        report.expired++
        continue
      }
      if (!identity(item.input)) {
        report.missingIdentity++
        continue
      }
      const { id, occurredAt } = item.input
      let row

      try {
        row = await prepareRow(writer.binding, structuredClone(item.input), now())
      } catch (error) {
        if (error instanceof Error && error.message === 'expired') {
          report.expired++
        } else {
          report.invalid++
        }
        continue
      }

      if (row.event_id !== id || Date.parse(row.occurred_at) !== Date.parse(occurredAt)) {
        report.missingIdentity++
        continue
      }
      // Validation may have awaited a custom parser. Recheck deletion and both deadlines.
      const valid = await store.read(app, entry.id)
      const time = now().getTime()
      const days = writer.binding.channel.retention[writer.binding.retentionClass ?? 'production']!
      if (!valid || valid.expiresAt <= time || Date.parse(occurredAt) + days * 86400000 <= time) {
        report.expired++
        continue
      }
      report.eligible++
      if (!execute) {
        continue
      }
      const [outcome] = await writer.write([row])
      if (outcome?.status === 'written') {
        report.written++
        await store.remove(app, entry.id)
        claimed = false
      } else if (outcome?.status === 'rejected') {
        report.invalid++
      } else {
        report.unavailable++
      }
    } catch {
      report.storageErrors++
    } finally {
      if (claimed) {
        try {
          await store.release(app, entry.id)
        } catch {
          report.storageErrors++
        }
      }
    }
  }

  return report
}
