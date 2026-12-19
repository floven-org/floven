# Changelog

## [Unreleased]

## [0.1.0] - 2026-12-20

Initial public release of Floven — one contract from `track()` to TTL.

### Highlights

- **Typed contracts & storage (`@floven/sdk`, `@floven/sdk/schema`):** `defineChannel` with built-in `prop.*` or Standard Schema (`Zod`, `Valibot`), `map`, `hybrid`, and `columns` ClickHouse storage modes, `Array(...)` support, field-level `mask()`, `hash()`, and `maxAgeAtIngest()`, plus ClickHouse DDL generation, privacy policy verification, and migrations.
- **HTTP & Kafka ingestion (`@floven/sdk/http`, `@floven/sdk/adapters`, `@floven/sdk/kafka`, `@floven/sdk/dlq`):** `createFloven` with public (`202`) and bearer (`200`) routes, multi-app isolation, Bun/Elysia/Hono/Node/Fastify/Next/Nuxt adapters, pull-based Kafka consumer with tombstone skipping, adaptive batching, and payload-free DLQ.
- **Client tracking & codegen (`@floven/sdk/tracking`, `@floven/sdk/codegen`):** Multi-block visibility and duration tracking, engagement/scroll/media collectors, offline persistent queue, React/Vue/React Native adapters, and typed client generation for TypeScript, Swift, Kotlin, Dart, Go, Rust, and JSON Schema.
- **Metrics & journeys (`@floven/sdk/metrics`, `@floven/sdk/check`):** Typed counts, ratios, formulas, distributions, funnels, cross-channel journeys, retention, cohorts, attribution, synthetic `verifyRows` replay, and CI contract/retention guardrails.
- **CLI & local dev (`@floven/sdk`, `@floven/sdk/local`, `@floven/sdk/operations`):** `init`, `dev` (embedded chDB), `check`, `diff`, `explain`, `query`, `push`, `generate`, `migrate`, `doctor`, `pull`, `estimate`.
