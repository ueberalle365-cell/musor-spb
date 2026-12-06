import 'package:flutter/material.dart';

import 'api.dart';
import 'contractor.dart';
import 'customer.dart';
import 'login.dart';
import 'ui.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await Api.instance.load();
  runApp(const App());
}

class App extends StatelessWidget {
  const App({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'TrashOut',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: const Color(0xFF2E7D32), useMaterial3: true),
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
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _boot();
  }

  Future<void> _boot() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      await Api.instance.loadConfig();
      if (Api.instance.token != null) {
        await Api.instance.refreshMe();
      }
    } on ApiException catch (e) {
      if (Api.instance.config == null) {
        _error = e.message;
      }
    }
    if (mounted) {
      setState(() => _loading = false);
    }
  }

  void _refresh() {
    if (mounted) {
      setState(() {});
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    if (_error != null) {
      return Scaffold(body: ErrorView(message: _error!, onRetry: _boot));
    }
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
