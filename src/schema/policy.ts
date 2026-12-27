import type { Binding } from '../model.js'

/** Named ClickHouse DDL migration statement. */
export interface Migration {
  id: string
  sql: string
}

/** Retention ceiling and restricted column names enforced on table DDL. */
export interface SchemaPolicy {
  maxTtlDays: number
  restrictedColumns?: readonly string[]
}

const privateColumns = [
  'email',
  'email_address',
  'phone',
  'phone_number',
  'password',
  'secret',
  'token',
  'ip',
  'ip_address',
  'user_id',
  'username',
  'name',
  'first_name',
  'last_name',
  'full_name',
  'address',
  'latitude',
  'longitude',
  'lat',
  'lng',
  'coordinates',
  'query',
  'query_text',
  'search_query',
  'search_text',
  'free_text',
  'raw_text',
  'payload',
  'message',
  'url',
  'user_agent',
]

/** Returns the default privacy policy blocking common PII and free-text columns. */
export function defaultPrivacySchemaPolicy({
  maxTtlDays = 365,
}: {
  maxTtlDays?: number
} = {}): SchemaPolicy {
  if (!Number.isSafeInteger(maxTtlDays) || maxTtlDays < 1) {
    throw new Error('Invalid schema policy TTL limit')
  }

  return Object.freeze({ maxTtlDays, restrictedColumns: Object.freeze(privateColumns) })
}

const identifier = /^[a-zA-Z_][a-zA-Z_0-9]*$/
const retentionClass = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/
const migrationId = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/

/** Validates and backtick-quotes a ClickHouse identifier. */
export function sqlName(name: string): string {
  if (!identifier.test(name)) {
    throw new Error('Invalid ClickHouse identifier')
  }

  return '`' + name + '`'
}

/** Returns the fully qualified, backtick-quoted `database.table` name for a binding. */
export function tableName(binding: Binding): string {
  return sqlName(binding.database) + '.' + sqlName(binding.table)
}

const required = [
  ['event_id', 'String'],
  ['event_name', 'String'],
  ['occurred_at', "DateTime64(3,'UTC')"],
  ['received_at', "DateTime64(3,'UTC')"],
  ['retention_class', 'String'],
  ['properties', 'Map(String,String)'],
] as const

type Retention = [string, number][]

/** Parsed ClickHouse table columns, shared-table flag, and sorted TTL rules. */
export interface TableSchema {
  columns: [string, string][]
  shared: boolean
  retention: Retention
}

function sortKey(shared: boolean): string {
  return (shared ? 'app_id,' : '') + 'occurred_at,event_id'
}

/** Validates retention rules against `policy.maxTtlDays` and returns them sorted by class name. */
export function validateRetention(retention: Retention, policy: SchemaPolicy): Retention {
  if (!Number.isSafeInteger(policy.maxTtlDays) || policy.maxTtlDays < 1) {
    throw new Error('Invalid schema policy TTL limit')
  }
  if (!retention.length || new Set(retention.map(([name]) => name)).size !== retention.length) {
    throw new Error('Requires one TTL rule for each retention class')
  }

  for (const [name, days] of retention) {
    if (
      !retentionClass.test(name) ||
      !Number.isSafeInteger(days) ||
      days < 1 ||
      days > policy.maxTtlDays
    ) {
      throw new Error('TTL rule exceeds the schema policy or has an invalid retention class')
    }
  }

  return [...retention].sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
}

function ttlSql(retention: Retention): string {
  return retention
    .map(
      ([name, days]) =>
        `toDateTime(occurred_at) + toIntervalDay(${days}) DELETE WHERE retention_class = '${name}'`,
    )
    .join(',\n    ')
}

/** Validates and returns the sorted retention rules declared on a binding's channel. */
export function declaredRetention(binding: Binding): Retention {
  return validateRetention(Object.entries(binding.channel.retention), binding.policy)
}

const SCALAR_TYPE =
  "(?:String|Bool|UUID|Date|Date32|Float(?:32|64)|U?Int(?:8|16|32|64|128|256)|DateTime64\\(3,'UTC'\\))"

const COLUMN_TYPE_RE = new RegExp(
  `^(?:${SCALAR_TYPE}|Map\\(String,String\\)|Nullable\\(${SCALAR_TYPE}\\)|LowCardinality\\((?:String|Nullable\\(String\\))\\)|Array\\((?:String|UUID|LowCardinality\\(String\\)|U?Int(?:8|16|32|64)|Float(?:32|64))\\))$`,
)

