# Reliable delivery on React Native

Pass your installed AsyncStorage instance to the optional React Native queue adapter. Use one JavaScript runtime per queue and a stable key scoped to the app, endpoint configuration, and user or consent context. AsyncStorage stores encoded event bodies on the device. Keep authorization and credentials in the transport.

```ts
import AsyncStorage from '@react-native-async-storage/async-storage'
import { AppState } from 'react-native'
import { createAsyncStorageTrackingStore } from '@floven/sdk/tracking/async-storage'
import { createEventQueue } from '@floven/sdk/tracking/event-queue'
import { EventClient, httpDelivery } from './generated/events/typescript/client'

const client = new EventClient({
  queue: createEventQueue(createAsyncStorageTrackingStore(queueKey, AsyncStorage)),
  consent: analyticsAllowed,
  async send(channel, body) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    try {
      return httpDelivery(await fetch(publicEndpointFor(channel), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: controller.signal,
      }))
    } finally {
      clearTimeout(timeout)
    }
  },
  onExpired: count => reportExpired(count),
  onRejected: ({ channel, status }) => reportRejection(channel, status),
})

function flush() {
  void client.flush().catch(reportStorageError)
}

flush()
const appState = AppState.addEventListener('change', state => {
  if (state === 'active') flush()
})
const network = subscribeToRegainedConnectivity(flush)
const retryTimer = setInterval(() => {
  if (AppState.currentState === 'active') flush()
}, 5_000)

function dispose() {
  clearInterval(retryTimer)
  appState.remove()
  network.remove()
}
```

Use the app's connectivity listener for `subscribeToRegainedConnectivity`. This example attempts delivery at startup, on foreground and network transitions, and periodically while active. The OS controls when background tasks run. The public route can use `acknowledgement: 'written'` to confirm insertion. Server bearer credentials stay on the server.

`track` returns `queued` when AsyncStorage acknowledges the write, and returns `full` when the queue reaches 100 live entries by default. Events expire 24 hours from their original enqueue time by default. A storage failure rejects the call. After a restart, the queue sends events in FIFO order with the original encoded data. A permanent rejection is reported and removed. A transient failure stops the flush with an exponential pause, equal jitter, and a minimum delay from a valid `Retry-After`. Calling `flush` again respects that pause.

Call `await client.setConsent(false)` as soon as consent is revoked. The adapter records a durable marker before attempting to delete the stored events. The marker survives a process restart and prevents recollection and replay from the queue until explicit consent and successful erasure. Keep the application's own consent setting current, including when the device cannot write the marker. A transport call already underway can complete.

The [React Native probe](https://github.com/floven-org/floven/tree/main/clients#persistent-queue-probes) checks a restart and foreground transitions on Hermes with native AsyncStorage.
