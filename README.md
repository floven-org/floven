# <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/floven-org/floven/main/docs/public/logo-dark.svg"><img src="https://raw.githubusercontent.com/floven-org/floven/main/docs/public/logo-light.svg" width="32" height="32" alt=""></picture> Floven

**One contract from `track()` to TTL.**

Define product events in TypeScript, collect them in your own app, and query your own ClickHouse tables. Floven checks that the fields and history your metrics need will still exist after a change.

Use your existing UI or BI tool. Floven runs in your application and ships no dashboard.

[Documentation](https://floven-org.github.io/floven/) · [Quickstart](https://floven-org.github.io/floven/getting-started.html)

## Try it locally

In a fresh project with Node.js and Bun installed, run the collector with a temporary embedded database.

```sh
npm install @floven/sdk
npm install -D chdb
npx floven init
npx floven dev
```

In a second terminal, run `bun floven.send.ts`, then `curl http://127.0.0.1:3221/metrics`. Look for `floven_written_events_total` after the queue flushes. Stopping the process discards the temporary database. For persistent data, follow the [ClickHouse quickstart](https://github.com/floven-org/floven/blob/main/docs/getting-started.md).

## A click rate of 8% or 20%?

A page has 100 impressions, 40 timed views and 8 clicks. Both percentages can be correct. Keep the denominator next to the event definition.

```ts
import { defineChannel, prop } from '@floven/sdk'
import { count, events, ratio, sum } from '@floven/sdk/metrics'

const block = prop.enum(['hero', 'pricing', 'reviews'])
const blocks = defineChannel('blocks', {
  retention: '30d',
  events: {
    seen: { block },
    viewed: { block, ms: prop.duration('ms') },
    clicked: { block },
  },
})

const e = events(blocks)
const metrics = {
  clicksPerImpression: ratio(count(e.clicked), count(e.seen)),
  clicksPerSpan: ratio(count(e.clicked), count(e.viewed)),
  totalVisibleMs: sum(e.viewed, 'ms'),
}
```

[Track several blocks on one page](https://github.com/floven-org/floven/blob/main/docs/metrics.md). Each timer runs independently. Hiding the page ends the active spans. Returning to the page starts a new span for each block that meets the visibility threshold again.

## Run it in your app

Add the channel and named metrics to [your server config](https://github.com/floven-org/floven/blob/main/docs/examples/metrics.ts). Mount `createFloven(config).fetch` and send typed events from the browser. The CLI and server share the same configuration.

```sh
npx floven check
npx floven push
npx floven doctor
npx floven explain totalVisibleMs
npx floven query totalVisibleMs --group-by block --last 7d --run
```

Omit `--run` to inspect the SQL. For production review, use `floven generate` and `floven migrate`. [One service can host several apps](https://github.com/floven-org/floven/blob/main/docs/apps.md) with separate databases, separate tables, or an explicitly shared table with a server-assigned app ID.

## Catch a broken number before release

- A 30-day return metric depends on more than 14 days of history. `floven check` rejects that configuration.
- A mapper swaps two outcomes. The overall percentage stays unchanged. `verifyRows` reports which synthetic examples changed.
- A retry repeats a delivery. `query.replay()` checks the mapper and runs the calculation on synthetic data in ClickHouse without writing to your tables.

## Entry points

| Import | Purpose |
| --- | --- |
| `@floven/sdk` | Typed channels, trackers, Standard Schema adapters, configuration and buffered delivery |
| `@floven/sdk/tracking` | Visibility, durations, impressions, clicks, engagement and explicit measurements |
| `@floven/sdk/tracking/react`, `@floven/sdk/tracking/vue`, `@floven/sdk/tracking/native` | Framework lifecycles and cleanup |
| `@floven/sdk/tracking/indexeddb`, `@floven/sdk/tracking/async-storage` | Persistent queues for browsers and React Native |
| `@floven/sdk/tracking/event-queue` | Connect a tracking store to a generated TypeScript client |
| `@floven/sdk/adapters` | Node HTTP and framework adapters |
| `@floven/sdk/local` | Temporary embedded ClickHouse for local development |
| `@floven/sdk/operations` | Connection checks, table inventory and storage estimates |
| `@floven/sdk/metrics` | Formulas, distributions, journeys, SQL, time comparisons and fixture replay |
| `@floven/sdk/http` | `createFloven`, per-channel routes, rejection diagnostics, health checks and Prometheus metrics |
| `@floven/sdk/quarantine` | Private storage for selected rejected events and controlled replay |
| `@floven/sdk/wal` | Optional SQLite journal for durable HTTP acknowledgement |
| `@floven/sdk/schema` | DDL, retention policies, verification and migrations |
| `@floven/sdk/codegen` | TypeScript, Swift, Kotlin, Dart, Go, Rust and JSON Schema generation |
| `@floven/sdk/check` | Contract snapshots, compatibility and metric checks |
| `@floven/sdk/store`, `@floven/sdk/sql`, `@floven/sdk/dlq`, `@floven/sdk/kafka` | Storage, SQL helpers, diagnostic sinks and pull-based processing |

See [delivery guarantees](https://floven-org.github.io/floven/delivery.html) for queue deletion, lost acknowledgements, and the limits of deduplication. The [platform guides](https://floven-org.github.io/floven/clients.html#persistent-queues) cover Swift, Android, Flutter, IndexedDB and React Native. The [HTTP guide](https://floven-org.github.io/floven/http-ingress.html#investigate-a-422) covers safe diagnostics and opt-in quarantine.

By default, a public HTTP `202` means queued in memory. A crash before flush can lose those events. An optional [local journal](https://floven-org.github.io/floven/http-ingress.html#durable-http-acknowledgement) returns `202` with `durable: true` after committing to disk. Use a bearer route with written acknowledgement for an outbox. A direct POST with undeclared properties receives `422` before queueing.

[Quickstart](https://github.com/floven-org/floven/blob/main/docs/getting-started.md) · [Tracking](https://github.com/floven-org/floven/blob/main/docs/tracking.md) · [Journeys](https://github.com/floven-org/floven/blob/main/docs/journeys.md) · [Clients & Codegen](https://github.com/floven-org/floven/blob/main/docs/clients.md) · [Kafka & DLQ](https://github.com/floven-org/floven/blob/main/docs/kafka.md) · [CLI](https://github.com/floven-org/floven/blob/main/docs/developer-workflow.md) · [Alternatives](https://github.com/floven-org/floven/blob/main/docs/alternatives.md) · [MIT](https://github.com/floven-org/floven/blob/main/LICENSE)
