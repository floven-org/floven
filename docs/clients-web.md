# Reliable delivery on the web

Use IndexedDB if the web app needs to retain queued events across reloads. The generated TypeScript client's queue accepts the same store as `createTracking` through `createEventQueue`. Assign each queue a key scoped to the app, endpoint configuration, and user or consent context. Use an opaque identifier for the context and resolve credentials when sending.

```ts
import { createIndexedDBTrackingStore } from '@floven/sdk/tracking/indexeddb'
import { createEventQueue } from '@floven/sdk/tracking/event-queue'
import { EventClient, httpDelivery } from './generated/events/typescript/client'

const client = new EventClient({
  queue: createEventQueue(createIndexedDBTrackingStore(queueKey)),
  consent: analyticsAllowed,
  async send(channel, body) {
    const response = await fetch(publicEndpointFor(channel), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(10_000),
    })
    return httpDelivery(response)
  },
  onExpired: count => reportExpired(count),
  onRejected: ({ channel, status }) => reportRejection(channel, status),
})

function flush() {
  void client.flush().catch(reportStorageError)
}

flush()
window.addEventListener('online', flush)
document.addEventListener('visibilitychange', onVisibilityChange)
function onVisibilityChange() {
  if (document.visibilityState === 'visible') flush()
}
const retryTimer = window.setInterval(onVisibilityChange, 5_000)

function dispose() {
  window.clearInterval(retryTimer)
  window.removeEventListener('online', flush)
  document.removeEventListener('visibilitychange', onVisibilityChange)
}
```

Configure the public route with `acknowledgement: 'written'` when successful responses should confirm the insertion. Server bearer tokens stay on the server. For a cross-origin endpoint, configure the exact page origin in the route's `origins` allowlist. Floven exposes `Retry-After` for those origins. Preserve that header exposure when a proxy supplies the CORS response.

`track` returns `queued` after IndexedDB commits the transaction. A write failure rejects the promise. The default queue holds up to 100 events and expires them 24 hours after enqueue. When full, it returns `full` and keeps the existing events. The client reports the number of expired events and reports each permanent rejection. A retry retains the encoded body. The default delay uses a five-second exponential base, capped at five minutes before equal jitter. A readable, valid `Retry-After` sets a minimum pause. Startup, network and visibility signals all respect the pause.

IndexedDB storage uses Web Locks to serialize writes and delivery across same-origin tabs. Use HTTPS or localhost with both APIs enabled. The optional `createLocalStorageTrackingStore` from `@floven/sdk/tracking` is available when localStorage is appropriate. Its shared-tab coordination requires Web Locks. A custom store can still implement `load` and `save` with atomic replacement.

At revocation, await `client.setConsent(false)`. The durable stores write a revocation marker before clearing data. If deletion fails, a new client sharing the key blocks delivery until an explicit `setConsent(true)` can clear the old queue. Keep the application's own consent setting current, including when the platform cannot write the marker. A request already in progress can complete. The queue can resend after a lost response, using the original event ID, time, and version.

For a [channel tracker](./tracking.md#persistent-queue), pass a separate IndexedDB store directly as `createTracking(channel, trackerOptions, { queue: { store } })`. The tracker stores a different record shape and schedules its own batch flushes. It uses `onError` for rejected batches and `queue.onExpired` for the expiry count, and reports overflow as `tracking_queue_full`. Call `dispose` when removing the tracker.
