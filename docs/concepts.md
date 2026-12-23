# Core concepts

## Service and app

An **app** represents one product and owns its ClickHouse connection, database, and access rules. A service can host [several apps](./apps.md); when you only have one, omit the `apps` wrapper and Floven uses `default` with no extra path prefix or column.

## Channel

A **channel** groups events that share an owner, table, retention policy, and delivery rules — for example `search` (30 days) and `errors` (7 days).

| Layer | Responsibility |
| --- | --- |
| Contract | Declares event names and allowlisted properties, rejects unknown fields, and attaches server-owned metadata. |
| Storage | Maps validated events to ClickHouse rows and manages table DDL and migrations. |
| Retention | Assigns a bounded TTL per retention class and enforces limits in CI. |
| Delivery | Controls acknowledgement mode, queue capacity, retries, circuit breaking, and DLQ. |

## Client input vs. stored events

`typeof search.$inferInput` is the client payload. `typeof search.$inferEvent` is the validated record with server metadata. The client supplies `occurredAt`. The server validates it and assigns `receivedAt` and `retentionClass`.

Send UTC with a final `Z` and either whole seconds or one to three fractional digits, for example `2026-12-18T00:00:00Z` or `2026-12-18T00:00:00.834Z`. Storage uses `DateTime64(3)`. The server rejects finer precision, offsets and times more than five minutes ahead. An expired event also rejects the entire batch. The public HTTP response gives `invalid_event` and the failing index.

To diagnose one envelope locally, run `floven inspect EVENT --input sample.json` with the configured event name. A time error reports `invalid_time` or `expired` without field values. For a historical fixture, pass `--now` with a UTC instant inside the retention period. In the receiver, log only the `reason` from `onRejected`. See the [Swift](./clients-swift.md#event-time-and-identity) and [Kotlin](./clients-kotlin.md#event-time-and-identity) examples.

## Property rules

Define event properties with `prop.*` allowlist constructors. Prefer `prop.enum` for a closed list and `prop.token` for a known format. A length limit alone cannot prevent someone from sending personal data.

| Constructor | Type / constraint |
| --- | --- |
| `prop.boolean()` | Boolean (`true` / `false`). |
| `prop.int({ min, max })` | Safe integer bounded by inclusive `min` and `max`. |
| `prop.enum(values)` | Closed set of non-empty strings (up to 128 chars each). |
| `prop.token(pattern, max = 64)` | Non-empty string matching an unflagged regex, up to `max` (1–256) UTF-16 code units. |
| `prop.string(max = 128)` | Non-empty single-line text (rejects CR/LF), up to `max` UTF-16 code units. |
| `prop.array(item, { maxItems = 64 })` | Bounded ordered list (1–256 items) of scalar `boolean`, `int`, `enum`, or `token`. No nested arrays. |
| `prop.duration('ms' \| 's' \| 'min' \| 'h')` | Non-negative whole time units; unit-checked in named metrics. |
| `prop.bytes()` | Non-negative whole byte count; unit-checked in named metrics. |
| `prop.percent()` | Integer `0..100`; unit-checked in named metrics. |
| `prop.money('USD')` | Signed minor units of a 3-letter ISO currency code. |
| `prop.optional(field)` | Allows the property to be omitted from the payload. |

### Server-side field protection

| Field rule | What reaches ClickHouse |
| --- | --- |
| `prop.mask(field)` | The literal `[masked]` for a supplied value. |
| `prop.hash(field)` | A deterministic HMAC-SHA-256 pseudonym scoped to the app and field name. Set `hashKey` on the server config to a secret of at least 32 characters. Rotating it changes the pseudonyms. |
| `prop.maxAgeAtIngest(field, '1d')` | The field is omitted when the event arrives at least one day late. Values already stored remain until the **channel TTL** removes the row. |

These rules require the default row mapper. They apply on the server after validation. The original value still travels through the client queue and the HTTP request. Exclude sensitive fields at the source whenever possible.

## Bring your own schema

If you already use Zod, Valibot, or a custom parser, wrap it in an `EventContract` or pass a strict [Standard Schema](https://standardschema.dev/) directly to `defineChannel`. Keep your existing ClickHouse table, migrations, and row mapper intact when migrating an existing processor.

## Delivery pipeline

Floven separates batch writing from push buffering:

- **`BatchWriter`** inserts rows into ClickHouse (`JSONEachRow`), retries transient 5xx/network failures with backoff and jitter, trips a circuit breaker under sustained outage, and isolates poison rows on confirmed row-level errors.
- **`BufferedIngest`** wraps `BatchWriter` for HTTP push with bounded memory, backpressure (`503`), timed flushes, request-scoped completion tracking for outbox relays, and graceful shutdown drain.

By default, the dead-letter queue is **payload-free** — it records only the app, channel, and reason code. See [HTTP ingress & delivery](./http-ingress.md) for mode details.
