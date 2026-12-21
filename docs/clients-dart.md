# Reliable delivery in Dart and Flutter

Connect the generated `dart/` directory as a path dependency. The native queue lives in `package:floven_events/disk_queue.dart`. Web apps can import `floven_events.dart` on its own with the same transport and `EventQueue` interfaces.

```dart
import 'dart:convert';
import 'dart:io';

import 'package:floven_events/disk_queue.dart';
import 'package:floven_events/floven_events.dart';

EventClient makeTrackingClient({
  required File queueFile,
  required bool consent,
  required Uri Function(String channel) endpoint,
  required HttpClient http,
}) {
  return EventClient(
    queue: DiskEventQueue(queueFile),
    consent: consent,
    retryPolicy: RetryPolicy(),
    onDiagnostic: (diagnostic) {
      switch (diagnostic) {
        case QueueExpired(:final count):
          print('Expired tracking events: $count');
        case QueueRejected(:final channel):
          print('Rejected tracking event: $channel');
      }
    },
    send: (channel, body) async {
      final request = await http.postUrl(endpoint(channel));
      request.headers.contentType = ContentType.json;
      request.add(utf8.encode(body));
      final response = await request.close().timeout(
        const Duration(seconds: 15),
        onTimeout: () {
          request.abort();
          throw const SocketException('Tracking request timed out');
        },
      );
      await response.drain<void>();
      final code = response.statusCode;
      if (code >= 200 && code < 300) return Delivery.accepted;
      if (const [401, 403, 404, 408, 425, 429].contains(code) ||
          (code >= 500 && code < 600)) {
        final header = response.headers.value('retry-after');
        if (header != null) throw httpRetryAfter(header);
        return Delivery.retry;
      }
      return Delivery.rejected;
    },
  );
}
```

Pass a private, app-owned file scoped to the app, endpoint configuration, and user context. Use one client in one isolate per file. Resolve current credentials in the transport. Configure the public receiver with `acknowledgement: 'written'` to receive an acknowledgement after the write. Keep server bearer credentials on the server.

With a queue, call `track` once with the generated event. `Tracking.queued` confirms a successful write, and `flush()` sends the stored body. The defaults are 100 items and a 24-hour lifetime. The client throws storage errors, returns `Tracking.full` at capacity, and reports expiry and permanent rejection through `onDiagnostic`.

In Flutter, copy [tracking_lifecycle.dart](https://github.com/floven-org/floven/blob/main/clients/adapters/tracking_lifecycle.dart) into the app. Own a registration in the widget's state and dispose it with the widget.

```dart
final lifecycle = TrackingLifecycle(() {
  requestFlush();
  final subscription = connectivityChanges.listen((reachable) {
    if (reachable) requestFlush();
  });
  return () {
    subscription.cancel();
    retryTimer?.cancel();
  };
}, enabled: trackingAllowed);
```

Here the app supplies the reachability stream. Have `requestFlush` await `client.flush()`, handle storage errors, and schedule a single foreground timer for `client.retryAt` if present. Update `lifecycle.enabled` when tracking is disabled and call `lifecycle.dispose()` from the widget's `dispose`. This triggers flushes at startup, on resume and on a network notification. Network notifications respect the same deadline. A new process reads the on-disk queue and starts with the initial retry policy.

Persist the app's consent state and await `client.setConsent(false)` on revocation. If a purge fails after the marker is written, the disk adapter blocks delivery across restarts and requires a successful purge before consent can be enabled. An already started transport request can finish.

The default retry window starts at five seconds and doubles to five minutes. Equal jitter waits between half the window and its full length. A valid `Retry-After` sets the minimum wait even when it exceeds five minutes. A successful send resets the window.

Omit `retryPolicy` for caller-timed retries. Omit `queue` to send directly, or continue passing a custom `EventQueue`. A custom queue can implement `RevocableEventQueue` to persist failed purges across process restarts. Removing the native adapter leaves existing queue data on disk. Call `setConsent(false)` before disconnecting storage if those events should be discarded.

The [Flutter simulator probe](https://github.com/floven-org/floven/tree/main/clients#persistent-queue-probes) checks an application restart with the same queue file.
