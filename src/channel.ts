import { defaultForColumn } from './column-default.js'
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '@standard-schema/spec'
import type {
  Binding,
  Channel,
  ChannelDescription,
  DeliveryOptions,
  Endpoint,
  Field,
  Route,
  Row,
  StorageOptions,
  WireEvent,
} from './model.js'
import { isSupportedColumnType, type Migration } from './schema/policy.js'

type Shape = Record<string, Field>

type Schema = Shape | StandardSchemaV1

type Events = Record<string, Schema>

type Value<F extends Field> = F['kind'] extends 'boolean'
  ? boolean
  : F['kind'] extends 'int'
    ? number
    : F['kind'] extends 'array'
      ? F['item'] extends Field
        ? Value<F['item']>[]
        : string[]
      : F extends { values: readonly (infer V)[] }
        ? V
        : string

type Props<S> = S extends StandardSchemaV1
  ? StandardSchemaV1.InferInput<S>
  : S extends Shape
    ? { [K in keyof S as S[K]['optional'] extends true ? never : K]: Value<S[K]> } & {
      [K in keyof S as S[K]['optional'] extends true ? K : never]?: Value<S[K]>
    }
    : never

type Input<E extends Events> = { [K in keyof E]: { event: K; properties: Props<E[K]> } }[keyof E]

type Retention = number | `${number}d`

/** Client transport and clock options for a channel tracker. */
export interface TrackerOptions {
  endpoint?: string
  /** Request best-effort delivery on page exit for small browser events. */
  keepalive?: boolean
  transport?: (event: WireEvent) => Promise<unknown>
  id?: () => string
  now?: () => Date
}

/** Custom parser invoked before envelope and property validation. */
export interface EventContract {
  parse(input: unknown, context: { now: Date }): WireEvent | Promise<WireEvent>
}

type Definition<E extends Events> = {
  version?: number
  /** Each function upgrades the previous version by one, preserving the event ID and time. */
  upgrades?: Record<
    number,
    (event: Pick<WireEvent, 'event' | 'properties'>) => Pick<WireEvent, 'event' | 'properties'>
  >
  retention: Retention | Record<string, Retention>
  storage?: StorageOptions
  events: E
  delivery?: DeliveryOptions
  contract?: EventContract
  row?: Channel['row']
  schema?: Migration[]
}

/** Channel enriched with inferred event types, route helpers, and a typed tracker. */
export type TypedChannel<E extends Events> = Channel & {
  readonly $inferInput: Input<E>
  readonly $inferEvent: Input<E> & {
    id: string
    occurredAt: string
    receivedAt: string
    retentionClass: string
  }
  public(path: string, opts?: Omit<Route, 'mode' | 'path' | 'token'>): Endpoint
  bearer(path: string, opts: Omit<Route, 'mode' | 'path'> & { token: string }): Endpoint
  tracker(
    options: TrackerOptions,
  ): <K extends keyof E & string>(event: K, properties: Props<E[K]>) => Promise<unknown>
}

/** Validates a safe SQL and config identifier (1–100 ASCII identifier chars). */
export function identifier(name: string): string {
  if (
    typeof name !== 'string' ||
    !/^[A-Za-z_][a-zA-Z_0-9]{0,99}$/.test(name) ||
    Object.hasOwn(Object.prototype, name)
  ) {
    throw new Error('invalid_identifier')
  }

  return name
}

function object(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
}

function bounds(min: number, max: number) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) {
    throw new Error('invalid_bounds')
  }

  return { min, max }
}

function quantity<U extends string>(unit: U, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return { kind: 'int' as const, unit, ...bounds(min, max) }
}

