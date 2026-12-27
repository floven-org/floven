import type { WireEvent } from '../model.js'
import type { TrackerOptions } from '../channel.js'
import { initialQueueState, readQueueItems, readQueueState, serialize } from './queue-store.js'
import type { QueueState, TrackingQueueStore } from './queue-store.js'

export type { TrackingQueueItem, TrackingQueueStore } from './queue-store.js'

export type BatchDecision = 'accepted' | 'retry' | 'rejected'
export type BatchOutcome = BatchDecision | readonly BatchDecision[]
export interface BatchDelivery {
  decisions: BatchOutcome
  retryAfter?: string | null
}

export interface TrackingQueueOptions {
  store: TrackingQueueStore
  sendBatch?: (events: readonly WireEvent[], signal: AbortSignal) => Promise<BatchOutcome | BatchDelivery>
  batchSize?: number
  maxItems?: number
  maxAgeMs?: number
  flushIntervalMs?: number
  /** Fixed delay retained for existing callers. */
  retryMs?: number
  retry?: { baseMs?: number; maxMs?: number; random?: () => number }
  now?: () => number
  onExpired?: (count: number) => void
  online?: () => boolean
}

const browserLocks = new Map<string, Promise<unknown>>()
const storeStates = new WeakMap<TrackingQueueStore, QueueState>()
const storeLocks = new WeakMap<TrackingQueueStore, Map<string, Promise<unknown>>>()

