# One service, several apps

An **app** is a product (such as `shop` or `reader`). A **channel** groups events inside that product (`search`, `errors`, `billing`). One Floven service can host a single app or several apps in the same process.

<FlovenDiagram name="apps" caption="Route resolution isolates apps in memory; physical storage in ClickHouse is chosen independently per channel." />

## Single app

Use the [single-app config](./getting-started.md) with `clickhouse`, `database`, and `channels` at the top level. Floven registers it under `default` with no path prefix or extra column.

## Multiple apps in one service

Both apps below reuse the same [search channel](./tracking.md) while keeping separate tables, queues, and metrics:

<<< @/examples/apps.ts

The server entry point does not change:

<<< @/examples/server.ts

Save the multi-app configuration above as `floven.config.ts` next to the server. Routing determines the app and channel — neither JSON fields nor headers can override it.

## Target one app in the CLI

When multiple apps are configured, write commands require `--app`:

```sh
floven schema plan --app shop
floven push --app shop
floven check --app shop
```

## Storage layout

Routing (`app`) and physical storage are independent choices:

| Strategy | Configuration |
| --- | --- |
| Separate databases | Default above — each app has its own database and `search` table. |
| Separate tables in one database | Share `database`, set `tables: { search: 'shop_search' }` and `tables: { search: 'reader_search' }`. |
| Shared table | Set `tables: { search: { name: 'all_search', shared: true } }` in both apps with compatible schemas and retention. |

In shared-table mode, the server attaches `app_id` from the route and includes it in the ClickHouse `ORDER BY` key so deduplication never collides across apps.

## Isolation guarantees

- Queues, retries, dead-letter records, and Prometheus metrics are isolated per `(app, channel)`. A saturated `shop` queue cannot starve `reader`.
- Config validation rejects conflicting routes, duplicate channel IDs, mixed single/multi-app layouts, and accidental table collisions without `shared: true`.
- To add a second app to an existing single-app deployment without moving data, move the existing app under `apps.default` with its original URLs and database, then add the new app alongside it.
