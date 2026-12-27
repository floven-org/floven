/** Embedded Dart/Flutter client runtime template emitted by `generateClients`. */
export const dartRuntime = String.raw`import 'dart:convert';
import 'dart:math';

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

/// Optional support for persisting an unfinished consent purge.
abstract class RevocableEventQueue implements EventQueue {
  bool hasPendingErase();
  void markPendingErase();
  void clearPendingErase();
}

enum Delivery { accepted, retry, rejected }
enum Tracking { accepted, retry, rejected, queued, full, denied }

sealed class QueueDiagnostic {
  const QueueDiagnostic();
}

final class QueueExpired extends QueueDiagnostic {
  final int count;
  const QueueExpired(this.count);
}

final class QueueRejected extends QueueDiagnostic {
  final String channel;
  const QueueRejected(this.channel);
}

/// Throw from the transport for a retryable response with a Retry-After header.
/// Pass a parsed HTTP date for date-form headers (for example, from HttpDate.parse on mobile).
class RetryAfter implements Exception {
  final Duration? delay;
  final DateTime? date;

  const RetryAfter.date(this.date) : delay = null;
  const RetryAfter.delay(this.delay) : date = null;

  factory RetryAfter.seconds(String header) {
    final value = header.trim();
    final seconds = RegExp(r'^[0-9]+$').hasMatch(value) ? int.tryParse(value) : null;
    return RetryAfter.delay(seconds == null || seconds > 8640000000000
        ? null : Duration(seconds: seconds));
  }
}

class RetryPolicy {
  final Duration base;
  final Duration cap;
  final double Function() _random;

  RetryPolicy({
    this.base = const Duration(seconds: 5),
    this.cap = const Duration(minutes: 5),
    double Function()? random,
  }) : _random = random ?? Random().nextDouble {
    if (base.inMilliseconds < 1 || cap < base) {
      throw ArgumentError('Invalid retry limits');
    }
  }

  Duration _delay(int ceilingMs) {
    final sample = _random();
    final fraction = sample.isFinite ? sample.clamp(0, 1) : 0.5;
    return Duration(milliseconds: (ceilingMs * (0.5 + 0.5 * fraction)).round());
  }
}

class EventClient {
  final Future<Delivery> Function(String channel, String body) _send;
  final EventQueue? _queue;
  final RevocableEventQueue? _revocable;
  final int _maxItems;
  final Duration _maxAge;
  final DateTime Function() _now;
  final RetryPolicy? _retryPolicy;
  final void Function(QueueDiagnostic)? _onDiagnostic;
  bool _allowed;
  int _consentRevision = 0;
  bool _needsErase;
  bool _flushing = false;
  QueueItem? _retryItem;
  int _ceilingMs = 0;
  DateTime? _retryAt;

  DateTime? get retryAt => _retryAt;

  EventClient({
    required Future<Delivery> Function(String channel, String body) send,
    EventQueue? queue,
    bool consent = true,
    int maxItems = 100,
    Duration maxAge = const Duration(days: 1),
    DateTime Function()? now,
    RetryPolicy? retryPolicy,
    void Function(QueueDiagnostic)? onDiagnostic,
  }) : _send = send, _queue = queue, _allowed = consent, _needsErase = !consent, _maxItems = maxItems,
       _maxAge = maxAge, _now = now ?? DateTime.now, _retryPolicy = retryPolicy, _onDiagnostic = onDiagnostic,
       _revocable = queue is RevocableEventQueue ? queue : null {
    if (maxItems < 1 || maxAge.inMilliseconds < 1) {
      throw ArgumentError('Invalid queue limits');
    }
    if (_revocable?.hasPendingErase() ?? false) {
      _allowed = false;
      _needsErase = true;
    }
  }

  void setConsent(bool allowed) {
    if (!allowed) {
      _consentRevision++;
      _allowed = false;
      _needsErase = true;
      _resetRetry();
    }
    _erase();
    _allowed = allowed;
  }

  Future<Tracking> track(EncodedEvent event) async {
    if (!_allowed) return Tracking.denied;
    final queue = _queue;
    if (queue == null) {
      final (decision, _) = await _deliver(event.channel, event.body);
      if (decision == Delivery.rejected) _report(QueueRejected(event.channel));
      return switch (decision) {
        Delivery.accepted => Tracking.accepted,
        Delivery.retry => Tracking.retry,
        Delivery.rejected => Tracking.rejected,
      };
    }
    final revision = _consentRevision;
    final time = _now().millisecondsSinceEpoch;
    final items = _loadLive(queue, time);
    if (!_allowed || _consentRevision != revision) return Tracking.denied;
    if (items.length >= _maxItems) return Tracking.full;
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
        final time = _now();
        final items = _loadLive(queue, time.millisecondsSinceEpoch);
        if (!_allowed || _consentRevision != revision) break;
        final item = (items.isEmpty ? null : items.first);
        if (_retryItem != item) _resetRetry();
        final retryAt = _retryAt;
        if (item == null || (retryAt != null && time.isBefore(retryAt))) break;
        final (decision, retryAfter) = await _deliver(item.channel, item.body);
        if (decision == Delivery.accepted) accepted++;
        if (!_allowed || _consentRevision != revision) break;
        if (decision == Delivery.retry) {
          final policy = _retryPolicy;
          if (policy != null) {
            final cap = policy.cap.inMilliseconds;
            _ceilingMs = _retryItem == null ? policy.base.inMilliseconds
                : _ceilingMs > cap ~/ 2 ? cap : _ceilingMs * 2;
            _retryItem = item;
            final failedAt = _now();
            final delay = policy._delay(_ceilingMs);
            final lowerBound = retryAfter?.delay ?? retryAfter?.date?.difference(failedAt);
            final wait = lowerBound != null && lowerBound > delay ? lowerBound : delay;
            final deadline = failedAt.millisecondsSinceEpoch + wait.inMilliseconds;
            _retryAt = DateTime.fromMillisecondsSinceEpoch(min(deadline, 8640000000000000), isUtc: true);
          }
          break;
        }
        final latest = queue.load().toList();
        if ((latest.isEmpty ? null : latest.first) == item) {
          latest.removeAt(0);
          queue.save(latest);
        }
        _resetRetry();
        if (decision == Delivery.rejected) _report(QueueRejected(item.channel));
      }
      return accepted;
    } finally {
      _flushing = false;
    }
  }

  void _report(Diagnostic diagnostic) {
    try {
      _onDiagnostic?.call(diagnostic);
    } catch (_) {}
  }

  void _erase() {
    if (!_needsErase) return;
    _revocable?.markPendingErase();
    _queue?.save([]);
    _revocable?.clearPendingErase();
    _needsErase = false;
  }

  List<QueueItem> _loadLive(EventQueue queue, int now) {
    final stored = queue.load();
    final live = stored.where((item) => now - item.queuedAtMs < _maxAge.inMilliseconds).toList();
    if (live.length < stored.length) {
      queue.save(live);
      if (_retryItem != (live.isEmpty ? null : live.first)) _resetRetry();
      _report(QueueExpired(stored.length - live.length));
    }
    return live;
  }

  void _resetRetry() {
    _retryItem = null;
    _retryAt = null;
    _ceilingMs = 0;
  }

  Future<(Delivery, RetryAfter?)> _deliver(String channel, String body) async {
    try { return (await _send(channel, body), null); }
    on RetryAfter catch (hint) { return (Delivery.retry, hint); }
    catch (_) { return (Delivery.retry, null); }
  }
}
`