/** Returns `true` when `type` is an allowed ClickHouse column type for Floven DDL. */
export function isSupportedColumnType(type: string): boolean {
  return COLUMN_TYPE_RE.test(type)
}

/** Generates the canonical `CREATE TABLE` ClickHouse DDL for a channel binding. */
export function ddl(binding: Binding): string {
  const restricted = new Set(
    (binding.policy.restrictedColumns ?? privateColumns).map((name) => name.toLowerCase()),
  )
  const extra: [string, string][] = []
  const seen = new Set<string>([
    ...required.map(([name]) => name),
    'app_id',
    '_channel',
    '_segment',
    '_period',
    '_bucket',
    '_until',
  ])

  for (const [name, type] of Object.entries(binding.channel.storage?.columns ?? {})) {
    if (!identifier.test(name)) {
      throw new Error('Invalid ClickHouse identifier')
    }
    if (restricted.has(name.toLowerCase())) {
      throw new Error('Restricted ClickHouse column')
    }
    if (seen.has(name) || name.startsWith('_p_') || name.startsWith('_has_')) {
      throw new Error('Duplicate ClickHouse column')
    }
    if (!isSupportedColumnType(type)) {
      throw new Error('Unsupported ClickHouse column type')
    }
    seen.add(name)
    extra.push([name, type])
  }

  const columns: (readonly [string, string])[] = [
    ...required,
    ...(binding.shared ? ([['app_id', 'String']] as const) : []),
    ...extra,
  ]

  return `CREATE TABLE ${tableName(binding)} (\n${columns.map(([name, type]) => `    ${name} ${type}`).join(',\n')}\n)
ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(occurred_at)
ORDER BY (${sortKey(binding.shared).replaceAll(',', ', ')})
TTL ${ttlSql(declaredRetention(binding))}`
}

/** Generates an `ALTER TABLE ... MODIFY TTL` statement for the given retention rules. */
export function alterTtl(binding: Binding, retention: Retention): string {
  return `ALTER TABLE ${tableName(binding)} MODIFY TTL ${ttlSql(retention)}`
}

/** Parsed result of a verified `CREATE TABLE` or `ALTER TABLE ... MODIFY TTL` statement. */
export type ParsedMigration = {
  database: string | undefined
  table: string
  create?: TableSchema
  retention: Retention
}

function splitColumns(input: string): string[] {
  const columns: string[] = []
  let depth = 0
  let start = 0

  for (let index = 0; index < input.length; index++) {
    if (input[index] === '(') {
      depth++
    }
    if (input[index] === ')') {
      depth--
    }
    if (depth < 0) {
      throw new Error('Invalid ClickHouse column type')
    }
    if (input[index] === ',' && depth === 0) {
      columns.push(input.slice(start, index))
      start = index + 1
    }
  }

  if (depth) {
    throw new Error('Invalid ClickHouse column type')
  }

  return [...columns, input.slice(start)]
}

function parseColumns(
  input: string,
  shared: boolean,
  policy: SchemaPolicy,
): TableSchema['columns'] {
  const columns: TableSchema['columns'] = []
  const restricted = new Set(
    (policy.restrictedColumns ?? privateColumns).map((name) => name.toLowerCase()),
  )

  for (const field of splitColumns(input)) {
    const match = field.trim().match(/^([a-zA-Z_][a-zA-Z_0-9]*) (.+)$/)
    if (!match) {
      throw new Error('Unsupported ClickHouse column definition')
    }
    const name = match[1]!
    const type = match[2]!
    if (restricted.has(name.toLowerCase())) {
      throw new Error('Restricted ClickHouse column')
    }
    if (columns.some(([column]) => column === name)) {
      throw new Error('Duplicate ClickHouse column')
    }
    if (!isSupportedColumnType(type)) {
      throw new Error('Unsupported ClickHouse column type')
    }
    columns.push([name, type])
  }

  const types = new Map(columns)
  if (
    required.some(([name, type]) => types.get(name) !== type) ||
    (shared ? types.get('app_id') !== 'String' : types.has('app_id'))
  ) {
    throw new Error('Invalid required ClickHouse columns')
  }

  return columns
}