/** Built-in allowlist property constructors for event schemas. */
export const prop = {
  /** Elapsed time, in whole units. */
  duration<U extends 'ms' | 's' | 'min' | 'h'>(unit: U) {
    if (!['ms', 's', 'min', 'h'].includes(unit)) {
      throw new Error('invalid_time_unit')
    }

    return quantity(unit)
  },
  /** Signed minor units of a declared currency. */
  money<U extends string>(currency: U) {
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new Error('invalid_currency')
    }

    return quantity(currency, Number.MIN_SAFE_INTEGER)
  },
  bytes: () => quantity('bytes'),
  percent: () => quantity('percent', 0, 100),
  /** A bounded non-empty text field. Use enum or token for stricter allowlists. */
  string: (max = 128) => prop.token('[^\\r\\n]+', max),
  /** Omit this field from late arrivals. Stored rows keep the channel TTL. */
  maxAgeAtIngest<T extends Field>(field: T, after: `${number}d`) {
    if (!/^[1-9]\d*d$/.test(after) || !Number.isSafeInteger(parseInt(after))) {
      throw new Error('invalid_property_age')
    }

    return { ...field, maxAgeAtIngestDays: parseInt(after) }
  },
  mask: <T extends Field>(field: T) => ({ ...field, protection: 'mask' as const }),
  hash: <T extends Field>(field: T) => ({ ...field, protection: 'hash' as const }),
  /** Boolean property. */
  boolean: () => ({ kind: 'boolean' }) as const,
  /** Closed set of allowed non-empty strings (max 128 chars each). */
  enum<const T extends readonly [string, ...string[]]>(values: T) {
    if (
      !values.length ||
      new Set(values).size !== values.length ||
      values.some((v) => typeof v !== 'string' || !v.length || v.length > 128)
    ) {
      throw new Error('invalid_enum')
    }

    return { kind: 'enum' as const, values }
  },
  /** Safe integer bounded by inclusive `min` and `max`. */
  int: ({ min, max }: { min: number; max: number }) => ({
    kind: 'int' as const,
    ...bounds(min, max),
  }),
  /** Bounded string matching an unflagged regular expression (max 256 chars). */
  token(pattern: RegExp | string, max = 64) {
    const source = typeof pattern === 'string' ? pattern : pattern.source
    if (
      (typeof pattern !== 'string' && pattern.flags) ||
      !source ||
      max > 256 ||
      max < 1 ||
      !Number.isInteger(max)
    ) {
      throw new Error('invalid_token')
    }
    new RegExp(source)

    return { kind: 'token' as const, pattern: source, max }
  },
  /** Bounded array of scalar items (defaults to max 64 items). */
  array<const T extends Field>(item: T, { maxItems = 64 }: { maxItems?: number } = {}) {
    if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 256 || item.kind === 'array') {
      throw new Error('invalid_array')
    }

    return { kind: 'array' as const, item, maxItems }
  },
  /** Marks a property descriptor as optional. */
  optional: <T extends Field>(field: T) => ({ ...field, optional: true as const }),
}

function fieldOf(raw: Record<string, unknown>): Field {
  const choices = raw.enum ?? raw.options
  if (Array.isArray(choices) && choices.every((v) => typeof v === 'string')) {
    return { kind: 'enum', values: choices }
  }
  if (raw.type === 'boolean') {
    return prop.boolean()
  }
  if (raw.type === 'integer' && typeof raw.minimum === 'number' && typeof raw.maximum === 'number') {
    return prop.int({ min: raw.minimum, max: raw.maximum })
  }
  if (raw.type === 'string' && typeof raw.pattern === 'string' && typeof raw.maxLength === 'number') {
    return prop.token(raw.pattern, raw.maxLength)
  }

  return { kind: 'unknown' }
}

// Standard Schema validates values. Only advertise a shape when the adapter can describe it.
function describeSchema(schema: Schema): Shape {
  if (!('~standard' in schema)) {
    return schema
  }
  const standard = (schema as StandardSchemaV1 & Partial<StandardJSONSchemaV1>)['~standard']
  if (standard.jsonSchema) {
    const json = standard.jsonSchema.input({ target: 'draft-2020-12' })
    if (json.type !== 'object' || !object(json.properties) || json.additionalProperties !== false) {
      throw new Error('strict_object_required')
    }

    return Object.fromEntries(
      Object.entries(json.properties).map(([k, v]) => {
        const field: Field = object(v) ? fieldOf(v) : { kind: 'unknown' }

        return [
          k,
          Array.isArray(json.required) && json.required.includes(k)
            ? field
            : { ...field, optional: true },
        ]
      }),
    )
  }
  const v = schema as unknown as { type: string; entries?: Record<string, Record<string, unknown>> }
  if (standard.vendor === 'valibot' && v.type === 'strict_object' && v.entries) {
    return Object.fromEntries(Object.entries(v.entries).map(([key, val]) => [key, fieldOf(val)]))
  }
  throw new Error('explicit_contract_required')
}

