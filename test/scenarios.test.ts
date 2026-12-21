import { expect, test } from 'bun:test'
import { defineChannel, prop, resolveConfig, type Config, type Row, type WireEvent } from '../src/index.js'
import { createFloven } from '../src/http/index.js'
import { createTracking, type TrackingQueueItem, type TrackingQueueStore } from '../src/tracking/index.js'
import { analytics, count, distinct, events, funnel, retention } from '../src/metrics/index.js'
import { ddl } from '../src/schema/index.js'
import { createStore } from '../src/store.js'

const subject = prop.token(/^install_[a-z]+$/, 40)
const outcome = prop.enum(['done', 'skipped'])
const activity = defineChannel('activity', {
  retention: { production: '30d', trial: '7d' },
  events: {
    opened: { subject },
    configured: { subject, outcome },
    explored: { subject },
  },
})

function app(clickhouse: string, database: string, path: string) {
  return {
    clickhouse,
    database,
    target: 'local',
    tables: { activity: { name: 'activity_shared', shared: true } },
    channels: [activity.public(path, { acknowledgement: 'written' })],
  } as const
}

test('an offline batch survives reopening and retries the same identities after an ambiguous acknowledgement', async () => {
  const now = new Date()
  const config = app('http://127.0.0.1:8123', 'fixture', '/activity')
  const rows: Row[] = []
  const service = createFloven(config, {
    now: () => now,
    store: () => ({
      insert: async (batch) => void rows.push(...batch),
      ping: async () => true,
      query: async () => '',
    }),
  })
  let loseAcknowledgement = true
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const response = await service.fetch(request)
      if (loseAcknowledgement && response.status === 200) {
        loseAcknowledgement = false

        return new Response(null, { status: 503 })
      }

      return response
    },
  })
  let pending: readonly TrackingQueueItem[] = []
  const store: TrackingQueueStore = {
    load: async () => structuredClone(pending),
    async save(items) {
      pending = structuredClone(items)
    },
  }
  let clock = now.getTime()
  let sequence = 0
  let online = false
  const tracking = (consent: boolean) => createTracking(activity, {
    endpoint: new URL('/activity', server.url).href,
    id: () => 'event_' + ++sequence,
    now: () => now,
  }, { consent, queue: { store, now: () => clock, online: () => online, retry: { random: () => 1 } } })
  const first = tracking(false)
  let restored: ReturnType<typeof tracking> | undefined

  try {
    const identity = { subject: 'install_alpha' }
    expect(await first.track('opened', identity)).toBeUndefined()
    await first.setConsent(true)
    expect(await first.track('opened', identity)).toBe('queued')
    expect(await first.track('configured', { ...identity, outcome: 'done' })).toBe('queued')
    await first.dispose()
    const saved = await store.load()
    expect(saved).toHaveLength(2)
    expect(rows).toEqual([])

    restored = tracking(true)
    online = true
    await restored.flush()
    expect(await store.load()).toEqual(saved)
    expect(rows.map(row => row.event_id)).toEqual(['event_1', 'event_2'])

    clock += 4999
    await restored.flush()
    expect(await store.load()).toEqual(saved)
    expect(rows).toHaveLength(2)

    clock++
    await restored.flush()
    expect(await store.load()).toEqual([])
    expect(rows).toEqual([...rows.slice(0, 2), ...rows.slice(0, 2)])
    expect(rows[0]?.properties.subject).toBe(identity.subject)

    online = false
    await restored.track('explored', identity)
    await restored.setConsent(false)
    expect(await store.load()).toEqual([])
  } finally {
    await first.dispose()
    await restored?.dispose()
    await server.stop(true)
    await service.close()
  }
})

const clickhouseUrl = process.env.FLOVEN_TEST_CLICKHOUSE_URL

