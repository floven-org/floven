# Changelog

## [0.3.0] - 2026-12-23

- Choose UUIDv4 or UUIDv7 when creating a Swift or Kotlin `EventIdentity`. Existing constructors and application IDs still work.
- Let funnels and sequences break event-time ties with a required integer property via `orderBy`.
- Expose `EventIdentity.wireTimestamp()` in Swift and Kotlin. Swift now drops sub-millisecond fractions like Kotlin instead of rounding into the next millisecond.
- Report authentication, connectivity and schema drift separately for live CLI checks, with safe hints and the operation stage.

## [0.2.0] - 2026-12-21

Reliable delivery

- Opt individual HTTP routes into `durable` acknowledgement with `@floven/sdk/wal`. Persist prepared batches with built-in SQLite and resume delivery on the same local disk after a restart.
- Count HTTP 422 responses by app, channel and code. Opt into bounded rejection callbacks and redacted samples with expiry.
- Capture selected refused events in a private SQLite quarantine or a supplied store. Preview replay against the current contract and explicitly restore eligible events after a fix.
- Persist generated client queues on Swift, Android and Flutter. Connect IndexedDB or injected AsyncStorage to TypeScript clients. Respect retry deadlines, report expiry and permanent rejection, and block replay while consent cleanup is pending.
- Fix calendar boundaries for time-zone-aware metrics and classify ClickHouse parse error 27 as a row failure.
- Preserve the 0.1 wire format, table layout and route defaults. The quickstart needs no additional services or imports.

## [0.1.0] - 2026-12-20

Initial public release of Floven — one contract from `track()` to TTL.

### Highlights

- **Typed contracts & storage (`@floven/sdk`, `@floven/sdk/schema`):** `defineChannel` with built-in `prop.*` or Standard Schema (`Zod`, `Valibot`), `map`, `hybrid`, and `columns` ClickHouse storage modes, `Array(...)` support, field-level `mask()`, `hash()`, and `maxAgeAtIngest()`, plus ClickHouse DDL generation, privacy policy verification, and migrations.
- **HTTP & Kafka ingestion (`@floven/sdk/http`, `@floven/sdk/adapters`, `@floven/sdk/kafka`, `@floven/sdk/dlq`):** `createFloven` with public (`202`) and bearer (`200`) routes, multi-app isolation, Bun/Elysia/Hono/Node/Fastify/Next/Nuxt adapters, pull-based Kafka consumer with tombstone skipping, adaptive batching, and payload-free DLQ.
- **Client tracking & codegen (`@floven/sdk/tracking`, `@floven/sdk/codegen`):** Multi-block visibility and duration tracking, engagement/scroll/media collectors, offline persistent queue, React/Vue/React Native adapters, and typed client generation for TypeScript, Swift, Kotlin, Dart, Go, Rust, and JSON Schema.
- **Metrics & journeys (`@floven/sdk/metrics`, `@floven/sdk/check`):** Typed counts, ratios, formulas, distributions, funnels, cross-channel journeys, retention, cohorts, attribution, synthetic `verifyRows` replay, and CI contract/retention guardrails.
- **CLI & local dev (`@floven/sdk`, `@floven/sdk/local`, `@floven/sdk/operations`):** `init`, `dev` (embedded chDB), `check`, `diff`, `explain`, `query`, `push`, `generate`, `migrate`, `doctor`, `pull`, `estimate`.
