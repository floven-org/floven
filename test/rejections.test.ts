import { expect, test } from 'bun:test'
import { defineChannel, prop } from '../src/channel.js'
import { createFloven, type Rejection } from '../src/http/index.js'
import type { Row } from '../src/model.js'
import { createTracking } from '../src/tracking/index.js'
import delivery from '../clients/smoke/delivery.json'

const now = () => new Date('2026-12-20T02:00:00Z')
const channel = defineChannel('search', {
  events: { search_completed: { hasResults: prop.boolean(), count: prop.int({ min: 0, max: 10 }) } },
  delivery: { batchSize: 1 }, retention: '1d',
})
const config = { clickhouse: 'http://localhost', database: 'shop',
  channels: [channel.public('/events', { acknowledgement: 'written' })] }
const scope = { app: 'default', channel: 'search', codes: ['invalid_event'] as const }
const secret = 'dont-echo-this'
const event = delivery.offline[0]!
const invalid = { ...event, properties: { ...event.properties, [secret]: { hide: [secret] } } }
const post = (body: unknown) => new Request('http://localhost/events', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'X-Private': secret },
})
const metrics = new Request('http://localhost/metrics')
const store = { ping: async () => true, query: async () => '', insert: async () => {} }

test('counts each HTTP 422 once and exposes only allowlisted context across four stages', async () => {
  const rows: Row[] = []
  const notices: Rejection[] = []
  const diagnostics: unknown[] = []
  const app = createFloven(config, {
    now, onRejected(entry) {
      notices.push(entry)
    }, dlq(entry) {
      diagnostics.push(entry)
    },
    logger: { warn(...args) {
      diagnostics.push(args)
    }, info() {}, error() {} },
    store: () => ({ ...store, async insert(batch) {
      if (batch.some(row => row.event_id === 'bad')) {
        throw Object.assign(new Error(secret), { kind: 'row' })
      }
      rows.push(...batch)
    } }),
  })
  const expect422 = async (body: unknown, expected: unknown) => {
    const response = await app.fetch(post(body))
    expect(response.status).toBe(422)
    expect(await response.json()).toEqual(expected)
  }

  try {
    await expect422('{', { code: 'invalid_json' })
    await expect422([], { code: 'invalid_event_count' })
    await expect422([event, invalid, event], { code: 'invalid_event', index: 1 })
    expect(rows).toHaveLength(0)
    expect(notices[2]).toEqual({ app: 'default', channel: 'search', count: 3, code: 'invalid_event',
      stage: 'contract', index: 1, version: 1, event: event.event, reason: 'unknown_field', unknownFields: 1 })
    await expect422([event, { ...event, id: 'bad' }, delivery.offline[2]], { code: 'invalid_row', index: 1 })
    expect(rows.map(r => r.event_id)).toEqual(['offline-a', 'offline-c'])
    expect(notices.map(r => r.stage)).toEqual(['decode','batch','contract','storage'])
    expect(diagnostics).toContainEqual({ app: 'default', channel: 'search', reason: 'row' })
    const text = await (await app.fetch(metrics)).text()
    expect(text.match(/^floven_http_422_total.* 1$/gm)).toHaveLength(4)
    expect(text).toContain('floven_rejected_events_total{app="default",channel="search"} 4')
    expect(JSON.stringify({ notices, diagnostics, text })).not.toContain(secret)
    expect(app.rejectionSamples('default', 'search')).toEqual([])
  } finally {
    await app.close()
  }
})