test.skipIf(!clickhouseUrl)('public collection feeds app-scoped funnels and returning installations on ClickHouse', async () => {
  const url = new URL(clickhouseUrl!)
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
    throw new Error('FLOVEN_TEST_CLICKHOUSE_URL must point to loopback ClickHouse')
  }

  const database = 'floven_scenarios_' + crypto.randomUUID().replaceAll('-', '')
  const config: Config = {
    apps: {
      alpha: app(url.href, database, '/alpha'),
      beta: app(url.href, database, '/beta'),
    },
  }
  const [alpha, beta] = resolveConfig(config)
  const store = createStore(alpha!)
  const now = new Date()
  const time = (ago: number) => new Date(+now - ago).toISOString()
  const hour = 3_600_000
  const service = createFloven(config, { now: () => now })
  const send = (path: string, body: unknown) =>
    service.fetch(new Request('https://events.invalid' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))
  const opened = {
    id: 'open_a', event: 'opened', occurredAt: time(30 * hour),
    properties: { subject: 'install_alpha' },
  }
  const alphaBatch: WireEvent[] = [
    opened,
    { ...opened, id: 'configure_a', event: 'configured', occurredAt: time(29 * hour), properties: { ...opened.properties, outcome: 'done' } },
    { ...opened, id: 'explore_a', event: 'explored', occurredAt: time(28 * hour) },
    { ...opened, id: 'return_a', occurredAt: time(4 * hour) },
    { ...opened, id: 'open_b', occurredAt: time(30 * hour), properties: { subject: 'install_beta' } },
    { ...opened, id: 'configure_b', event: 'configured', occurredAt: time(29 * hour), properties: { subject: 'install_beta', outcome: 'skipped' } },
  ]
  const steps = events(activity)
  const activation = funnel([steps.opened, steps.configured.where({ outcome: 'done' }), steps.explored], {
    by: 'subject',
    within: '6h',
  })
  const returning = retention(steps.opened, steps.opened, { by: 'subject', after: '1d' })
  let created = false

  try {
    await store.query('CREATE DATABASE ' + database)
    created = true
    await store.query(ddl(alpha!))
    expect((await send('/alpha', { ...opened, app_id: 'beta' })).status).toBe(422)
    expect((await send('/alpha', { ...opened, properties: { ...opened.properties, text: 'private fixture' } })).status).toBe(422)
    expect(await (await send('/alpha', alphaBatch)).json()).toEqual({ written: 6 })
    expect(await (await send('/alpha', opened)).json()).toEqual({ written: 1 })
    const betaBatch = [opened, alphaBatch[2]!, { ...alphaBatch[1]!, occurredAt: time(27 * hour) }]
    expect(await (await send('/beta', betaBatch)).json()).toEqual({ written: 3 })

    const queryAlpha = analytics(alpha!, () => now)
    const queryBeta = analytics(beta!, () => now)
    expect((await queryAlpha.query(count(steps.opened)).last('2d').run(store))[0]?.value).toBe(3)
    expect((await queryBeta.query(count(steps.opened)).last('2d').run(store))[0]?.value).toBe(1)
    expect((await queryAlpha.query(activation).last('2d').run(store))[0]?.value).toEqual([2, 1, 1])
    const independentSteps = await Promise.all([
      distinct(steps.opened, 'subject'),
      distinct(steps.configured.where({ outcome: 'done' }), 'subject'),
      distinct(steps.explored, 'subject'),
    ].map(async metric => (await queryBeta.query(metric).last('2d').run(store))[0]?.value))
    expect(independentSteps).toEqual([1, 1, 1])
    expect((await queryBeta.query(activation).last('2d').run(store))[0]?.value).toEqual([1, 1, 0])
    expect((await queryAlpha.query(returning).last('2d').run(store))[0]?.value).toBe(0.5)
  } finally {
    try {
      await service.close()
    } finally {
      try {
        if (created) {
          await store.query('DROP DATABASE ' + database + ' SYNC')
        }
      } finally {
        await store.close?.()
      }
    }
  }
}, 20_000)
