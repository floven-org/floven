import 'package:flutter/widgets.dart';

typedef StopTracking = void Function();

/// Own one instance per mounted widget. Supply the app's tracking registration.
class TrackingLifecycle with WidgetsBindingObserver {
  TrackingLifecycle(this._start, {bool enabled = true}) : _enabled = enabled {
    WidgetsBinding.instance.addObserver(this);
    try {
      _sync();
    } catch (_) {
      WidgetsBinding.instance.removeObserver(this);
      rethrow;
    }
  }

  final StopTracking Function() _start;
  StopTracking? _stop;
  bool _enabled;
  bool _disposed = false;

  set enabled(bool value) {
    _enabled = value;
    _sync();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _sync(state);
  }

  void _sync([AppLifecycleState? state]) {
    final current = state ?? WidgetsBinding.instance.lifecycleState;
    if (!_disposed && _enabled && current == AppLifecycleState.resumed) {
      _stop ??= _start();
    } else {
      final stop = _stop;
      _stop = null;
      stop?.call();
    }
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    WidgetsBinding.instance.removeObserver(this);
    _sync();
  }
}
