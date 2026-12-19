# HTTP ingress & delivery

A route controls **who** can send events and **when** a request is acknowledged. In a [multi-app service](./apps.md), Floven resolves the app and channel from the route before checking credentials or queueing.

<FlovenDiagram name="delivery" caption="BufferedIngest bounds the HTTP push queue. BatchWriter handles retries, circuit breaking, row-level splitting, and the payload-free dead-letter queue." />

## Public ingress

Configure `channel.public(path, options)` for browsers and mobile clients. Same-origin browser requests work without an allowlist. For cross-origin browsers, pass exact origins in `origins`. Floven checks the origin, CORS preflight, body byte cap, event count, rate limit, and event contract before queueing.

| Status | Meaning |
| --- | --- |
| `202` | Validated and queued in memory. A hard crash (`SIGKILL`/OOM) before flush can lose queued events. |
| `403` | Disallowed browser `Origin`. |
| `413` | Request exceeds `bodyLimit`. |
| `422` | Invalid payload, unexpected property, or too many events. Rejected atomically before queueing. |
| `429` | Per-client rate limit exceeded (`Retry-After` set). |
| `503` | Queue at capacity (backpressure) or service draining. |

Set `trustProxy: true` only behind a trusted reverse proxy before reading `X-Forwarded-For`.

## Authenticated relay

Configure `channel.bearer(path, { token })` for server-to-server delivery and transactional outboxes. This route defaults to written acknowledgement.

- Constant-time (`timingSafeEqual`) Bearer token verification (`401` on mismatch).
- Waits for ClickHouse confirmation of **the specific rows belonging to that request** (safe under concurrent flushes).
- Returns `503` on transient or unknown storage outcomes so the caller's outbox retries safely with the same event identity.

## Storage error handling

- **Transient 5xx / network errors:** exponential backoff with jitter + circuit breaker.
- **Permission, missing-table, or SQL errors:** fail fast at the channel level — never waste requests splitting a batch when ClickHouse credentials or DDL are broken.
- **Confirmed row-level errors:** binary-split the batch within a bounded attempt cap to isolate the poison row, send only that row's metadata to the payload-free DLQ, and write the valid rows.

By default, HTTP responses, logs, metrics, and DLQ entries never include raw event payloads or raw storage errors.

## Operational endpoints

| Endpoint | Behavior |
| --- | --- |
| `GET /health`, `GET /livez` | Process liveness (`200 OK`) |
| `GET /ready`, `GET /readyz` | Live ClickHouse readiness check (`200` or `503`) |
| `GET /metrics` | Prometheus counters & gauges per `(app, channel)` for delivery and queue activity |

On `SIGTERM` or `SIGINT`, stop accepting new HTTP connections and await `floven.close()` to drain pending batches within the configured shutdown deadline and close the stores. Signal handling belongs to the host application.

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