/** Pubspec manifest template emitted alongside the generated Dart client. */
export const dartPackage = `name: floven_events
version: 0.3.1
description: Generated types and transport adapters for event delivery.
publish_to: none
environment:
  sdk: '>=3.0.0 <4.0.0'
`

/** Native-only file adapter. Web entry points never import it. */
export const dartDiskQueue = String.raw`import 'dart:convert';
import 'dart:io';

import 'floven_events.dart';

/// Give each app, endpoint and user context its own file in private storage.
/// Use one EventClient in one isolate to own that file at a time.
class DiskEventQueue implements RevocableEventQueue {
  final File file;
  DiskEventQueue(this.file);

  File get _marker => File(file.path + '.revoked');
  File get _staging => File(file.path + '.pending');

  @override
  List<QueueItem> load() {
    final stored = _read(file);
    if (stored == null) return [];
    return (jsonDecode(stored) as List)
        .map((item) => QueueItem.fromJson(item as Map<String, dynamic>))
        .toList();
  }

  @override
  void save(List<QueueItem> items) {
    final json = jsonEncode(items.map((item) => item.toJson()).toList());
    file.parent.createSync(recursive: true);
    _staging.writeAsStringSync(json, flush: true);
    _staging.renameSync(file.path);
  }

  @override
  bool hasPendingErase() => _read(_marker) != null;

  @override
  void markPendingErase() {
    file.parent.createSync(recursive: true);
    if (!hasPendingErase()) _marker.writeAsStringSync('1', flush: true);
  }

  @override
  void clearPendingErase() {
    if (_marker.existsSync()) _marker.deleteSync();
  }

  String? _read(File file) {
    try {
      return file.readAsStringSync();
    } on FileSystemException catch (error) {
      final code = error.osError?.errorCode;
      if (code == 2 || (Platform.isWindows && code == 3)) return null;
      rethrow;
    }
  }
}

/// Parse Retry-After from a native HTTP response.
RetryAfter httpRetryAfter(String header) {
  try {
    return RetryAfter.date(HttpDate.parse(header.trim()));
  } on HttpException {
    return RetryAfter.seconds(header);
  }
}
`
