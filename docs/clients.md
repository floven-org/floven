# SDK Codegen

Use the [typed tracker](./getting-started.md) in TypeScript projects that can import the channel directly. To share the same event contract across web, mobile, and backend services (Go, Rust, Swift, Kotlin, Dart), generate typed client packages from your receiver configuration.

```sh
npx floven codegen --target all --out ./generated/events
```

Pass `--app <name>` for a multi-app configuration, `--channel <name>` to limit generation to one channel, or `--config <file>` for a non-default config path. Every run also writes a versioned `contract.json` manifest — review it alongside generated sources whenever the contract changes.

## Supported targets

| Target | Aliases | Output files | Integration |
| --- | --- | --- | --- |
| `typescript` | `ts`, `web`, `react-native` | `typescript/client.ts`, `typescript/package.json` | Import in Web or React Native (Hermes). Compatible with `erasableSyntaxOnly`, `exactOptionalPropertyTypes`, and zero DOM types. |
| `swift` | — | `swift/Package.swift`, `swift/Sources/FlovenEvents/Client.swift` | Add `swift/` as a local Swift Package and link `FlovenEvents` (iOS & macOS). |
| `kotlin` | `android`, `kmp` | `kotlin/settings.gradle.kts`, `kotlin/build.gradle.kts`, `kotlin/src/commonMain/.../Client.kt` | Include `kotlin/` as a Gradle project (`includeBuild`). Generated models live in `commonMain` for Android and KMP. |
| `dart` | `flutter` | `dart/pubspec.yaml`, `dart/lib/floven_events.dart` | Add `floven_events` as a path dependency pointing to `dart/`. |
| `go` | `golang` | `go/go.mod`, `go/client.go` | Import `floven.events/events`. Zero third-party dependencies, `context.Context`, and a mutex-protected `Client`. |
| `rust` | `rs` | `rust/Cargo.toml`, `rust/src/lib.rs` | Add `floven-events` as a Cargo path dependency. Uses `serde`, `serde_json`, `chrono`, `regex`, and runtime-agnostic `async` delivery without Tokio. |
| `json-schema` | — | `json-schema/<channel>.schema.json` | Draft 2020-12 JSON Schema per channel, with `date-time` format validation when applicable. |
| `all` | (default) | All of the above + `contract.json` | Full multi-platform bundle. |
| `custom` | — | Only custom `generator` output + `contract.json` | Programmatic `@floven/sdk/codegen` API only. |

## Usage examples

### TypeScript / React Native

```ts
import { EventClient, SearchEvents } from './generated/events/typescript/client'

const client = new EventClient({
  send: async (channel, body) => {
    const res = await fetch(`https://events.example.com/v1/${channel}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    if (res.ok) return 'accepted'
    if ([400, 413, 422].includes(res.status)) return 'rejected'
    return 'retry'
  },
})

const event = SearchEvents.completed(
  { id: crypto.randomUUID(), occurredAt: new Date().toISOString() },
  { hasResults: false, count: 0 },
)
await client.track(event)
```

### Go

The generated Go module has zero external dependencies, validates enums, integers, tokens, and arrays before marshalling, normalizes `nil` slices to `[]`, and supports `context.Context` cancellation and concurrent `Track` / `Flush` calls.

```go
package main

import (
	"context"
	"net/http"
	"strings"
	"time"

	events "floven.events/events"
)

func main() {
	client, err := events.NewClient(events.Options{
		Send: func(ctx context.Context, channel, body string) events.Delivery {
			req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "https://events.example.com/v1/"+channel, strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				return events.Retry
			}
			defer resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return events.Accepted
			}
			if resp.StatusCode == 400 || resp.StatusCode == 413 || resp.StatusCode == 422 {
				return events.Rejected
			}
			return events.Retry
		},
	})
	if err != nil {
		panic(err)
	}

	ev, err := events.SearchEvents.Completed(
		events.Identity{ID: "evt-1", OccurredAt: time.Now().UTC()},
		events.SearchEventsCompletedProperties{HasResults: false, Count: 0},
	)
	if err != nil {
		panic(err)
	}
	_, _ = client.Track(context.Background(), ev)
}
```

### Rust

The generated Rust crate is async-runtime agnostic (`Client::new` accepts any `Fn(String, String) -> impl Future<Output = Delivery>`), so it works with Tokio, async-std, smol, or a custom executor.

```rust
use floven_events::search_events::{self, CompletedProperties};
use floven_events::{Client, Delivery, Identity, Options, Utc};

