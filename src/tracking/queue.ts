import type { WireEvent } from '../model.js'
import type { TrackerOptions } from '../channel.js'

export interface TrackingQueueItem {
  readonly body: string
  readonly queuedAt: number
}

export interface TrackingQueueStore {
  load(): Promise<readonly TrackingQueueItem[]>
  save(items: readonly TrackingQueueItem[]): Promise<void>
  /** Coordinate access when multiple clients share a store. */
  lock?<Result>(purpose: 'update' | 'send', operation: () => Promise<Result>): Promise<Result>
}

export type BatchDecision = 'accepted' | 'retry' | 'rejected'

export interface TrackingQueueOptions {
  store: TrackingQueueStore
  sendBatch?: (events: readonly WireEvent[], signal: AbortSignal) => Promise<BatchDecision | readonly BatchDecision[]>
  batchSize?: number
  maxItems?: number
  maxAgeMs?: number
  flushIntervalMs?: number
  retryMs?: number
  now?: () => number
  online?: () => boolean
}

const browserLocks = new Map<string, Promise<unknown>>()
const storeLocks = new WeakMap<TrackingQueueStore, Map<string, Promise<unknown>>>()

function serialize<Result>(locks: Map<string, Promise<unknown>>, name: string, operation: () => Promise<Result>) {
  const result = (locks.get(name) ?? Promise.resolve()).then(operation)
  const tail = result.then(() => undefined, () => undefined)
  const cleanup = () => {
    if (locks.get(name) === tail) {
      locks.delete(name)
    }
  }
  locks.set(name, tail)
  void tail.then(cleanup)

  return result
}

/** Use a separate key for each endpoint, channel, and consent boundary. */
export function createLocalStorageTrackingStore(
  key: string,
  options: { storage?: Storage; locks?: Pick<LockManager, 'request'> } = {},
): TrackingQueueStore {
  const storage = options.storage ?? globalThis.localStorage
  const locks = options.locks ?? globalThis.navigator?.locks
  if (!key || !storage) {
    throw new Error('tracking_storage_unavailable')
  }

  return {
    async load() {
      const items: unknown = JSON.parse(storage.getItem(key) ?? '[]')
      if (!Array.isArray(items) || !items.every(item => item && typeof item.body === 'string'
        && Number.isFinite(item.queuedAt))) {
        throw new Error('invalid_tracking_queue')
      }

      return items as TrackingQueueItem[]
    },
    async save(items) {
      if (items.length) {
        storage.setItem(key, JSON.stringify(items))
      } else {
        storage.removeItem(key)
      }
    },
    async lock(purpose, operation) {
      const name = 'floven:tracking:' + purpose + ':' + key

      return locks ? locks.request(name, operation) : serialize(browserLocks, name, operation)
    },
  }
}

async function postBatch(
  endpoint: string, keepalive: boolean | undefined, events: readonly WireEvent[], signal: AbortSignal,
): Promise<BatchDecision[]> {
  signal.throwIfAborted()
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(events),
    keepalive,
    signal,
  }).catch(() => undefined)
  if (!response) {
    return events.map(() => 'retry')
  }
  if (response.ok) {
    return events.map(() => 'accepted')
  }
  if (response.status >= 500 || [401, 403, 404, 408, 425, 429].includes(response.status)) {
    return events.map(() => 'retry')
  }

  let split = response.status === 413
  if (response.status === 422) {
    const payload: unknown = await response.json().catch(() => undefined)
    split = typeof payload === 'object' && payload !== null && 'code' in payload
      && (payload.code === 'invalid_event' || payload.code === 'invalid_event_count')
  }
  if (split && events.length > 1) {
    const middle = Math.ceil(events.length / 2)
    const first = await postBatch(endpoint, keepalive, events.slice(0, middle), signal)
    if (first.includes('retry')) {
      return [...first, ...events.slice(middle).map(() => 'retry' as const)]
    }

    return [...first, ...await postBatch(endpoint, keepalive, events.slice(middle), signal)]
  }

  return events.map(() => 'rejected')
}

function limit(value: number, upper = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > upper) {
    throw new RangeError('invalid_tracking_queue_limit')
  }

  return value
}

type QueueRuntime = {
  schedule: (callback: () => void, delay: number) => () => void
  window?: Window
  signal: () => AbortSignal
  report: (error: unknown) => void
}

