import type { Metric } from './metrics/types.js'
import type { Migration, SchemaPolicy } from './schema/index.js'

/** Schema descriptor for a single event property. */
export interface Field {
  kind: 'boolean' | 'enum' | 'int' | 'token' | 'array' | 'unknown'
  values?: readonly string[]
  min?: number
  max?: number
  pattern?: string
  item?: Field
  maxItems?: number
  optional?: boolean
  unit?: string
  maxAgeAtIngestDays?: number
  protection?: 'mask' | 'hash'
}

/** Optional ClickHouse storage layout for a channel (typed columns, hybrid, or properties map). */
export interface StorageOptions {
  /** 'properties' (default Map only), 'hybrid' (typed columns + Map), or 'columns' (typed columns only). */
  mode?: 'properties' | 'hybrid' | 'columns'
  /** Native ClickHouse columns promoted out of `properties`, e.g. `{ campaign_id: 'Nullable(UUID)', duration: 'UInt32' }`. */
  columns?: Readonly<Record<string, string>>
}

/** JSON-serializable summary of a channel contract and its retention classes. */
export interface ChannelDescription {
  version?: number
  upgrades?: number[]
  name: string
  retention: Record<string, number>
  storage?: StorageOptions
  events: Record<string, Record<string, Field>>
}

/** Validated client event envelope on the wire. */
export interface WireEvent {
  id: string
  event: string
  occurredAt: string
  properties: Record<string, unknown>
  version?: number
}

/** ClickHouse row emitted after validation and server metadata enrichment. */
export interface Row {
  event_id: string
  event_name: string
  occurred_at: string
  received_at: string
  retention_class: string
  properties: Record<string, string>
  app_id?: string
  [column: string]: unknown
}

/** Queue, retry, circuit breaker, and split limits for a channel. */
export interface DeliveryOptions {
  capacity?: number
  batchSize?: number
  flushIntervalMs?: number
  retries?: number
  baseDelayMs?: number
  timeoutMs?: number
  circuitThreshold?: number
  circuitCooldownMs?: number
  maxSplits?: number
  priority?: number
  adaptive?: boolean
}

/** Payload-free diagnostic record written when an event cannot be stored. */
export interface DeadLetter {
  app: string
  channel: string
  reason: string
  id?: string
}

/** Structured logger interface accepted by runtime components. */
export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

/** HTTP ingress policy for a single channel endpoint. */
export interface Route {
  path: string
  mode: 'public' | 'bearer'
  acknowledgement?: 'queued' | 'written' | 'durable'
  origins?: readonly string[]
  token?: string
  rateLimit?: number
  bodyLimit?: number
  maxEvents?: number
  trustProxy?: boolean
}

/** Runtime channel definition combining contract, retention, and storage mapping. */
export interface Channel {
  version?: number
  name: string
  retention: Record<string, number>
  storage?: StorageOptions
  schema: Migration[]
  delivery?: DeliveryOptions
  describe(): ChannelDescription
  parse(input: unknown, now: Date): Promise<WireEvent>
  row?(input: WireEvent, row: Row): Row
}

/** Channel paired with its HTTP route configuration. */
export interface Endpoint {
  channel: Channel
  route: Route
}

/** Configuration for one application and its ClickHouse target. */
export interface AppConfig {
  /** A server-only HMAC key. Never included in snapshots. */
  hashKey?: string
  metrics?: Readonly<Record<string, Metric>>
  database: string
  clickhouse: string
  target?: 'local' | 'live'
  channels: readonly (Channel | Endpoint)[]
  tables?: Record<string, string | { name: string; shared: true }>
  policy?: SchemaPolicy
  retentionClass?: string
}

/** Single-app or multi-app Floven project configuration. */
export type Config = AppConfig | { apps: Record<string, AppConfig> }

/** Resolved runtime binding linking an app, channel, table, and route. */
export interface Binding {
  /** A server-only HMAC key. Never included in snapshots. */
  hashKey?: string
  metrics?: Readonly<Record<string, Metric>>
  app: string
  channel: Channel
  database: string
  table: string
  shared: boolean
  target: 'local' | 'live'
  clickhouse: string
  policy: SchemaPolicy
  route?: Route
  retentionClass?: string
}

/** ClickHouse storage adapter used by writers and schema commands. */
export interface Store {
  insert(rows: Row[]): Promise<void>
  ping(): Promise<boolean>
  query(sql: string): Promise<string>
  close?(): Promise<void>
}
