import { expect, test } from 'bun:test'
import { defineChannel } from '../src/channel.js'
import { createTracking } from '../src/tracking/index.js'
import type { TrackingQueueItem, TrackingQueueStore } from '../src/tracking/index.js'

const channel = defineChannel('test', { retention: '30d', events: { pressed: {} } })

test('a failing store write does not discard concurrent queued events', async () => {
  const failure = new Error('storage temporarily unavailable')
  let items: readonly TrackingQueueItem[] = []
  let failed = false
  const store: TrackingQueueStore = {
    load: async () => items,
    async save(value) {
      if (!failed) {
        failed = true
        throw failure
      }
      items = value
    },
  }
  const create = (id: string) => createTracking(channel, { id: () => id }, {
    queue: { store, online: () => false, sendBatch: async () => 'accepted' },
  })
  const first = create('first')
  const second = create('second')

  try {
    expect(await Promise.allSettled([first.track('pressed', {}), second.track('pressed', {})])).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: 'queued' },
    ])
    expect(items.map(item => JSON.parse(item.body).id)).toEqual(['second'])
  } finally {
    await Promise.all([first.dispose(), second.dispose()])
  }
})

test('an enqueue during a retryable send does not bypass its retry delay', async () => {
  let items: readonly TrackingQueueItem[] = []
  const timers = new Map<() => void, number>()
  const store: TrackingQueueStore = {
    load: async () => items,
    async save(value) {
      items = value
    },
  }
  const { promise: started, resolve: markStarted } = Promise.withResolvers<void>()
  const { promise: sent, resolve: finishSend } = Promise.withResolvers<'retry'>()
  const tracking = createTracking(channel, {}, {
    queue: {
      store,
      batchSize: 1,
      retryMs: 321,
      async sendBatch() {
        markStarted()

        return sent
      },
    },
    schedule(callback, delay) {
      timers.set(callback, delay)

      return () => {
        timers.delete(callback)
      }
    },
  })
  await tracking.track('pressed', {})
  const flush = tracking.flush()
  await started
  await tracking.track('pressed', {})
  expect([...timers.values()]).toEqual([0])
  finishSend('retry')
  await flush
  expect([...timers.values()]).toEqual([321])
  await tracking.track('pressed', {})
  expect([...timers.values()]).toEqual([321])
  expect(items).toHaveLength(3)
  await tracking.dispose()
  expect(timers.size).toBe(0)
})

test('the built-in transport honors shared Retry-After and exponential backoff after network recovery', async () => {
  const store: TrackingQueueStore = {
    load: async () => items,
    async save(value) {
      items = value
    },
  }
  let items: readonly TrackingQueueItem[] = []
  let now = 1
  const window = new EventTarget() as Window
  const bodies: string[] = []
  const replies = [
    new Response(null, { status: 429, headers: { 'retry-after': '10' } }),
    new Response(null, { status: 503 }),
    new Response(null, { status: 200 }),
  ]
  const originalFetch = globalThis.fetch
  globalThis.fetch = Object.assign(async (_: unknown, request?: RequestInit) => {
    bodies.push(String(request?.body))

    return replies.shift()!
  }, { preconnect: originalFetch.preconnect })
  const create = () => createTracking(channel, { endpoint: 'https://example.test/events', id: () => 'event' }, {
    window,
    queue: { store, now: () => now, retry: { random: () => 1 } },
    schedule: () => () => {},
  })
  const first = create()
  const second = create()

  try {
    await first.track('pressed', {})
    const [item] = items
    await Promise.all([first.flush(), second.flush()])
    expect(bodies).toHaveLength(1)
    now = 10_000
    window.dispatchEvent(new Event('online'))
    await second.flush()
    expect(bodies).toHaveLength(1)
    now = 10_001
    await second.flush()
    expect(bodies).toHaveLength(2)
    now = 20_000
    await first.flush()
    expect(bodies).toHaveLength(2)
    now = 20_001
    await first.flush()
    expect(bodies).toEqual(Array(3).fill('[' + item!.body + ']'))
    expect(items).toEqual([])
  } finally {
    await first.dispose()
    await second.dispose()
    globalThis.fetch = originalFetch
  }
})

test('a malformed persisted body cannot cause a batch rejection that drops valid neighbours', async () => {
  const queuedAt = Date.now()
  const original = [{ body: '{"id":"one"}', queuedAt }, { body: '{"private":', queuedAt }]
  let items: readonly TrackingQueueItem[] = original
  const store: TrackingQueueStore = {
    load: async () => items,
    async save(value) {
      items = value
    },
  }
  const tracking = createTracking(channel, { endpoint: 'https://example.invalid' }, { queue: { store } })
  const originalFetch = globalThis.fetch
  let sent = false
  globalThis.fetch = Object.assign(async () => {
    sent = true

    return Response.json({ code: 'invalid_json' }, { status: 422 })
  }, { preconnect: originalFetch.preconnect })

  try {
    expect(await tracking.flush()).toMatchObject([{ status: 'rejected', reason: new Error('invalid_tracking_queue') }])
    expect(items).toBe(original)
    expect(sent).toBe(false)
  } finally {
    await tracking.dispose()
    globalThis.fetch = originalFetch
  }
})
