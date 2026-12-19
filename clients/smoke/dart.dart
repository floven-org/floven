import 'dart:convert';
import 'dart:io';
import 'lib/floven_events.dart';

class Queue implements EventQueue {
  List<QueueItem> items;
  Queue(this.items);
  @override
  List<QueueItem> load() => items;
  @override
  void save(List<QueueItem> items) => this.items = items;
}

void check(bool condition, String label) {
  if (!condition) throw StateError(label);
}

Future<void> main(List<String> args) async {
  final vectors = jsonDecode(File(args[0]).readAsStringSync()) as Map;
  final previous = JsonEncoder.withIndent('  ').convert(vectors['previous']);
  final identity = EventIdentity('example-1', DateTime.utc(2026, 12, 18));
  final arrays = SearchEvents.indexed(identity, tags: ['red', 'blue'], ranks: [1, 10],
      sources: [SearchEventsIndexedSourcesValue.value1Manual], flags: [false, true]);
  final arrayEnvelope = jsonDecode(arrays.body) as Map;
  final expectedArrays = vectors['arrays'] as Map;
  check(expectedArrays.entries.every((entry) =>
      jsonEncode(arrayEnvelope[entry.key]) == jsonEncode(entry.value)), 'array envelope');
  for (final tags in [['a', 'b', 'c'], ['A']]) {
    try {
      SearchEvents.indexed(identity, tags: tags, ranks: [], sources: []);
      throw StateError('Invalid tags accepted');
    } on ArgumentError {
      // Expected.
    }
  }
  final event = SearchEvents.completed(identity, hasResults: false, count: 0);
  final actual = jsonDecode(event.body) as Map;
  final expected = vectors['current'] as Map;
  check(actual.length == expected.length && expected.entries.every((entry) {
    if (entry.key == 'properties') {
      final properties = actual['properties'] as Map;
      final expectedProperties = entry.value as Map;
      return properties.length == expectedProperties.length &&
          expectedProperties.entries.every((item) => properties[item.key] == item.value);
    }
    return actual[entry.key] == entry.value;
  }), 'current envelope');
  try {
    SearchEvents.completed(identity, hasResults: false, count: 0, bucket: 'A');
    throw StateError('Invalid token accepted');
  } on ArgumentError {
    // Expected.
  }
  final queue = Queue([QueueItem('search', previous, 1000)]);
  final sent = <String>[];
  final client = EventClient(
    queue: queue,
    now: () => DateTime.fromMillisecondsSinceEpoch(1001),
    send: (channel, body) async {
      check(channel == 'search', 'channel');
      sent.add(body);
      return Delivery.accepted;
    },
  );
  check(await client.track(event) == Tracking.queued, 'queued');
  check(await client.flush() == 2, 'flush');
  check(sent.length == 2 && sent[0] == previous && sent[1] == event.body, 'replay');
  await client.track(event);
  client.setConsent(false);
  check(queue.items.isEmpty, 'erase');
  check(await client.track(event) == Tracking.denied, 'denied');
  check(await client.flush() == 0, 'flush after revocation');
  print('Dart vectors passed');
}
