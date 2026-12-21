import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFloven } from '../src/http/index.js'
import { defineChannel, prop, type Row } from '../src/index.js'
import { sqliteJournal } from '../src/wal.js'

const day = 86400000
const start = Date.parse('2026-12-18T12:00:00.000Z')
const channel = defineChannel('page', {
  retention: '3d',
  storage: { columns: { origin: 'Nullable(String)' } },
  events: { opened: {
    tag: prop.mask(prop.string()),
    user: prop.hash(prop.string()),
    ref: prop.maxAgeAtIngest(prop.string(), '1d'),
    origin: prop.maxAgeAtIngest(prop.string(), '1d'),
  } },
  delivery: { retries: 0, flushIntervalMs: 60000, batchSize: 2 },
})
const config = {
  database: 'shop', clickhouse: 'http://localhost:8123',
  channels: [channel.public('/events', { acknowledgement: 'durable' })],
  hashKey: 'server-only-secret'.repeat(3),
}
const event = (id: string, time = start) => ({
  id, event: 'opened', occurredAt: new Date(time).toISOString(),
  properties: { tag: 'secret-tag', user: 'secret-user', ref: 'source', origin: 'url' },
})
let directory: string
let time: number
const apps: ReturnType<typeof createFloven>[] = []
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'floven-wal-test-'))
  time = start
})
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()))
  rmSync(directory, { recursive: true, force: true })
})

function open(insert: (rows: Row[]) => Promise<void>, options: {
  ttlMs?: number; maxBytes?: number; table?: string; dlq?: () => void
} = {}) {
  const app = createFloven({
    ...config, tables: { page: options.table ?? 'page' },
  }, {
    journal: sqliteJournal({ directory, ttlMs: options.ttlMs ?? day * 5, maxBytes: options.maxBytes ?? 1048576 }),
    now: () => new Date(time),
    store: () => ({ insert, ping: async () => false, query: async () => '' }),
    dlq: options.dlq,
  })
  apps.push(app)

  return {
    ...app,
    post: (items: unknown) => app.fetch(new Request('http://test/events', {
      method: 'POST', body: JSON.stringify(items),
    })),
    metrics: async () => (await app.fetch(new Request('http://test/metrics'))).text(),
  }
}

const offline = async () => {
  throw Object.assign(new Error(), { kind: 'permanent' })
}

test('durable requires explicit storage, exclusive ownership and a fully valid batch', async () => {
  expect(() => createFloven(config)).toThrow('durable_requires_journal')
  expect(() => sqliteJournal({ directory: '.', ttlMs: 1, maxBytes: 8192 })).toThrow()
  const app = open(offline)
  expect(() => open(offline)).toThrow()
  expect((await app.post([event('a'), {}, event('c')])).status).toBe(422)
  expect(await app.metrics()).toContain('floven_journal_batches{app="default",channel="page"} 0')
  const res = await app.post([event('a'), event('b')])
  expect(res.status).toBe(202)
  expect(await res.json()).toEqual({ durable: true, accepted: 2 })
  await app.flush()
  time += 2000
  expect((await app.post(event('c'))).status).toBe(202)
  expect((await app.fetch(new Request('http://test/ready'))).status).toBe(200)
  const metrics = await app.metrics()

  for (const key of ['retries_total', 'permanent_errors_total']) {
    expect(metrics).toContain(`floven_journal_${key}{app="default",channel="page"} 1`)
  }

  expect(metrics).toContain('floven_journal_oldest_seconds{app="default",channel="page"} 2')
  await app.close()
  expect((await app.post(event('d'))).status).toBe(503)
  expect(() => open(offline, { table: 'other' })).toThrow('journal_target_or_contract_mismatch')
  const written: Row[] = []
  const restored = open(async rows => {
    written.push(...rows)
  })
  await restored.flush()
  expect(written.map(row => row.event_id)).toEqual(['a', 'b', 'c'])
  expect(await restored.metrics()).toContain('floven_journal_batches{app="default",channel="page"} 0')
})

test('recovery preserves identity, never rehashes, and expires promoted and map fields', async () => {
  const first: Row[] = []
  const app = open(async rows => {
    first.push(...rows)
    throw new Error('lost response')
  })
  await app.post([event('keep'), event('expire', start - 2 * day)])
  await app.flush()
  await app.close()
  const file = readFileSync(join(directory, 'default.page.sqlite'))

  for (const value of ['secret-tag', 'secret-user', config.hashKey]) {
    expect(file.includes(value)).toBeFalse()
  }

  time += day
  const delivered: Row[] = []
  const second = open(async rows => {
    delivered.push(...rows)
  })
  await second.flush()
  expect(delivered).toEqual([{ ...first[0]!, origin: null, properties: { user: first[0]!.properties.user!, tag: '[masked]' } }])
  expect(await second.metrics()).toContain('floven_journal_expired_total{app="default",channel="page"} 1')
  await second.close()
  await open(async rows => {
    delivered.push(...rows)
  }).flush()
  expect(delivered).toHaveLength(1)
})

