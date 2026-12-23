# Android delivery with Kotlin

Generate the Kotlin module with the receiver's event contract and include it with Gradle.

```sh
floven codegen --target kotlin --out ./generated/events
```

```kotlin
// settings.gradle.kts
includeBuild("generated/events/kotlin")

// app/build.gradle.kts
dependencies {
    implementation("floven.events:floven-events:0.3.0")
}
```

The generated Android-compatible JVM variant provides `FileEventQueue` for Android API 26 and later. The common KMP client accepts `EventQueue` on each target. The original constructor still accepts a transport returning `Delivery`; it can send immediately or use an app-supplied queue with explicit flushes.

## Store events and retry on Android

Create one client per app, endpoint and user scope. Use a stable, filesystem-safe scope name with no credentials. Keep the file in app-private storage such as `noBackupFilesDir`, and resolve credentials inside the transport when a request starts.

```kotlin
import floven.events.*
import java.io.File

val client = EventClient(
    queue = FileEventQueue(File(context.noBackupFilesDir, "search-$scope.queue")),
    consent = loadCurrentConsent(),
    retry = RetryPolicy(),
    send = { channel, body ->
        val response = postEvent(channel, body) // POST application/json to the channel endpoint
        val status = response.status
        val decision = when {
            status in 200..299 -> Delivery.Accepted
            status in setOf(401, 403, 404, 408, 425, 429) || status in 500..599 -> Delivery.Retry
            else -> Delivery.Rejected
        }
        DeliveryResult(decision, status, retryAfterMillis(response.retryAfter, System.currentTimeMillis()))
    },
    onExpired = { count -> recordExpiredCount(count) },
    onRejected = { rejection -> recordRejectedStatus(rejection.channel, rejection.status) },
)

val result = client.track(SearchEvents.completed(identity, hasResults = false, count = 0))
```

Use a public receiver configured with `acknowledgement: 'written'` when the response must confirm a write. Keep server bearer credentials on the server. A 422 gives the app the response status and channel. Use the [HTTP rejection diagnostics](./http-ingress.md#investigate-a-422) to investigate causes at the receiver.

`Queued` means the app replaced the local snapshot after writing and syncing the staged file. Queue records retain the original body and enqueue timestamp. The queue defaults to 100 entries and 24 hours. `Full` preserves queued records. The expiry callback receives the number purged. An unreadable or corrupt snapshot throws, as does a failed save. Keep the file on internal storage with atomic same-directory moves, and give it one owner. The snapshot survives application process restarts. The app waits for `flush()` to remove accepted and rejected records. A lost response can replay the same event ID and timestamp.

Call `flush()` at startup, on foreground, and when connectivity returns. The lifecycle observer and app network monitor below share one flush function. The timer is tied to the same scope.

```kotlin
val flush = {
    appScope.launch {
        if (!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return@launch
        try {
            client.flush()
        } catch (error: IOException) {
            reportStorageError(error)
        } catch (error: SerializationException) {
            reportStorageError(error)
        }
    }
}
flush()
val foreground = object : DefaultLifecycleObserver {
    override fun onResume(owner: LifecycleOwner) { flush() }
}
lifecycle.addObserver(foreground)
val stopNetwork = subscribeToRegainedConnectivity { flush() }
val timer = appScope.launch {
    while (isActive) {
        val retryAt = client.nextRetryAtMs()
        val now = System.currentTimeMillis()
        delay(if (retryAt != null && retryAt > now) retryAt - now else 5_000)
        flush()
    }
}
// In the owner’s cleanup, remove the observer, stopNetwork(), and timer.cancel().
```

Concurrent calls leave one transport attempt active. After a retry, schedule the next wake-up from `client.nextRetryAtMs()`. Foreground signals arriving before that time leave the item queued. The default exponential window starts at 5 seconds, grows to a 5-minute cap and draws a delay from the upper half of the current window. A valid `Retry-After` raises the minimum. Retry timing is held by the current client and starts fresh after process restart. The app controls background scheduling, for example with Android WorkManager.

Persist the app's consent setting and call `client.setConsent(false)` to stop delivery and purge the snapshot. This call may throw if storage fails. After the pending erase marker is written, a restarted client keeps delivery blocked even when it initializes with consent granted. An explicit `setConsent(true)` must successfully purge before tracking resumes. An already-started request may finish.

If you supply your own queue, implement `ConsentEventQueue` to preserve pending purge state across restarts.

## Run the Android probe

With a running API 26+ emulator or device, Android SDK Platform 36, JDK 21, Gradle 9.6 and Bun, run from the package directory.

```sh
ANDROID_HOME=/path/to/android-sdk GRADLE_BIN=/path/to/gradle clients/smoke/android/kotlin.sh
```

The probe installs two APK versions and restarts the process between phases. It uses the shared wire vectors, controlled clocks, and a queue in the app's private storage. The transport is simulated so losing a response, backoff, and a permanent rejection are reproducible without external services.

## Event time and identity

See [native event IDs](./clients.md#native-event-ids) to choose UUIDv4, UUIDv7 or a value supplied by your app.

Generated events encode UTC milliseconds automatically. A custom adapter using the generated module can reuse the same conversion for a `kotlinx.datetime.Instant`.

```kotlin
val timestamp = EventIdentity(eventId, instant).wireTimestamp()
```

This drops the sub-millisecond part of the represented instant. For example, `.834999Z` becomes `.834Z`. For a standalone adapter, use `Instant.fromEpochMilliseconds(instant.toEpochMilliseconds()).toString()` with kotlinx.datetime. Whole seconds are valid. Direct serialization of a high-precision instant can emit six or nine digits. Save the original encoded body for retries. See the [wire contract](./concepts.md).
