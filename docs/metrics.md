# Metrics from your own events

A promotion can have 100 impressions, 40 timed views and 8 clicks. Clicks per impression is 8%, while clicks per view is 20%. Both answers are useful. Name the denominator in code so a reviewer can tell which one a change affects.

## Measure several blocks independently

Save this shared channel as `blocks.ts`. It records a block name and elapsed milliseconds. It needs no user ID, text, DOM selector or page URL.

<<< @/examples/blocks.ts

Save this browser module as `watch.ts`. The same tracker serves every mounted block. Each registration keeps a separate timer. A block seen twice can contribute two spans and one impression.

<<< @/examples/watch.ts

```ts
import { watchBlock, closeTracking } from './watch'

const stopHero = watchBlock(document.querySelector('#hero')!, 'hero')
const stopPricing = watchBlock(document.querySelector('#pricing')!, 'pricing')
const stopReviews = watchBlock(document.querySelector('#reviews')!, 'reviews')

// Call stopHero() when unmounting the hero or before recycling its DOM node.
// On page teardown, await closeTracking() to stop all remaining registrations.
```

If two blocks are visible for the same five seconds, each gets five seconds. Adding their totals gives ten block-seconds. Session time is a different measurement. See [tracking](./tracking.md) for foreground behavior and delivery limits.

Save this server module as `floven.config.ts`. Start with the local database and handler from the [quickstart](./getting-started.md).

<<< @/examples/metrics.ts

```sh
npx floven check
npx floven push
npx floven query totalVisibleMs --group-by block --last 7d
npx floven query clicksPerImpression --group-by block --last 7d --run
```

By default `query` returns SQL in a JSON report without contacting ClickHouse. Use `--run` to read results. You can pass `--interval hour`, `--compare`, a fixed `--now` ISO timestamp, and a comma-separated list of properties to `--group-by`. Select `--app` when a service has several apps.

## Compose a report

```ts
import { resolveConfig } from '@floven/sdk'
import { analytics } from '@floven/sdk/metrics'
import { createStore } from '@floven/sdk/store'
import config from './floven.config'

const [binding] = resolveConfig(config)
const store = createStore(binding!)
const report = analytics(binding!)
  .query(config.metrics.totalVisibleMs)
  .groupBy('block')
  .last('7d')
  .interval('day')
  .compare('previous')

try {
  console.log(report.toSQL())
  console.table(await report.run(store))
} finally {
  await store.close?.()
}
```

Each row has `segment` (strings in grouping order), `bucket` (UTC start), `period` (current or previous) and `value`. An empty group has no row. A zero denominator yields `null`. A ratio is a fraction and can exceed one when several clicks follow a single impression. For ordered conversions by person, use a [funnel](./journeys.md).

## Building blocks

Start with `const e = events(blocks)`. Filter a selector with `e.viewed.where({ block: 'pricing' })`. An object matches all given properties by equality. For a numeric threshold and a set of blocks, use `e.viewed.where(and(gte('ms', 1000), oneOf('block', ['hero', 'pricing'])))`. Import the operators from `@floven/sdk/metrics`.

Scalar formulas can combine channels in one app on the same ClickHouse connection. Pass the app’s bindings to `analytics(bindings).query('metricName')`. Each referenced channel needs a distinct table. The shortest available history limits the query. Ordered journeys use one channel. Queries use ClickHouse FINAL and filter by retention class and, for shared tables, the server-assigned app ID.

| Expression | Result |
| --- | --- |
| `count(e.seen)`, `distinct(e.seen, 'block')` | Event count or exact distinct values |
| `sum(e.viewed, 'ms')`, `avg`, `min`, `max` | Aggregate over present integer values |
| `percentile(e.viewed, 'ms', 0.95)`, `median` | Exact quantile, with median at 0.5 |
| `correlation(event, 'ms', 'progress')` | Pearson correlation of two numeric fields on one event |
| `formula(ratio(clicks, views), '*', 100)` | Arithmetic over scalar metrics and constants with `+`, `-`, `*`, `/` |
| `convert(sum(e.viewed, 'ms'), 'ms', 's')` | Visible time in seconds |
| `metricRef('totalVisibleMs')` | Reference to a named scalar metric in this app |
| `top(e.seen, 'block', 5)` | Up to five value/count pairs by decreasing count |
| `distribution(e.seen, 'block')` | Value/count pairs sorted by value, up to 100 by default |
| `histogram(e.viewed, 'ms', 1000)` | Lower bound/count pairs for 1,000 ms bins, up to 100 by default |

Time ranges end at the supplied clock, exclusive. `last('7d')` is exactly seven 24-hour spans. Intervals (`minute`, `hour`, `day`, `week`) start at the beginning of that range and must divide it evenly. Both periods together must fit the selected TTL. If omitted, the range uses all available TTL, split equally for comparisons.

Use `.interval('day').rolling('7d')` for trailing seven-bucket windows or `.interval('day').cumulative()` for totals since the selection started. The first windows cover only the available buckets. Floven expands events into the matching buckets before aggregating, so distinct counts and percentiles stay meaningful. Windows are limited to 366 buckets and apply to aggregates and breakdowns. Large exact distributions, paths and long windows can be expensive. Inspect SQL before deploying high-volume queries.

## Check what the data can support

`floven check` validates named metrics in the app configuration against event names, field types, allowed filter values, required identity properties and the selected retention class. A 30-day return metric with a 14-day TTL produces `metric_insufficient_history` with the required and available durations in seconds. A return cohort needs history beyond the return threshold. The check does not extend storage automatically.

Run `floven describe > approved.json` and use `floven check --against approved.json` in review. A changed formula produces a `metric_changed` review issue even if the DDL is unchanged. Review snapshots and SQL as source code. Filter literals belong to the metric definition, so keep secrets and personal data out of them.

## Replay a calculation without writing data

Use small synthetic fixtures. Pass an explicit clock after the last fixture. The example below uses the binding and store from the report above, before closing the store.

```ts
const now = '2026-01-02T00:00:00Z'
const span = {
  input: {
    id: 'test-1', event: 'viewed', occurredAt: '2026-01-01T12:00:00Z',
    properties: { block: 'hero', ms: 800 },
  },
  now,
  expected: { block: 'hero', ms: '800' },
}

const result = await analytics(binding!, () => new Date(now))
  .query(config.metrics.totalVisibleMs)
  .last('1d')
  .replay(store, [span, span])

if (result[0]?.value !== 800) throw new Error('Duplicate span counted')
```

`replay` first [checks the mapper and replay keys](./journeys.md#verify-the-rows-that-feed-a-journey) locally. It then sends a read-only ClickHouse query containing the deduplicated synthetic values, without reading or modifying your event tables. Use synthetic values only, since SQL can appear in database logs. For offline row checks, use `verifyRows` or add `expected` to [CI fixtures](./developer-workflow.md).
