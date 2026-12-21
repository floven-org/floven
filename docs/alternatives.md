# Choosing an approach

Comparison reviewed on 20 December 2026. Start with the system your team already operates and identify where a rejected payload would live.

| Question | Floven | Snowplow | OpenTelemetry Collector + Zod |
| --- | --- | --- | --- |
| Who runs it? | Your team hosts the SDK in its application server and operates ClickHouse. | [Managed deployments](https://docs.snowplow.io/docs/get-started/deployment-options/) run in Snowplow's cloud or your account. Self-hosted teams run the pipeline. | Your team integrates Zod and deploys the [Collector as an agent or gateway](https://opentelemetry.io/docs/collector/deploy/), or uses a provider. Choose an exporter and backend. |
| Where is an event checked? | The receiver validates a complete request before enqueueing. The same channel types the tracker. | The pipeline resolves the event's schema through Iglu. Schema and enrichment failures enter the [failed events flow](https://docs.snowplow.io/docs/fundamentals/failed-events/). | Call [Zod safeParse](https://zod.dev/basics) in your app or ingress layer. Decide how valid records map to telemetry and where to reject invalid ones. |
| Can an operator recover a refusal? | Only eligible original events captured in a configured quarantine. Counters, samples and DLQ metadata cannot be replayed. | Some failed events can be [repaired with SQL](https://docs.snowplow.io/docs/monitoring/recovering-failed-events/recover-with-sql/) or replayed from backups, subject to deployment, failure type and retention. | The [Collector sending queue](https://opentelemetry.io/docs/collector/resiliency/) can persist accepted telemetry across outages. Build a separate path for inputs that failed Zod validation before export. |
| How do you check a metric against its mapper and TTL? | Run [fixture replay](./metrics.md) against the mapper and SQL. Use [floven check](./delivery.md#check-the-history-behind-a-metric) for declared time windows. | Test the schema and enrichments in the pipeline, then verify mappings, metric logic and available history in your warehouse and modeling tools. | Test your Zod transform, telemetry mapping, exporter output and backend query together. Compare the query window with the backend's retention setting in CI. |

## A concrete choice

For a typed product event already headed to ClickHouse, the [quickstart](./getting-started.md) puts validation and schema checks in your application repository. When a team already operates a Snowplow pipeline, try its failed-event workflow with a representative schema change. If the team runs an OTel gateway for several signals, trace a failed application validation and a failed export separately. They need different recovery paths.

For a single script, [the ClickHouse driver](https://clickhouse.com/docs/integrations/javascript) and a validator may suffice. Teams that need a dashboard should also evaluate analytics applications such as OpenPanel or PostHog. Floven exposes tables and metric queries for use with the tools you already run.
