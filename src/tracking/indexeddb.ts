import { initialQueueState, readQueueItems, readQueueState } from './queue-store.js'
import type { DurableTrackingQueueStore } from './queue-store.js'

/** Share the same key across tabs, and use a distinct key per consent boundary. */
export function createIndexedDBTrackingStore(
  key: string,
  options: { database?: string; indexedDB?: IDBFactory; locks?: Pick<LockManager, 'request'> } = {},
): DurableTrackingQueueStore {
  let factory = options.indexedDB
  if (!factory) {
    try {
      factory = globalThis.indexedDB
    } catch {
      throw new Error('tracking_storage_unavailable')
    }
  }
  const locks = options.locks ?? globalThis.navigator?.locks
  const database = options.database ?? 'floven-tracking'
  if (!key || !database || !factory || !locks) {
    throw new Error('tracking_storage_unavailable')
  }
  const dbFactory = factory
  const lockManager = locks

  function open() {
    return new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false
      const request = dbFactory.open(database, 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore('queues')
      }
      request.onerror = () => {
        settled = true
        reject(request.error)
      }
      request.onblocked = () => {
        settled = true
        reject(new Error('tracking_storage_blocked'))
      }
      request.onsuccess = () => {
        const db = request.result
        if (settled) {
          db.close()

          return
        }
        settled = true
        db.onversionchange = () => db.close()
        resolve(db)
      }
    })
  }

  async function transact<T>(mode: IDBTransactionMode, request: (store: IDBObjectStore) => IDBRequest<T>) {
    const db = await open()

    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = mode === 'readwrite'
          ? db.transaction('queues', mode, { durability: 'strict' })
          : db.transaction('queues', mode)
        transaction.onabort = () => reject(transaction.error ?? new Error('tracking_storage_aborted'))
        const result = request(transaction.objectStore('queues'))
        transaction.oncomplete = () => resolve(result.result)
      })
    } finally {
      db.close()
    }
  }

  return {
    async load() {
      const value: unknown = await transact('readonly', store => store.get([key, 'items']))

      return value === undefined ? [] : readQueueItems(value)
    },
    async save(items) {
      if (items.length) {
        await transact('readwrite', store => store.put(items, [key, 'items']))
      } else {
        await transact('readwrite', store => store.delete([key, 'items']))
      }
    },
    async readState() {
      const value: unknown = await transact('readonly', store => store.get([key, 'state']))

      return value === undefined ? { ...initialQueueState } : readQueueState(value)
    },
    async writeState(state) {
      await transact('readwrite', store => store.put(state, [key, 'state']))
    },
    async lock(purpose, operation) {
      return lockManager.request(JSON.stringify(['floven:tracking', database, key, purpose]), operation)
    },
  }
}