/** Test a value against a portable event field, including enum and numeric bounds. */
export function matchesField(field: Field, value: unknown): boolean {
  switch (field.kind) {
    case 'boolean':
      return typeof value === 'boolean'
    case 'enum':
      return typeof value === 'string' && Boolean(field.values?.includes(value))
    case 'int':
      return (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= field.min! &&
        value <= field.max!
      )
    case 'token':
      return (
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= field.max! &&
        new RegExp('^(?:' + field.pattern + ')(?![\\s\\S])').test(value)
      )
    case 'array':
      return (
        Array.isArray(value) &&
        value.length <= (field.maxItems ?? 64) &&
        field.item !== undefined &&
        value.every((entry) => matchesField(field.item!, entry))
      )
    default:
      return false
  }
}

const protections = new WeakMap<Channel, Record<string, [string, Field][]>>()

// A consumer may load a channel from a second copy of the package (e.g. via jiti).
// Reconstruct rules from the contract on a cache miss so protection survives that boundary.
function fieldPolicies(channel: Channel, events = channel.describe().events) {
  const rules: Record<string, [string, Field][]> = Object.create(null)

  for (const [event, fields] of Object.entries(events)) {
    for (const [key, field] of Object.entries(fields)) {
      if (field.item?.protection || field.item?.maxAgeAtIngestDays) {
        throw new Error('apply_policy_to_array_field')
      }
      const type = channel.storage?.columns?.[key]
      if (type && field.protection && ![
        'String', 'Nullable(String)', 'LowCardinality(String)', 'LowCardinality(Nullable(String))',
      ].includes(type)) {
        throw new Error('protected_column_requires_string')
      }
    }

    const protectedFields = Object.entries(fields).filter(
      ([, f]) => f.maxAgeAtIngestDays || f.protection,
    )
    if (protectedFields.length) {
      if (channel.row) {
        throw new Error('protected_fields_require_default_mapper')
      }
      rules[event] = protectedFields
    }
  }

  protections.set(channel, rules)

  return rules
}