test('disk quota refuses an entire oversized request without a memory fallback', async () => {
  const app = open(offline, { maxBytes: 8192 })
  expect((await app.post(event('keep'))).status).toBe(202)
  expect((await app.post(Array.from({ length: 70 }, (_, i) => event('drop-' + i)))).status).toBe(503)
  expect(await app.metrics()).toContain('floven_journal_full_total{app="default",channel="page"} 1')
  await app.close()
  const delivered: Row[] = []
  await open(async rows => {
    delivered.push(...rows)
  }).flush()
  expect(delivered.map(row => row.event_id)).toEqual(['keep'])
})

test('a damaged confirmed row blocks every reopen', async () => {
  const app = open(offline)
  await app.post(event('keep'))
  await app.close()
  const file = join(directory, 'default.page.sqlite')
  const bytes = readFileSync(file)
  const pos = bytes.indexOf('keep')
  expect(pos).toBeGreaterThan(0)
  bytes[pos] = 65
  writeFileSync(file, bytes)
  expect(() => open(offline)).toThrow('journal_checksum_error')
  expect(() => open(offline)).toThrow('journal_checksum_error')
})

test('a split drops only a confirmed bad row and reports its reason', async () => {
  const delivered: Row[] = []
  const dead: unknown[] = []
  const app = open(async rows => {
    if (rows.some(row => row.event_id === 'bad')) {
      throw Object.assign(new Error(), { kind: 'row' })
    }
    delivered.push(...rows)
  }, { dlq: (...args: unknown[]) => {
    dead.push(...args)
  } })
  await app.post(event('ok'))
  await app.post(event('bad'))
  await app.flush()
  expect(dead).toEqual([{ app: 'default', channel: 'page', reason: 'row' }])
  expect(await app.metrics()).toContain('floven_journal_rejected_total{app="default",channel="page"} 1')
  await app.close()
  await open(async rows => {
    delivered.push(...rows)
  }).flush()
  expect(delivered.map(row => row.event_id)).toEqual(['ok'])
})

test('the original journal TTL survives restart and guards split attempts', async () => {
  let attempts = 0
  const app = open(async () => {
    attempts++
    time += 1000
    throw Object.assign(new Error(), { kind: 'row' })
  }, { ttlMs: 1000 })
  await app.post([event('a'), event('b')])
  await app.post(event('c'))
  await app.flush()
  expect(attempts).toBe(1)
  expect(await app.metrics()).toContain('floven_journal_expired_total{app="default",channel="page"} 1')
  await app.close()
  const reopened = open(async () => {
    attempts++
  })
  await reopened.flush()
  expect(attempts).toBe(1)
  expect(await reopened.metrics()).toContain('floven_journal_expired_total{app="default",channel="page"} 2')
})

test('a durable route leaves queued and written routes independent of its journal', async () => {
  const app = createFloven({
    apps: {
      mobile: config,
      browser: { ...config, database: 'browser', channels: [channel.public('/public')] },
      relay: { ...config, database: 'relay', channels: [channel.bearer('/relay', { token: 'test' })] },
    },
  }, {
    journal: sqliteJournal({ directory, ttlMs: day, maxBytes: 1048576 }),
    now: () => new Date(start),
    store: () => ({ insert: async () => {}, ping: async () => true, query: async () => '' }),
  })
  apps.push(app)
  const post = (path: string) => app.fetch(new Request('http://test/' + path, {
    method: 'POST', body: JSON.stringify([event('one'), event('two')]),
    headers: { authorization: 'Bearer test' },
  }))
  expect(await (await post('events')).json()).toEqual({ durable: true, accepted: 2 })
  expect(await (await post('public')).json()).toEqual({ accepted: 2 })
  expect(await (await post('relay')).json()).toEqual({ written: 2 })
  const metrics = await (await app.fetch(new Request('http://test/metrics'))).text()
  expect(metrics.match(/floven_journal_batches.*/g)).toEqual(['floven_journal_batches{app="mobile",channel="page"} 1'])
})

test('flush covers an arrival during a previous pass and keeps concurrent drains serialized', async () => {
  let resume!: () => void
  const pause = new Promise<void>(resolve => {
    resume = resolve
  })
  const ids: string[] = []
  const app = open(async rows => {
    ids.push(...rows.map(row => row.event_id))
    await pause
  })
  await app.post(event('one'))
  const first = app.flush()
  await app.post(event('two'))
  const second = app.flush()
  expect(ids).toEqual(['one'])
  resume()
  await Promise.all([first, second])
  expect(ids).toEqual(['one', 'two'])
})
