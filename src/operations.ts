import { identifier } from './channel.js'
import { location } from './config.js'
import type { Binding, Store } from './model.js'
import { runSchema } from './schema/index.js'
import { parseSql, tableName, type TableSchema } from './schema/policy.js'
import { createStore } from './store.js'

function rows<T>(response: string): T[] {
  return response
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((row) => JSON.parse(row) as T)
}

function target({ app, channel, database, table }: Binding) {
  return { app, channel: channel.name, database, table }
}

async function read<T>(
  binding: Binding,
  inspect: (store: Store) => Promise<T>,
  create: (binding: Binding) => Store = createStore,
): Promise<T> {
  const store = create(binding)

  try {
    return await inspect(store)
  } finally {
    await store.close?.()
  }
}

type Probe = 'ok' | 'failed' | 'skipped'

async function probe(run: () => Promise<boolean>): Promise<Probe> {
  try {
    return (await run()) ? 'ok' : 'failed'
  } catch {
    return 'failed'
  }
}

/** Checks connectivity, the deployed schema, and table-level grants without writing. */
export async function doctor(bindings: Binding[]) {
  const targets = await Promise.all(
    bindings.map((binding) =>
      read(binding, async (store) => {
        const connection = await probe(() => store.ping())
        const checks = {
          connection,
          schema: 'skipped' as Probe,
          select: 'skipped' as Probe,
          insert: 'skipped' as Probe,
        }
        if (connection === 'ok') {
          const table = tableName(binding)
          checks.schema = await probe(async () => {
            await runSchema('live-verify', [binding], { store: () => store, dir: '', env: {} })

            return true
          })
          checks.select = await probe(
            async () => (await store.query(`CHECK GRANT SELECT ON ${table}`)).trim() === '1',
          )
          checks.insert = await probe(
            async () => (await store.query(`CHECK GRANT INSERT ON ${table}`)).trim() === '1',
          )
        }

        return { ...target(binding), checks }
      }),
    ),
  )

  return {
    version: 1,
    ok: targets.every((row) => Object.values(row.checks).every((status) => status === 'ok')),
    targets,
  }
}

interface Parts {
  rows: string
  compressedBytes: string
  uncompressedBytes: string
  diskBytes: string
}

/** Estimates steady-state storage from active parts and caller-supplied traffic. */
export async function estimate(bindings: Binding[], eventsPerDay: number) {
  if (!Number.isSafeInteger(eventsPerDay) || eventsPerDay <= 0) {
    throw new Error('invalid_events_per_day')
  }
  const samples = new Map<string, Promise<Parts | undefined>>()
  const targets = await Promise.all(
    bindings.map(async (binding) => {
      const database = identifier(binding.database)
      const table = identifier(binding.table)
      const key = location(binding)
      let sample = samples.get(key)
      if (!sample) {
        sample = read(binding, async (store) => {
          const [result] = rows<Parts>(
            await store.query(
              `SELECT toString(sum(rows)) AS rows,
             toString(sum(data_compressed_bytes)) AS compressedBytes,
             toString(sum(data_uncompressed_bytes)) AS uncompressedBytes,
             toString(sum(bytes_on_disk)) AS diskBytes
           FROM system.parts
           WHERE active AND database = '${database}' AND table = '${table}'
           FORMAT JSONEachRow`,
            ),
          )

          return result
        }).catch(() => undefined)
        samples.set(key, sample)
      }
      const parts = await sample
      const retentionClass = binding.retentionClass!
      const retentionDays = binding.channel.retention[retentionClass]!
      const details = { ...target(binding), retentionClass, retentionDays }
      if (!parts || parts.rows === '0') {
        return {
          ...details,
          status: 'unknown' as const,
          reason: parts ? 'no_active_rows' : 'parts_unavailable',
          measured: null,
          estimatedDiskBytes: null,
        }
      }
      const count = BigInt(parts.rows)
      const bytes = BigInt(parts.diskBytes) * BigInt(eventsPerDay) * BigInt(retentionDays)

      return {
        ...details,
        status: 'estimated' as const,
        measured: {
          ...parts,
          compressionRatio:
            parts.compressedBytes === '0'
              ? null
              : Number(parts.uncompressedBytes) / Number(parts.compressedBytes),
        },
        estimatedDiskBytes: ((bytes + count - 1n) / count).toString(),
      }
    }),
  )

  return {
    version: 1,
    ok: targets.every((row) => row.status === 'estimated' || row.reason !== 'parts_unavailable'),
    eventsPerDay,
    assumptions: [
      'Constant daily incoming event count per binding at its selected retention class.',
      'Physical bytes per row from visible active parts on the connected server, including table-wide samples for shared tables.',
      'Projection excludes replicas, other retention classes, merge overhead, and delayed TTL cleanup.',
    ],
    targets,
  }
}

interface InventoryTable {
  name: string
  engine: string
  create_table_query: string
}

interface InventoryColumn {
  table: string
  name: string
  type: string
}

/** Imports a metadata-only inventory. Event contracts require explicit author input. */
export async function pull(bindings: Binding[], options: { store?: (binding: Binding) => Store } = {}) {
  const apps = [...new Map(bindings.map((binding) => [binding.app, binding])).values()]
  const databases = await Promise.all(
    apps.map((binding) =>
      read(binding, async (store) => {
        const condition = `database = '${identifier(binding.database)}' AND `
        const tables = rows<InventoryTable>(
          await store.query(
            `SELECT name, engine, create_table_query FROM system.tables
       WHERE ${condition} name NOT IN ('_floven_schema_history', '_floven_schema_lock')
       ORDER BY name FORMAT JSONEachRow`,
          ),
        )
        const columns = new Map<string, { name: string; type: string }[]>()

        for (const { table, name, type } of rows<InventoryColumn>(
          await store.query(
            `SELECT table, name, type FROM system.columns
       WHERE ${condition} table NOT IN ('_floven_schema_history', '_floven_schema_lock')
       ORDER BY table, position FORMAT JSONEachRow`,
          ),
        )) {
          const group = columns.get(table) ?? []
          group.push({ name, type })
          columns.set(table, group)
        }

        return {
          app: binding.app,
          database: binding.database,
          tables: tables.map(({ name, engine, create_table_query }) => {
            let schema: TableSchema | undefined

            try {
              schema = parseSql(create_table_query, binding.policy, undefined, true).create
            } catch {
              // Custom DDL remains inventory-only.
            }

            return {
              name,
              engine,
              columns: columns.get(name) ?? [],
              support: schema ? 'supported' : 'custom',
              ...(schema && { shared: schema.shared, retention: Object.fromEntries(schema.retention) }),
            }
          }),
        }
      }, options.store),
    ),
  )

  return {
    version: 1,
    databases,
    notes: [
      'Supported tables match Floven event-table DDL and the selected app schema policy. Custom tables require manual mapping.',
      'Event names and property contracts must be declared separately.',
    ],
  }
}
