import type { TrackingQueueItem, TrackingQueueStore } from './queue-store.js'

type EventItem = TrackingQueueItem & { readonly channel: string }

export interface GeneratedEventQueue extends Pick<TrackingQueueStore, 'lock' | 'readState' | 'writeState'> {
  load(): Promise<readonly EventItem[]>
  save(items: readonly EventItem[]): Promise<void>
}

/** Adapt the same storage interface to the generated EventClient's channel-aware queue. */
export function createEventQueue(store: TrackingQueueStore): GeneratedEventQueue {
  return {
    async load(): Promise<EventItem[]> {
      return (await store.load()).map(item => {
        if (typeof item.channel !== 'string' || !item.channel) {
          throw new Error('invalid_tracking_queue_channel')
        }

        return { ...item, channel: item.channel }
      })
    },
    save: (items: readonly EventItem[]) => store.save(items),
    ...(store.lock && { lock: store.lock.bind(store) }),
    ...(store.readState && { readState: store.readState.bind(store) }),
    ...(store.writeState && { writeState: store.writeState.bind(store) }),
  }
}