async fn send_example() -> Result<(), floven_events::Error> {
    let client = Client::new(
        |channel, body| async move {
            // Send `body` as application/json POST to your channel endpoint.
            let _ = (channel, body);
            Delivery::Accepted
        },
        Options::default(),
    )?;

    let identity = Identity { id: "evt-1".into(), occurred_at: Utc::now() };
    let event = search_events::completed(
        &identity,
        CompletedProperties { has_results: false, count: 0, source: None, bucket: None },
    )?;

    client.track(&event).await?;
    Ok(())
}
```

### Swift, Kotlin, and Dart

- **Swift:** `let event = try SearchEvents.completed(hasResults: false, count: 0)` (provides default UUID and timestamp).
- **Kotlin / KMP:** `val event = SearchEvents.completed(identity, hasResults = false, count = 0)`.
- **Dart / Flutter:** `final event = SearchEvents.completed(identity, hasResults: false, count: 0);`.

## Array properties

Use `prop.array(prop.token('[a-z]+', 16), { maxItems: 32 })` for a list of up to 32 tags. Generated clients encode ordered JSON arrays and check the item constraints and length before sending. The client accepts an empty array. Wrap the array in `prop.optional(...)` to allow omission.

Arrays support booleans, bounded integers, enums, and portable tokens. The default limit is 64 items. Set `maxItems` between 1 and 256. Nested arrays are unsupported.

## Custom client generation

Pass a `generator` callback to `generateClients` from `@floven/sdk/codegen` to generate additional files from the same channel descriptions. A generator can return its files synchronously or asynchronously. Use `target: 'custom'` to generate only those files and the versioned `contract.json`. Use a built-in target or omit `target` to run the callback alongside built-in generation.

```ts
import { generateClients, type ClientGenerator } from '@floven/sdk/codegen'
import { search } from './channels.js'

const eventList: ClientGenerator = (channels) => [{
  path: 'custom/events.txt',
  source: channels.flatMap((channel) => Object.keys(channel.events)).join('\n') + '\n',
}]

await generateClients([search.describe()], {
  outDir: './generated/events',
  target: 'custom',
  generator: eventList,
})
```

Each file has a relative `path` and a text `source`. Use forward slashes between path segments and letters, digits, dots, underscores, or hyphens within each segment. Floven checks for unsafe paths, existing symbolic links, and collisions with other output files before writing.

## Delivery, offline queues, and consent

The generated transport receives a channel name and encoded JSON. Send it as an `application/json` POST to that channel’s configured endpoint. Resolve credentials when sending and keep them outside queued records. On a public route, HTTP `202` acknowledges in-memory queueing.

Apps can supply local storage (`Queue` / `EventQueue`) and schedule explicit flushes. Preserve the encoded body and enqueue time across restarts so retries keep their original event identity, wire version, and timestamp byte-for-byte.

When an app revokes consent, call `setConsent(false)` (`SetConsent(ctx, false)` in Go, `set_consent(false)` in Rust) to purge queued data. If storage erasure fails, consent remains denied and a subsequent re-grant is blocked until the purge succeeds, preventing stale events from ever being flushed.

## Safe rollouts

Keep the receiver compatible during the supported client rollout and offline queue windows. Use [release fixtures and a previous snapshot](./developer-workflow.md#catch-breaking-mobile-changes-before-release) to check whether the new receiver accepts earlier payloads and whether the previous receiver accepts new ones. For a breaking change, deploy a receiver that accepts both shapes, release updated clients, then remove the legacy shape after its support window closes.

Set `version` on the channel to control the wire version in trackers and generated clients. Missing versions are interpreted as 1. For example, a version 2 channel can accept older events by declaring `upgrades: { 1: ({ event, properties }) => ({ event, properties: { ...properties, duration: 0 } }) }` when a zero duration is the correct default. Each upgrade advances one version. Floven preserves the ID and occurrence time and validates the final payload against the current contract. Test older clients with fixtures, including retries.
