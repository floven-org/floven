# CLI

Every command reads `floven.config.ts` by default (override with `--config FILE`). Results are formatted JSON by default; pass `--json` for compact single-line JSON. In a multi-app project, pass `--app NAME` (and optionally `--channel NAME`) to narrow the target.

## Check a live connection

If the config reads credentials from the environment, start the CLI with the same settings as your server. For a project using a local `.env` file, choose the command for your runtime.

```sh
node --env-file=.env node_modules/.bin/floven schema live-verify --json
bun --env-file=.env node_modules/.bin/floven schema live-verify --json
```

Floven leaves file loading to the runtime. Keep credentials out of version control. On failure, check the exit status and read the JSON on stderr. The `stage` identifies the operation, for example `schema.plan`, `schema.live-verify` or `query.run`.

| Error | Next step |
| --- | --- |
| `clickhouse_authentication_failed` | Check which credentials the process loaded. |
| `clickhouse_unreachable` | Check DNS, port and connectivity from the CLI host. |
| `schema_mismatch` | Compare the deployed table with the contract and migration history. |
| `operation_failed` | Check server logs. The CLI suppresses raw driver errors and response bodies. |

A query without `--run` still prints the SQL preview.

## Complete CLI reference

| Command | Purpose |
| --- | --- |
| `floven init [--framework NAME] [--dir PATH] [--ci]` | Scaffold editable config, channel, server, sender, and optional GitHub Actions CI workflow. |
| `floven dev [--port 3221] [--config FILE]` | Run local collector on loopback backed by a temporary embedded `chdb` database. |
| `floven describe [--app NAME] [--channel NAME]` | Print the resolved contract (events, properties, retention classes) for snapshots and reviews. |
| `floven inspect EVENT --input FILE [--now ISO]` | Validate a sample JSON event locally and show the mapped ClickHouse row and TTL. |
| `floven check [--against SNAPSHOT] [--fixtures FILE]` | Validate metrics, retention, schema policy, contract compatibility, and release fixtures. |
| `floven diff --against SNAPSHOT [--fixtures FILE]` | Detailed compatibility report including affected named metrics and per-fixture results. |
| `floven explain NAME [--app NAME]` | Show a named metric's event sources, fields, retention requirements, and dependencies. |
| `floven query NAME [--last 7d] [--group-by FIELD] [--interval day] [--compare] [--run]` | Preview generated ClickHouse SQL for a named metric, or execute it with `--run`. |
| `floven codegen --target TARGET --out DIR [--app NAME] [--channel NAME]` | Generate typed clients (`all`, `typescript`, `swift`, `kotlin`, `dart`, `go`, `rust`, `json-schema`) and `contract.json`. See [Clients & codegen](./clients.md). |
| `floven push [--app NAME] [--allow-ttl-shortening]` | Sync declared ClickHouse schema locally in one step (no DDL issued when already up to date). |
| `floven generate [--dir migrations] [--app NAME]` | Write reviewable SQL migration files, SHA-256 checksums, and baseline snapshot without connecting. |
| `floven migrate [--dir migrations] [--app NAME] [--allow-ttl-shortening]` | Apply pending approved migration files to ClickHouse. |
| `floven schema verify \| plan \| live-verify \| apply` | Low-level schema policy check, diff plan, live table verification, and guarded apply. |
| `floven doctor [--app NAME] [--channel NAME]` | Verify ClickHouse connectivity, deployed schema, and table-level `SELECT`/`INSERT` grants. |
| `floven estimate --events-per-day COUNT [--app NAME] [--channel NAME]` | Project ClickHouse disk usage from active `system.parts` and configured retention. |
| `floven pull [--out FILE] [--app NAME]` | Inventory visible ClickHouse tables, engines, columns, and matching Floven policies. |

Production schema writes (`push`, `migrate`, `schema apply`) require explicit authorization via `ALLOW_CLICKHOUSE_SCHEMA_APPLY=1` and `CLICKHOUSE_DDL_EXECUTOR`.

## Bring your own Zod or Valibot schema

