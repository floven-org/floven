# Generated event clients

Generate an app's channel contracts with the same configuration as the receiver.

```sh
floven codegen --app shop --target all --out ./generated/events
```

Omit `--app` for the single-app configuration. The canonical targets are `typescript`, `swift`, `kotlin`, `dart`, `go`, `rust`, `json-schema`, and `all`. Each invocation emits `contract.json` with the versioned public event description. Review that file and the generated sources when updating a client. The artifacts contain the event shape and wire version. Each app supplies its routing configuration.

| Environment | Integration |
| --- | --- |
| Web and React Native | Import the generated `typescript/client.ts` using the app's TypeScript toolchain. It uses ECMAScript and takes application-supplied network, clock, and queue adapters. |
| Swift | Add the generated `swift/` directory as a local Swift Package and link `FlovenEvents`. |
| Android and Kotlin Multiplatform | Include the generated `kotlin/` directory as a Gradle project. Android can consume the JVM variant. Multiplatform consumers can use a compatible target from the module. The generated source and its serialization dependencies live in `commonMain`. |
| Dart and Flutter | Add `floven_events` as a Dart path dependency pointing to the generated `dart/` directory. |
| Go | Import the generated `go/` directory as a Go module (`floven.events/events`). It uses only the Go standard library, `context.Context`, and a mutex-protected client. |
| Rust | Add `floven-events` as a Cargo path dependency pointing to the generated `rust/` directory. It uses `serde`, `serde_json`, `chrono`, and runtime-agnostic async `Future` delivery without requiring Tokio. |
| JSON Schema | Load the Draft 2020-12 schema for the selected channel from `json-schema/`. Enable date-time format validation in the validator when applicable. |

Generated channel objects have typed event functions. The generator converts snake case to camel case and removes the matching channel prefix. For example `search_completed` on `search` uses `SearchEvents.completed`. The outgoing event retains the declaration's names.

```ts
import { EventClient, SearchEvents } from "./generated/events/typescript/client";

const search = new EventClient({
  send: async (channel, body) => {
    const response = await postEvent(channel, body);
    if (response.ok) return "accepted";
    if ([400, 413, 422].includes(response.status)) return "rejected";
    return "retry";
  },
});

await search.track(SearchEvents.completed({
  id: makeEventId(),
  occurredAt: new Date().toISOString(),
}, { hasResults: results.length > 0 }));
```

In Swift, call `try SearchEvents.completed(hasResults: ...)`. In Kotlin, call `SearchEvents.completed(identity, hasResults = ...)`. In Dart, call `SearchEvents.completed(identity, hasResults: ...)`. In Go, call `SearchEvents.Completed(identity, SearchEventsCompletedProperties{...})`. In Rust, call `search_events::completed(&identity, CompletedProperties { ... })`. Swift provides a default UUID and event time. The other targets take an explicit identity.

Portable fields include booleans, string enumerations, bounded safe integers, token strings, and bounded arrays of those scalar types. Arrays preserve item order and encode as JSON arrays. Token patterns use ASCII literals, positive character classes, and repetition. Prefer a finite enum for categorical values. Run generation during development so unsupported field descriptions and generated name collisions surface before integrating.

## Delivery and local storage

The transport receives the channel name and encoded JSON. Send it to the configured channel-specific endpoint as an `application/json` POST body. Resolve current authorization inside the transport before sending and keep it outside queued records. Map a successful response to accepted, permanent event errors to rejected, and transient errors to retry. The public handler's HTTP 202 means queued in memory. Storage confirmation requires a receiver with the written acknowledgement policy.

Passing a queue switches `track` to local storage with explicit `flush` calls. Schedule flushes on app start, regained connectivity, or after a delay. A retryable failure stops the current FIFO flush. Default bounds are 100 entries and one day from local enqueue time. Expired entries are purged when the queue is used. For a full queue the client reports `full`, preserving the entries already stored. Acknowledged and permanently rejected entries leave the queue.

Give each queue one owner and scope its storage to the app, endpoint configuration, and authorization context. Implement `save` as atomic replacement and restore the saved encoded body and enqueue time after restart. A new client can replay an older body's ID, event time, version, and properties unchanged. Keep the receiver compatible during the maximum offline age and supported client rollout window.

Initialize consent from the app's current settings. Call `setConsent(false)` and wait for completion at revocation. Track and flush are blocked after revocation, and a later grant requires a successful purge if the first storage clear failed. An in-flight transport call may complete. Implement cancellation in the transport where the application needs to cancel requests already started.

## Reproduce the wire check

Run the TypeScript tests from the package directory with `bun test test/codegen.test.ts`. For native smoke checks, generate the sample package from the workspace root. Each program checks the same JSON vector, preserves the previous envelope's exact bytes on replay, and verifies queue clearing after revocation.

```sh
out=$(mktemp -d)
bun clients/smoke/generate.ts "$out"
swift build --package-path "$out/swift"
swiftc "$out/swift/Sources/FlovenEvents/Client.swift" clients/smoke/swift.swift -o "$out/swift-check"
"$out/swift-check" clients/smoke/vectors.json
cp clients/smoke/dart.dart "$out/dart/smoke.dart"
dart "$out/dart/smoke.dart" clients/smoke/vectors.json
cp clients/smoke/go_test.go "$out/go/smoke_test.go"
(cd "$out/go" && FLOVEN_VECTORS="$PWD/clients/smoke/vectors.json" go test -race -v ./... && go vet ./...)
mkdir -p "$out/rust/tests" && cp clients/smoke/rust_test.rs "$out/rust/tests/smoke.rs"
(cd "$out/rust" && FLOVEN_VECTORS="$PWD/clients/smoke/vectors.json" cargo test -- --nocapture)
```

For the JVM smoke check, compile `clients/smoke/kotlin.kt` with the generated `kotlin/src/commonMain/kotlin/floven/events/Client.kt` using the Kotlin serialization compiler plugin and the JVM variants of the dependencies listed in the generated Gradle build. Run `KotlinKt` with the path to `clients/smoke/vectors.json`.

For Android, include the generated Kotlin project with `includeBuild("../kotlin")` in a sibling test app's Gradle settings. Depend on `floven.events:floven-events:0.1.0` and `org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2`. Copy `kotlin.kt` into the app's main sources and `vectors.json` into its assets. In a background thread, copy the asset to a file in `cacheDir` and call `main(arrayOf(file.absolutePath))` (use `import main` from a named package). Check logcat for `Kotlin/JVM vectors passed` from the app process.

For React Native, use a test app with Hermes enabled. Generate the sample inside Metro's project root, then copy `clients/smoke/react-native.js` and `clients/smoke/vectors.json` next to the generated `typescript/` directory. Use that JS file as the Metro entry point and `FlovenProbe` as the Android activity's main component name. Build and launch the APK. The test checks the runtime, logs both versions and displays `FlovenSmoke RN Hermes PASS` only after all checks succeed.

To run the same vectors in an already booted iOS Simulator, use its UDID as `IOS_SIMULATOR_UDID` and the generated `out` directory above. This example targets Apple silicon and also compiles the SwiftUI lifecycle adapter.

```sh
xcrun --sdk iphonesimulator swiftc -target arm64-apple-ios16.0-simulator \
  -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  "$out/swift/Sources/FlovenEvents/Client.swift" clients/smoke/swift.swift \
  clients/adapters/TrackingView.swift -o "$out/ios-check"
xcrun simctl spawn "$IOS_SIMULATOR_UDID" "$out/ios-check" "$PWD/clients/smoke/vectors.json"
```
