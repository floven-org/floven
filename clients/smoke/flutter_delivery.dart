import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import 'dart_delivery.dart';
import 'tracking_lifecycle.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(
    const Directionality(
      textDirection: TextDirection.ltr,
      child: DeliveryApp(),
    ),
  );
}

class DeliveryApp extends StatefulWidget {
  const DeliveryApp({super.key});

  @override
  State<DeliveryApp> createState() => _DeliveryAppState();
}

class _DeliveryAppState extends State<DeliveryApp> {
  late final TrackingLifecycle _lifecycle;
  bool _started = false;
  String _status = 'Starting Floven';
  final _directory = Directory('${Directory.systemTemp.path}/floven-delivery');

  @override
  void initState() {
    super.initState();
    _lifecycle = TrackingLifecycle(() {
      if (!_started) {
        _started = true;
        _run();
      }
      return () {};
    });
  }

  Future<void> _run() async {
    _directory.createSync(recursive: true);
    final complete = File('${_directory.path}/status');
    final previous = complete.existsSync() ? complete.readAsStringSync() : '';
    final phase = switch (previous) {
      'seed PASS' => 'replay',
      'replay PASS' => 'revoked',
      _ => 'seed',
    };
    try {
      final vectors = await rootBundle.loadString('vectors.json');
      await runDelivery(phase, _directory, vectors);
      _status = '$phase PASS';
    } catch (error, stack) {
      _status = '$phase FAIL: $error\n$stack';
    }
    complete.writeAsStringSync(_status, flush: true);
    debugPrint(_status);
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Center(child: Text(_status));
}