Already define events with Zod or Valibot? Pass any strict [Standard Schema](https://standardschema.dev/) directly to `defineChannel`:

```ts
import { defineChannel } from '@floven/sdk'
import { z } from 'zod'

export const search = defineChannel('search', {
  retention: '30d',
  events: {
    search_completed: z.strictObject({ hasResults: z.boolean() }),
  },
})
```

The shorthand `retention: '30d'` sets the production TTL. If a custom transform cannot be introspected for DDL generation, Floven tells you which mapping to supply instead of guessing column types or silently dropping fields.

## Three core commands

| Command | Question answered |
| --- | --- |
| `floven describe` | What events, properties, and retention classes does this project collect? |
| `floven inspect search_completed --input sample.json` | Does this event pass? What row and TTL will hit ClickHouse? |
| `floven check [--against SNAPSHOT] [--fixtures FILE]` | Does this change violate schema policy, break contract compatibility, or reject client fixtures? |

`inspect` runs locally and reports field names, types, and TTL metadata. Pass `--now <ISO timestamp>` to pin the validation clock for replay.

## Catch breaking mobile changes before release

Save the approved release description in Git with `floven describe > released-contract.json`. Store synthetic release payloads as a JSON array of objects with `label`, `channel`, `input` (the full event envelope), `now` (an ISO timestamp), and an optional `app`.

```sh
floven check --against released-contract.json --fixtures client-fixtures.json
```

For example, making `locale` required can produce a `required_field_added` issue for the server and a `fixture_rejected` issue for an older payload. Check returns a nonzero exit status for incompatible contracts, rejected fixtures, and policy failures. Add an optional `expected` map of stored string properties to check the mapped row and its replay identity. A bare `floven check` validates named metrics and schema policy and reports the snapshot and fixtures as unavailable.

## Query a named metric

Use `floven query NAME --last 7d` to preview SQL, then add `--run` to read results. The [metrics guide](./metrics.md) shows a complete example and how to test a formula on synthetic rows.

## Machine-readable output for CI and agents

CLI results are JSON by default. Pass `--json` for compact JSON. The `check` report includes issue codes and paths, fixture and snapshot statuses, and rollout and rollback guidance. CLI errors are written to stderr.

## Scaffold and run locally

`floven init` creates editable event, config, server adapter, and sender examples in the current directory. Use `--dir PATH` to choose another directory and `--framework node|bun|hono|fastify|elysia|next|nuxt` to override project detection. Existing files are preserved, and the JSON report lists the files created and preserved.

Install `chdb` as a development dependency, then run `floven dev` from the project directory. It serves ingestion on loopback using a temporary embedded ClickHouse database. It prints the listening origin as JSON, defaults to port 3221, accepts `--port PORT`, and shuts down on SIGINT or SIGTERM. Pass `--config FILE` to load a different config.

In an empty project with Node.js and Bun installed, run these commands.

```sh
npm install @floven/sdk
npm install -D chdb
npx floven init
npx floven dev
```

In another terminal, run `bun floven.send.ts` and check the collector with `curl http://127.0.0.1:3221/metrics`. Allow one flush interval for `floven_written_events_total` to increase. The counters describe delivery. Stopping the process deletes its temporary database.

Commands such as `query --run`, `push` and `doctor` always target the configured ClickHouse server. To query your samples across processes, create the configured database, run `npx floven push`, and start the generated server instead of `dev`. For the Bun example, use `bun floven.server.ts`, send the sample again and run `npx floven query uses --last 1d --run` after the flush.

## Review impact on named metrics

`floven diff --against released-contract.json --fixtures client-fixtures.json` adds affected named metrics and individual fixture acceptance to the compatibility report. `floven explain NAME` shows a metric's event sources, fields, retention, deduplication keys, and direct and indirect references. Both run locally. In a multi-app project, pass `--app NAME` for a named query or explanation. The metric can use any channel bound to that app.

Run `floven init --ci` to scaffold a Bun-based GitHub Actions review. Commit a baseline prepared with `floven describe > floven.snapshot.json` before enabling the review. The workflow compares the PR's contract with the snapshot on the base commit and reports the diff in the job summary.

## Inspect a configured ClickHouse target

These commands read ClickHouse over the configured connection and accept `--app NAME` to limit the scope.

| Command | Result |
| --- | --- |
| `floven doctor [--channel NAME]` | Verifies connectivity and the deployed schema against the contract. Checks current table-level SELECT and INSERT grants without attempting a write. A failed check produces a nonzero exit status. |
| `floven estimate --events-per-day COUNT [--channel NAME]` | Reads compressed and uncompressed bytes, disk bytes, and physical row counts from visible active `system.parts`. Projects disk bytes from the measured disk bytes per row, daily traffic per binding, and its configured retention class. Empty samples yield unknown estimates. Counts and bytes are decimal strings. The report describes its assumptions for shared tables, replicas, and TTL cleanup. |
| `floven pull [--out inventory.json]` | Inventories visible tables, engines, and columns using system metadata. Tables matching Floven's supported DDL and the app policy include retention and sharing details. Custom tables require manual mapping. Event and property contracts must be declared separately. The report goes to stdout and optionally to a new file. |
