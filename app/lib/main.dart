import 'package:flutter/material.dart';
import 'dart:async';

import 'api.dart';
import 'contractor.dart';
import 'customer.dart';
import 'login.dart';
import 'push_service.dart';
import 'ui.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await Api.instance.load();
  await PushService.instance.initialize();
  runApp(const App());
}

class App extends StatelessWidget {
  const App({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'TrashOut',
      debugShowCheckedModeBanner: false,
      scaffoldMessengerKey: trashOutMessengerKey,
      navigatorKey: trashOutNavigatorKey,
      theme: ThemeData(colorSchemeSeed: const Color(0xFF008C83), useMaterial3: true, visualDensity: VisualDensity.compact, inputDecorationTheme: const InputDecorationTheme(isDense: true, contentPadding: EdgeInsets.symmetric(horizontal: 10, vertical: 8))),
      home: const Root(),
    );
  }
}

class Root extends StatefulWidget {
  const Root({super.key});

  @override
  State<Root> createState() => _RootState();
}

class _RootState extends State<Root> {

  @override
  void initState() {
    super.initState();
    _boot();
  }

  Future<void> _boot() async {
    try {
      await Api.instance.loadConfig();
      if (Api.instance.token != null && Api.instance.isOnline) {
        try { await Api.instance.refreshMe(); } on ApiException { /* use cached profile offline */ }
      }
    } on ApiException {
      // Offline startup is supported: use cached config and profile where available.
    }
    if (Api.instance.token != null) unawaited(PushService.instance.registerDevice());
    if (mounted) setState(() {});
  }

  void _refresh() {
    if (Api.instance.token != null) unawaited(PushService.instance.registerDevice());
    if (mounted) {
      setState(() {});
    }
  }

  @override
  Widget build(BuildContext context) {
    final api = Api.instance;
    if (api.token == null || api.user == null) {
      return LoginScreen(onDone: _refresh);
    }
    if (api.isContractor) {
      return ContractorHome(onChanged: _refresh);
    }
    return CustomerHome(onChanged: _refresh);
  }
}
