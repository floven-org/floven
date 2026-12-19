# Quickstart

Track product feature usage (`feature_used` by plan) directly into your own ClickHouse — with strict property allowlists, a typed client, and a 90-day TTL.

For a quick local trial with a temporary database, use the [generated starter](./developer-workflow.md#scaffold-and-run-locally) in an empty project. The steps below build a persistent example by hand.

Install Floven in your project. This quickstart uses Bun for the example server.

```sh
npm install @floven/sdk
export CLICKHOUSE_URL=http://127.0.0.1:8123
```

Start a local ClickHouse instance with a database named `analytics`. Set `CLICKHOUSE_URL` to the HTTP endpoint, including credentials if required.

## 1. Define the channel

Save the shared channel declaration as `product.ts`:

<<< @/examples/product.ts

## 2. Configure ClickHouse and routes

Save this as `floven.config.ts` on the server (keep it out of client bundles). Both the CLI and the HTTP handler read the same config.

<<< @/examples/floven.config.ts

## 3. Push the schema

```sh
npx floven push
```

Floven compares the declaration with the live schema, validates and applies allowed DDL, and verifies the result. The CLI prints a JSON report. Running the command again with the same schema issues zero DDL. For reviewable SQL files in Git, use [`floven generate` and `floven migrate`](./schema-guardrails.md).

## 4. Mount the HTTP handler

Save this as `server.ts` next to your config and run `bun server.ts`. Apply schema changes with the CLI before starting the server. See [HTTP integration examples](./http-ingress.md#framework-integration) for Node.js, Hono, and Fastify.

<<< @/examples/server.ts

## 5. Track from the client

Import the channel declaration in client code. The relative URL assumes your page and ingestion endpoint share an origin. If your local frontend runs on a separate port, use an absolute endpoint URL and set `origins` on the public route to the exact origin of the frontend.

<<< @/examples/tracker.ts

Adding an undeclared field or invalid enum value fails at compile time:

```ts
await track('feature_used', {
  feature: 'export',
  plan: 'pro',
  email: 'user@example.com', // TypeScript error: unexpected property
})
```

## 6. Verify behavior

Send a sample directly to the local server.

```sh
curl -i http://localhost:3221/v1/events \
  -H 'Content-Type: application/json' \
  -d "{\"event\":\"feature_used\",\"id\":\"quickstart-1\",\"occurredAt\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"properties\":{\"feature\":\"export\",\"plan\":\"pro\"}}"
```

| Request | Result |
| --- | --- |
| `{ feature: 'export', plan: 'pro' }` | `202` queued in memory; flushed into `analytics.product` with server metadata. |
| Direct POST with `email` | `422` before queueing; value never enters logs or DLQ. |
| Direct POST with `plan: 'enterprise'` | `422` enum mismatch. |

## 7. Cap retention in CI

Keep your retention ceiling independent of the channel file and run it in CI before deploying:

<<< @/examples/policy.ts

Next, plan [what to track](./tracking.md), define a [journey](./journeys.md), or write a [metric with fixtures](./metrics.md). For native apps, see [generated clients](./clients.md).
