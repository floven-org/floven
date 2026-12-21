import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:floven_events/disk_queue.dart';
import 'package:floven_events/floven_events.dart';

void check(bool condition, String label) {
  if (!condition) throw StateError(label);
}

Future<void> runDelivery(
  String phase,
  Directory root,
  String vectorsJson,
) async {
  final queue = DiskEventQueue(File('${root.path}/queue.json'));
  final staging = File('${queue.file.path}.pending');
  final barrier = Directory(staging.path);
  final savedBodies = File('${root.path}/expected.json');
  var now = DateTime.utc(2026, 12, 18);
  final time = now;
  final vectors = jsonDecode(vectorsJson) as Map<String, dynamic>;
  final previous = const JsonEncoder.withIndent('  ')
      .convert(vectors['previous']);
  final event = SearchEvents.completed(
    EventIdentity('queued-event', time),
    hasResults: false,
    count: 0,
  );
  final third = SearchEvents.completed(
    EventIdentity('after-reject', time),
    hasResults: true,
    count: 1,
  );

  if (phase == 'seed') {
    queue.save([QueueItem('search', previous, time.millisecondsSinceEpoch)]);
    final client = EventClient(
      queue: queue,
      now: () => now,
      send: (_, __) async => throw const SocketException('offline'),
    );
    for (final entry in [event, third]) {
      check(
        await client.track(entry) == Tracking.queued,
        'enqueue acknowledgement',
      );
    }
    savedBodies.writeAsStringSync(
      jsonEncode([previous, event.body, third.body]),
    );
    barrier.createSync();
    try {
      await client.track(event);
      throw StateError('acknowledged a failed write');
    } on FileSystemException {
      barrier.deleteSync();
    }
    staging.writeAsStringSync('{"partial":', flush: true);
    return;
  }

  if (phase == 'revoked') {
    final client = EventClient(
      queue: queue,
      send: (_, __) async => throw StateError('sent revoked data'),
    );
    check(await client.track(event) == Tracking.denied, 'tracked revoked data');
    try {
      client.setConsent(true);
      throw StateError('granted consent while cleanup failed');
    } on FileSystemException {
      barrier.deleteSync();
    }
    client.setConsent(true);
    check(
      queue.load().isEmpty && !queue.hasPendingErase(),
      'erase and re-enable',
    );
    return;
  }

  final stored = queue.load();
  final expected = (jsonDecode(savedBodies.readAsStringSync()) as List)
      .cast<String>();
  check(
    jsonEncode(stored.map((item) => item.body).toList()) ==
        jsonEncode(expected),
    'restarted payloads',
  );
  check(
    stored.every((item) => item.queuedAtMs == time.millisecondsSinceEpoch),
    'timestamps after restart',
  );
  final started = Completer<void>();
  final blocked = Completer<void>();
  final bodies = <String>[];
  var expired = 0;
  var rejected = 0;
  final client = EventClient(
    queue: queue,
    now: () => now,
    retryPolicy: RetryPolicy(random: () => 0),
    onDiagnostic: (diagnostic) {
      switch (diagnostic) {
        case QueueExpired(:final count):
          expired += count;
        case QueueRejected(:final channel):
          check(channel == 'search', 'rejected channel');
          rejected++;
      }
    },
    send: (channel, body) async {
      check(channel == 'search', 'envelope channel');
      bodies.add(body);
      switch (bodies.length) {
        case 1:
          started.complete();
          await blocked.future;
          throw httpRetryAfter('Fri, 18 Dec 2026 00:00:12 GMT');
        case 2:
          return Delivery.retry;
        case 3:
          throw TimeoutException('response lost after commit');
        case 4:
          return Delivery.accepted;
        case 5:
          return Delivery.rejected;
        default:
          return Delivery.accepted;
      }
    },
  );
  final active = client.flush();
  await started.future;
  check(await client.flush() == 0 && bodies.length == 1, 'overlapping flush');
  blocked.complete();
  check(
    await active == 0 &&
        client.retryAt == time.add(const Duration(seconds: 12)),
    'Retry-After',
  );
  check(
    httpRetryAfter('12').delay == const Duration(seconds: 12),
    'numeric Retry-After',
  );
  now = now.add(const Duration(seconds: 11));
  check(
    await client.flush() == 0 && bodies.length == 1,
    'network notification preserves pause',
  );
  now = now.add(const Duration(seconds: 1));
  check(
    await client.flush() == 0 &&
        client.retryAt == time.add(const Duration(seconds: 17)),
    'second backoff',
  );
  now = now.add(const Duration(seconds: 5));
  check(
    await client.flush() == 0 &&
        client.retryAt == time.add(const Duration(seconds: 27)),
    'lost response backoff',
  );
  now = now.add(const Duration(seconds: 10));
  check(
    await client.flush() == 2 && client.retryAt == null && queue.load().isEmpty,
    'accepted and rejected removed',
  );
  check(
    jsonEncode(bodies) ==
        jsonEncode([
          expected[0],
          expected[0],
          expected[0],
          expected[0],
          expected[1],
          expected[2],
        ]),
    'FIFO and byte-identical retries',
  );

  for (var index = 0; index < 100; index++) {
    check(await client.track(event) == Tracking.queued, '100 item capacity');
  }
  check(await client.track(event) == Tracking.full, 'queue full');
  now = now.add(const Duration(hours: 24));
  check(
    await client.track(event) == Tracking.queued &&
        expired == 100 &&
        rejected == 1,
    'expiry and rejection signals',
  );
  final malformed = DiskEventQueue(File('${root.path}/malformed.json'));
  malformed.file.writeAsStringSync('invalid JSON');
  try {
    malformed.load();
    throw StateError('corruption was treated as empty queue');
  } on FormatException {
    // Expected.
  }
  barrier.createSync();
  try {
    client.setConsent(false);
    throw StateError('acknowledged a failed revocation purge');
  } on FileSystemException {
    check(
      queue.hasPendingErase() && queue.load().length == 1,
      'persistent revocation marker',
    );
  }
}

Future<void> main(List<String> args) async {
  await runDelivery(
    args[0],
    Directory(args[1]),
    File(args[2]).readAsStringSync(),
  );
  print('Dart ${args[0]} PASS');
}
