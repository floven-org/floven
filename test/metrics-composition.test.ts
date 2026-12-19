import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { defineChannel, prepareRow, prop } from '../src/channel.js'
import { resolveConfig } from '../src/config.js'
import {
  analytics, and, between, convert, count, events, formula, funnel, gt, gte, lt, lte,
  metricRef, oneOf, or, ratio, sum, validateMetric,
} from '../src/metrics/index.js'
import { ddl } from '../src/schema/index.js'
import { createStore } from '../src/store.js'

const common = { label: prop.enum(['yes', "no's"]), duration: prop.duration('ms') }
const website = defineChannel('website', { retention: '60d', events: { completed: common } })
const worker = defineChannel('worker', {
  retention: '7d',
  events: {
    completed: {
      ...common,
      seconds: prop.duration('s'),
      euro: prop.money('EUR'),
      usd: prop.money('USD'),
      short: prop.maxAgeAtIngest(prop.enum(['active']), '1d'),
      masked: prop.mask(prop.enum(['welcome'])),
    },
  },
})
const site = events(website).completed
const job = events(worker).completed
const fastJobs = count(job.where(
  and(gte('duration', 5), or(between('duration', 10, 20), oneOf('label', ["no's"]))),
).where(lt('duration', 40)))
const websiteCount = count(site.where(and(gt('duration', 0), lte('duration', 100))))
const completionRate = ratio(metricRef('fastJobs'), metricRef('views'))
const config = {
  target: 'local',
  clickhouse: process.env.FLOVEN_TEST_CLICKHOUSE_URL || 'http://localhost:8123',
  database: 'demo',
  channels: [website, worker],
  metrics: { views: websiteCount, fastJobs, completionRate },
} as const

test('validates typed filters, references, source compatibility and property history', () => {
  const bindings = resolveConfig(config)
  expect(validateMetric(bindings, completionRate)).toEqual([])
  // @ts-expect-error range predicates require an integer field
  expect(validateMetric(bindings, count(job.where(gt('label', 5))))[0]?.code).toBe('metric_invalid_filter')
  // @ts-expect-error membership values must match the chosen field
  expect(validateMetric(bindings, count(job.where(or(gt('duration', 5), oneOf('label', ['maybe'])))))[0]?.code).toBe('metric_invalid_filter')
  // @ts-expect-error numeric predicate key must belong to this selector
  expect(validateMetric(bindings, count(site.where(gt('seconds', 5))))[0]?.code).toBe('metric_missing_field')
  expect(validateMetric(bindings, count(job.where(between('duration', 8, 2))))[0]?.code).toBe('metric_invalid_filter')
  expect(validateMetric(bindings, metricRef('absent'))[0]?.code).toBe('metric_unknown_name')
  const b = bindings[0]!
  expect(validateMetric({ ...b, metrics: { cycle: metricRef('cycle') } }, metricRef('cycle'))[0]?.code).toBe('metric_reference_cycle')
  expect(validateMetric([b, { ...bindings[1]!, app: 'other' }], completionRate)[0]?.code).toBe('metric_incompatible_sources')
  expect(validateMetric([b, { ...bindings[1]!, clickhouse: 'http://127.0.0.1:8000' }], completionRate)[0]?.code).toBe('metric_incompatible_sources')
  expect(() => analytics(bindings).query('completionRate').last('4d').compare('previous').toSQL()).toThrow('query_exceeds_retention')
  expect(() => analytics(bindings).query(count(job.where({ short: 'active' }))).last('2d').toSQL()).toThrow('query_exceeds_retention')
  expect(validateMetric(bindings, funnel([job, job], { by: 'short', within: '1d' }))[0]?.code).toBe('metric_insufficient_history')
  expect(validateMetric(bindings, funnel([job, job], { by: 'masked', within: '1h' }))[0]?.code).toBe('metric_protected_field')

  const usd = sum(job, 'usd')
  const euro = sum(job, 'euro')
  expect(validateMetric(bindings, ratio(usd, euro))[0]?.code).toBe('metric_unit_mismatch')
  expect(validateMetric(bindings, formula(usd, '-', euro))[0]?.code).toBe('metric_unit_mismatch')
  expect(validateMetric(bindings, convert(usd, 'USD', 'EUR'))[0]?.code).toBe('metric_invalid_conversion')
  const converted = formula(convert(sum(site, 'duration'), 'ms', 's'), '+', sum(job, 'seconds'))
  expect(analytics(bindings).query(converted).unit).toBe('s')
  expect(analytics(bindings).query(ratio(usd, convert(euro, 'EUR', 'USD', 1.15))).unit).toBeUndefined()
})

