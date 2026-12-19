/** Embedded Dart/Flutter client runtime template emitted by `generateClients`. */
export const dartRuntime = String.raw`import 'dart:convert';

class EventIdentity {
  final String id;
  final DateTime occurredAt;
  const EventIdentity(this.id, this.occurredAt);
}

class EncodedEvent {
  final String channel;
  final String body;
  const EncodedEvent._(this.channel, this.body);

  static EncodedEvent _create(String channel, String event, EventIdentity identity, Map<String, Object> properties, int version) {
    final time = identity.occurredAt.toUtc();
    if ((!_isToken(identity.id, r'^[A-Za-z0-9_-]{1,128}$')) || time.year < 1 || time.year > 9999) {
      throw ArgumentError('Invalid event identity');
    }
    final timestamp = DateTime.fromMillisecondsSinceEpoch(time.millisecondsSinceEpoch, isUtc: true).toIso8601String();
    return EncodedEvent._(channel, jsonEncode({
      'id': identity.id,
      'event': event,
      'occurredAt': timestamp,
      'properties': properties,
      'version': version,
    }));
  }
}

bool _isToken(String value, String pattern) {
  final match = RegExp(r"^(?:" + pattern + r")$").firstMatch(value);
  return match?.start == 0 && match?.end == value.length;
}

class QueueItem {
  final String channel;
  final String body;
  final int queuedAtMs;
  const QueueItem(this.channel, this.body, this.queuedAtMs);

  factory QueueItem.fromJson(Map<String, dynamic> json) =>
      QueueItem(json['channel'] as String, json['body'] as String, json['queuedAtMs'] as int);

  Map<String, Object> toJson() => {'channel': channel, 'body': body, 'queuedAtMs': queuedAtMs};

  @override
  bool operator ==(Object other) => other is QueueItem &&
      other.channel == channel && other.body == body && other.queuedAtMs == queuedAtMs;

  @override
  int get hashCode => Object.hash(channel, body, queuedAtMs);
}

abstract class EventQueue {
  List<QueueItem> load();
  void save(List<QueueItem> items);
}

enum Delivery { accepted, retry, rejected }
enum Tracking { accepted, retry, rejected, queued, full, denied }

class EventClient {
  final Future<Delivery> Function(String channel, String body) _send;
  final EventQueue? _queue;
  final int _maxItems;
  final Duration _maxAge;
  final DateTime Function() _now;
  bool _allowed;
  int _consentRevision = 0;
  bool _needsErase;
  bool _flushing = false;

  EventClient({
    required Future<Delivery> Function(String channel, String body) send,
    EventQueue? queue,
    bool consent = true,
    int maxItems = 100,
    Duration maxAge = const Duration(days: 1),
    DateTime Function()? now,
  }) : _send = send, _queue = queue, _allowed = consent, _needsErase = !consent, _maxItems = maxItems,
       _maxAge = maxAge, _now = now ?? DateTime.now {
    if (maxItems < 1 || maxAge.inMilliseconds < 1) {
      throw ArgumentError('Invalid queue limits');
    }
  }

  void setConsent(bool allowed) {
    _consentRevision++;
    if (!allowed) {
      _allowed = false;
      _needsErase = true;
    }
    _erase();
    _allowed = allowed;
  }

  Future<Tracking> track(EncodedEvent event) async {
    if (!_allowed) return Tracking.denied;
    final queue = _queue;
    if (queue == null) {
      return switch (await _deliver(event.channel, event.body)) {
        Delivery.accepted => Tracking.accepted,
        Delivery.retry => Tracking.retry,
        Delivery.rejected => Tracking.rejected,
      };
    }
    final time = _now().millisecondsSinceEpoch;
    final items = _live(queue.load(), time);
    if (items.length >= _maxItems) {
      queue.save(items);
      return Tracking.full;
    }
    queue.save([...items, QueueItem(event.channel, event.body, time)]);
    return Tracking.queued;
  }

  Future<int> flush() async {
    final queue = _queue;
    if (!_allowed) { _erase(); return 0; }
    if (queue == null || _flushing) return 0;
    _flushing = true;
    try {
      final revision = _consentRevision;
      var accepted = 0;
      while (_allowed && _consentRevision == revision) {
        final items = _live(queue.load(), _now().millisecondsSinceEpoch);
        queue.save(items);
        if (items.isEmpty) break;
        final item = items.first;
        final decision = await _deliver(item.channel, item.body);
        if (decision == Delivery.retry) break;
        if (decision == Delivery.accepted) accepted++;
        if (!_allowed || _consentRevision != revision) break;
        final latest = queue.load().toList();
        if (latest.isNotEmpty && latest.first == item) latest.removeAt(0);
        queue.save(latest);
      }
      return accepted;
    } finally {
      _flushing = false;
    }
  }

  void _erase() {
    if (!_needsErase) return;
    _queue?.save([]);
    _needsErase = false;
  }

  List<QueueItem> _live(List<QueueItem> items, int now) =>
      items.where((item) => now - item.queuedAtMs < _maxAge.inMilliseconds).toList();

  Future<Delivery> _deliver(String channel, String body) async {
    try { return await _send(channel, body); } catch (_) { return Delivery.retry; }
  }
}
`

/** Pubspec manifest template emitted alongside the generated Dart client. */
export const dartPackage = `name: floven_events
version: 0.1.0
description: Generated types and transport adapters for event delivery.
publish_to: none
environment:
  sdk: '>=3.0.0 <4.0.0'
`
