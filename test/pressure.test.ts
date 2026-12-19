import { expect, spyOn, test } from 'bun:test'
import { defineChannel, prop } from '../src/channel.js'
import { createFloven } from '../src/http/index.js'
import type { AppConfig, DeliveryOptions } from '../src/model.js'

const occurredAt = '2026-12-18T00:00:00.000Z'
const now = () => new Date(occurredAt)

function app(
  name: string,
  delivery: DeliveryOptions,
  acknowledgement: 'queued' | 'written' = 'written',
): AppConfig {
  return {
    database: name,
    clickhouse: 'http://localhost:8123',
    channels: [{
      channel: defineChannel('search', {
        retention: '30d',
        events: { search_completed: { results: prop.boolean() } },
        delivery,
      }),
      route: { path: '/' + name, mode: 'public', acknowledgement },
    }],
  }
}

function post(name: string, ...ids: string[]) {
  return new Request('https://events.example/' + name, {
    method: 'POST',
    body: JSON.stringify(ids.map((id) => ({
      id,
      event: 'search_completed',
      occurredAt,
      properties: { results: false },
    }))),
  })
}

function transientFailure() {
  return Object.assign(new Error('Store unavailable'), { kind: 'transient' })
}

test('starts same-turn deliveries by descending priority, preserving order for ties', async () => {
  const writes: string[] = []
  const floven = createFloven({
    apps: {
      low: app('low', { batchSize: 1, priority: 1 }),
      high: app('high', { batchSize: 1, priority: 10 }),
      peer: app('peer', { batchSize: 1, priority: 10 }),
    },
  }, {
    now,
    store: ({ app }) => ({
      async insert() {
        writes.push(app)
      },
      ping: async () => true,
      query: async () => '',
    }),
  })

  try {
    const responses = await Promise.all(['low', 'peer', 'high'].map((app) =>
      floven.fetch(post(app, app)),
    ))
    expect(responses.map(({ status }) => status)).toEqual([200, 200, 200])
    expect(writes).toEqual(['peer', 'high', 'low'])
  } finally {
    await floven.close()
  }
})

test('halves the next batch after failure and regrows it within the configured limit', async () => {
  const writes: string[][] = []
  const floven = createFloven({
    apps: { shop: app('shop', { batchSize: 4, retries: 0, adaptive: true }) },
  }, {
    now,
    store: () => ({
      async insert(rows) {
        writes.push(rows.map((row) => row.event_id))
        if (writes.length === 1) {
          throw transientFailure()
        }
      },
      ping: async () => true,
      query: async () => '',
    }),
  })

  try {
    expect((await floven.fetch(post('shop', 'a', 'b', 'c', 'd'))).status).toBe(503)
    const recovered = await floven.fetch(post('shop', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n'))
    expect(recovered.status).toBe(200)
    expect(await recovered.json()).toEqual({ written: 10 })
    expect(writes).toEqual([
      ['a', 'b', 'c', 'd'],
      ['e', 'f'],
      ['g', 'h', 'i', 'j'],
      ['k', 'l', 'm', 'n'],
    ])
  } finally {
    await floven.close()
  }
})

test('bounds retries through a prolonged outage and closes the circuit after a successful probe', async () => {
  let time = 1_000
  let outage = true
  const clock = spyOn(performance, 'now').mockImplementation(() => time)
  const writes: string[][] = []
  const floven = createFloven({
    apps: {
      shop: app('shop', {
        batchSize: 1, baseDelayMs: 0, retries: 2, circuitThreshold: 2, circuitCooldownMs: 100,
      }),
    },
  }, {
    now,
    store: () => ({
      async insert(rows) {
        writes.push(rows.map((row) => row.event_id))
        if (outage) {
          throw transientFailure()
        }
      },
      ping: async () => !outage,
      query: async () => '',
    }),
  })

  try {
    const send = (id: string) => floven.fetch(post('shop', id))

    expect((await send('initial')).status).toBe(503)
    expect((await send('opening')).status).toBe(503)
    expect((await send('blocked')).status).toBe(503)
    expect(writes).toEqual([
      ['initial'], ['initial'], ['initial'], ['opening'], ['opening'], ['opening'],
    ])

    time += 100
    expect((await send('failed-probe')).status).toBe(503)
    expect((await send('still-blocked')).status).toBe(503)
    expect(writes.slice(6)).toEqual([['failed-probe'], ['failed-probe'], ['failed-probe']])

    outage = false
    time += 99
    expect((await send('too-early')).status).toBe(503)
    time += 1
    expect((await send('recovered')).status).toBe(200)
    expect((await send('next')).status).toBe(200)
    expect(writes.slice(9)).toEqual([['recovered'], ['next']])
  } finally {
    clock.mockRestore()
    await floven.close()
  }
})

test('keeps a healthy app writing while another app has an active insert and a full queue', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const writes: string[] = []
  const floven = createFloven({
    apps: {
      flooded: app('flooded', { capacity: 4, batchSize: 2, priority: 10 }, 'queued'),
      healthy: app('healthy', { capacity: 2, batchSize: 1 }),
    },
  }, {
    now,
    store: ({ app }) => ({
      async insert(rows) {
        if (app === 'flooded') {
          started.resolve()
          await release.promise
        }
        writes.push(...rows.map((row) => row.event_id))
      },
      ping: async () => true,
      query: async () => '',
    }),
  })

  try {
    expect((await floven.fetch(post('flooded', 'flood-1', 'flood-2'))).status).toBe(202)
    await started.promise
    expect((await floven.fetch(post('flooded', 'flood-3', 'flood-4'))).status).toBe(202)
    const overflow = Array.from({ length: 24 }, (_, index) =>
      floven.fetch(post('flooded', 'overflow-' + index)),
    )
    const [healthy, ...rejected] = await Promise.all([
      floven.fetch(post('healthy', 'healthy-1')),
      ...overflow,
    ])
    expect(healthy.status).toBe(200)
    expect(rejected.map(({ status }) => status)).toEqual(Array(24).fill(503))
    expect(writes).toEqual(['healthy-1'])
    const metrics = await floven.fetch(new Request('https://events.example/metrics'))
    expect(await metrics.text()).toContain('floven_queued_events{app="flooded",channel="search"} 4')
  } finally {
    release.resolve()
    await floven.close()
  }

  expect(writes).toEqual(['healthy-1', 'flood-1', 'flood-2', 'flood-3', 'flood-4'])
})
