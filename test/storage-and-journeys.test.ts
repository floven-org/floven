import { expect, test } from 'bun:test'
import { BatchWriter, defineChannel, prepareRow, prop, resolveConfig } from '../src/index.js'
import { type KafkaBatch, kafka } from '../src/kafka.js'
import { analytics, avg, count, events, funnel, gte, ratio, validateMetric } from '../src/metrics/index.js'
import { ddl, defaultPrivacySchemaPolicy, verifyMigrations } from '../src/schema/index.js'
import { createStore } from '../src/store.js'

const UUID_RE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

test('hybrid typed columns and arrays generate verified DDL and promote row fields', async () => {
  const touchpoints = defineChannel('touchpoints', {
    retention: '90d',
    storage: {
      mode: 'hybrid',
      columns: {
        actor_id: 'Nullable(UUID)',
        campaign_id: 'Nullable(UUID)',
        duration: 'UInt32',
        tags: 'Array(UUID)',
        category: 'LowCardinality(String)',
      },
    },
    events: {
      view: {
        actor_id: prop.token(UUID_RE, 36),
        campaign_id: prop.optional(prop.token(UUID_RE, 36)),
        duration: prop.duration('ms'),
        tags: prop.optional(prop.array(prop.token(UUID_RE, 36), { maxItems: 10 })),
        category: prop.enum(['company', 'promo']),
        surface: prop.optional(prop.string(64)),
      },
    },
  })

  const [binding] = resolveConfig({
    apps: {
      main: {
        target: 'local',
        database: 'analytics',
        clickhouse: 'http://127.0.0.1:8123',
        channels: [touchpoints],
        tables: { touchpoints: { name: 'touchpoints', shared: true } },
      },
    },
  })

  const sql = ddl(binding!)
  expect(sql).toContain('actor_id Nullable(UUID)')
  expect(sql).toContain('campaign_id Nullable(UUID)')
  expect(sql).toContain('duration UInt32')
  expect(sql).toContain('tags Array(UUID)')
  expect(sql).toContain('category LowCardinality(String)')
  verifyMigrations([{ id: '0001_init', sql }], defaultPrivacySchemaPolicy())

  const now = new Date()
  const id1 = '11111111-1111-4111-8111-111111111111'
  const tag1 = '22222222-2222-4222-8222-222222222222'
  const row = await prepareRow(
    binding!,
    {
      id: 'evt-1',
      event: 'view',
      occurredAt: now.toISOString(),
      properties: {
        actor_id: id1,
        duration: 4200,
        tags: [tag1],
        category: 'company',
        surface: 'search_results',
      },
    },
    now,
  )

  expect(row.actor_id).toBe(id1)
  expect(row.campaign_id).toBeNull()
  expect(row.duration).toBe(4200)
  expect(row.tags).toEqual([tag1])
  expect(row.category).toBe('company')
  expect(row.properties).toEqual({ surface: 'search_results' })
  expect(row.app_id).toBe('main')
})

test('metrics and cross-channel journeys use native typed columns without Map lookups', () => {
  const touchpoints = defineChannel('touchpoints', {
    retention: '90d',
    storage: {
      mode: 'hybrid',
      columns: {
        actor_id: 'UUID',
        campaign_id: 'Nullable(UUID)',
        duration: 'UInt32',
      },
    },
    events: {
      impression: { actor_id: prop.token(UUID_RE, 36), campaign_id: prop.optional(prop.token(UUID_RE, 36)) },
      view: { actor_id: prop.token(UUID_RE, 36), duration: prop.duration('ms') },
      click: { actor_id: prop.token(UUID_RE, 36), campaign_id: prop.optional(prop.token(UUID_RE, 36)) },
    },
  })
  const engagement = defineChannel('engagement', {
    retention: '90d',
    events: {
      subscribe: { actor_id: prop.token(UUID_RE, 36) },
    },
  })

  const bindings = resolveConfig({
    target: 'local',
    database: 'analytics',
    clickhouse: 'http://127.0.0.1:8123',
    channels: [touchpoints, engagement],
  })
  const tp = events(touchpoints)
  const eng = events(engagement)
  const api = analytics(bindings, () => new Date('2026-12-19T12:00:00.000Z'))

  const avgDurSql = api.query(avg(tp.view, 'duration')).last('7d').toSQL()
  expect(avgDurSql).toContain('avgOrNullIf(toInt64(`duration`)')
  expect(avgDurSql).not.toContain("properties['duration']")

  const ctrSql = api.query(ratio(count(tp.click), count(tp.impression))).groupBy('campaign_id').last('7d').toSQL()
  expect(ctrSql).toContain('isNotNull(`campaign_id`)')

  const singleChannelFunnel = funnel(
    [tp.impression, tp.view.where(gte('duration', 3000)), tp.click],
    { by: 'actor_id', within: '1h' },
  )
  expect(validateMetric(bindings, singleChannelFunnel)).toEqual([])
  const funnelSql = api.query(singleChannelFunnel).last('7d').toSQL()
  expect(funnelSql).toContain('toInt64(`duration`) >= 3000')

  const crossChannelFunnel = funnel([tp.impression, eng.subscribe], { by: 'actor_id', within: '1d' })
  expect(validateMetric(bindings, crossChannelFunnel)).toEqual([])
  const crossSql = api.query(crossChannelFunnel).last('7d').toSQL()
  expect(crossSql).toContain('UNION ALL')
  expect(crossSql).toContain('`_p_actor_id`')
})