test('a hanging observer has a hard queue bound and sampling has a separate sliding cap and TTL', async () => {
  let time = now().getTime()
  const app = createFloven(config, {
    store: () => store, now: () => new Date(time), maxPendingRejections: 1,
    onRejected: () => new Promise(() => {}),
    samples: [0,100].map(percent => ({ ...scope, percent, perMinute: 1, ttlMs: 2000 })),
  })

  try {
    const wrong = { ...event, id: secret, properties: { ...event.properties, count: secret } }

    for (const body of [wrong, invalid, { ...event, event: secret }]) {
      expect((await app.fetch(post(body))).status).toBe(422)
    }

    expect((await app.fetch(post(event))).status).toBe(200)
    const samples = app.rejectionSamples('default', 'search')
    expect(samples).toHaveLength(1)
    expect(samples[0]).toMatchObject({ expected: 'number', actual: 'string', field: 'count', reason: 'wrong_type' })
    expect(JSON.stringify(samples)).not.toContain(secret)
    time += 2000
    expect(app.rejectionSamples('default', 'search')).toEqual([])
    await app.fetch(post(wrong))
    expect(app.rejectionSamples('default', 'search')).toEqual([])
    const text = await (await app.fetch(metrics)).text()
    expect(text).toContain('floven_rejection_notifications_dropped_total{app="default",channel="search"} 3')
    expect(text).toContain('code="invalid_event"} 4')
    time += 58000
    await app.fetch(post(wrong))
    expect(app.rejectionSamples('default', 'search')).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('custom validator and observer failures cannot inject diagnostic strings', async () => {
  const notices: Rejection[] = []
  const custom = defineChannel('search', { retention: '1d', events: { ok: {} }, contract: { parse() {
    throw new Error(secret)
  } } })
  const app = createFloven({ ...config, channels: [custom.public('/events')] }, {
    now, store: () => store, onRejected(entry) {
      notices.push(entry); throw new Error(secret)
    },
    samples: [{ ...scope, percent: 100, perMinute: 1, ttlMs: 2000 }],
  })

  try {
    expect((await app.fetch(post({ ...invalid, event: secret }))).status).toBe(422)
    expect(notices[0]?.reason).toBe('validator')
    expect(JSON.stringify([notices, app.rejectionSamples('default','search'), await (await app.fetch(metrics)).text()])).not.toContain(secret)
  } finally {
    await app.close()
  }
})

test('web batch isolation delivers both valid neighbours after a pre-queue 422', async () => {
  const rows: Row[] = []
  const app = createFloven(config, { now, store: () => ({ ...store, async insert(batch) {
    rows.push(...batch)
  } }) })
  const original = globalThis.fetch
  const responses: number[] = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const response = await app.fetch(new Request(url, init))
    responses.push(response.status)

    return response
  }) as typeof fetch
  let items = [event, invalid, delivery.offline[2]].map(e => ({ body: JSON.stringify(e), queuedAt: Date.now() }))
  const tracking = createTracking(channel, { endpoint: 'http://localhost/events' }, {
    queue: { store: { load: async () => items, save: async entries => {
      items = [...entries]
    } } },
  })

  try {
    await tracking.flush()
    expect(responses[0]).toBe(422)
    expect(rows.map(r => r.event_id)).toEqual(['offline-a', 'offline-c'])
    expect(items).toEqual([])
  } finally {
    globalThis.fetch = original
    await tracking.dispose()
    await app.close()
  }
})

test('UTC seconds and milliseconds survive retry while time diagnostics stay local', async () => {
  const rows: Row[] = []
  const notices: Rejection[] = []
  const app = createFloven(config, {
    now, onRejected(entry) {
      notices.push(entry)
    },
    store: () => ({ ...store, async insert(batch) {
      rows.push(...batch)
    } }),
  })
  const at = (fraction: string) => '2026-12-20T01:00:00' + fraction + 'Z'
  const batch = ['', '.8', '.83', '.834'].map((fraction, i) => ({
    ...event, id: secret + i, occurredAt: at(fraction),
  }))

  try {
    for (const occurredAt of [at('.834123'), at('.834123456'), 'bad-time', '2026-12-19T02:00:00Z']) {
      const response = await app.fetch(post([batch[0], { ...event, id: secret, occurredAt }]))
      expect(response.status).toBe(422)
      expect(await response.json()).toEqual({ code: 'invalid_event', index: 1 })
    }

    expect(rows).toHaveLength(0)
    expect(notices.map(n => n.reason)).toEqual(['invalid_time', 'invalid_time', 'invalid_time', 'expired'])
    const diagnostics = JSON.stringify([notices, await (await app.fetch(metrics)).text()])

    for (const value of [secret, '834123', 'bad-time', '2026-12-19']) {
      expect(diagnostics).not.toContain(value)
    }

    for (let i = 0; i < 2; i++) {
      expect((await app.fetch(post(batch))).status).toBe(200)
    }

    const times = ['.000', '.800', '.830', '.834'].map(at)
    expect(rows.map(row => row.occurred_at)).toEqual([...times, ...times])
  } finally {
    await app.close()
  }
})
