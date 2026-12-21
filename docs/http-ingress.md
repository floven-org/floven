# HTTP ingress & delivery

A route controls **who** can send events and **when** a request is acknowledged. In a [multi-app service](./apps.md), Floven resolves the app and channel from the route before checking credentials or queueing.

<FlovenDiagram name="delivery" caption="HTTP routes can buffer events in memory or journal them on disk. Both paths use the same writer for retries and row-level failures." />

## Public ingress

Configure `channel.public(path, options)` for browsers and mobile clients. Same-origin browser requests work without an allowlist. For cross-origin browsers, pass exact origins in `origins`. Floven checks the origin, CORS preflight, body byte cap, event count, rate limit, and event contract before queueing.

| Status | Meaning |
| --- | --- |
| `200` | ClickHouse confirmed the rows on a route with `acknowledgement: 'written'`. |
| `202` with `durable: true` | The whole request was committed to the [local journal](#durable-http-acknowledgement). |
| `202` with an `accepted` count (public default) | Validated and queued in memory. A hard crash (`SIGKILL`/OOM) before flush can lose queued events. |
| `403` | Disallowed browser `Origin`. |
| `408` | The server timed out while reading the request body. |
| `413` | Request exceeds `bodyLimit`. |
| `422` | Decode, batch and contract failures reject the whole request before queueing. A storage row error on a written route can follow partial success. |
| `429` | Per-client rate limit exceeded (`Retry-After` set). |
| `503` | Queue at capacity, local commit failed or uncertain, storage unavailable, or service draining. |

Set `trustProxy: true` only behind a trusted reverse proxy before reading `X-Forwarded-For`. Floven exposes `Retry-After` to browser clients whose origin is in the allowlist.

## Authenticated relay

Configure `channel.bearer(path, { token })` for server-to-server delivery and transactional outboxes. This route defaults to written acknowledgement.

- Constant-time (`timingSafeEqual`) Bearer token verification (`401` on mismatch).
- Waits for ClickHouse confirmation of **the specific rows belonging to that request** (safe under concurrent flushes).
- Returns `503` on transient or unknown storage outcomes so the caller's outbox retries safely with the same event identity.

## Durable HTTP acknowledgement

Choose this mode when the receiver has a persistent local disk and needs to keep accepting events through a ClickHouse outage. Start with the [quickstart](./getting-started.md). Set the acknowledgement on each route that needs disk persistence and pass the journal to the server.

```ts
import { createFloven } from '@floven/sdk/http'
import { sqliteJournal } from '@floven/sdk/wal'
import config from './floven.config'
import { product } from './product'

const receiver = createFloven({
  ...config,
  channels: [product.public('/v1/events', { acknowledgement: 'durable' })],
}, {
  journal: sqliteJournal({
    directory: '/var/lib/floven/journal',
    maxBytes: 64 * 1024 * 1024,
    ttlMs: 24 * 60 * 60 * 1000,
  }),
})
```

An HTTP 202 response with `{"accepted":3,"durable":true}` confirms a single local transaction for all three validated events. ClickHouse delivery follows in the background. A bad event rejects the request before persistence. On a full disk, write error or uncertain commit, the receiver returns 503. It never falls back to memory. Retry the **same body**, including each event ID and occurrence time. An uncertain commit or a lost response can produce another insert. Use the [deduplicated read path](./delivery.md) for counts.

### Storage and lifetime

- Only `@floven/sdk/wal` loads SQLite for this feature. It uses the runtime's built-in `node:sqlite`. Tested on Node 26.15.1 and Bun 1.5.0 on macOS arm64. No additional npm package or daemon is required. The Floven journal precedes ClickHouse writes. Internally SQLite uses a rollback journal with `DELETE` and `synchronous=EXTRA`.
- Use one process per app/channel journal on a persistent local POSIX filesystem with reliable locking and sync. Use an absolute, private directory owned by the service (`0700`, files `0600`). Give each replica its own disk and stable path. Avoid network shares, ephemeral disks and shared writers. Verify the volume is mounted before starting. A missing volume can look like a first start. The guarantee depends on the original disk surviving.
- `maxBytes` caps the main SQLite database **per app and channel** in whole pages. Allow extra free space for the rollback journal and filesystem metadata. Deleted pages can be reused. The file can stay large after draining. Local commits and startup checks run synchronously. Measure latency on the intended volume.
- Use the default row mapper. A custom `channel.row` is refused. The journal stores prepared rows, their original identity and timestamps, a target and contract fingerprint, expiry and format version. Masking and hashing have already run. Unprotected properties can still be sensitive. Protect the disk and its backups.
- The earlier of event retention and journal TTL limits delivery. Recovery also applies a shorter current journal TTL. Expired `maxAgeAtIngest` fields are removed or reset to their column defaults. Retries preserve the original hash, key and partition. Cleanup runs during processing, including while ClickHouse is down. A stopped service cannot erase expired bytes until it resumes.
- The worker resumes on startup. `await receiver.flush()` attempts delivery. `await receiver.close()` stops the worker and leaves unconfirmed rows on disk. Before switching modes, renaming the channel or changing its schema or destination, stop new requests and drain until the batch count reaches zero. A disconnected journal stays on disk.

### Monitor and recover the journal

Inspect `/metrics` by `app` and `channel`. `floven_queued_events` counts pending rows. `floven_journal_batches`, `floven_journal_bytes` and `floven_journal_oldest_seconds` show backlog, allocated database size and oldest pending age. Alert before age reaches the TTL. Process counters restart at zero.

| Observation | Operator action |
| --- | --- |
| `floven_journal_retries_total` or `floven_journal_permanent_errors_total` increases | Check ClickHouse connectivity, credentials and table schema. Fix the destination. Unconfirmed rows remain eligible until expiry. |
| `floven_journal_expired_total` or `floven_journal_rejected_total` increases | These rows left the journal without a successful delivery. An isolated row refusal also emits payload-free DLQ metadata. Check retention or the row contract and recover from the source if appropriate. |
| `floven_journal_full_total` increases | Free space outside the journal or increase the database cap and restart. Retry the refused request with its original IDs. |
| `floven_journal_errors_total` increases or `floven_journal_blocked` is 1 | Check disk health, permissions and available space. Stop the owner and preserve a copy before restarting to verify the journal. |
| `journal_target_or_contract_mismatch` | Restore the original destination and contract. Drain under that configuration before switching. |
| Missing file, integrity or checksum error, invalid database, or lock failure | Check for another owner. Stop writers and copy the entire directory, including markers and SQLite side files, before opening it. Restore a verified backup on a private volume, reconcile IDs and occurrence times with the source and verify a `FINAL` count. Never remove a marker or initialize over a suspect journal. |

Corruption checks can stop delivery. They cannot reconstruct lost bytes, detect every rollback to a valid older snapshot or recover a lost disk. Keep an independent source when that failure must be recoverable.

## Storage error handling

- **Transient 5xx / network errors:** exponential backoff with jitter + circuit breaker.
- **Permission, missing-table, or SQL errors:** fail fast at the channel level — never waste requests splitting a batch when ClickHouse credentials or DDL are broken.
- **Confirmed row-level errors:** binary-split the batch within a bounded attempt cap to isolate the poison row, send only that row's metadata to the payload-free DLQ, and write the valid rows.

By default, HTTP responses, logs, metrics, and DLQ entries never include raw event payloads or raw storage errors.

## Operational endpoints

| Endpoint | Behavior |
| --- | --- |
| `GET /health`, `GET /livez` | Process liveness (`200 OK`) |
| `GET /ready`, `GET /readyz` | Checks the journal worker for durable routes and ClickHouse for other bindings. A ready worker can still refuse an oversized append or a full disk. |
| `GET /metrics` | Prometheus counters & gauges per `(app, channel)` for delivery and queue activity |

On `SIGTERM` or `SIGINT`, stop accepting new HTTP connections and await `floven.close()` to drain memory queues within the shutdown deadline and close the stores. Durable routes retain outstanding work on disk. Signal handling belongs to the host application.

## Investigate a 422

Check `floven_http_422_total{app="default",channel="product",code="invalid_event"}` on the private metrics endpoint. Each response increments one series once. A rejected three-event request adds three to `floven_rejected_events_total` before enqueueing. A client that splits and resends the request can generate more responses.

| Code | Stage | What to check |
| --- | --- | --- |
| `invalid_json` | Decode | Verify UTF-8 and JSON encoding. Nothing was queued. |
| `invalid_event_count` | Batch | Check the request shape and `maxEvents`. Nothing was queued. |
| `invalid_event` | Contract | Reproduce the first failing zero-based `index` with synthetic properties. The entire batch was refused before enqueueing. |
| `invalid_row` | Storage | A `written` route isolated one or more refused rows. The response gives the first refused index. Other rows may already exist. Check the mapper, column types and row DLQ metadata before retrying. |

To observe individual refusals, import `createFloven` from `@floven/sdk/http` and use the [quickstart config](./getting-started.md). All three additions below are independent.

```ts
const receiver = createFloven(config, {
  onRejected({ app, channel, code, stage, count, index, event, version, reason, field, unknownFields }) {
    console.warn({ app, channel, code, stage, count, index, event, version, reason, field, unknownFields })
  },
})
```

The hook sees only recognized event and field names, bounded numeric versions, counts and enumerated reasons. Unknown keys become a count. An arbitrary contract failure can produce `validator`. No headers, event IDs, values or exception messages are forwarded. Avoid blocking synchronous work in callbacks. Up to 32 pending notifications per binding are allowed by default (`maxPendingRejections`). Watch `floven_rejection_notifications_dropped_total` and `floven_rejection_notification_errors_total`. Removing the callback stops future notifications. Counters still run.

### Sample safe examples

```ts
const receiver = createFloven(config, {
  samples: [{
    app: 'default', channel: 'product', codes: ['invalid_event'],
    reasons: ['wrong_type', 'unknown_field'], percent: 10, perMinute: 20, ttlMs: 900_000,
  }],
})
const examples = receiver.rejectionSamples('default', 'product')
```

A sampled record might say `field: 'plan', expected: 'string', actual: 'number'`. Set `percent: 100` for a local test and send the quickstart event with a synthetic numeric `plan`. The rolling minute cap still applies at 100 percent. A 0 percent rule stores nothing. Samples live in receiver memory until expiry or shutdown. Removing the rules disables sampling. Use the sample to write a test with invented values.

### Quarantine selected originals

A quarantined element is **sensitive and unmasked**. Enable this only where collection of rejected inputs is allowed. Choose an owner-only directory on a local POSIX filesystem, outside your web root and shared volumes. Protect the disk and backups. The optional SQLite entry point needs a runtime with `node:sqlite` (tested with Node 26 and Bun 1.5). The basic receiver has no SQLite dependency. Use one open handle per file and share it among receivers in the same process.

```ts
import { openQuarantine } from '@floven/sdk/quarantine'

const store = openQuarantine('./private/rejected')
const target = {
  app: 'default', channel: 'product', codes: ['invalid_event', 'invalid_row'],
} as const
const receiver = createFloven(config, {
  quarantine: {
    store, rules: [target], ttlMs: 24 * 60 * 60 * 1000,
    maxRecordBytes: 16_384, maxBytes: 16 * 1024 * 1024,
  },
})
```

Add `reasons: ['unsupported_version']` to an `invalid_event` rule to narrow capture. Quarantine saves the first failing element identified in the 422 response. Malformed JSON and invalid counts have no recoverable record. Confirmed row rejections after a `queued` or `durable` acknowledgement go through the writer's DLQ. The quarantine limit covers encoded records including metadata across the store. Allow additional space for SQLite pages and transaction files. Saving is best effort. `maxPendingRejections` also caps pending quarantine writes per app and channel. Monitor `floven_quarantine_saved_total`, `floven_quarantine_limited_total`, `floven_quarantine_errors_total` and the handle's `sweepErrors`. An application-supplied `QuarantineStore` must enforce the same expiry, capacity and claim semantics.

### Check and restore

Before replaying, deploy support for the refused version and keep the original app and channel. Run these server-side operations from an authenticated operator context. `from` is inclusive and `until` exclusive, both in epoch milliseconds of capture.

To reproduce this with the quickstart, enable quarantine and send a version 2 event to the default version 1 receiver.

```sh
at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
curl -i http://localhost:3221/v1/events \
  -H 'Content-Type: application/json' \
  -d "{\"event\":\"feature_used\",\"id\":\"quarantine-test\",\"occurredAt\":\"$at\",\"version\":2,\"properties\":{\"feature\":\"export\",\"plan\":\"pro\"}}"
```

Check for a 422 with `invalid_event` and verify the quarantine saved counter before restarting. Set `version: 2` and `upgrades: { 1: ({ event, properties }) => ({ event, properties }) }` in the quickstart's channel definition, keeping the same properties and table. Restart with the same quarantine directory. The preview below should report one eligible record on an empty test store.

```ts
const until = Date.now() + 1
const selection = { ...target, from: until - 3_600_000, until }
const preview = await receiver.replay(selection)
console.log(preview)
```

The preview runs the current parser, upgrades, age checks, field policy and mapper. It returns counts without inserting or consuming records. Use side-effect-free validators and mappers. Review `missingIdentity`, `invalid`, `expired` and `eligible`. After review, execute the same selection explicitly.

```ts
const report = await receiver.replay({ ...selection, execute: true })
console.log(report)
```

Replay claims each record exclusively. It preserves the original ID and time, skips missing or rewritten identities and sends prepared rows directly to the writer. Only confirmed writes remove originals. An ambiguous outcome stays eligible until its original expiry. Check `busy`, `unavailable` and `storageErrors` before repeating. A successful insert followed by a failed removal can cause a duplicate on retry. Verify the [metric and sorting key](./delivery.md#retry-a-lost-response).

### Delete or disable

```ts
const entries = await store.list('default', 'product') // Metadata only
if (entries[0]) await store.remove('default', entries[0].id)
// To purge a whole scope, choose one of these instead.
// await store.clear('default', 'product')
// await store.clear('default')
await receiver.close()
store.close()
```

The adapter hides expired entries immediately, sweeps on opening and saving, and deletes expired rows every minute while open. Keep a cleanup owner running or clear the store before disabling it. Disconnecting the store stops new captures and automatic cleanup in that process. The files remain on disk. Changing a TTL applies to future captures only. Neither the HTTP handler nor the CLI exposes quarantined bodies.

## Framework integration

Create the service with `createFloven(config)` from `@floven/sdk/http`. Pass a Web `Request` to `floven.fetch` to dispatch by configured URL and expose the operational endpoints. Use `floven.route(app, channel)` when the framework already dispatches by path. For a single-app config, the app name is `default`.

### Hono

Mount the channel handler and forward the Web request directly. Register operational routes separately if you need them.

```ts
import { Hono } from 'hono'
import { hono } from '@floven/sdk/adapters'
import { createFloven } from '@floven/sdk/http'
import config from './floven.config'

const floven = createFloven(config)
const ingest = floven.route('default', 'product')
const app = new Hono()

app.all('/v1/events', hono(ingest))
app.get('/readyz', (c) => floven.fetch(c.req.raw))
```

For rate limiting with a direct connection, use a handler such as `c => hono(ingest)(c, peerAddress(c))`, where `peerAddress` is your host adapter’s trusted socket address helper. Behind a trusted proxy, configure the channel to read the forwarded address.

### Node.js

Import `serveWeb` from `@floven/sdk/adapters` to stream the incoming request and supply the socket peer IP. Set `origin` to the receiver’s public origin so same-origin validation works behind a proxy.

```ts
import { createServer } from 'node:http'
import { createFloven } from '@floven/sdk/http'
import config from './floven.config'
import { serveWeb } from '@floven/sdk/adapters'

const floven = createFloven(config)
const server = createServer(serveWeb(floven.fetch, 'http://localhost:3221'))
server.listen(3221)

async function shutdown() {
  server.close()
  await floven.close()
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
```

### Fastify

Use the same Node adapter on a configured route. Forward the raw request before Fastify parses the body so Floven can apply its own body cap and validate the event. Fastify's `onClose` hook closes Floven when the host closes Fastify.

```ts
import Fastify from 'fastify'
import { createFloven } from '@floven/sdk/http'
import config from './floven.config'
import { fastify } from '@floven/sdk/adapters'

const app = Fastify()
const floven = createFloven(config)
const ingest = fastify(floven.route('default', 'product'), 'http://localhost:3221')

app.route({
  method: ['POST', 'OPTIONS'],
  url: '/v1/events',
  onRequest: ingest,
  handler: async () => {},
})
app.addHook('onClose', () => floven.close())
```

### Bun

Pass `bun(floven.fetch)` to `Bun.serve`. The adapter reads the socket peer IP directly from the server.

```ts
import { bun } from '@floven/sdk/adapters'
import { createFloven } from '@floven/sdk/http'
import config from './floven.config'

const floven = createFloven(config)
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 3221,
  fetch: bun(floven.fetch),
})

async function shutdown() {
  await server.stop()
  await floven.close()
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
```

### Elysia

Register `elysia(ingest)` with `{ parse: 'none' }` so Floven validates and caps the raw request body itself.

```ts
import { Elysia } from 'elysia'
import { elysia } from '@floven/sdk/adapters'
import { createFloven } from '@floven/sdk/http'
import config from './floven.config'

const floven = createFloven(config)
const ingest = floven.route('default', 'product')

const app = new Elysia()
  .all('/v1/events', elysia(ingest), { parse: 'none' })
  .get('/readyz', ({ request }) => floven.fetch(request))
  .listen(3221)
```

### Next.js and Nuxt

| Host | Integration |
| --- | --- |
| Next.js | Export `next(ingest)` as the relevant App Router route handlers, such as `POST` and `OPTIONS`. |
| Nuxt/Nitro | Use `nuxt(ingest, toWebRequest)` with your host’s event-to-Web-request function. |

Import the adapters from `@floven/sdk/adapters`. The Elysia, Next.js and Nuxt wrappers pass an empty request context. To supply a trusted socket address on those hosts, call the Floven handler directly with `{ clientAddress }`.