test('allows grouping by optional properties while requiring non-optional journey identity keys', () => {
  const ads = defineChannel('ads', {
    retention: '30d',
    events: {
      impression: { campaign_id: prop.optional(prop.string(64)) },
      click: { campaign_id: prop.optional(prop.string(64)) },
    },
  })
  const adEvents = events(ads)
  const ctr = ratio(count(adEvents.click), count(adEvents.impression))
  const bindings = resolveConfig({
    target: 'local',
    clickhouse: 'http://localhost:8123',
    database: 'demo',
    channels: [ads],
    metrics: { ctr },
  })
  expect(validateMetric(bindings, ctr, ['campaign_id'])).toEqual([])
  const sql = analytics(bindings).query(ctr).groupBy('campaign_id').last('7d').toSQL()
  expect(sql).toContain("mapContains(properties, 'campaign_id')")
  expect(validateMetric(bindings, funnel([adEvents.impression, adEvents.click], { by: 'campaign_id', within: '1h' }))[0]?.code).toBe('metric_unreliable_key')
})

test.skipIf(!process.env.FLOVEN_TEST_CLICKHOUSE_URL)('composes named metrics over scoped FINAL sources in ClickHouse', async () => {
  const database = 'floven_composition_' + randomUUID().replaceAll('-', '')
  const app = { ...config, database, tables: { website: { name: 'web', shared: true as const } } }
  const [web, jobs, peer] = resolveConfig({ apps: { shop: app, peer: { ...app, channels: [website], metrics: {} } } })
  const webStore = createStore(web!)
  const jobStore = createStore(jobs!)
  const now = new Date()
  const when = new Date(+now - 3600000).toISOString()
  const make = (binding: NonNullable<typeof web>, id: string, properties: Record<string, unknown>) =>
    prepareRow(binding, { id, event: 'completed', occurredAt: when, properties }, now)

  try {
    await webStore.query('CREATE DATABASE ' + database)
    await webStore.query(ddl(web!))
    await jobStore.query(ddl(jobs!))
    const a = await make(web!, 'duplicate', { label: 'yes', duration: 100 })
    const b = await make(jobs!, 'duplicate', { label: 'yes', duration: 15, seconds: 2, usd: 500, euro: 400, short: 'active', masked: 'welcome' })
    await webStore.insert([a, a, await make(web!, 'second', { label: 'yes', duration: 100 }), await make(peer!, 'peer', { label: 'yes', duration: 100 })])
    await jobStore.insert([b, b, await make(jobs!, 'slow', { label: "no's", duration: 45, seconds: 3, usd: 250, euro: 200, short: 'active', masked: 'welcome' })])
    const api = analytics([web!, jobs!], () => now)
    const result = await api.query('completionRate').groupBy('label').last('1d').run(webStore)
    expect(result.map((row) => [row.segment, row.value])).toEqual([[["no's"], null], [['yes'], 0.5]])
    const elapsed = formula(convert(sum(site, 'duration'), 'ms', 's'), '+', sum(job, 'seconds'))
    const typed: number | null | undefined = (await api.query(elapsed).last('1d').run(webStore))[0]?.value
    expect(typed).toBeCloseTo(5.2)
  } finally {
    await webStore.query('DROP DATABASE IF EXISTS ' + database + ' SYNC')
    await Promise.all([webStore.close?.(), jobStore.close?.()])
  }
})

test.skipIf(!process.env.FLOVEN_TEST_CLICKHOUSE_URL)('buckets synthetic rows on local calendar boundaries across DST', async () => {
  const [binding] = resolveConfig(config)
  const store = createStore(binding!)
  const now = '2026-03-10T20:00:00.000Z'
  const times = [
    '2026-03-08T04:59:00.000Z',
    '2026-03-08T05:00:00.000Z',
    '2026-03-09T03:59:00.000Z',
    '2026-03-09T04:00:00.000Z',
  ]
  const fixtures = times.map((occurredAt, i) => ({
    input: { id: 'row_' + i, event: 'completed', occurredAt, properties: { label: 'yes', duration: 10 } },
    expected: { label: 'yes', duration: '10' },
    now,
  }))
  const query = analytics(binding!, () => new Date(now)).query(count(site)).last('4d')

  try {
    const days = await query.timezone('America/New_York').interval('day').replay(store, fixtures)
    expect(days.map((r) => [r.bucket, r.value])).toEqual([
      ['2026-03-07 05:00:00.000', 1], ['2026-03-08 05:00:00.000', 2], ['2026-03-09 04:00:00.000', 1],
    ])
    const months = await query.interval('month').timezone('America/New_York').replay(store, fixtures)
    expect(months.map((r) => [r.bucket, r.value])).toEqual([['2026-03-01 05:00:00.000', 4]])
    expect(() => query.timezone("UTC'); SELECT")).toThrow('invalid_timezone')
  } finally {
    await store.close?.()
  }
})
