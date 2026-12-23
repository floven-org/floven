# Reliable delivery in Swift

Add the generated `swift/` directory as a local Swift package and import `FlovenEvents`. Keep one client per queue. The example receives an app-owned folder in Application Support and a public endpoint lookup configured with `acknowledgement: 'written'`. Keep server bearer credentials on the server.

```swift
import Foundation
import FlovenEvents

func makeTrackingClient(
    directory: URL,
    consent: Bool,
    endpoint: @escaping @Sendable (String) throws -> URL
) throws -> EventClient {
    let queue = DiskEventQueue(file: directory.appendingPathComponent("events.json"))
    return try EventClient(
        queue: queue,
        consent: consent,
        retryPolicy: RetryPolicy(),
        onDiagnostic: { diagnostic in
            switch diagnostic {
            case .expired(let count): print("Expired tracking events", count)
            case .rejected(let channel): print("Rejected tracking event", channel)
            }
        }
    ) { channel, body in
        var request = URLRequest(url: try endpoint(channel))
        request.httpMethod = "POST"
        request.httpBody = body
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (_, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else { return .retry }
        switch http.statusCode {
        case 200..<300: return .accepted
        case 401, 403, 404, 408, 425, 429, 500..<600:
            if let header = http.value(forHTTPHeaderField: "Retry-After") {
                throw RetryAfter(header)
            }
            return .retry
        default: return .rejected
        }
    }
}
```

Use a different directory for each combination of app, endpoint configuration, and user context. Use stable local identifiers for those folders and resolve current credentials at send time. The example uses `URLSession.data(for:)` on iOS 15 and above. The generated package can also take a different asynchronous transport.

With the queue present, `track` returns `.queued` only after a successful write. Enqueue a typed event once and call `flush()` to deliver the stored body. The client keeps a maximum of 100 events for 24 hours by default. The transport classifies the HTTP result. Queue IO errors throw, and expiry and permanent rejection report through `onDiagnostic`.

Run `flush()` on app start, when a connectivity observer reports a reachable network, and when the app returns to the foreground. For example, copy [TrackingView.swift](https://github.com/floven-org/floven/blob/main/clients/adapters/TrackingView.swift) into the app and use it to attach the connectivity subscription while the view is active.

```swift
ContentView().flovenTracking(enabled: trackingAllowed) {
    requestFlush()
    let stopConnectivity = observeConnectivity { reachable in
        if reachable { requestFlush() }
    }
    return {
        stopConnectivity()
        cancelRetryTimer()
    }
}
```

Here `observeConnectivity` registers the app's connectivity observer and returns its cleanup closure. Have `requestFlush` call `try await client.flush()`, handle storage errors, and schedule a single foreground timer for `await client.retryAt` if present. Cancel the timer when the feature is disabled or consent is revoked. Calls from network changes respect the same deadline. The retry state belongs to the running client. The queue survives a process restart, and the next client starts with the initial retry policy.

Persist the app's consent state and call `try await client.setConsent(false)` on revocation. A pending erase marker keeps the queue blocked after restart when a purge fails. A later grant must complete successfully before tracking resumes. An already started transport request can finish.

The default retry window starts at five seconds and doubles to five minutes. Equal jitter waits between half the window and its full length. A valid `Retry-After` sets the minimum wait even when it exceeds five minutes. A successful send resets the window.

Omit `retryPolicy` for caller-timed retries. Omit `queue` to send directly, or continue passing a custom `EventQueue`. A custom queue can implement `RevocableEventQueue` to persist failed purges across process restarts. Removing the disk adapter from your app leaves existing queue data on disk. Purge it with `setConsent(false)` before disconnecting storage if those events should be discarded.

The [Swift simulator probe](https://github.com/floven-org/floven/tree/main/clients#persistent-queue-probes) checks on-disk replay, expiry, retry timing and consent after relaunch.

## Event time and identity

See [native event IDs](./clients.md#native-event-ids) to choose UUIDv4, UUIDv7 or a value supplied by your app.

Generated events encode UTC milliseconds automatically. A custom adapter using the generated module can reuse the same conversion for a Foundation `Date`.

```swift
let timestamp = try EventIdentity(id: eventID, occurredAt: date).wireTimestamp()
```

This drops the sub-millisecond part of the represented instant. For example, `.834999Z` becomes `.834Z`. For a standalone adapter, round the Unix time in milliseconds down, convert it back to a Date and use ISO8601DateFormatter with .withInternetDateTime and .withFractionalSeconds. Save the original encoded body for retries. See the [wire contract](./concepts.md).
