# Schema guardrails & CI

Floven checks three layers independently: **what events collect**, **what SQL migrations do**, and **what is live in ClickHouse**.

## Review event changes in PRs

Adding a property inside a ClickHouse `Map` column produces zero SQL diff — a database review alone misses it. `floven check --against released-contract.json` compares the current contract with a previously saved `floven describe` report:

```diff
  search.search_completed
+ locale        enum(en, de, fr)    New required field
  BREAKING      Existing clients omit locale
  Retention     30d (unchanged)
  ClickHouse    No DDL changes
```

## Typed columns and field protection

Use `hybrid` to move frequently queried fields into native ClickHouse columns.
Other declared properties stay in the map. The default layout keeps all properties in the map.

```ts
import { defineChannel, prop } from '@floven/sdk'

const jobs = defineChannel('jobs', {
  retention: '30d',
  storage: {
    mode: 'hybrid',
    columns: {
      duration: 'Nullable(UInt32)',
      source: 'Nullable(String)',
      tags: 'Array(String)',
    },
  },
  events: {
    finished: {
      duration: prop.optional(prop.duration('ms')),
      source: prop.maxAgeAtIngest(prop.string(32), '1d'),
      tags: prop.array(prop.string(24), { maxItems: 8 }),
      result: prop.enum(['success', 'failure']),
    },
  },
})
```

With `mode: 'columns'`, declare a column for every property of every event,
including optional properties. Floven rejects incomplete layouts at channel
definition time. The standard envelope still includes an empty `properties` map.

Floven applies masking, hashing and field age limits before selecting the storage
location. Store masked values and hashes in string columns. Apply these rules to
the entire array when protecting a list. Choose a nullable column when a missing
or expired value must remain distinct from zero or an empty string. In this
example a missing duration is excluded from an average, while zero is counted.

Existing rows keep their original representation. Review the schema before
switching an existing table to a different layout. A new column declaration
does not migrate or protect historical values.

## Policy checks on DDL

In the [quickstart](./getting-started.md), the channel declares a 90-day TTL while CI enforces a 180-day ceiling via `defaultPrivacySchemaPolicy`. Raising the channel to 365 days fails CI before deployment.

By default, `defaultPrivacySchemaPolicy` enforces:
- required envelope columns (`event_id`, `event_name`, `occurred_at`, `received_at`, `retention_class`, and `properties`);
- rejection of forbidden PII / free-text column names (`email`, `ip`, `phone`, `query_text`, `free_text`, `lat`/`lng`, `user_id`);
- `ReplacingMergeTree(received_at)` and monthly partitioning on `occurred_at`;
- bounded TTL on every retention class;
- single-statement, single-table `ALTER TABLE ... MODIFY TTL` rules.

## Fast local workflow: `floven push`

```sh
floven push
```

Reads `floven.config.ts`, compares the declaration with ClickHouse, validates the plan, applies allowed DDL, and verifies the live table. Repeating `floven push` with no changes issues zero DDL. In multi-app configs, pass `--app <name>`.

## Reviewed production workflow: `generate` → `migrate`

```sh
floven generate
floven schema verify
floven check --against released-contract.json
# Review generated SQL and snapshot in Git
floven migrate
floven schema live-verify
```

- `floven generate` writes SQL files, SHA-256 checksums, and the updated snapshot without touching ClickHouse.
- `floven migrate` (or `floven schema apply`) applies pending approved files.
- Starting the HTTP server **never** runs migrations.
- Production writes require `ALLOW_CLICKHOUSE_SCHEMA_APPLY=1` and `CLICKHOUSE_DDL_EXECUTOR`.
- Missing declarations never trigger destructive `DROP` statements, and shortening a TTL requires explicit approval.

## Retries, deduplication, and TTL

`ReplacingMergeTree(received_at)` deduplicates on the full `ORDER BY` key. Keep the event ID, sorting key, and partition stable across retries, and query with `FINAL` when you need deterministic deduplication before background merges complete.

TTL is anchored to `occurred_at`, so retrying a delivery on day 29 never restarts a 30-day retention clock. Because ClickHouse removes expired parts asynchronously during merges, filter by `occurred_at` in queries if expired rows must disappear immediately.
