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
