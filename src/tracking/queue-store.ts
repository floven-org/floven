export interface TrackingQueueItem {
  readonly channel?: string
  readonly body: string
  readonly queuedAt: number
}

export interface TrackingQueueStore {
  load(): Promise<readonly TrackingQueueItem[]>
  save(items: readonly TrackingQueueItem[]): Promise<void>
  readState?(): Promise<QueueState>
  writeState?(state: QueueState): Promise<void>
  /** Coordinate access when multiple clients share a store. */
  lock?<Result>(purpose: 'update' | 'send', operation: () => Promise<Result>): Promise<Result>
}

/** Internal checkpoint shared by clients using the same durable queue. */
export interface QueueState {
  generation: number
  revoked: boolean
  failures: number
  retryAt: number
}

export const initialQueueState: QueueState = { generation: 0, revoked: false, failures: 0, retryAt: 0 }

export interface DurableTrackingQueueStore extends TrackingQueueStore {
  readState(): Promise<QueueState>
  writeState(state: QueueState): Promise<void>
}

export function readQueueItems(value: unknown): TrackingQueueItem[] {
  if (!Array.isArray(value) || !value.every(item => item && typeof item.body === 'string'
    && Number.isFinite(item.queuedAt) && (item.channel === undefined || typeof item.channel === 'string'))) {
    throw new Error('invalid_tracking_queue')
  }

  return value as TrackingQueueItem[]
}

export function readQueueState(value: unknown): QueueState {
  const state = value as Partial<QueueState> | null
  if (!state || !Number.isSafeInteger(state.generation) || state.generation! < 0
    || typeof state.revoked !== 'boolean' || !Number.isSafeInteger(state.failures)
    || state.failures! < 0 || !Number.isFinite(state.retryAt)) {
    throw new Error('invalid_tracking_queue_state')
  }

  return state as QueueState
}

export function serialize<Result>(locks: Map<string, Promise<unknown>>, name: string, operation: () => Promise<Result>) {
  const result = (locks.get(name) ?? Promise.resolve()).then(operation)
  const tail = result.then(() => undefined, () => undefined)
  locks.set(name, tail)
  void tail.then(() => {
    if (locks.get(name) === tail) {
      locks.delete(name)
    }
  })

  return result
}