/** Use a separate key for each endpoint, channel, and consent boundary. */
export function createLocalStorageTrackingStore(
  key: string,
  options: { storage?: Storage; locks?: Pick<LockManager, 'request'> } = {},
): TrackingQueueStore {
  let storage = options.storage
  if (!storage) {
    try {
      storage = globalThis.localStorage
    } catch {
      throw new Error('tracking_storage_unavailable')
    }
  }
  const locks = options.locks ?? globalThis.navigator?.locks
  if (!key || !storage) {
    throw new Error('tracking_storage_unavailable')
  }

  const stateKey = 'floven:tracking:state:' + JSON.stringify(key)

  return {
    async readState() {
      const state = storage.getItem(stateKey)

      return state === null ? { ...initialQueueState } : readQueueState(JSON.parse(state) as unknown)
    },
    async writeState(state) {
      storage.setItem(stateKey, JSON.stringify(state))
    },
    async load() {
      return readQueueItems(JSON.parse(storage.getItem(key) ?? '[]') as unknown)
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

const keepaliveLimit = 65_536
const utf8Encoder = new TextEncoder()

async function postBatch(
  endpoint: string, keepalive: boolean | undefined, events: readonly string[], signal: AbortSignal,
): Promise<{ decisions: BatchDecision[]; retryAfter?: string | null }> {
  signal.throwIfAborted()
  const body = '[' + events.join(',') + ']'
  let useKeepalive = keepalive
  if (useKeepalive && utf8Encoder.encode(body).byteLength > keepaliveLimit) {
    if (events.length > 1) {
      const middle = Math.ceil(events.length / 2)
      const first = await postBatch(endpoint, keepalive, events.slice(0, middle), signal)
      if (first.decisions.includes('retry')) {
        return { ...first, decisions: [...first.decisions, ...events.slice(middle).map(() => 'retry' as const)] }
      }
      const second = await postBatch(endpoint, keepalive, events.slice(middle), signal)

      return { ...second, decisions: [...first.decisions, ...second.decisions] }
    }
    // Single event exceeds the Fetch 64 KiB keepalive cap; drop keepalive to avoid permanent head-of-line blocking.
    useKeepalive = false
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    keepalive: useKeepalive,
    signal,
  }).catch(() => undefined)
  if (!response) {
    return { decisions: events.map(() => 'retry') }
  }
  if (response.ok) {
    return { decisions: events.map(() => 'accepted') }
  }
  if (response.status >= 500 || [401, 403, 404, 408, 425, 429].includes(response.status)) {
    return { decisions: events.map(() => 'retry'), retryAfter: response.headers.get('retry-after') }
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
    if (first.decisions.includes('retry')) {
      return { ...first, decisions: [...first.decisions, ...events.slice(middle).map(() => 'retry' as const)] }
    }

    const second = await postBatch(endpoint, keepalive, events.slice(middle), signal)

    return { ...second, decisions: [...first.decisions, ...second.decisions] }
  }

  return { decisions: events.map(() => 'rejected') }
}

function retryFloor(value: string | null | undefined, now: number) {
  const header = value?.trim()
  if (!header) {
    return now
  }
  if (/^\d+$/.test(header)) {
    const absolute = now + Number(header) * 1000

    return Number.isSafeInteger(absolute) ? absolute : now
  }
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) {
    return now
  }
  const date = Date.parse(header)

  return Number.isFinite(date) ? date : now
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
  const retryBase = limit(options.retry?.baseMs ?? options.retryMs ?? 5000, 2_147_483_647)
  const fixedRetry = options.retryMs !== undefined && !options.retry
  const retryMax = fixedRetry ? retryBase : limit(options.retry?.maxMs ?? 300_000, 2_147_483_647)
  if (retryMax < retryBase || Boolean(store.readState) !== Boolean(store.writeState)) {
    throw new Error('invalid_tracking_retry_policy')
  }
  const random = options.retry?.random ?? Math.random
  const now = options.now ?? Date.now
  const online = options.online ?? (() => globalThis.navigator?.onLine !== false)
  const { sendBatch } = options
  if (!sendBatch && (!tracker.endpoint || tracker.transport)) {
    throw new Error('tracking_batch_transport_required')
  }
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

  function readState() {
    return store.readState?.() ?? Promise.resolve(storeStates.get(store) ?? initialQueueState)
  }

  async function writeState(state: QueueState) {
    if (store.writeState) {
      await store.writeState(state)
    } else {
      storeStates.set(store, state)
    }
  }

  async function pause(state: QueueState, retryAfter?: string | null) {
    const failures = Math.min(54, state.failures + 1)
    const local = Math.min(retryMax, retryBase * 2 ** (failures - 1))
    const jitter = fixedRetry ? 1 : Math.max(0, Math.min(1, random()))
    const start = now()
    const retryAt = Math.max(start + Math.ceil(local * (0.5 + jitter / 2)), retryFloor(retryAfter, start))
    await writeState({ ...state, failures, retryAt })
    stopTimer()
    schedule(Math.min(2_147_483_647, retryAt - start), true)
  }

  async function live() {
    const loaded = await store.load()
    const cutoff = now() - maxAge
    const items = loaded.filter(item => item.queuedAt > cutoff)
    const expired = loaded.length - items.length
    if (expired) {
      await store.save(items)

      try {
        options.onExpired?.(expired)
      } catch (error) {
        runtime.report(error)
      }
    }

    return items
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
      if ((await readState()).revoked) {
        throw new Error('tracking_consent_denied')
      }
      const items = await live()
      signal.throwIfAborted()
      if (items.length >= maxItems) {
        throw new Error('tracking_queue_full')
      }

      await store.save([...items, item])
      sequence++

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
      const next = await lock('update', async () => {
        const state = await readState()
        if (signal.aborted || state.revoked) {
          return undefined
        }
        const items = (await live()).slice(0, batchSize)
        if (!items.length) {
          if (state.failures) {
            await writeState({ ...state, failures: 0, retryAt: 0 })
          }

          return undefined
        }
        const waiting = state.retryAt - now()
        if (waiting > 0) {
          schedule(Math.min(2_147_483_647, waiting), true)

          return undefined
        }

        return { items, generation: state.generation }
      })
      if (!next || signal.aborted) {
        break
      }
      const { items, generation } = next
      // A broken snapshot must never turn a valid neighbour into a permanent batch rejection.
      let parsed: WireEvent[]

      try {
        parsed = items.map(item => JSON.parse(item.body) as WireEvent)
      } catch {
        throw new Error('invalid_tracking_queue')
      }

      let result: BatchOutcome | BatchDelivery

      try {
        result = sendBatch
          ? await sendBatch(parsed, signal)
          : await postBatch(tracker.endpoint!, tracker.keepalive, items.map(item => item.body), signal)
      } catch (error) {
        await lock('update', async () => {
          const state = await readState()
          if (!signal.aborted && !state.revoked && state.generation === generation) {
            await pause(state)
          }
        })
        throw error
      }

      if (signal.aborted) {
        break
      }
      const delivery = typeof result === 'object' && result !== null && 'decisions' in result ? result : { decisions: result }
      const { decisions } = delivery
      const outcomes = typeof decisions === 'string' ? items.map(() => decisions) : decisions
      if (outcomes.length !== items.length || outcomes.some(decision =>
        !['accepted', 'rejected', 'retry'].includes(decision))) {
        throw new Error('invalid_tracking_batch_decision')
      }
      const completed = items.filter((_, index) => outcomes[index] !== 'retry')
      const retrying = outcomes.includes('retry')
      await lock('update', async () => {
        const state = await readState()
        if (signal.aborted || state.revoked || state.generation !== generation) {
          return
        }

        if (completed.length) {
          const remaining = [...await store.load()]

          for (const entry of completed) {
            const index = remaining.findIndex(item => item.body === entry.body && item.queuedAt === entry.queuedAt)
            if (index !== -1) {
              remaining.splice(index, 1)
            }
          }

          await store.save(remaining)
        }
        if (retrying) {
          await pause(state, delivery.retryAfter)
        } else if (state.failures) {
          await writeState({ ...state, failures: 0, retryAt: 0 })
        }
      })
      accepted += outcomes.filter(decision => decision === 'accepted').length
      if (outcomes.includes('rejected')) {
        runtime.report(new Error('tracking_batch_rejected'))
      }
      if (retrying) {
        break
      }
    }

    return accepted
  }

  let sequence = 0
  let through = 0

  function flush(): Promise<number> {
    if (flushing) {
      // An explicit flush/dispose must also drain items enqueued during the active pass.
      if (sequence > through) {
        return flushing.then(() => flush())
      }

      return flushing
    }

    stopTimer()
    const signal = runtime.signal()
    through = sequence
    flushing = lock('send', () => drain(signal)).catch((error: unknown) => {
      if (signal.aborted) {
        return 0
      }

      schedule(retryBase, true)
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
    if (!backingOff) {
      stopTimer()
      schedule(0)
    }
  }

  runtime.window?.addEventListener('online', onOnline)
  schedule(interval)

  return {
    enqueue,
    flush,
    start: onOnline,
    grant() {
      return lock('update', async () => {
        const state = await readState()
        if (state.revoked) {
          await store.save([])
          await writeState({ ...initialQueueState, generation: state.generation })
        }
      })
    },
    purge() {
      stopTimer()

      return lock('update', async () => {
        const state = await readState()
        if (!state.revoked) {
          await writeState({ ...initialQueueState, generation: state.generation + 1, revoked: true })
        }
        await store.save([])
      })
    },
    close() {
      closed = true
      stopTimer()
      runtime.window?.removeEventListener('online', onOnline)
    },
  }
}