function parseTtl(input: string, policy: SchemaPolicy, actual: boolean): Retention {
  const explicit = actual ? input.replace(/\) WHERE /g, ') DELETE WHERE ') : input
  const conditions = explicit.replace(
    /equals\(retention_class,'([a-zA-Z0-9_-]+)'\)/g,
    "retention_class='$1'",
  )
  const rules = conditions.split(',').map((rule) => {
    const match = rule
      .trim()
      .match(
        /^toDateTime\(occurred_at\)\s*\+\s*toIntervalDay\(([0-9]+)\) DELETE WHERE (?:retention_class='([a-zA-Z0-9_-]+)')$/,
      )
    if (!match) {
      throw new Error('Unsupported ClickHouse TTL rule')
    }

    return [match[2]!, Number(match[1])] satisfies [string, number]
  })

  return validateRetention(rules, policy)
}

/** Parses and validates a ClickHouse DDL statement against the schema policy grammar. */
export function parseSql(
  sql: string,
  policy: SchemaPolicy,
  binding?: Binding,
  actual = false,
): ParsedMigration {
  // The grammar permits only fixed SQL forms and SQL strings without escapes.
  // Quoted identifiers and whitespace are normalized for ClickHouse metadata.
  for (const literal of sql.split("'").filter((_, index) => index % 2 === 1)) {
    if (!retentionClass.test(literal)) {
      throw new Error('Unsupported ClickHouse SQL literal')
    }
  }

  const normalized = sql
    .trim()
    .replace(/;$/, '')
    .trim()
    .replace(/([`"])([a-zA-Z_][a-zA-Z0-9_]*)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .replace(/\s*([,=])\s*/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+SETTINGS index_granularity=8192$/, actual ? '' : '$&')
  const create = normalized.match(
    /^CREATE TABLE (?:IF NOT EXISTS )?(?:([a-zA-Z_][a-zA-Z0-9_]*)\.)?([a-zA-Z_][a-zA-Z0-9_]*) \((.+)\) ENGINE=ReplacingMergeTree\(received_at\) PARTITION BY toYYYYMM\(occurred_at\) ORDER BY (?:tuple)?\(([^)]+)\) TTL (.+)$/,
  )
  const alter = normalized.match(
    /^ALTER TABLE ([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*) MODIFY TTL (.+)$/,
  )
  const match = create ?? alter
  if (!match || (actual && !create)) {
    throw new Error('Unsupported ClickHouse DDL')
  }
  const [, database, table] = match
  if (
    binding &&
    (table !== binding.table ||
      (database !== binding.database && !(actual && database === undefined)))
  ) {
    throw new Error('Migration addresses another ClickHouse table')
  }
  const retention = parseTtl(create ? create[5]! : alter![3]!, policy, actual)
  if (!create) {
    return { database, table: table!, retention }
  }
  const shared = create[4] === sortKey(true)
  if (create[4] !== sortKey(shared) || (binding && shared !== binding.shared)) {
    throw new Error('Invalid ClickHouse sorting key')
  }

  return {
    database,
    table: table!,
    retention,
    create: { columns: parseColumns(create[3]!, shared, policy), shared, retention },
  }
}

/** Applies a parsed `CREATE` or `ALTER` migration onto the previous table schema state. */
export function applyStep(
  statement: ParsedMigration,
  previous: TableSchema | undefined,
): TableSchema {
  if (statement.create) {
    if (previous) {
      throw new Error('More than one CREATE migration for the same table')
    }

    return statement.create
  }
  if (!previous) {
    throw new Error('Migration must start with a CREATE statement')
  }

  return { ...previous, retention: statement.retention }
}

/** Verifies an ordered list of migrations against `policy`, checking IDs, target table, and DDL rules. */
export function verifyMigrations(migrations: Migration[], policy: SchemaPolicy): void {
  if (!migrations.length) {
    throw new Error('Migration must start with a CREATE statement')
  }
  const ids = new Set<string>()
  let target: string | undefined

  for (const { id, sql } of migrations) {
    if (!migrationId.test(id) || ids.has(id)) {
      throw new Error('Invalid or duplicate migration ID')
    }
    ids.add(id)
    const statement = parseSql(sql, policy)
    const name = `${statement.database ?? ''}.${statement.table}`
    if (target === undefined && !statement.create) {
      throw new Error('Migration must start with a CREATE statement')
    }
    if (target !== undefined && target !== name) {
      throw new Error('Migrations address different ClickHouse tables')
    }
    if (target !== undefined && statement.create) {
      throw new Error('CREATE must be the first migration for the table')
    }
    target = name
  }
}
