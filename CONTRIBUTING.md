# Designing changes to Floven

**Each release should let people do more while keeping the first event just as simple to send.** A developer who only needs a typed tracker should be able to use it for years without learning how to run a queue or recover failed deliveries.

## What to preserve

- **One contract from `track()` to TTL and metrics.** Define an event once. Use that definition for typed callers, validation, storage, retention and checks on the metrics that depend on it.
- **Embedded operation.** The application can collect events in its own process and write to its own ClickHouse. Keep the basic path free of extra services, accounts and background workers that users have to operate.
- **Application ownership.** The team chooses what to collect, where it goes, how long it stays and how to calculate results. Expose the SQL, storage effects and delivery guarantees that inform those choices.

## Before adding a feature

Describe a concrete problem and a small example that reproduces it. Check whether an existing function, adapter or external integration already solves it. Explain which part of the product above the change improves, or which demonstrated limitation it removes.

Sketch the smallest working example both with and without the feature. Start with the same [channel](docs/examples/product.ts) and [tracker](docs/examples/tracker.ts). For server changes, keep the [configuration](docs/examples/floven.config.ts) and [HTTP handler](docs/examples/server.ts) usable on their own.

## Keep the pieces independent

1. **Preserve the default path.** Existing callers should keep their imports, arguments, setup steps and documented behavior. If a change requires migration, call it out separately and provide a tested upgrade path.
2. **Make each capability independently selectable.** Prefer an existing adapter boundary or a focused entry point. Adding local persistence should require changing the choice of store only. A user who selects a store should have no obligation to configure server recovery.
3. **Choose useful defaults.** Show a working example first. Put tuning options next to the feature they control. Keep required user decisions explicit, especially consent, data destinations and retention.
4. **Keep unused features out of the application.** Isolate optional dependencies and platform APIs. An unused feature must add no code to the minimal client bundle, require no extra installation and start no timers, connections, file writes or storage on import.
5. **Make effects visible.** Document what success acknowledges, what survives a restart, what can be retried and how to delete stored data. Require explicit opt-in before storing additional payloads.

## Review and release check

**Can someone follow the previous release’s [Quickstart](docs/getting-started.md) unchanged, without knowing the new feature exists?** If an optional feature makes this harder, revise its API or module boundary before shipping it.

For each affected path, include evidence in the change or release notes.

| Check | Evidence |
| --- | --- |
| Existing usage | Run the previous example against the candidate package. Compare required steps, configuration, responses and results. Keep the previous example intact for this check. |
| Independent use | Show the smallest change that enables the feature, then remove it. Both paths work with the same channel and existing adapters. |
| Cost when disabled | Compare the same consumer build with the same toolchain. Inspect bundled modules, installed dependencies and startup effects. Investigate size changes and isolate any unused implementation. |
| Contract and data | Exercise a valid event and a rejection. For changes to storage or calculations, check retention, retries and the resulting metric using a known fixture. |

Keep the [Quickstart](docs/getting-started.md) focused on the basic path. Link to separate examples for advanced use.