/** Derive the stored pseudonym without exposing the server key to client code. */
export async function hashProperty(binding: Binding, field: string, value: string) {
  if (!binding.hashKey || binding.hashKey.length < 32) {
    throw new Error('missing_hash_key')
  }
  const bytes = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    bytes.encode(binding.hashKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const message = bytes.encode(JSON.stringify([binding.app, identifier(field), value]))
  const signature = await crypto.subtle.sign('HMAC', key, message)

  return Array.from(new Uint8Array(signature), (n) => n.toString(16).padStart(2, '0')).join('')
}

/** Declares a typed event channel with allowlisted properties and retention rules. */
export function defineChannel<const E extends Events>(
  name: string,
  options: Definition<E>,
): TypedChannel<E> {
  identifier(name)
  const current = options.version ?? 1
  const upgrades = { ...options.upgrades }
  const supported = Object.keys(upgrades)
    .map(Number)
    .sort((a, b) => a - b)
  if (
    !Number.isSafeInteger(current) ||
    current < 1 ||
    current > 2147483647 ||
    supported.some(
      (v, i) => v < 1 || v !== current - supported.length + i || typeof upgrades[v] !== 'function',
    )
  ) {
    throw new Error('invalid_contract_version')
  }
  if (options.retention === null || options.retention === undefined) {
    throw new Error('invalid_retention')
  }
  const classes =
    typeof options.retention === 'object' ? options.retention : { production: options.retention }
  const retention = Object.fromEntries(
    Object.entries(classes).map(([k, v]) => {
      let days = NaN
      if (typeof v === 'number') {
        days = v
      } else if (/^[1-9][0-9]*d$/.test(v)) {
        days = Number(v.slice(0, -1))
      }

      if (!Number.isSafeInteger(days) || days <= 0) {
        throw new Error('invalid_retention')
      }

      return [identifier(k), days]
    }),
  )
  const events: ChannelDescription['events'] = Object.create(null)
  if (!Object.keys(retention).length || !Object.keys(options.events).length) {
    throw new Error('empty_channel')
  }

  for (const [key, schema] of Object.entries(options.events)) {
    const shape = describeSchema(schema)

    for (const [k, field] of Object.entries(shape)) {
      identifier(k)
      if (field.kind === 'unknown' && !options.row) {
        throw new Error('explicit_mapping_required')
      }
    }

    events[identifier(key)] = structuredClone(shape)
  }

  const storage = options.storage
    ? {
      mode: options.storage.mode ?? (options.storage.columns ? ('hybrid' as const) : ('properties' as const)),
      ...(options.storage.columns ? { columns: { ...options.storage.columns } } : {}),
    }
    : undefined
  if (storage && !['properties', 'hybrid', 'columns'].includes(storage.mode)) {
    throw new Error('invalid_storage_mode')
  }
  if (storage?.mode === 'properties' && Object.keys(storage.columns ?? {}).length) {
    throw new Error('properties_mode_with_columns')
  }
  if (storage?.mode === 'columns') {
    for (const shape of Object.values(events)) {
      for (const key of Object.keys(shape)) {
        if (!storage.columns || !Object.hasOwn(storage.columns, key)) {
          throw new Error('missing_storage_column:' + key)
        }
      }
    }
  }
  if (storage?.columns) {
    for (const [col, colType] of Object.entries(storage.columns)) {
      identifier(col)
      if (['event_id', 'event_name', 'occurred_at', 'received_at', 'retention_class', 'properties', 'app_id'].includes(col)) {
        throw new Error('reserved_storage_column')
      }
      if (!isSupportedColumnType(colType)) {
        throw new Error('unsupported_storage_column_type')
      }
    }
  }

  const versionInfo = current === 1 ? {} : { version: current, upgrades: supported }
  const channel: Channel = {
    version: current,
    name,
    retention,
    storage,
    schema: options.schema ?? [],
    row: options.row,
    delivery: options.delivery,
    describe: () =>
      structuredClone({
        name,
        retention,
        ...(storage ? { storage } : {}),
        events,
        ...versionInfo,
      }),
    async parse(input, now) {
      if (!object(input)) {
        throw new Error('invalid_envelope')
      }
      if (
        !options.contract &&
        [
          'app',
          'app_id',
          'appId',
          'receivedAt',
          'received_at',
          'retentionClass',
          'retention_class',
        ].some((k) => Object.hasOwn(input as object, k))
      ) {
        throw new Error('server_field')
      }
      if (options.contract) {
        try {
          input = await options.contract.parse(input, { now })
        } catch {
          throw new Error('invalid_contract')
        }
      }
      if (
        !object(input) ||
        Object.keys(input).some(
          (k) => !['id', 'occurredAt', 'event', 'properties', 'version'].includes(k),
        )
      ) {
        throw new Error('invalid_envelope')
      }
      const { id, occurredAt, version = 1 } = input
      let { event, properties } = input
      if (
        typeof version !== 'number' ||
        !Number.isSafeInteger(version) ||
        version > current ||
        version < current - supported.length
      ) {
        throw new Error('unsupported_event_version')
      }

      for (let v = version; v < current; v++) {
        if (typeof event !== 'string' || !object(properties)) {
          throw new Error('invalid_legacy_event')
        }
        const upgraded = upgrades[v]!({ event, properties })
        event = upgraded.event
        properties = upgraded.properties
      }

      if (typeof event !== 'string' || !Object.hasOwn(events, event)) {
        throw new Error('unknown_event')
      }
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
        throw new Error('invalid_id')
      }
      if (
        typeof occurredAt !== 'string' ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(occurredAt) ||
        !Number.isFinite(Date.parse(occurredAt)) ||
        Date.parse(occurredAt) > now.getTime() + 300000
      ) {
        throw new Error('invalid_time')
      }
      const shape = events[event]!
      if (!object(properties) || Object.keys(properties).some((k) => !Object.hasOwn(shape, k))) {
        throw new Error('unknown_property')
      }
      let parsed = properties
      const schema = options.events[event]!
      if ('~standard' in schema) {
        try {
          const result = await (schema as StandardSchemaV1)['~standard'].validate(properties)
          if (
            result.issues ||
            !object(result.value) ||
            Object.keys(result.value).some((k) => !Object.hasOwn(shape, k))
          ) {
            throw new Error()
          }
          parsed = result.value
        } catch {
          throw new Error('invalid_property')
        }
      } else {
        const cleaned: Record<string, unknown> = {}

        for (const [k, field] of Object.entries(shape)) {
          if (field.optional && (!Object.hasOwn(properties, k) || properties[k] === undefined)) {
            continue
          }
          if (!Object.hasOwn(properties, k) || !matchesField(field, properties[k])) {
            throw new Error('invalid_property')
          }
          cleaned[k] = properties[k]
        }

        parsed = cleaned
      }

      return {
        event,
        id,
        occurredAt: new Date(occurredAt).toISOString(),
        properties: parsed,
        version: current,
      }
    },
  }

  fieldPolicies(channel, events)

  return Object.assign(channel, {
    public: (path: string, opts = {}) => ({ channel, route: { ...opts, mode: 'public', path } }),
    bearer: (path: string, opts: object) => ({ channel, route: { ...opts, mode: 'bearer', path } }),
    tracker: (opts: TrackerOptions) => makeTracker(channel, opts),
  }) as unknown as TypedChannel<E>
}

