import type { Binding, Store } from '../model.js'
import { fingerprint, type Step } from './files.js'
import { parseSql, sqlName, type TableSchema } from './policy.js'

const historyTable = '_floven_schema_history'
const lockTable = '_floven_schema_lock'

/** Rejects event table names reserved for Floven's internal schema history and lock tables. */
export function assertEventTable(binding: Binding): void {
  if (binding.table === historyTable || binding.table === lockTable) {
    throw new Error('Reserved ClickHouse schema table name')
  }
}

function internalTable(binding: Binding, table: string): string {
  return `${sqlName(binding.database)}.${sqlName(table)}`
}

function literal(value: string): string {
  return "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'"
}

type HistoryKind = 'push' | 'file' | 'baseline'

interface Entry {
  seq: number
  scope: string
  kind: HistoryKind
  id: string
  checksum: string
  before: string
  after: string
  confirmed: number
}

/** Snapshot of a live ClickHouse table's schema, migration history, and any pending step. */
export interface Deployed {
  binding: Binding
  store: Store
  schema: TableSchema | undefined
  databaseExists: boolean
  historyExists: boolean
  history: Entry[]
  pending: Entry | undefined
}

function jsonRows<T>(response: string): T[] {
  return response
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function ddlRead(binding: Binding, table: string): string {
  return `SELECT create_table_query FROM system.tables WHERE database = ${literal(binding.database)} AND name = ${literal(table)} FORMAT JSONEachRow`
}

async function deployedSchema(binding: Binding, store: Store): Promise<TableSchema | undefined> {
  const [row, ...extra] = jsonRows<{ create_table_query: string }>(
    await store.query(ddlRead(binding, binding.table)),
  )
  if (extra.length) {
    throw new Error('Ambiguous ClickHouse table')
  }
  if (!row) {
    return undefined
  }

  try {
    return parseSql(row.create_table_query, binding.policy, binding, true).create
  } catch {
    throw new Error(`Schema drift or policy violation in ${binding.database}.${binding.table}`)
  }
}

/** Reads the live ClickHouse table DDL and migration history, verifying against drift. */
export async function inspectDeployed(binding: Binding, store: Store): Promise<Deployed> {
  const schema = await deployedSchema(binding, store)
  const fingerprintValue = fingerprint(schema)
  const historyExists = Boolean((await store.query(ddlRead(binding, historyTable))).trim())
  const databaseExists =
    historyExists ||
    Boolean(schema) ||
    Boolean(
      (
        await store.query(
          `SELECT name FROM system.databases WHERE name = ${literal(binding.database)} FORMAT JSONEachRow`,
        )
      ).trim(),
    )
  let pending: Entry | undefined
  const history: Entry[] = []
  if (historyExists) {
    const rows = jsonRows<Entry>(
      await store.query(
        `SELECT DISTINCT seq, scope, kind, id, checksum, before, after, confirmed FROM ${internalTable(binding, historyTable)} WHERE table_name = ${literal(binding.table)} ORDER BY seq, confirmed FORMAT JSONEachRow`,
      ),
    )

    for (const { confirmed, ...record } of rows) {
      const previous = history.at(-1)
      if (
        record.scope !== scope(binding) ||
        !['push', 'file', 'baseline'].includes(record.kind) ||
        record.seq !== history.length + 1 ||
        (confirmed !== 0 && confirmed !== 1) ||
        record.before !== (previous?.after ?? record.before) ||
        (previous && previous.kind !== 'push' && record.kind !== 'file') ||
        (record.kind === 'baseline' && (!confirmed || record.before !== record.after))
      ) {
        throw new Error('Conflicting or invalid migration history')
      }
      if (pending && (confirmed === 0 || !sameEntry(pending, record))) {
        throw new Error('Conflicting pending migration history')
      }
      if (confirmed) {
        history.push({ ...record, confirmed })
        pending = undefined
      } else {
        pending = { ...record, confirmed }
      }
    }
  }
  const last = history.at(-1)
  let acceptable = [fingerprintValue]
  if (pending) {
    acceptable = [pending.before, pending.after]
  } else if (last) {
    acceptable = [last.after]
  }

  if (!acceptable.includes(fingerprintValue)) {
    throw new Error(
      `Schema drift in ${binding.database}.${binding.table} after ${last?.id ?? 'no confirmed migration'}`,
    )
  }

  return { binding, store, schema, databaseExists, historyExists, history, pending }
}

function sameEntry(left: Omit<Entry, 'confirmed'>, right: Omit<Entry, 'confirmed'>): boolean {
  return (
    left.seq === right.seq &&
    left.scope === right.scope &&
    left.kind === right.kind &&
    left.id === right.id &&
    left.checksum === right.checksum &&
    left.before === right.before &&
    left.after === right.after
  )
}

function scope(binding: Binding): string {
  return binding.shared ? 'shared' : 'app:' + binding.app
}

/** Returns `true` when a recorded history entry matches a migration step's ID, checksum, and fingerprints. */
export function matchesStep(entry: Entry, step: Step): boolean {
  return (
    entry.id === step.id &&
    entry.checksum === step.checksum &&
    entry.before === step.before &&
    entry.after === step.after
  )
}

/** Acquires an exclusive ClickHouse database schema lock and returns its release callback. */
export async function lockDatabase(state: Deployed): Promise<() => Promise<void>> {
  const { store, binding } = state
  if (!state.databaseExists) {
    await store.query(`CREATE DATABASE IF NOT EXISTS ${sqlName(binding.database)}`)
  }
  const table = internalTable(binding, lockTable)

  try {
    // No IF NOT EXISTS. Only the holder of a successful CREATE owns the lock.
    await store.query(`CREATE TABLE ${table} (lock_id UInt8) ENGINE = Memory`)
  } catch {
    throw new Error(
      `Could not acquire the schema lock for ${binding.database}; check access and active migrations`,
    )
  }

  return async () => {
    await store.query(`DROP TABLE ${table} SYNC`)
  }
}

async function ensureHistory(state: Deployed): Promise<void> {
  if (state.historyExists) {
    return
  }
  await state.store.query(`CREATE TABLE IF NOT EXISTS ${internalTable(state.binding, historyTable)} (
    table_name String, scope String, seq UInt32, kind String, id String, checksum String,
    before String, after String, confirmed UInt8
  ) ENGINE = MergeTree ORDER BY (table_name, seq, confirmed)`)
  state.historyExists = true
}

async function recordEntry(state: Deployed, entry: Entry): Promise<void> {
  await state.store.query(
    `INSERT INTO ${internalTable(state.binding, historyTable)} FORMAT JSONEachRow\n${JSON.stringify(
      {
        table_name: state.binding.table,
        ...entry,
      },
    )}`,
  )
}

/** Planned schema operation for a single migration step. */
export interface Change {
  step: Step
  action: 'baseline' | 'apply' | 'confirm'
}

/** Applies planned DDL changes sequentially, recording pending and confirmed history entries. */
export async function executeChanges(
  state: Deployed,
  kind: HistoryKind,
  changes: Change[],
): Promise<number> {
  if (!changes.length) {
    return 0
  }
  let confirmed = 0
  let last = state.history.at(-1)?.id

  try {
    await ensureHistory(state)

    for (const { step, action } of changes) {
      const entry: Entry = {
        seq: state.history.length + confirmed + 1,
        scope: scope(state.binding),
        kind: action === 'baseline' ? 'baseline' : kind,
        id: step.id,
        checksum: step.checksum,
        before: step.before,
        after: step.after,
        confirmed: 0,
      }
      if (action !== 'baseline' && !state.pending) {
        await recordEntry(state, entry)
      }
      if (action === 'apply') {
        await state.store.query(step.sql.trim().replace(/;$/, ''))
        const current = await deployedSchema(state.binding, state.store)
        if (fingerprint(current) !== step.after) {
          throw new Error('Post-migration schema differs from the reviewed schema')
        }
      }
      await recordEntry(state, { ...entry, confirmed: 1 })
      state.pending = undefined
      last = step.id
      confirmed++
    }
  } catch (error) {
    throw new Error(
      `Schema application stopped for ${state.binding.app}/${state.binding.channel.name}; last confirmed migration: ${last ?? 'none'}. Run schema plan before retrying.`,
      { cause: error },
    )
  }

  return confirmed
}