export function createTrackingQueue(options: TrackingQueueOptions, tracker: TrackerOptions, runtime: QueueRuntime) {
  const { store } = options
  const maxItems = limit(options.maxItems ?? 100)
  const batchSize = Math.min(maxItems, limit(options.batchSize ?? 20, 100))
  const maxAge = limit(options.maxAgeMs ?? 86_400_000)
  const interval = limit(options.flushIntervalMs ?? 1000, 2_147_483_647)
  const retry = limit(options.retryMs ?? 5000, 2_147_483_647)
  const now = options.now ?? Date.now
  const online = options.online ?? (() => globalThis.navigator?.onLine !== false)
  const sendBatch = options.sendBatch ?? (tracker.endpoint
    ? (events: readonly WireEvent[], signal: AbortSignal) => postBatch(tracker.endpoint!, tracker.keepalive, events, signal)
    : undefined)
  if (!sendBatch || (tracker.transport && !options.sendBatch)) {
    throw new Error('tracking_batch_transport_required')
  }
  const send = sendBatch
  const locks = storeLocks.get(store) ?? new Map<string, Promise<unknown>>()
  storeLocks.set(store, locks)
  let cancel: (() => void) | undefined
  let flushing: Promise<number> | undefined
  let closed = false
  let wake = false
  let backingOff = false

  function lock<Result>(purpose: 'update' | 'send', operation: () => Promise<Result>) {
    return store.lock ? store.lock(purpose, operation) : serialize(locks, purpose, operation)
  }

  function live(items: readonly TrackingQueueItem[]) {
    const cutoff = now() - maxAge

    return items.filter(item => item.queuedAt > cutoff)
  }

  function stopTimer() {
    cancel?.()
    cancel = undefined
    backingOff = false
  }

  function schedule(delay: number, retrying = false) {
    if (closed || cancel || !online() || runtime.signal().aborted) {
      return
    }

    backingOff = retrying
    cancel = runtime.schedule(() => {
      cancel = undefined
      backingOff = false
      void flush().catch(runtime.report)
    }, delay)
  }

  async function enqueue(event: WireEvent, signal: AbortSignal) {
    const item = { body: JSON.stringify(event), queuedAt: now() }
    const length = await lock('update', async () => {
      signal.throwIfAborted()
      const loaded = await store.load()
      signal.throwIfAborted()
      const items = live(loaded)
      if (items.length >= maxItems) {
        throw new Error('tracking_queue_full')
      }

      await store.save([...items, item])

      return items.length + 1
    })
    if (flushing) {
      wake = true
    }
    if (length >= batchSize && !backingOff) {
      stopTimer()
      schedule(0)
    } else {
      schedule(interval)
    }

    return 'queued' as const
  }

  async function drain(signal: AbortSignal) {
    let accepted = 0

    while (!signal.aborted && online()) {
      const items = await lock('update', async () => {
        const loaded = await store.load()
        const items = live(loaded)
        if (!signal.aborted && items.length !== loaded.length) {
          await store.save(items)
        }

        return items.slice(0, batchSize)
      })
      if (!items.length || signal.aborted) {
        break
      }

      const result = await send(items.map(item => JSON.parse(item.body) as WireEvent), signal)
      if (signal.aborted) {
        break
      }
      const outcomes = typeof result === 'string' ? items.map(() => result) : result
      if (outcomes.length !== items.length || outcomes.some(decision =>
        !['accepted', 'rejected', 'retry'].includes(decision))) {
        throw new Error('invalid_tracking_batch_decision')
      }
      const completed = items.filter((_, index) => outcomes[index] !== 'retry')
      await lock('update', async () => {
        const remaining = [...await store.load()]
        if (signal.aborted) {
          return
        }

        for (const entry of completed) {
          const index = remaining.findIndex(item => item.body === entry.body && item.queuedAt === entry.queuedAt)
          if (index !== -1) {
            remaining.splice(index, 1)
          }
        }

        await store.save(remaining)
      })
      accepted += outcomes.filter(decision => decision === 'accepted').length
      if (outcomes.includes('rejected')) {
        runtime.report(new Error('tracking_batch_rejected'))
      }
      if (outcomes.includes('retry')) {
        stopTimer()
        schedule(retry, true)
        break
      }
    }

    return accepted
  }

  function flush() {
    if (flushing) {
      return flushing
    }

    stopTimer()
    const signal = runtime.signal()
    flushing = lock('send', () => drain(signal)).catch((error: unknown) => {
      if (signal.aborted) {
        return 0
      }

      stopTimer()
      schedule(retry, true)
      throw error
    }).finally(() => {
      flushing = undefined
      if (wake) {
        wake = false
        schedule(interval)
      }
    })

    return flushing
  }

  function onOnline() {
    if (flushing) {
      wake = true
    }
    stopTimer()
    schedule(0)
  }

  runtime.window?.addEventListener('online', onOnline)
  schedule(interval)

  return {
    enqueue,
    flush,
    start: onOnline,
    purge() {
      stopTimer()

      return lock('update', () => store.save([]))
    },
    close() {
      closed = true
      stopTimer()
      runtime.window?.removeEventListener('online', onOnline)
    },
  }
}
