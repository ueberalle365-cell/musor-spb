import 'dart:async';

import 'package:flutter/material.dart';

import 'api.dart';
import 'map.dart';
import 'order.dart';
import 'ui.dart';

class ContractorHome extends StatefulWidget {
  final VoidCallback onChanged;
  const ContractorHome({super.key, required this.onChanged});

  @override
  State<ContractorHome> createState() => _ContractorHomeState();
}

class _ContractorHomeState extends State<ContractorHome> {
  int _tab = 0;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    // Подтягиваем профиль, чтобы статус «проверен» появился без перезапуска.
    _timer = Timer.periodic(const Duration(seconds: 30), (_) => _refreshProfile());
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _refreshProfile() async {
    try {
      await Api.instance.refreshMe();
      if (mounted) {
        setState(() {});
      }
    } on ApiException {
      if (mounted && Api.instance.token == null) {
        widget.onChanged();
      }
    }
  }

  Future<void> _logout() async {
    await Api.instance.logout();
    widget.onChanged();
  }

  @override
  Widget build(BuildContext context) {
    final pages = <Widget>[
      _OrdersTab(feed: true),
      _OrdersTab(feed: false),
      _ProfileTab(onLogout: _logout),
    ];
    return Scaffold(
      appBar: AppBar(
        title: const Text('TrashOut'),
        bottom: RoleSwitchBar(onChanged: widget.onChanged),
      ),
      body: pages[_tab],
      bottomNavigationBar: NavigationBar(
        selectedIndex: _tab,
        onDestinationSelected: (i) => setState(() => _tab = i),
        destinations: const [
          NavigationDestination(icon: Icon(Icons.list_alt), label: 'Заявки'),
          NavigationDestination(icon: Icon(Icons.work_outline), label: 'Мои работы'),
          NavigationDestination(icon: Icon(Icons.person_outline), label: 'Профиль'),
        ],
      ),
    );
  }
}

class _OrdersTab extends StatefulWidget {
  final bool feed;
  const _OrdersTab({required this.feed});

  @override
  State<_OrdersTab> createState() => _OrdersTabState();
}

class _OrdersTabState extends State<_OrdersTab> {
  List<Map<String, dynamic>>? _orders;
  String? _error;
  late String _district;
  bool _showMap = false;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    final home = (Api.instance.user?['profile'] as Map<String, dynamic>?)?['home_district'] as String?;
    _district = (home == null || home.isEmpty) ? 'tsentralny' : home;
    _load();
    _timer = Timer.periodic(const Duration(seconds: 20), (_) async { await Api.instance.syncPendingDeletes(); await _load(); });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final list = widget.feed ? await Api.instance.nearby(_district) : await Api.instance.myOrders();
      if (mounted) {
        setState(() {
          _orders = list;
          _error = null;
        });
      }
    } on ApiException catch (e) {
      if (mounted) {
        setState(() => _error = e.message);
      }
    }
  }

  Future<void> _open(String id) async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => OrderScreen(orderId: id)));
    _load();
  }

  @override
  Widget build(BuildContext context) {
    final profile = Api.instance.user?['profile'] as Map<String, dynamic>?;
    final verified = profile?['verified'] == true;
    final districts = (Api.instance.config!['districts'] as List<dynamic>)
        .map((e) => e as Map<String, dynamic>)
        .toList();
    return Column(
      children: [
        if (!Api.instance.isOnline) Container(width: double.infinity, padding: const EdgeInsets.all(8), color: Colors.orange.shade100, child: const Text('Нет подключения к интернету', textAlign: TextAlign.center)),
        if (!verified)
          Container(
            width: double.infinity,
            color: Colors.orange.shade100,
            padding: const EdgeInsets.all(12),
            child: const Text(
                'Профиль ещё не проверен. Заполните данные во вкладке «Профиль» — после проверки можно будет принимать заявки.'),
          ),
        if (widget.feed)
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 12, 12, 0),
            child: Row(
              children: [
                Expanded(
                  child: PickerField(
                    label: 'Ищу заявки рядом с районом',
                    value: _district,
                    items: districts.map((d) => MapEntry(d['id'] as String, d['name'] as String)).toList(),
                    onChanged: (v) {
                      if (v != null) {
                        setState(() {
                          _district = v;
                          _orders = null;
                        });
                        _load();
                      }
                    },
                  ),
                ),
                const SizedBox(width: 8),
                IconButton.filledTonal(
                  onPressed: () => setState(() => _showMap = !_showMap),
                  icon: Icon(_showMap ? Icons.list : Icons.map_outlined),
                  tooltip: _showMap ? 'Списком' : 'На карте',
                ),
              ],
            ),
          ),
        Expanded(child: (widget.feed && _showMap) ? _mapView() : _list()),
      ],
    );
  }

  Widget _mapView() {
    final list = _orders;
    if (list == null) {
      return _error != null
          ? ErrorView(message: _error!, onRetry: _load)
          : const Center(child: CircularProgressIndicator());
    }
    return OrdersMapView(
      orders: list,
      center: districtCenter(Api.instance.config!, _district),
      onOpen: _open,
    );
  }

  Widget _list() {
    if (_orders == null) {
      return _error != null
          ? ErrorView(message: _error!, onRetry: _load)
          : const Center(child: CircularProgressIndicator());
    }
    final list = _orders!;
    return RefreshIndicator(
      onRefresh: _load,
      child: list.isEmpty
          ? ListView(children: [
              const SizedBox(height: 100),
              Center(
                child: Text(widget.feed ? 'Подходящих заявок пока нет' : 'У вас пока нет работ',
                    textAlign: TextAlign.center),
              ),
            ])
          : ListView.builder(
              padding: const EdgeInsets.all(12),
              itemCount: list.length,
              itemBuilder: (_, i) => OrderCard(order: list[i], onTap: () => _open(list[i]['id'] as String), onDelete: (!widget.feed && ['paid_out','cancelled','expired','refunded'].contains(list[i]['status'])) ? () async { final id = list[i]['id'] as String; if (await askConfirm(context, 'Удалить из истории?', 'Заявка будет скрыта из вашей истории.')) { try { await Api.instance.deleteOrder(id); await _load(); } on ApiException catch (e) { if (mounted) toast(context, e.message); } } } : null),
            ),
    );
  }
}

