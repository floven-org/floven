# Choosing an approach

Pick the smallest tool that solves your actual problem. Several solid projects already cover parts of the TypeScript + ClickHouse stack:

| If you need… | Look at | Trade-off vs. Floven |
| --- | --- | --- |
| Just a driver + validator | [`@clickhouse/client`](https://clickhouse.com/docs/integrations/javascript) + [Zod](https://zod.dev/api#zstrictobject) | Great for one small script; once you need batching, retries, circuit breaking, DLQ, rate limiting, metrics, and TTL CI guards, you end up rebuilding Floven. |
| Ready-made self-hosted dashboard | [Trackpaw](https://github.com/arponsd/trackpaw) / OpenPanel / PostHog | Gives you charts out of the box, but brings its own data model and extra services. Floven intentionally skips the UI so you keep full ownership of your ClickHouse tables. |
| Type-safe ClickHouse `SELECT` queries | [hypequery](https://github.com/hypequery/hypequery) | Supports typed datasets, derived measures and tenant-scoped reads. Floven connects named metrics to the event contract, row mapper and TTL. You can also query Floven tables using hypequery. |
| General ClickHouse DDL migrations | [chkit](https://chkit.obsessiondb.com/cli/overview/) | Manages table DDL, but does not type client trackers, validate HTTP events, or catch `Map`-property drift. |
| Enterprise tracking-plan governance | [Avo](https://www.avo.app/docs/workflow/review) / [RudderStack](https://www.rudderstack.com/docs/rudder-cli/ruddertyper-v2/) / [Snowplow](https://docs.snowplow.io/docs/destinations/forwarding-events/integrations/clickhouse/) | Full SaaS / pipeline platforms for large orgs; heavier than an embedded npm package. |

## Where Floven fits

Floven sits in the middle: **simpler than rolling your own ingestion pipeline**, and **lighter and more flexible than adopting a hosted or multi-container analytics platform**.

One TypeScript file defines what you collect and how long you keep it — powering your client tracker, HTTP validation, ClickHouse DDL, and PR checks in a single npm package.
