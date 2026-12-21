# Tracking

`@floven/sdk/tracking` turns explicit application actions and browser measurements into events from your channel. Each mapper returns `{ event, properties }`, or `undefined` to skip the sample. TypeScript checks the event name and properties together. The channel tracker validates the mapped event and sends it through the configured endpoint or custom transport.

## Track several blocks on one page

Register each DOM element with its own mapper. The blocks in this example use the same event contract and carry different block IDs. Both can be visible and accrue time together.

```ts
import { defineChannel, prop } from '@floven/sdk'
import { createTracking } from '@floven/sdk/tracking'

const site = defineChannel('site', {
  retention: '30d',
  events: {
    block_viewed: {
      block: prop.enum(['hero', 'pricing']),
      visible_ms: prop.int({ min: 0, max: 86_400_000 }),
    },
  },
})

const tracking = createTracking(site, { endpoint: '/v1/events' })

function watchBlock(element: Element, block: 'hero' | 'pricing') {
  return tracking.visibility(element, ({ durationMs }) => ({
    event: 'block_viewed',
    properties: { block, visible_ms: Math.round(durationMs) },
  }), { ratio: 0.5, minDurationMs: 1000 })
}

const hero = watchBlock(document.querySelector('#hero')!, 'hero')
const pricing = watchBlock(document.querySelector('#pricing')!, 'pricing')

// Call the corresponding stop when unmounting a block.
hero.stop()
pricing.stop()
await tracking.dispose()
```

Register mounted elements. A qualifying span begins when the intersecting element meets the required ratio. A span ends on exit below the ratio, document hiding, `pagehide`, detachment, or a call to `stop()` or `dispose()`. The helper emits one sample per completed positive-length span that meets `minDurationMs`. Short spans are discarded individually. A reentry or a foreground return starts a fresh span after a new intersection entry confirms visibility.

The ratio defaults to `0.5`, the minimum defaults to zero, and the intersection root defaults to the viewport. Pass `root` for a scroll container. Durations use a monotonic clock and can contain fractional milliseconds. Round or bucket values in the mapper when your event uses integer fields.

Registrations in the same tracking instance share the document's page lifecycle listener and detach observer. Shadow roots share their own detach observers when needed.

Use `impression(element, map, options)` for one qualifying continuous span per registration. It emits as soon as the minimum elapses while visible, or when a qualifying span ends before its timer runs. It releases its observers after the first qualifying span. `exposure(element, map, options)` uses the recurring span behavior of `visibility`.

For small browser events, pass `keepalive: true` with the endpoint to request best-effort delivery after the page closes. The browser limits in-flight keepalive data and can still drop requests. Use the persistent queue for retries across page loads.

See [the three-block example](./metrics.md) for mounting, per-block cleanup, total visible time and clicks per impression.

## Compose measurements

| Helper | When it samples |
| --- | --- |
| `track(event, properties)` | Sends an explicit typed event and returns its delivery promise. |
| `event(target, type, map)`, `click(target, map)` | Subscribes to an explicitly chosen DOM event. The mapper gets the event object and selects the contract fields to send. |
| `duration(map)` | Creates one span. Call `start()`, then optionally `pause()` and `resume()`. Call `end()` or `stop()` to sample the sum of the running intervals. |
| `engagement(target, map, { idleMs, events })` | Measures foreground activity until the configured idle timeout, page hiding, or stop. The default activity events are `pointerdown` and `keydown`. Each activity event extends the current interval. |
| `activity(element, map, options)` | Combines one visibility span with time spent active during that span. The mapper gets both `visibleMs` and `activeMs`. |
| `heatmap(element, map)` | Samples normalized pointer-release coordinates within the element. |
| `media(mediaElement, map, { milestones })` | Samples playback, pause, seek, and progress milestones from the media element. |
| `progress(milestones, map)` | The returned `update(fraction)` reports each crossed milestone once, in ascending order. Progress and milestones use fractions from zero to one. |
| `scroll(elementOrWindow, milestones, map)` | Samples scroll depth at registration and on scroll. It uses the same milestone behavior as `progress` for scrollable content. |
| `heartbeat(intervalMs, map)` | Samples elapsed milliseconds and an incrementing tick during foreground operation. It schedules a fresh interval on return and emits no catch-up ticks. |
| `session(map)` | Starts a manual duration immediately with a `phase: 'start'` sample. Call `end()` for the matching `phase: 'end'` sample. |
| `state(map)` | The returned `set(value)` samples the first value and each change according to `Object.is`. The mapper receives the new and previous values. |
| `gauge(map)` | The returned `record(value)` samples a finite number. |
| `error(cause, map)`, `errors(target, map)` | Samples a bounded error class and a source kind. The subscription listens for `error` and `unhandledrejection` on the supplied target. |

Manual durations and sessions follow their handles, including across page visibility changes. Pause or end them in your application lifecycle when your measure requires it. Sessions do not assign identities or persist state across navigation. Error mappers receive a bounded class such as `TypeError` or `Unknown` and a source kind. Messages, custom names, stack traces, filenames, and rejection payloads stay out of the sample.

