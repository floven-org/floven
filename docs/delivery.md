# What a successful delivery means

Pick the acknowledgement that matches the point where your sender can delete its copy. An offline phone, the HTTP receiver and ClickHouse each have a separate failure boundary.

| Milestone | Confirmed | Remaining risk |
| --- | --- | --- |
| Client `queued` with a persistent adapter | The local store acknowledged the snapshot. | Expiry, storage eviction, consent revocation or a permanent rejection can remove it. |
| HTTP 202 with `queued` | The receiver validated the whole request and accepted it into memory. | A process crash before the insert can lose it. |
| HTTP 202 with [`durable: true`](./http-ingress.md#durable-http-acknowledgement) | The receiver committed the whole request on its local disk. | Restart with the same disk and configuration. Expiry, row refusal or disk loss can prevent delivery. |
| HTTP 200 with `written` | ClickHouse confirmed the request's rows. | A lost response may lead to another insert. |
| A query with `FINAL` | ClickHouse reconciles versions with the same sorting key. | Changing the key or partition can leave two events. |

The built-in client removes accepted items after the transport returns success. Both 202 and 200 count as success. A permanent rejection also leaves the queue, with a diagnostic signal. A timeout, lost response, 429 or temporary 5xx keeps the original bytes for retry. Durability on the client ends when the record is removed. Floven makes no exactly-once guarantee.

## Retry a lost response

Start with the [quickstart](./getting-started.md). In `floven.config.ts`, add the metric and update the public route. Restart the server with this configuration.

```ts
import { defineConfig } from '@floven/sdk'
import { count, events } from '@floven/sdk/metrics'
import { product } from './product'

export default defineConfig({
  target: 'local',
  clickhouse: process.env.CLICKHOUSE_URL!,
  database: 'analytics',
  channels: [product.public('/v1/events', { acknowledgement: 'written' })],
  metrics: { uses: count(events(product).feature_used) },
})
```

On an empty local table, post the same body twice. Discard the first response to simulate a sender that missed the acknowledgement. The second request retains the ID and occurrence time.

```sh
at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
body="{\"event\":\"feature_used\",\"id\":\"use-42\",\"occurredAt\":\"$at\",\"properties\":{\"feature\":\"export\",\"plan\":\"pro\"}}"
curl -fsS http://localhost:3221/v1/events -H 'Content-Type: application/json' -d "$body" >/dev/null
curl -fsS http://localhost:3221/v1/events -H 'Content-Type: application/json' -d "$body"
npx floven query uses --last 1d --run
```

The metric returns 1. Confirm with `SELECT count() FROM analytics.product FINAL WHERE event_id = 'use-42'`. The default table uses `(occurred_at, event_id)` and partitions by event month. Shared tables include the app in the key. A newly minted ID creates a second event. A second call to the typed tracker normally mints a new ID, so retry the queued body.

## Check the history behind a metric

Save this as `history.config.ts` and run `npx floven check --config history.config.ts`. The check reports `metric_insufficient_history` for 30 days (2,592,000 seconds) of required history and 14 days (1,209,600 seconds) available. Choose a shorter measurement window or review the retention policy before extending it. Increasing a TTL cannot restore deleted history.

<<< @/examples/history.config.ts

## Choose where to keep a copy

- **Older event contracts.** Each channel has its own contract version, independent of the Floven SDK release. If you change a channel from version 1 to 2, [configure the receiver to upgrade version 1 events](./clients.md#safe-rollouts) before deploying updated clients. Keep the upgrade in place while older clients can still send or retry queued events. Enabling queues or diagnostics alone requires no changes to the contract version or ClickHouse table.
- **Field policy.** `prop.mask(prop.string())` replaces a label with `[masked]`. `prop.hash(prop.string())` uses the server key for a stable pseudonym. Declare the fields explicitly. A sensitive value can still appear inside an allowed string. The device queue and an opted-in quarantine can hold the original before these policies run.
- **Transactional outbox.** Save the event alongside an order in the same database transaction. A server worker POSTs the saved body to a bearer route with written acknowledgement. Delete after 200 and reuse the same ID and time after a timeout. Keep the bearer token out of the app.
- **Kafka.** If the source is a topic, commit the offset after the consumer's [delivery decision](./kafka.md). A crash before commit may repeat the insert. Retained broker records can support another read. A DLQ entry contains the app, channel and failure category, without the original payload.
- **Investigating refusals.** Start with [HTTP 422 counters](./http-ingress.md#investigate-a-422). Metadata and sanitized samples cannot reconstruct an event. Only an explicitly enabled quarantine captures eligible refusals for replay.

The public route defaults to `queued` and a bearer route defaults to `written`. Drain any durable journal before removing the override to restore those defaults. Use a [platform queue](./clients.md#persistent-queues) for offline storage. Disabling an adapter stops its delivery loop and leaves existing saved data in that store. Purge before disconnecting it if you need deletion.
