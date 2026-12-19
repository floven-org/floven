import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Binding, Store } from '../src/model.js'
import {
  ddl,
  defaultPrivacySchemaPolicy,
  runSchema,
  verifyMigrations,
} from '../src/schema/index.js'

function binding(days = 30, overrides: Partial<Binding> = {}): Binding {
  return {
    app: 'shop',
    database: 'shop_events',
    table: 'search',
    shared: false,
    channel: {
      name: 'search',
      retention: { production: days },
      schema: [],
      describe: () => ({}),
    } as unknown as Binding['channel'],
    clickhouse: 'http://127.0.0.1:8123',
    target: 'local',
    policy: defaultPrivacySchemaPolicy({ maxTtlDays: 90 }),
    ...overrides,
  } as Binding
}

test('DDL keeps the stable time and app ID in the sort key for shared tables', () => {
  const sql = ddl(binding(30, { shared: true }))
  expect(sql).toContain('ReplacingMergeTree(received_at)')
  expect(sql).toContain('PARTITION BY toYYYYMM(occurred_at)')
  expect(sql).toContain('ORDER BY (app_id, occurred_at, event_id)')
  expect(sql).toContain(
    "toDateTime(occurred_at) + toIntervalDay(30) DELETE WHERE retention_class = 'production'",
  )
})

test('DDL verification rejects dangerous syntax, missing fields and out-of-policy TTLs', () => {
  const policy = defaultPrivacySchemaPolicy({ maxTtlDays: 90 })
  const sql = ddl(binding())
  expect(() => verifyMigrations([{ id: 'ok', sql }], policy)).not.toThrow()

  for (const rejected of [
    sql + '; DROP TABLE search',
    sql.replace('event_id String', 'email String'),
    sql.replace('event_id String', 'event_id String, email String'),
    sql.replace('toIntervalDay(30)', 'toIntervalDay(91)'),
    sql.replace('toDateTime(occurred_at)', 'toDateTime(received_at)'),
    sql.replace('ReplacingMergeTree(received_at)', 'MergeTree'),
    sql.replace('ORDER BY (occurred_at, event_id)', 'ORDER BY (event_id)'),
    "ALTER TABLE shop_events.search MODIFY TTL toDateTime(occurred_at) + toIntervalDay(30) DELETE WHERE retention_class = 'production', DROP COLUMN event_id",
  ]) {
    expect(() => verifyMigrations([{ id: 'bad', sql: rejected }], policy)).toThrow()
  }
})

test('local target requires loopback and production requires a separate DDL identity', async () => {
  const store = (): Store => {
    throw new Error('unexpected connection')
  }
  await expect(
    runSchema('push', [binding(30, { clickhouse: 'https://example.com' })], {
      store,
      dir: '.',
      env: {},
    }),
  ).rejects.toThrow(/loopback/)
  await expect(
    runSchema('apply', [binding(30, { target: 'live' })], { store, dir: '.', env: {} }),
  ).rejects.toThrow(/ALLOW_CLICKHOUSE_SCHEMA_APPLY/)
})