## Lifecycle and delivery

Call `stop()` on a subscription when the element, component, or activity it represents ends. Call `dispose()` for the collection when its owner is torn down. Disposal releases listeners, observers, and timers, finishes active spans, and waits for the resulting sends. `flush()` waits for a snapshot of in-flight sends and returns their settled results. Set `onError` in the third argument to receive mapper, validation, and transport errors, including failures that have already settled when you call `flush()`.

The third argument also accepts a monotonic `clock`, a `schedule` function that returns a cancellation callback, and document, window, and observer factories for deterministic tests or a custom DOM host. An injected clock for visibility should use the same time origin as intersection entry timestamps. The module can be imported in server environments. Visibility helpers require a mounted element and access to `IntersectionObserver`. With `MutationObserver`, a permanent detach stops observation when the browser delivers the mutation. Use `stop()` at unmount for deterministic timing.

Intersection ratio describes the geometry reported by the browser. Occluding overlays, focus, and human attention need additional signals. Page lifecycle delivery depends on the transport and browser. The default delivery path sends each event directly. Collection starts when your code calls a helper, and each event contains the properties you select in its mapper.

## Consent and sampling

Pass `consent: false` to start with collection disabled. While consent is off, direct tracking skips events and registration helpers throw when called. Await `setConsent(false)` to stop current registrations, abort built-in HTTP sends and clear persisted events from the configured queue. Previously delivered events stay with the receiver. A custom per-event transport receives no abort signal. When consent returns, await `setConsent(true)` before registering fresh subscriptions.

Set `sampleRate` to a probability from zero to one. Each event is sampled independently, before the mapper runs. Use `scope(context)` to bind application context for `scope.track(context => …)` and `scope.map((sample, context) => …)`. Nested scopes inherit context and can override fields. Your mapper selects the fields included in the event.

## Persistent queue

```ts
import { createLocalStorageTrackingStore, createTracking } from '@floven/sdk/tracking'

const tracking = createTracking(site, { endpoint: '/v1/events' }, {
  queue: { store: createLocalStorageTrackingStore('tracking:site:/v1/events') },
  onError(error) {
    console.error(error)
  },
})
```

Create the browser store after mounting. Use a separate storage key per endpoint, channel, and consent boundary. Each record contains the serialized event and its original event ID. The local storage implementation coordinates across tabs when Web Locks are available. Its fallback coordinates clients in the same JavaScript realm. See the [web guide](./clients-web.md) for IndexedDB or use [injected AsyncStorage](./clients-react-native.md) in React Native. For a custom `TrackingQueueStore`, implement `lock` if multiple clients share the queue and both `readState` and `writeState` to preserve the retry deadline and pending consent purge across restarts.

With the queue enabled, `track()` resolves to `'queued'` after saving. `flush()` also attempts a drain and adds its settled result to the array, with the number of accepted items in a fulfilled result. `dispose()` attempts a final drain and stops automatic retries for that instance. Retained items can be picked up the next time a client opens the same store.

By default the queue sends batches of 20, holds up to 100 events, and expires events 24 hours after enqueue. It normally flushes after one second or when a batch fills. Set `queue.onExpired` to count expired entries as they are removed. A full queue rejects new events with `tracking_queue_full`. Retryable failures use exponential backoff with equal jitter, starting with a five-second window and growing to five minutes. A valid `Retry-After` sets a minimum delay. Tune the window with `queue.retry`. Existing configurations with `queue.retryMs` alone keep their fixed delay.

The built-in batch sender POSTs a JSON event array. It splits a batch after HTTP 413 or a 422 with `invalid_event` or `invalid_event_count`, so an invalid event can be removed while valid neighbors are retried. A 422 with `invalid_row` can follow a partial write. Use [receiver diagnostics](./http-ingress.md#investigate-a-422) to investigate. Rejections reported by the batch queue reach `onError` as `tracking_batch_rejected`.

A custom `sendBatch(events, signal)` can return one decision for the batch, one per event, or `{ decisions, retryAfter }` with the raw header value. Return `'accepted'` to remove acknowledged entries, `'retry'` to retain entries, or `'rejected'` to remove rejected entries and report an error. Retries reuse the queued IDs.

## Component lifecycle adapters

- React exports `createUseTracking(useEffect)` from `@floven/sdk/tracking/react`. Call the returned hook with a node or ref and your setup function. The effect reads the ref after commit and stops the returned handle on cleanup. Use a stable setup callback. When a mounted node can change, pass the node from a callback ref stored in state so replacement triggers the effect.
- Vue 3 exports `createTrackingDirective<HTMLElement>()` from `@floven/sdk/tracking/vue`. Register it as a custom directive, then pass a stable setup function as the directive value. It starts on mount and stops on unmount or before a changed binding is started.
- React Native exports `bindTrackingAppState(AppState, start)` from `@floven/sdk/tracking/native`. Return a tracking handle from `start` for each active interval. The adapter stops it when the app leaves the foreground. Stop the returned adapter handle to remove the AppState subscription.