function makeTracker(channel: Channel, opts: TrackerOptions) {
  if (!opts.transport && !opts.endpoint) {
    throw new Error('missing_endpoint')
  }

  return async (event: string, properties: unknown) => {
    const now = opts.now?.() ?? new Date()
    const input = {
      id: opts.id?.() ?? crypto.randomUUID(),
      event,
      occurredAt: now.toISOString(),
      properties,
      version: channel.version ?? 1,
    }
    const parsed = await channel.parse(input, now)
    if (opts.transport) {
      return opts.transport(parsed)
    }
    const response = await fetch(opts.endpoint!, {
      method: 'POST',
      keepalive: opts.keepalive,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(parsed),
    })
    if (!response.ok) {
      throw new Error('ingest_failed_' + response.status)
    }

    return response
  }
}

/** Creates a typed client tracker bound to a channel contract. */
export function createTracker<E extends Events>(channel: TypedChannel<E>, options: TrackerOptions) {
  return channel.tracker(options)
}

/** Signals that a user-defined `channel.row` mapper threw during row preparation. */
export class RowMapperError extends Error {
  constructor(cause: unknown) {
    super('row_mapper_failed', { cause })
    this.name = 'RowMapperError'
  }
}

function propertyText(value: unknown): string {
  return Array.isArray(value) ? JSON.stringify(value) : String(value)
}

/** Validates an incoming event, enforces retention expiry, and maps it to a ClickHouse row. */
export async function prepareRow(binding: Binding, input: unknown, now: Date): Promise<Row> {
  const { channel, retentionClass = 'production' } = binding
  const parsed = await channel.parse(input, now)
  const days = channel.retention[retentionClass]
  if (!days || Date.parse(parsed.occurredAt) + days * 86400000 <= now.getTime()) {
    throw new Error('expired')
  }
  // Apply policy once, before choosing a physical representation. Never mutate
  // the wire event, which a caller may reuse for a retry or another app.
  const policies = (protections.get(channel) ?? fieldPolicies(channel))[parsed.event]
  const values = policies ? { ...parsed.properties } : parsed.properties
  if (policies) {
    for (const [key, field] of policies) {
      if (!Object.hasOwn(values, key)) {
        continue
      }
      if (
        field.maxAgeAtIngestDays &&
        Date.parse(parsed.occurredAt) + field.maxAgeAtIngestDays * 86400000 <= now.getTime()
      ) {
        delete values[key]
      } else if (field.protection === 'mask') {
        values[key] = '[masked]'
      } else if (field.protection === 'hash') {
        values[key] = await hashProperty(binding, key, propertyText(values[key]))
      }
    }
  }
  const storageColumns = channel.storage?.columns
  const properties: Record<string, string> = {}
  const promoted: Record<string, unknown> = {}

  if (storageColumns) {
    for (const [col, colType] of Object.entries(storageColumns)) {
      const val = Object.hasOwn(values, col) ? values[col] : undefined
      promoted[col] = val === undefined ? defaultForColumn(colType) : val
    }
  }

  for (const [k, v] of Object.entries(values)) {
    if (storageColumns && Object.hasOwn(storageColumns, k)) {
      continue
    }
    if (channel.storage?.mode === 'columns') {
      throw new RowMapperError(new Error('missing_storage_column:' + k))
    }
    properties[k] = propertyText(v)
  }

  const row: Row = {
    event_id: parsed.id,
    event_name: parsed.event,
    occurred_at: parsed.occurredAt,
    received_at: now.toISOString(),
    retention_class: retentionClass,
    properties,
    ...promoted,
  }
  let result = row
  if (channel.row) {
    try {
      result = channel.row(parsed, row)
    } catch (cause) {
      throw new RowMapperError(cause)
    }
  }
  if (binding.shared) {
    return { ...result, app_id: binding.app }
  }

  return result
}
