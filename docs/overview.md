# What is Floven?

Floven is an embedded TypeScript SDK for teams that already run ClickHouse. It keeps your client tracker, server validation, and ClickHouse retention rules in sync from a single file.

## One contract from `track()` to TTL

Suppose you want to measure empty searches. The search channel allows one boolean (`hasResults`) and sets a 30-day TTL. If someone tries to send the search query text:

- **In the editor**, the typed tracker rejects unknown properties at compile time.
- **On the server**, direct HTTP requests from older apps or scripts get `422` before anything enters the queue.
- **In CI**, an independent schema policy verifies the generated ClickHouse DDL and retention limits.
- **In ClickHouse**, data lands in plain tables you own and query however you like.

## Test the metrics you report

Even with a valid event contract, a mapping change can turn a real empty-search rate into zero. Define [metrics](./metrics.md) and assert expected results with synthetic events. For ordered product flows, define [journeys](./journeys.md) from your existing events. Run `floven check` to find journeys that require more history than your retention policy allows.

## Fast locally, reviewable in production

Point `floven.config.ts` at a local ClickHouse and run `floven push` to apply schema changes in one command. For production deployments, [generate reviewable SQL migrations](./schema-guardrails.md) and apply them behind an explicit gate.

## Keep events available for retry

[Persistent client queues](./clients.md#persistent-queues) can retry the same event after a reload or app restart. Choose [what the HTTP acknowledgement confirms](./delivery.md) for each route. Use the [422 diagnostics](./http-ingress.md#investigate-a-422) to identify the contract failure and an optional quarantine to replay selected originals after a fix.

## Where it runs

Floven runs inside your existing Bun or Node.js process through standard Web `Request` / `Response` handlers — no separate collector, Kafka, or Redis required. [Host multiple apps](./apps.md) in one service or deploy each product independently.

## When to use it

Use Floven when you want to own your ClickHouse tables and enforce strict privacy and retention rules without maintaining custom batching, retries, DLQ, and migration guards in every service. If a raw driver or a full hosted dashboard fits better, see [Choosing an approach](./alternatives.md).