test('kafka adapts batch size down on row failures and regrows on clean writes', async () => {
  const ch = defineChannel('items', {
    retention: '30d',
    delivery: { batchSize: 4, adaptive: true },
    events: { seen: { ok: prop.boolean() } },
  })
  const [binding] = resolveConfig({
    target: 'local',
    database: 'analytics',
    clickhouse: 'http://127.0.0.1:8123',
    channels: [ch],
  })
  const batches: string[][] = []
  const rejected: string[] = []
  const writer = new BatchWriter(binding!, {
    async insert(rows) {
      batches.push(rows.map((row) => row.event_id))
      if (rows.some((r) => r.event_id === 'e2')) {
        throw Object.assign(new Error('bad'), { kind: 'row' })
      }
    },
    async ping() {
      return true
    },
    async query() {
      return ''
    },
  })
  const now = new Date().toISOString()
  const make = (id: string, offset: string) => ({
    offset,
    value: JSON.stringify({ id, event: 'seen', occurredAt: now, properties: { ok: true } }),
  })
  let next: KafkaBatch | null = {
    topic: 'items',
    partition: 0,
    messages: Array.from({ length: 10 }, (_, i) => make('e' + (i + 1), String(i + 1))),
  }
  const consumer = kafka(
    writer,
    {
      async pull() {
        const b = next
        next = null

        return b
      },
      async commit() {},
    },
    'items',
    { dlq: (entry) => {
      rejected.push(entry.id!)
    } },
  )
  await consumer.run(new AbortController().signal)
  // Splitting the first failed insert also creates batches of two. Only the
  // untouched tail proves adaptive sizing shrank and then grew again.
  expect(rejected).toEqual(['e2'])
  expect(batches[0]).toEqual(['e1', 'e2', 'e3', 'e4'])
  expect(batches.slice(-2)).toEqual([['e5', 'e6'], ['e7', 'e8', 'e9', 'e10']])
})

test('columns mode requires every property of every event, including optional ones', () => {
  const definition = {
    retention: '30d',
    events: { started: { ok: prop.boolean() }, finished: { duration: prop.optional(prop.duration('ms')) } },
  } as const
  expect(() => defineChannel('jobs', {
    ...definition, storage: { mode: 'columns', columns: { ok: 'Bool' } },
  })).toThrow('missing_storage_column:duration')
  expect(() => defineChannel('jobs', {
    ...definition, storage: { mode: 'columns' },
  })).toThrow('missing_storage_column:ok')
  expect(() => defineChannel('jobs', {
    ...definition, storage: { columns: { event_id: 'String' } },
  })).toThrow('reserved_storage_column')
})

test('nullable numbers use a null-preserving native cast in aggregates and predicates', () => {
  const jobs = defineChannel('jobs', {
    retention: '30d',
    storage: { columns: { duration: 'Nullable(UInt32)' } },
    events: { finished: { duration: prop.optional(prop.duration('ms')) } },
  })
  const api = analytics(resolveConfig({
    database: 'demo', clickhouse: 'http://127.0.0.1:8123', channels: [jobs],
  }))
  const finished = events(jobs).finished
  const sql = api.query(avg(finished.where(gte('duration', 100)), 'duration')).last('7d').toSQL()
  expect(sql).toContain('avgOrNullIf(toInt64(`duration`)')
  expect(sql).toContain('isNotNull(`duration`)')
  expect(sql).toContain('toInt64(`duration`) >= 100')
  expect(sql).not.toContain('toInt64OrNull(`duration`)')
})

test.skipIf(!process.env.FLOVEN_TEST_CLICKHOUSE_URL)(
  'ClickHouse stores protected columns and excludes missing numbers from native averages',
  async () => {
    const jobs = defineChannel('jobs', {
      retention: '30d',
      storage: { columns: {
        duration: 'Nullable(UInt32)',
        label: 'LowCardinality(String)',
        visitor: 'String',
        source: 'Nullable(String)',
      } },
      events: { finished: {
        duration: prop.optional(prop.duration('ms')),
        label: prop.mask(prop.string()),
        visitor: prop.hash(prop.string()),
        source: prop.maxAgeAtIngest(prop.string(), '1d'),
      } },
    })
    const database = 'floven_hybrid_' + crypto.randomUUID().replaceAll('-', '')
    const [binding] = resolveConfig({
      target: 'local', database, channels: [jobs], hashKey: 'a'.repeat(32),
      clickhouse: process.env.FLOVEN_TEST_CLICKHOUSE_URL!,
    })
    const store = createStore(binding!)
    const now = new Date()
    const occurredAt = new Date(now.getTime() - 2 * 86400000).toISOString()
    const properties = { label: 'mask-me', visitor: 'hash-me', source: 'remove-me' }
    let created = false

    try {
      await store.query('CREATE DATABASE ' + database)
      created = true
      await store.query(ddl(binding!))
      const rows = await Promise.all([undefined, 0, 200].map((duration, index) =>
        prepareRow(binding!, {
          event: 'finished', id: 'job_' + index, occurredAt,
          properties: duration === undefined ? properties : { ...properties, duration },
        }, now),
      ))
      await store.insert(rows)
      const stored = await store.query('SELECT * FROM ' + database + '.jobs FORMAT JSONEachRow')
      expect(stored).not.toMatch(/mask-me|hash-me|remove-me/)
      expect(stored).toContain('[masked]')
      const api = analytics([binding!], () => now)
      const result = await api.query(avg(events(jobs).finished, 'duration')).last('7d').run(store)
      expect(result[0]?.value).toBe(100)
    } finally {
      try {
        if (created) {
          await store.query('DROP DATABASE ' + database + ' SYNC')
        }
      } finally {
        await store.close?.()
      }
    }
  },
)
