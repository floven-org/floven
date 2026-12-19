import { expect, test } from 'bun:test'
import { defineChannel, prop } from '../src/channel.js'
import { createFloven } from '../src/http/index.js'
import type { Config, Row } from '../src/model.js'

const now = () => new Date('2026-12-18T00:00:00.000Z')
const channel = defineChannel('search', {
  retention: '30d',
  events: { search_completed: { results: prop.boolean() } },
  delivery: { capacity: 1, batchSize: 1 },
})

const app = (database: string) => ({ database, clickhouse: 'http://localhost:8123', channels: [] })
const config: Config = {
  apps: {
    shop: {
      ...app('shop'),
      channels: [
        {
          channel,
          route: {
            path: '/shop',
            mode: 'public',
            origins: ['https://shop.example'],
            bodyLimit: 300,
          },
        },
      ],
    },
    reader: {
      ...app('reader'),
      channels: [{ channel, route: { path: '/reader', mode: 'bearer', token: 'reader-token' } }],
    },
  },
}

const event = {
  id: 'test-1',
  event: 'search_completed',
  occurredAt: '2026-12-18T00:00:00.000Z',
  properties: { results: false },
}

function post(path: string, value: unknown, headers?: HeadersInit) {
  return new Request('https://events.example' + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(value),
  })
}

test('checks CORS and the full request before queueing any events', async () => {
  const writes: Row[] = []
  const floven = createFloven(config, {
    now,
    store: () => ({
      insert: async (rows) => {
        writes.push(...rows)
      },
      ping: async () => true,
      query: async () => '',
    }),
  })
  const origin = 'https://shop.example'
  const preflight = await floven.fetch(
    new Request('https://events.example/shop', {
      method: 'OPTIONS',
      headers: { origin, 'Access-Control-Request-Method': 'POST' },
    }),
  )
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get('access-control-allow-origin')).toBe(origin)
  expect(
    (await floven.fetch(post('/shop', event, { origin: 'https://elsewhere.example' }))).status,
  ).toBe(403)
  const invalid = await floven.fetch(
    post('/shop', [event, { ...event, properties: { results: false, query: 'sample-secret' } }], {
      origin,
    }),
  )
  expect(invalid.status).toBe(422)
  expect(await invalid.json()).toEqual({ code: 'invalid_event', index: 1 })
  expect(
    (
      await floven.fetch(
        post('/shop', { ...event, properties: { results: 'x'.repeat(300) } }, { origin }),
      )
    ).status,
  ).toBe(413)
  expect(writes).toHaveLength(0)
  await floven.close()
})

test('public saturation is isolated from bearer acknowledgement and readiness', async () => {
  const writes: string[] = []
  let confirm!: () => void
  let confirmShop!: () => void
  let begin!: () => void
  const waiting = new Promise<void>((resolve) => {
    begin = resolve
  })
  const floven = createFloven(config, {
    now,
    store: (binding) => ({
      async insert() {
        if (binding.app === 'reader') {
          await new Promise<void>((resolve) => {
            confirm = resolve
            begin()
          })
        } else {
          await new Promise<void>((resolve) => {
            confirmShop = resolve
          })
        }
        writes.push(binding.app)
      },
      ping: async () => binding.app !== 'shop',
      query: async () => '',
    }),
  })
  expect((await floven.fetch(post('/shop', event))).status).toBe(202)
  expect((await floven.fetch(post('/shop', event))).status).toBe(503)
  expect(
    (await floven.fetch(post('/reader', event, { authorization: 'Bearer wrong' }))).status,
  ).toBe(401)
  const relay = floven.fetch(post('/reader', event, { authorization: 'Bearer reader-token' }))
  await waiting
  expect(writes).toHaveLength(0)
  confirm()
  expect((await relay).status).toBe(200)
  expect((await floven.fetch(new Request('https://events.example/readyz'))).status).toBe(503)
  confirmShop()
  await floven.close()
  expect(writes).toEqual(['reader', 'shop'])
  expect((await floven.fetch(post('/shop', event))).status).toBe(503)
})

test('ignores untrusted forwarded addresses and reuses the configured handler', async () => {
  const cfg = { ...app('shop'), channels: [channel.public('/shop', { rateLimit: 1 })] }
  const rows: Row[] = []
  const floven = createFloven(cfg, {
    now,
    store: () => ({
      insert: async (batch) => {
        rows.push(...batch)
      },
      ping: async () => true,
      query: async () => '',
    }),
  })
  const client = { clientAddress: '192.0.2.10' }
  const handle = floven.route('default', 'search')
  const request = post('/custom-mount', event, { 'X-Forwarded-For': '192.0.2.1' })
  expect((await handle(request, client)).status).toBe(202)
  await floven.flush()
  const limited = await floven.fetch(
    post('/shop', event, { 'X-Forwarded-For': '192.0.2.2' }),
    client,
  )
  expect(limited.status).toBe(429)
  expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0)
  expect((await floven.fetch(post('/shop', event), { clientAddress: '192.0.2.11' })).status).toBe(
    202,
  )
  await floven.close()
  expect(rows.map((row) => row.properties.results)).toEqual(['false', 'false'])
  const metrics = await floven.fetch(new Request('https://events.example/metrics'))
  const text = await metrics.text()
  expect(text).toContain('floven_written_events_total{app="default",channel="search"} 2')
  expect(text).not.toContain(event.id)
})
