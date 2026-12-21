import { initialQueueState, readQueueItems, readQueueState, serialize } from './queue-store.js'
import type { DurableTrackingQueueStore } from './queue-store.js'

export interface AsyncStorageSource {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

const locks = new Map<string, Promise<unknown>>()

/** Pass the app's AsyncStorage instance. Shared clients must live in one JS runtime. */
export function createAsyncStorageTrackingStore(key: string, storage: AsyncStorageSource): DurableTrackingQueueStore {
  if (!key || !storage) {
    throw new Error('tracking_storage_unavailable')
  }
  const prefix = 'floven:tracking:' + JSON.stringify(key)
  const itemsKey = prefix + ':items'
  const stateKey = prefix + ':state'

  return {
    async load() {
      const value = await storage.getItem(itemsKey)

      return value === null ? [] : readQueueItems(JSON.parse(value) as unknown)
    },
    async save(items) {
      if (items.length) {
        await storage.setItem(itemsKey, JSON.stringify(items))
      } else {
        await storage.removeItem(itemsKey)
      }
    },
    async readState() {
      const value = await storage.getItem(stateKey)

      return value === null ? { ...initialQueueState } : readQueueState(JSON.parse(value) as unknown)
    },
    async writeState(state) {
      await storage.setItem(stateKey, JSON.stringify(state))
    },
    lock(purpose, operation) {
      return serialize(locks, prefix + ':' + purpose, operation)
    },
  }
}
