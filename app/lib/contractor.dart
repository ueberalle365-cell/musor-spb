import 'dart:async';

import 'package:flutter/material.dart';

import 'api.dart';
import 'wallet.dart';
import 'push_service.dart';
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
    _timer = Timer.periodic(const Duration(seconds: 60), (_) => _refreshProfile());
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
    await PushService.instance.unregisterDevice();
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
        height: 62,
        labelBehavior: NavigationDestinationLabelBehavior.alwaysShow,
        selectedIndex: _tab,
        onDestinationSelected: (i) => setState(() => _tab = i),
        destinations: const [
          NavigationDestination(icon: Icon(Icons.home_outlined), label: 'Дом'),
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
  bool _showMap = true;
  bool _loading = false;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    final home = (Api.instance.user?['profile'] as Map<String, dynamic>?)?['home_district'] as String?;
    _district = (home == null || home.isEmpty) ? 'all' : home;
    _load();
    _timer = Timer.periodic(const Duration(seconds: 30), (_) async { await Api.instance.syncPendingDeletes(); await _load(); });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    if (_loading) return;
    _loading = true;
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
    } finally {
      _loading = false;
    }
  }

  Future<void> _open(String id) async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => OrderScreen(orderId: id)));
    _load();
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        if (!Api.instance.isOnline) Container(width: double.infinity, padding: const EdgeInsets.all(8), color: Colors.orange.shade100, child: const Text('Нет подключения к интернету', textAlign: TextAlign.center)),
        if (widget.feed)
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 0),
            child: Row(children: [
              const Expanded(child: Text('Районы поиска — из профиля', style: TextStyle(fontSize: 12))),
              IconButton.filledTonal(onPressed: () => setState(() => _showMap = !_showMap), icon: Icon(_showMap ? Icons.list : Icons.map_outlined), tooltip: _showMap ? 'Списком' : 'На карте'),
            ]),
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
  late final TextEditingController _birthDate;
  bool _guardianConsent = false;
  String _legal = 'individual';
  final Set<String> _homes = <String>{};
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    final u = Api.instance.user!;
    final p = (u['profile'] as Map<String, dynamic>?) ?? <String, dynamic>{};
    _name = TextEditingController(text: (u['name'] as String?) ?? '');
    _birthDate = TextEditingController(text: (u['birth_date'] as String?) ?? '');
    _guardianConsent = u['guardian_consent'] == true;
    final savedLegal = (p['contractor_status'] as String?) ?? (p['legal_type'] as String?) ?? 'individual';
    _legal = ({'npd': 'individual', 'ip': 'company', 'ooo': 'company'}[savedLegal] ?? savedLegal);
    if (!['company', 'individual'].contains(_legal)) _legal = 'individual';
    final saved = (p['home_districts'] as List<dynamic>?) ?? ((p['home_district'] as String?)?.split(',') ?? <String>[]);
    _homes.addAll(saved.where((e) => e.toString().isNotEmpty).map((e) => e.toString()));
  }

  @override
  void dispose() {
    _name.dispose();
    _birthDate.dispose();
    super.dispose();
  }

  Future<void> _pickBirthDate() async {
    final existing = DateTime.tryParse(_birthDate.text);
    final now = DateTime.now();
    final picked = await showDatePicker(context: context, initialDate: existing ?? DateTime(now.year-25, now.month, now.day), firstDate: DateTime(1900), lastDate: now, helpText: 'Дата рождения');
    if (picked != null) setState(() => _birthDate.text = '${picked.year.toString().padLeft(4,'0')}-${picked.month.toString().padLeft(2,'0')}-${picked.day.toString().padLeft(2,'0')}');
  }
  Future<void> _save() async {
    setState(() => _busy = true);
    try {
      await Api.instance.updateProfile({
        'name': _name.text.trim(),
        'birth_date': _birthDate.text.trim(),
        'guardian_consent': _guardianConsent,
        'legal_type': _legal,
        'home_districts': _homes.toList(),
      });
      if (mounted) {
        toast(context, 'Профиль сохранён.');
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
    final districts = (Api.instance.config!['districts'] as List<dynamic>)
        .map((e) => e as Map<String, dynamic>)
        .toList();
    final rating = (p['rating'] as num?) ?? 0;
    return ListView(
      padding: const EdgeInsets.all(10),
      children: [
        const WalletSummaryCard(),
        const AccountDeletionCard(),
        Row(
          children: [
            Icon(Icons.person_pin_circle_outlined, color: Colors.green),
            const SizedBox(width: 8),
            const Expanded(child: Text('Профиль исполнителя')),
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
        const SizedBox(height: 6),
        TextField(controller: _birthDate, readOnly: true, onTap: _pickBirthDate, decoration: const InputDecoration(labelText: 'Дата рождения', hintText: 'ГГГГ-ММ-ДД', border: OutlineInputBorder(), suffixIcon: Icon(Icons.calendar_today))),
        CheckboxListTile(contentPadding: EdgeInsets.zero, value: _guardianConsent, onChanged: (v) => setState(() => _guardianConsent = v ?? false), title: const Text('Есть согласие родителя/законного представителя (для несовершеннолетних)'), controlAffinity: ListTileControlAffinity.leading),
        const Text('Приём платных заказов несовершеннолетними включается только после подтверждения банковского партнёра по KYC и выплатам.', style: TextStyle(fontSize: 12, color: Colors.grey)),
        const SizedBox(height: 6),
        PickerField(label: 'Статус', value: _legal, items: const [MapEntry('company', 'Компания'), MapEntry('individual', 'Физ.лицо')], onChanged: (v) => setState(() => _legal = v ?? 'individual')),
        const SizedBox(height: 8),
        const Text('Районы работы (можно выбрать несколько или все)', style: TextStyle(fontWeight: FontWeight.w600)),
        Wrap(spacing: 6, runSpacing: 0, children: [
          ChoiceChip(label: const Text('Все районы'), selected: _homes.isEmpty || _homes.length == districts.length, onSelected: (_) => setState(() { if (_homes.length == districts.length) { _homes.clear(); } else { _homes..clear()..addAll(districts.map((d) => d['id'] as String)); } })),
          for (final d in districts) ChoiceChip(label: Text(d['name'] as String), selected: _homes.contains(d['id']), onSelected: (v) => setState(() { if (v) { _homes.add(d['id'] as String); } else { _homes.remove(d['id']); } }))
        ]),
        const SizedBox(height: 4),
        const Text('Если районы не выбраны, поиск идёт по всему городу.', style: TextStyle(fontSize: 12)),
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
