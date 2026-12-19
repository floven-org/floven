# Changelog

## [Unreleased]

## [0.1.0] - 2026-12-20

Initial public release of Floven — one contract from `track()` to TTL.

### Highlights

- **Typed contracts & storage (`floven`, `floven/schema`):** `defineChannel` with built-in `prop.*` or Standard Schema (`Zod`, `Valibot`), `map`, `hybrid`, and `columns` ClickHouse storage modes, `Array(...)` support, field-level `mask()`, `hash()`, and `maxAgeAtIngest()`, plus ClickHouse DDL generation, privacy policy verification, and migrations.
- **HTTP & Kafka ingestion (`floven/http`, `floven/adapters`, `floven/kafka`, `floven/dlq`):** `createFloven` with public (`202`) and bearer (`200`) routes, multi-app isolation, Bun/Elysia/Hono/Node/Fastify/Next/Nuxt adapters, pull-based Kafka consumer with tombstone skipping, adaptive batching, and payload-free DLQ.
- **Client tracking & codegen (`floven/tracking`, `floven/codegen`):** Multi-block visibility and duration tracking, engagement/scroll/media collectors, offline persistent queue, React/Vue/React Native adapters, and typed client generation for TypeScript, Swift, Kotlin, Dart, Go, Rust, and JSON Schema.
- **Metrics & journeys (`floven/metrics`, `floven/check`):** Typed counts, ratios, formulas, distributions, funnels, cross-channel journeys, retention, cohorts, attribution, synthetic `verifyRows` replay, and CI contract/retention guardrails.
- **CLI & local dev (`floven`, `floven/local`, `floven/operations`):** `init`, `dev` (embedded chDB), `check`, `diff`, `explain`, `query`, `push`, `generate`, `migrate`, `doctor`, `pull`, `estimate`.
