import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateClients } from '../src/codegen/index.js'
import { createAsyncStorageTrackingStore } from '../src/tracking/async-storage.js'
import { createEventQueue } from '../src/tracking/event-queue.js'

const outDir = await mkdtemp(join(tmpdir(), 'floven-durable-'))
afterAll(() => rm(outDir, { force: true, recursive: true }))
await generateClients([{ name: 'search', retention: { production: 7 }, events: { completed: {} } }], {
  outDir, target: 'typescript',
})
const { EventClient, SearchEvents, httpDelivery } = await import(join(outDir, 'typescript/client.ts'))

function setup() {
  const entries = new Map<string, string>()
  const storage = {
    getItem: async (key: string) => entries.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      entries.set(key, value)
    },
    removeItem: async (key: string) => {
      entries.delete(key)
    },
  }
  const queue = (key = 'shop:search:user1') => createEventQueue(createAsyncStorageTrackingStore(key, storage))
  const event = (id: string) => SearchEvents.completed({ id, occurredAt: '2026-12-18T00:00:00.000Z' }, {})

  return { entries, storage, queue, event }
}

test('a failed AsyncStorage write retains acknowledged bytes and a corrupt snapshot fails visibly', async () => {
  const { entries, storage, queue, event } = setup()
  const create = () => new EventClient({ send: async () => 'accepted', queue: queue() })
  expect(await create().track(event('saved'))).toBe('queued')
  const set = storage.setItem
  storage.setItem = async () => {
    throw new Error('storage_write_failed')
  }
  await expect(create().track(event('failed'))).rejects.toThrow('storage_write_failed')
  storage.setItem = set
  expect(await queue().load()).toEqual([{ body: event('saved').body, channel: 'search', queuedAt: expect.any(Number) }])
  expect(await queue('shop:search:user2').load()).toEqual([])
  const key = [...entries.keys()][0]!
  entries.set(key, '{"corrupt":true}')
  await expect(create().flush()).rejects.toThrow('invalid_tracking_queue')
  expect(entries.get(key)).toBe('{"corrupt":true}')
})

test('failed purge is durable, cross-instance sends stop, and a grant clears old bytes before reopening', async () => {
  const { storage, queue, event } = setup()
  const sent: string[] = []
  const send = async (_channel: string, body: string) => {
    sent.push(body)

    return 'accepted'
  }
  const client = new EventClient({ queue: queue(), send })
  await client.track(event('old'))
  const remove = storage.removeItem
  storage.removeItem = async () => {
    throw new Error('storage_clear_failed')
  }
  await expect(client.setConsent(false)).rejects.toThrow('storage_clear_failed')
  const restarted = new EventClient({ queue: queue(), send })
  expect(await restarted.flush()).toBe(0)
  expect(await restarted.track(event('blocked'))).toBe('denied')
  expect(await queue().load()).toHaveLength(1)
  await expect(restarted.setConsent(true)).rejects.toThrow('storage_clear_failed')
  expect(await restarted.flush()).toBe(0)
  storage.removeItem = remove
  await restarted.setConsent(true)
  expect(await restarted.track(event('fresh'))).toBe('queued')
  expect(await restarted.flush()).toBe(1)
  expect(sent).toEqual([event('fresh').body])
})

test('retry jitter, cap, and HTTP-date floor persist across clients and reset after delivery', async () => {
  const { queue, event } = setup()
  let now = Date.parse('2026-12-18T00:00:00.000Z')
  const responses = [
    new Response(null, { status: 503, headers: { 'Retry-After': '1.2' } }),
    new Response(null, { status: 429, headers: { 'Retry-After': new Date(now + 2_000).toUTCString() } }),
    new Response(null, { status: 503 }),
    new Response(null, { status: 200 }),
    new Response(null, { status: 503 }),
    new Response(null, { status: 200 }),
  ]
  let attempts = 0
  const create = () => new EventClient({
    queue: queue(), now: () => now, retry: { baseMs: 100, maxMs: 200, random: () => 0.2 },
    send: async () => httpDelivery(responses[attempts++]!),
  })

  await create().track(event('first'))
  expect(await create().flush()).toBe(0)
  now += 59
  expect(await create().flush()).toBe(0)
  expect(attempts).toBe(1)
  now += 1
  expect(await create().flush()).toBe(0)
  now += 1939
  expect(await create().flush()).toBe(0)
  expect(attempts).toBe(2)
  now += 1
  expect(await create().flush()).toBe(0)
  now += 119
  expect(await create().flush()).toBe(0)
  expect(attempts).toBe(3)
  now += 1
  expect(await create().flush()).toBe(1)
  await create().track(event('second'))
  expect(await create().flush()).toBe(0)
  now += 60
  expect(await create().flush()).toBe(1)
  expect(await queue().load()).toEqual([])
})

test('the generated durable queue keeps the default 100-event limit and 24-hour lifetime', async () => {
  const { queue, event } = setup()
  let now = 1_000
  const expired: number[] = []
  const client = new EventClient({
    queue: queue(), send: async () => 'accepted', now: () => now,
    onExpired: (count: number) => expired.push(count),
  })

  for (let index = 0; index < 100; index++) {
    expect(await client.track(event('event-' + index))).toBe('queued')
  }

  now += 86_399_999
  expect(await client.track(event('overflow'))).toBe('full')
  now += 1
  expect(await client.track(event('fresh'))).toBe('queued')
  expect(expired).toEqual([100])
  expect((await queue().load()).map(item => item.body)).toEqual([event('fresh').body])
})