test('generate writes independently scoped reviewed migrations and does not connect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'floven-schema-test-'))
  const store = (): Store => {
    throw new Error('unexpected connection')
  }
  const options = { store, dir, env: {} }

  try {
    expect(await runSchema('generate', [binding()], options)).toMatchObject({ changed: 1 })
    expect(await runSchema('generate', [binding()], options)).toMatchObject({ changed: 0 })
    expect(await runSchema('generate', [binding(45)], options)).toMatchObject({ changed: 1 })
    expect(
      await runSchema(
        'generate',
        [binding(30, { app: 'reader', database: 'reader_events' })],
        options,
      ),
    ).toMatchObject({ changed: 1 })
    await expect(
      runSchema('generate', [binding(89), binding(91, { table: 'logs' })], options),
    ).rejects.toThrow(/TTL/)
    expect(await runSchema('generate', [binding(45)], options)).toMatchObject({ changed: 0 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

type TestStore = Store & { statements: string[]; tables: Map<string, string>; loseNextDdl: boolean }

function testClickHouse(): TestStore {
  const statements: string[] = []
  const tables = new Map<string, string>()
  const databases = new Set<string>()
  const history: Record<string, unknown>[] = []
  const store: TestStore = {
    tables,
    statements,
    loseNextDdl: false,
    async insert() {
      throw new Error('Unexpected test insert')
    },
    async ping() {
      return true
    },
    async query(sql) {
      statements.push(sql)
      const read = sql.match(/system\.tables WHERE database = '([^']+)' AND name = '([^']+)'/)
      if (read) {
        const definition = tables
          .get(read[1] + '.' + read[2])
          ?.replaceAll(' DELETE WHERE ', ' WHERE ')

        return definition ? JSON.stringify({ create_table_query: definition }) : ''
      }
      const database = sql.match(/database[s]? WHERE name = '([^']+)'/)
      if (database) {
        return databases.has(database[1]!) ? JSON.stringify({ name: database[1] }) : ''
      }
      if (sql.startsWith('CREATE DATABASE')) {
        databases.add(sql.split('`')[1]!)

        return ''
      }
      if (sql.startsWith('SELECT DISTINCT seq')) {
        const tableName = sql.match(/WHERE table_name = '([^']+)'/)?.[1]

        return history
          .filter((row) => row.table_name === tableName)
          .map((row) => JSON.stringify(row))
          .join('\n')
      }
      if (sql.startsWith('INSERT INTO')) {
        history.push(JSON.parse(sql.split('\n')[1]!))

        return ''
      }
      const table = sql.match(/`([a-z_]+)`\.`([a-z_]+)`/)
      if (!table) {
        throw new Error('Unexpected test query')
      }
      const name = table[1] + '.' + table[2]
      if (sql.startsWith('DROP TABLE')) {
        tables.delete(name)

        return ''
      }
      if (sql.startsWith('CREATE TABLE')) {
        if (tables.has(name) && !sql.includes('IF NOT EXISTS')) {
          throw new Error('Table already exists')
        }
        tables.set(name, sql)
      } else if (sql.startsWith('ALTER TABLE')) {
        const previous = tables.get(name)
        tables.set(
          name,
          previous!.split('\nTTL ')[0] +
            '\n' +
            sql.slice(sql.indexOf('MODIFY TTL ') + 'MODIFY '.length),
        )
      } else {
        throw new Error('Unexpected test query')
      }
      if (store.loseNextDdl && name.endsWith('.search')) {
        store.loseNextDdl = false
        throw new Error('Connection closed after executing DDL')
      }

      return ''
    },
  }

  return store
}

test('push bootstraps and repeats without DDL, changes only TTL, protects against drift and requires shorter-TTL approval', async () => {
  const store = testClickHouse()
  const options = { store: () => store, dir: '.', env: {} }
  expect(await runSchema('push', [binding()], options)).toMatchObject({ changed: 1 })
  const count = store.statements.length
  expect(await runSchema('push', [binding()], options)).toMatchObject({ changed: 0 })
  expect(store.statements.slice(count).every((sql) => sql.startsWith('SELECT'))).toBe(true)
  expect(await runSchema('push', [binding(45)], options)).toMatchObject({ changed: 1 })
  expect(store.tables.get('shop_events.search')).toContain('toIntervalDay(45)')
  await expect(runSchema('push', [binding(30)], options)).rejects.toThrow(/shortening/)
  expect(
    await runSchema('push', [binding(30)], { ...options, allowTtlShortening: true }),
  ).toMatchObject({ changed: 1 })
  store.tables.set('shop_events.search', ddl(binding(90)))
  await expect(runSchema('push', [binding(40)], options)).rejects.toThrow(/drift/)
})

test('push checks all channels before acquiring a lock and recovers a lost response without reapplying DDL', async () => {
  const store = testClickHouse()
  const options = { store: () => store, dir: '.', env: {} }
  await expect(
    runSchema('push', [binding(), binding(91, { table: 'errors' })], options),
  ).rejects.toThrow(/TTL/)
  expect(store.statements).toEqual([])
  store.loseNextDdl = true
  await expect(runSchema('push', [binding()], options)).rejects.toThrow(
    /last confirmed migration: none/,
  )
  expect(await runSchema('push', [binding()], options)).toMatchObject({
    changed: 1,
    changes: [{ action: 'confirm' }],
  })
  expect(
    store.statements.filter((sql) => sql.startsWith('CREATE TABLE `shop_events`.`search`')),
  ).toHaveLength(1)
})

test('file migration requires a baseline for managed pushes and detects edited SQL before accessing ClickHouse', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'floven-schema-files-'))
  const store = testClickHouse()
  const options = { store: () => store, dir, env: {} }

  try {
    await runSchema('generate', [binding()], options)
    await runSchema('push', [binding()], options)
    await runSchema('generate', [binding(45)], options)
    await expect(runSchema('migrate', [binding(45)], options)).rejects.toThrow(/baseline approval/)
    expect(await runSchema('migrate', [binding(45)], { ...options, baseline: true })).toMatchObject(
      {
        changed: 2,
        changes: [{ action: 'baseline' }, { action: 'apply' }],
      },
    )
    expect(await runSchema('migrate', [binding(45)], options)).toMatchObject({ changed: 0 })
    await expect(runSchema('push', [binding(60)], options)).rejects.toThrow(
      /reviewed schema migrations/,
    )
    const { readdir, appendFile } = await import('node:fs/promises')
    const fileDir = join(dir, 'shop', 'shop_events')
    const changedFile = (await readdir(fileDir)).find((name) => name.startsWith('search-0001-'))!
    await appendFile(join(fileDir, changedFile), '\n')
    const count = store.statements.length
    await expect(runSchema('migrate', [binding(45)], options)).rejects.toThrow(/checksum/)
    expect(store.statements).toHaveLength(count)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent executors lock the same ClickHouse target before applying changes', async () => {
  const store = testClickHouse()
  const query = store.query
  let release = () => {}
  let locked = () => {}
  const lockHeld = new Promise<void>((resolve) => {
    locked = resolve
  })
  const waitForRelease = new Promise<void>((resolve) => {
    release = resolve
  })
  let held = false
  store.query = async (sql) => {
    const result = await query(sql)
    if (!held && sql.startsWith('CREATE TABLE `shop_events`.`_floven_schema_lock`')) {
      held = true
      locked()
      await waitForRelease
    }

    return result
  }
  const options = { store: () => store, dir: '.', env: {} }
  const first = runSchema('push', [binding()], options)
  await lockHeld

  try {
    await expect(runSchema('push', [binding()], options)).rejects.toThrow(/acquire the schema lock/)
  } finally {
    release()
    await first
  }

  expect(
    store.statements.filter((sql) => sql.startsWith('CREATE TABLE `shop_events`.`search`')),
  ).toHaveLength(1)
})

test('a failed second migration reports the confirmed first step and resumes from the deployed schema', async () => {
  const store = testClickHouse()
  const query = store.query
  let fail = true
  store.query = async (sql) => {
    if (fail && sql.startsWith('ALTER TABLE')) {
      fail = false
      throw new Error('Temporary failure before DDL')
    }

    return query(sql)
  }
  const dir = await mkdtemp(join(tmpdir(), 'floven-schema-resume-'))
  const options = { store: () => store, dir, env: {} }

  try {
    await runSchema('generate', [binding()], options)
    await runSchema('generate', [binding(45)], options)
    await expect(runSchema('migrate', [binding(45)], options)).rejects.toThrow(
      /last confirmed migration: 0001/,
    )
    expect(await runSchema('migrate', [binding(45)], options)).toMatchObject({
      changed: 1,
      changes: [{ id: '0002' }],
    })
    expect(
      store.statements.filter((sql) => sql.startsWith('CREATE TABLE `shop_events`.`search`')),
    ).toHaveLength(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