class _ProfileTab extends StatefulWidget {
  final Future<void> Function() onLogout;
  const _ProfileTab({required this.onLogout});

  @override
  State<_ProfileTab> createState() => _ProfileTabState();
}

class _ProfileTabState extends State<_ProfileTab> {
  late final TextEditingController _name;
  late final TextEditingController _inn;
  late final TextEditingController _license;
  String _legal = '';
  String _home = '';
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    final u = Api.instance.user!;
    final p = (u['profile'] as Map<String, dynamic>?) ?? <String, dynamic>{};
    _name = TextEditingController(text: (u['name'] as String?) ?? '');
    _inn = TextEditingController(text: (p['inn'] as String?) ?? '');
    _license = TextEditingController(text: (p['waste_license'] as String?) ?? '');
    _legal = (p['legal_type'] as String?) ?? '';
    _home = (p['home_district'] as String?) ?? '';
  }

  @override
  void dispose() {
    _name.dispose();
    _inn.dispose();
    _license.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    setState(() => _busy = true);
    try {
      await Api.instance.updateProfile({
        'name': _name.text.trim(),
        'legal_type': _legal,
        'inn': _inn.text.trim(),
        'waste_license': _license.text.trim(),
        'home_district': _home,
      });
      if (mounted) {
        toast(context, 'Сохранено. Изменение данных требует повторной проверки.');
      }
    } on ApiException catch (e) {
      if (mounted) {
        toast(context, e.message);
      }
    }
    if (mounted) {
      setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final u = Api.instance.user!;
    final p = (u['profile'] as Map<String, dynamic>?) ?? <String, dynamic>{};
    final verified = p['verified'] == true;
    final districts = (Api.instance.config!['districts'] as List<dynamic>)
        .map((e) => e as Map<String, dynamic>)
        .toList();
    final rating = (p['rating'] as num?) ?? 0;
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Row(
          children: [
            Icon(verified ? Icons.verified : Icons.hourglass_top, color: verified ? Colors.green : Colors.orange),
            const SizedBox(width: 8),
            Expanded(child: Text(verified ? 'Профиль проверен' : 'Профиль на проверке')),
            Text('★ ${rating.toStringAsFixed(1)} (${p['rating_count'] ?? 0})'),
          ],
        ),
        if (((p['penalty'] as int?) ?? 0) > 0)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text('Штрафных баллов: ${p['penalty']} (при 5 приём заявок блокируется)',
                style: const TextStyle(color: Colors.red, fontSize: 12)),
          ),
        const SizedBox(height: 16),
        TextField(
          controller: _name,
          decoration: const InputDecoration(labelText: 'Имя', border: OutlineInputBorder()),
        ),
        const SizedBox(height: 14),
        PickerField(
          label: 'Статус',
          value: _legal.isEmpty ? null : _legal,
          items: const [
            MapEntry('npd', 'Самозанятый'),
            MapEntry('ip', 'ИП'),
            MapEntry('ooo', 'ООО'),
          ],
          onChanged: (v) => setState(() => _legal = v ?? ''),
        ),
        const SizedBox(height: 14),
        TextField(
          controller: _inn,
          keyboardType: TextInputType.number,
          decoration: const InputDecoration(labelText: 'ИНН (10 или 12 цифр)', border: OutlineInputBorder()),
        ),
        const SizedBox(height: 14),
        TextField(
          controller: _license,
          decoration: const InputDecoration(
              labelText: 'Номер лицензии на отходы (для ИП/ООО)', border: OutlineInputBorder()),
        ),
        const SizedBox(height: 14),
        PickerField(
          label: 'Основной район работы',
          value: _home.isEmpty ? null : _home,
          items: districts.map((d) => MapEntry(d['id'] as String, d['name'] as String)).toList(),
          onChanged: (v) => setState(() => _home = v ?? ''),
        ),
        const SizedBox(height: 8),
        const Text(
            'Вывоз бытового, крупногабаритного и строительного мусора доступен только ИП и ООО с лицензией. Самозанятые берут вынос мусора.',
            style: TextStyle(fontSize: 12)),
        const SizedBox(height: 16),
        FilledButton(onPressed: _busy ? null : _save, child: Text(_busy ? 'Сохраняем…' : 'Сохранить')),
        const SizedBox(height: 8),
        OutlinedButton(onPressed: widget.onLogout, child: const Text('Выйти')),
        const SizedBox(height: 8),
        Text('Телефон: +${u['phone']}', textAlign: TextAlign.center, style: const TextStyle(fontSize: 12)),
      ],
    );
  }
}
