import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { defineChannel, prepareRow, prop } from '../src/channel.js'
import { check, describe } from '../src/check.js'
import { resolveConfig } from '../src/config.js'
import {
  analytics,
  avg,
  correlation,
  count,
  distinct,
  distribution,
  events,
  formula,
  funnel,
  histogram,
  lifecycle,
  max,
  median,
  min,
  percentile,
  ratio,
  retention,
  sum,
  top,
  validateMetric,
  type Metric,
} from '../src/metrics/index.js'
import { ddl } from '../src/schema/index.js'
import { createStore } from '../src/store.js'

const shared = {
  session: prop.enum(['a', 'b']),
  block: prop.enum(['hero', 'price']),
}
const site = defineChannel('site', {
  retention: { production: '90d', trial: '14d' },
  events: {
    view: { ...shared, ms: prop.int({ min: 0, max: 500 }), progress: prop.int({ min: 0, max: 100 }) },
    click: shared,
    visit: { ...shared, label: prop.enum(["it's \\ a quote", 'ok']) },
  },
})
const e = events(site)
const ctr = ratio(count(e.click), count(e.view))
const journey = funnel([e.view, e.click], { by: 'session', same: 'block', within: '10m' })
const returns = retention(e.view, e.click, { by: 'session', after: '30d' })
const url = process.env.FLOVEN_TEST_CLICKHOUSE_URL
const config = {
  target: 'local',
  clickhouse: url || 'http://localhost:8123',
  database: 'demo',
  channels: [site],
  metrics: { ctr, journey, returns },
} as const
const b = resolveConfig(config)[0]!

test('checks metric dependencies, filters, formula revisions and actual retention class', async () => {
  expect((await check([b])).ok).toBe(true)
  const [short] = resolveConfig({ ...config, retentionClass: 'trial' })
  const bad = await check([short!])
  expect(bad.ok).toBe(false)
  expect(bad.issues).toContainEqual({
    code: 'metric_insufficient_history',
    path: 'default.metrics.returns.site',
    availableSeconds: 14 * 86400,
    requiredSeconds: 30 * 86400,
    impact: 'policy',
  })
  const next = resolveConfig({ ...config, metrics: { ...config.metrics, ctr: count(e.click) } })
  expect((await check(next, describe([b]))).issues).toContainEqual({
    code: 'metric_changed',
    path: 'default.site.metrics.ctr',
    impact: 'review',
  })
  // @ts-expect-error correlation key must exist on both steps
  expect(validateMetric(b, funnel([e.view, e.click], { by: 'ms', within: '1h' }))[0]?.code).toBe(
    'metric_missing_field',
  )
  expect(validateMetric(b, lifecycle(e.click, { by: 'session', window: '50d' }))[0]?.code).toBe(
    'metric_insufficient_history',
  )
  // @ts-expect-error invalid enum value
  expect(validateMetric(b, count(e.click.where({ block: 'other' })))[0]?.code).toBe(
    'metric_invalid_filter',
  )
  // @ts-expect-error duration must be numeric
  expect(validateMetric(b, avg(e.view, 'block'))[0]?.code).toBe('metric_non_numeric')
  // @ts-expect-error field does not exist
  expect(validateMetric(b, distinct(e.click, 'missing'))[0]?.code).toBe('metric_missing_field')
  expect(() => analytics(b).query(ctr).groupBy("x' OR 1").toSQL()).toThrow('metric_missing_field')
  expect(() => analytics(b).query(returns).last('7d').toSQL()).toThrow('query_window_too_short')
  expect(() => analytics(b).query(ctr).last('60d').compare('previous').toSQL()).toThrow(
    'query_exceeds_retention',
  )
  expect(() => analytics(b).query(ctr).last('7d').cumulative().toSQL()).toThrow(
    'invalid_aggregation_window',
  )
  expect(() =>
    analytics(b)
      .query(histogram(e.view, 'ms', 0))
      .toSQL(),
  ).toThrow('metric_invalid_width')
})

test('CI detects row mapping regressions independently of the aggregate', async () => {
  const now = new Date().toISOString()
  const data = { block: 'hero', session: 'a' }
  const f = {
    channel: 'site',
    label: 'test',
    now,
    input: { event: 'click', id: 'ex', occurredAt: now, properties: data },
    expected: data,
  }
  expect((await check([b], undefined, [f])).ok).toBe(true)
  const result = await check([b], undefined, [{ ...f, expected: { ...data, block: 'price' } }])
  expect(result.ok).toBe(false)
  expect(result.issues[0]?.code).toEqual('fixture_row_mismatch')
})

