import { expect, test } from 'bun:test'
import { defineChannel, prepareRow, prop } from '../src/channel.js'
import { explain } from '../src/check.js'
import { resolveConfig } from '../src/config.js'
import { analytics, events, funnel, sequence, validateMetric } from '../src/metrics/index.js'
import { ddl } from '../src/schema/index.js'
import { createStore } from '../src/store.js'

const url = process.env.FLOVEN_TEST_CLICKHOUSE_URL
const fields = {
  session: prop.enum(['v4', 'v7', 'later']),
  position: prop.int({ min: 0, max: 100 }),
}
const channel = defineChannel('actions', {
  retention: '7d',
  events: { start: fields, middle: fields, finish: fields, legacy: { session: fields.session } },
})
const e = events(channel)
const steps = [e.start, e.middle, e.finish]
const options = { by: 'session', within: '1h' } as const
const ordered = { ...options, orderBy: 'position' } as const
const metric = funnel(steps, ordered)
const database = 'floven_order_' + crypto.randomUUID().replaceAll('-', '')
const binding = resolveConfig({
  database, clickhouse: url || 'http://localhost', channels: [channel], metrics: { metric },
})[0]!

test('orderBy must be an integer dependency on every step', () => {
  expect(validateMetric(binding, metric)).toEqual([])

  for (const source of explain([binding], 'metric').sources) {
    expect(source.fields.map(f => f.key)).toEqual(['position', 'session'])
  }

  // @ts-expect-error session is a string
  const text = funnel(steps, { ...options, orderBy: 'session' })
  expect(validateMetric(binding, text)[0]?.code).toBe('metric_non_numeric')
  // @ts-expect-error legacy has no position
  const missing = sequence([e.start, e.legacy], ordered)
  expect(validateMetric(binding, missing)[0]?.code).toBe('metric_missing_field')
  expect(analytics(binding).query(metric).last('1d').toSQL()).toContain("toInt64OrNull(properties['position'])")
})

test.skipIf(!url)('numeric action order survives reversed delivery and replay for v4 and v7', async () => {
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(new URL(url!).hostname)) {
    throw new Error('loopback only')
  }
  const store = createStore(binding)
  const now = new Date()
  const api = analytics(binding, () => now)
  const value = async (m: typeof metric | ReturnType<typeof sequence>) =>
    (await api.query(m).last('1d').run(store))[0]?.value

  try {
    await store.query('CREATE DATABASE ' + database)
    await store.query(ddl(binding))

    for (const session of ['v4', 'v7', 'later']) {
      const rows = await Promise.all(steps.map((step, i) => prepareRow(binding, {
        id: `018fabcd-1234-${session === 'v7' ? 7 : 4}000-8000-0000000000${session === 'later' ? 1 : 0}${3 - i}`,
        event: step.event,
        occurredAt: new Date(+now - 10000 + (session === 'later' ? i : 0)).toISOString(),
        properties: { session, position: (session === 'later' ? [20, 10, 2] : [2, 10, 20])[i] },
      }, now)))
      rows.reverse()
      await store.insert(rows)
      await store.insert(rows)
    }

    expect(await value(funnel(steps, options))).toEqual([3, 1, 1])
    expect(await value(metric)).toEqual([3, 3, 3])
    expect(await value(sequence(steps, ordered))).toBe(3)
    expect(Number(await store.query('SELECT count() FROM ' + database + '.actions FINAL'))).toBe(9)
  } finally {
    await store.query('DROP DATABASE IF EXISTS ' + database + ' SYNC')
    await store.close?.()
  }
}, 30000)