test.skipIf(!url)(
  'public analytics API on real FINAL rows, grouped, filtered, rolling and isolated',
  async () => {
    const database = 'floven_metrics_' + randomUUID().replaceAll('-', '')
    const app = { ...config, database, tables: { site: { name: 'shared', shared: true as const } } }
    const [shop, reader] = resolveConfig({ apps: { shop: app, reader: app } })
    const store = createStore(shop!)
    const now = new Date()
    const at = (ms: number) => new Date(+now - ms).toISOString()
    const day = 86400000
    const make = (id: string, event: string, ago: number, block: string, ms?: number) =>
      prepareRow(
        shop!,
        {
          event,
          id,
          occurredAt: at(ago),
          properties: {
            session: 'a',
            block,
            ...(ms === undefined ? {} : { ms, progress: ms / 10 }),
            ...(event === 'visit' ? { label: "it's \\ a quote" } : {}),
          },
        },
        now,
      )

    try {
      await store.query('CREATE DATABASE ' + database)
      await store.query(ddl(shop!))
      const rows = await Promise.all([
        make('i1', 'view', day + 1000, 'hero', 100),
        make('i2', 'view', 7000, 'price', 200),
        make('i3', 'view', 6000, 'hero', 300),
        make('i4', 'click', 3000, 'hero'),
        make('i5', 'visit', 1000, 'price'),
        make('i6', 'view', 3 * day, 'hero', 400),
      ])
      await store.insert([...rows, rows[0]!, { ...rows[0]!, app_id: reader!.app }])
      const api = analytics(shop!, () => now)
      const query = (m: Metric) => api.query(m).last('2d')
      const value = async (m: Metric) => (await query(m).run(store))[0]?.value
      expect(await value(ctr)).toBeCloseTo(1 / 3)
      const fixtures = [...rows, rows[0]!].map((row) => ({
        input: {
          id: row.event_id,
          event: row.event_name,
          occurredAt: row.occurred_at,
          properties: Object.fromEntries(
            Object.entries(row.properties).map(([k, v]) => [
              k,
              ['ms', 'progress'].includes(k) ? Number(v) : v,
            ]),
          ),
        },
        expected: row.properties,
        now: now.toISOString(),
      }))
      const synthetic = {
        query(sql: string) {
          expect(sql).not.toContain(database)

          return store.query(sql)
        },
      }
      expect((await query(ctr).replay(synthetic, fixtures))[0]?.value).toBeCloseTo(1 / 3)
      expect((await query(journey).replay(synthetic, fixtures))[0]?.value).toEqual([2, 1])
      await expect(query(ctr).replay(synthetic, [{ ...fixtures[0]!, expected: {} }])).rejects.toThrow(
        'fixture_row_mismatch',
      )
      expect(await value(formula(count(e.view), '-', count(e.click)))).toBe(2)
      expect(await value(distinct(e.view, 'block'))).toBe(2)
      expect(await value(sum(e.view, 'ms'))).toBe(600)
      expect(await value(min(e.view, 'ms'))).toBe(100)
      expect(await value(max(e.view, 'ms'))).toBe(300)
      expect(await value(median(e.view, 'ms'))).toBe(200)
      expect(await value(percentile(e.view, 'ms', 0.95))).toBe(300)
      expect(await value(correlation(e.view, 'ms', 'progress'))).toBeCloseTo(1)
      expect(await value(count(e.visit.where({ label: "it's \\ a quote" })))).toBe(1)
      expect(await value(count(e.view.where({ block: 'hero' })))).toBe(2)
      expect(await value(journey)).toEqual([2, 1])
      expect(await value(top(e.view, 'block', 1))).toEqual([['hero', 2]])
      expect(await value(distribution(e.view, 'block'))).toEqual([
        ['hero', 2],
        ['price', 1],
      ])
      expect(await value(histogram(e.view, 'ms', 200))).toEqual([
        [0, 1],
        [200, 2],
      ])
      expect(
        (await query(avg(e.view, 'ms')).groupBy('block').run(store)).map((x) => [x.segment, x.value]),
      ).toEqual([
        [['hero'], 200],
        [['price'], 200],
      ])
      const days = query(count(e.view)).interval('day')
      expect((await days.run(store)).map((x) => x.value)).toEqual([1, 2])
      expect((await days.cumulative().run(store)).map((x) => x.value)).toEqual([1, 3])
      expect((await days.rolling('2d').run(store)).map((x) => x.value)).toEqual([1, 3])
      expect(
        (await query(count(e.view)).compare('previous').run(store)).map((x) => [x.period, x.value]),
      ).toEqual([
        ['previous', 1],
        ['current', 3],
      ])
      expect(await value(ratio(count(e.view), count(e.click.where({ block: 'price' }))))).toBeNull()
    } finally {
      await store.query('DROP DATABASE IF EXISTS ' + database + ' SYNC')
      await store.close?.()
    }
  },
  15000,
)

test.skipIf(!url)(
  '107 synthetic deliveries produce 100 outcomes and 12%, with no event table',
  async () => {
    const search = defineChannel('search', {
      retention: '30d',
      events: { completed: { hasResults: prop.boolean() } },
    })
    const [binding] = resolveConfig({ ...config, channels: [search], metrics: {} })
    const store = createStore(binding!)
    const { completed } = events(search)
    const rate = ratio(count(completed.where({ hasResults: false })), count(completed))
    const now = '2026-01-02T12:00:00.000Z'
    const fixtures = Array.from({ length: 107 }, (_, i) => {
      const id = i % 100
      const hasResults = id >= 12

      return {
        now,
        input: {
          id: 's_' + id,
          event: 'completed',
          occurredAt: '2026-01-01T13:00:00.000Z',
          properties: { hasResults },
        },
        expected: { hasResults: String(hasResults) },
      }
    })

    try {
      const report = analytics(binding!, () => new Date(now))
      expect((await report.query(count(completed)).replay(store, fixtures))[0]?.value).toBe(100)
      expect((await report.query(rate).replay(store, fixtures))[0]?.value).toBeCloseTo(0.12)
    } finally {
      await store.close?.()
    }
  },
)
