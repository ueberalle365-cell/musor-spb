import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';
import 'package:url_launcher/url_launcher.dart';

import 'api.dart';
import 'map.dart';
import 'order.dart';
import 'ui.dart';

class CustomerHome extends StatefulWidget {
  final VoidCallback onChanged;
  const CustomerHome({super.key, required this.onChanged});

  @override
  State<CustomerHome> createState() => _CustomerHomeState();
}

class _CustomerHomeState extends State<CustomerHome> {
  List<Map<String, dynamic>>? _orders;
  String? _error;
  Timer? _timer;
  bool _online = true;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(const Duration(seconds: 20), (_) async { await Api.instance.syncPendingOrders(); await Api.instance.syncPendingDeletes(); await _load(); if (mounted) setState(() => _online = Api.instance.isOnline); });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final o = await Api.instance.myOrders();
      if (mounted) {
        setState(() {
          _orders = o;
          _error = null;
          _online = Api.instance.isOnline;
        });
      }
    } on ApiException catch (e) {
      if (!mounted) {
        return;
      }
      if (Api.instance.token == null) {
        widget.onChanged();
        return;
      }
      setState(() { _error = e.message; _online = false; });
    }
  }

  Future<void> _logout() async {
    await Api.instance.logout();
    widget.onChanged();
  }

  Future<void> _openOrder(String id) async {
    await Navigator.push(context, MaterialPageRoute(builder: (_) => OrderScreen(orderId: id)));
    _load();
  }

  Future<void> _create() async {
    final id = await Navigator.push<String>(
        context, MaterialPageRoute(builder: (_) => const CreateOrderScreen()));
    await _load();
    if (id != null && mounted) {
      await _openOrder(id);
    }
  }

  @override
  Widget build(BuildContext context) {
    final name = (Api.instance.user?['name'] as String?) ?? '';
    return Scaffold(
      appBar: AppBar(
        title: Text(name.isEmpty ? 'TrashOut' : 'Здравствуйте, $name'),
        actions: [IconButton(onPressed: _logout, icon: const Icon(Icons.logout), tooltip: 'Выйти')],
        bottom: RoleSwitchBar(onChanged: widget.onChanged),
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: _create,
        icon: const Icon(Icons.add),
        label: const Text('Новая заявка'),
      ),
      body: Column(children: [if (!_online) const _OfflineBanner(), Expanded(child: _body())]),
    );
  }

  Widget _body() {
    if (_orders == null) {
      return _error != null
          ? ErrorView(message: _error!, onRetry: _load)
          : const Center(child: CircularProgressIndicator());
    }
    final list = _orders!;
    return RefreshIndicator(
      onRefresh: _load,
      child: list.isEmpty
          ? ListView(children: const [
              SizedBox(height: 120),
              Icon(Icons.delete_outline, size: 64, color: Colors.grey),
              SizedBox(height: 12),
              Center(child: Text('Заявок пока нет.\nНажмите «Новая заявка».', textAlign: TextAlign.center)),
            ])
          : ListView.builder(
              padding: const EdgeInsets.fromLTRB(12, 8, 12, 96),
              itemCount: list.length,
              itemBuilder: (_, i) => OrderCard(
                order: list[i],
                onTap: () => _openOrder(list[i]['id'] as String),
                onDelete: (list[i]['offline'] == true || ['paid_out','cancelled','expired','refunded'].contains(list[i]['status'])) ? () async {
                  final id = list[i]['id'] as String;
                  if (await askConfirm(context, 'Удалить из истории?', 'Заявка будет скрыта из вашей истории.')) {
                    try { await Api.instance.deleteOrder(id); await _load(); } on ApiException catch (e) { if (mounted) toast(context, e.message); }
                  }
                } : null,
              ),
            ),
    );
  }
}

class _OfflineBanner extends StatelessWidget {
  const _OfflineBanner();
  @override Widget build(BuildContext context) => Container(width: double.infinity, padding: const EdgeInsets.all(9), color: Colors.orange.shade100, child: const Text('Нет подключения к интернету. Черновики заявок сохраняются на устройстве.', textAlign: TextAlign.center));
}

class CreateOrderScreen extends StatefulWidget {
  const CreateOrderScreen({super.key});

  @override
  State<CreateOrderScreen> createState() => _CreateOrderScreenState();
}

class _CreateOrderScreenState extends State<CreateOrderScreen> {
  final cfg = Api.instance.config!;
  String? _type;
  String _volumeKind = 'bag';
  int _volumeCount = 1;
  final _address = TextEditingController();
  final _comment = TextEditingController();
  final _floor = TextEditingController(text: '1');
  final _priceController = TextEditingController();
  bool _elevator = true;
  DateTime? _date;
  int? _fromHour;
  int? _toHour;
  int _priceValue = 90;
  LatLng? _point;
  final List<Uint8List> _photos = [];
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    final types = (cfg['types'] as List<dynamic>);
    if (types.isNotEmpty) _type = (types.first as Map<String, dynamic>)['id'] as String;
    _priceController.text = '90';
  }

  @override
  void dispose() {
    _address.dispose();
    _comment.dispose();
    _floor.dispose();
    _priceController.dispose();
    super.dispose();
  }


  Future<void> _pickPoint() async {
    final p = await Navigator.push<LatLng>(
      context,
      MaterialPageRoute(
        builder: (_) => PickPointScreen(initialCenter: districtCenter(cfg, null), initialPoint: _point),
      ),
    );
    if (p != null && mounted) {
      setState(() => _point = p);
      final address = await reverseAddress(p);
      if (mounted && address != null && address.isNotEmpty) { _address.text = address; setState(() {}); }
      else if (mounted) toast(context, 'Не удалось определить адрес. Уточните его вручную.');
    }
  }

  Future<void> _pickWhen() async {
    final now = DateTime.now();
    final d = await showDatePicker(context: context, initialDate: _date ?? now, firstDate: now, lastDate: now.add(const Duration(days: 60)));
    if (d == null || !mounted) return;
    final start = await showTimePicker(context: context, initialTime: TimeOfDay(hour: (now.hour + 1).clamp(0, 23).toInt(), minute: 0), helpText: 'Время начала (С)');
    if (start == null || !mounted) return;
    final finish = await showTimePicker(context: context, initialTime: TimeOfDay(hour: (start.hour + 1).clamp(0, 23).toInt(), minute: 0), helpText: 'Время окончания (До)');
    if (finish == null) return;
    if (finish.hour <= start.hour) { toast(context, 'Время «До» должно быть позже времени «С»'); return; }
    final startAt = DateTime(d.year, d.month, d.day, start.hour);
    if (startAt.isBefore(now)) { toast(context, 'Время начала должно быть в будущем'); return; }
    setState(() { _date = d; _fromHour = start.hour; _toHour = finish.hour; });
  }

  Future<void> _addPhoto(ImageSource source) async {
    if (_photos.length >= 5) {
      toast(context, 'Не больше 5 фото');
      return;
    }
    try {
      final x = await ImagePicker().pickImage(source: source, maxWidth: 1280, imageQuality: 70);
      if (x == null) {
        return;
      }
      final bytes = await x.readAsBytes();
      if (mounted) {
        setState(() => _photos.add(bytes));
      }
    } catch (_) {
      if (mounted) {
        toast(context, 'Не удалось получить фото');
      }
    }
  }

  Future<void> _previewPhoto(Uint8List bytes) async {
    await showDialog<void>(context: context, builder: (ctx) => Dialog(insetPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 76), child: SafeArea(child: Column(mainAxisSize: MainAxisSize.min, children: [Align(alignment: Alignment.centerRight, child: IconButton(onPressed: () => Navigator.pop(ctx), icon: const Icon(Icons.close))), Flexible(child: ConstrainedBox(constraints: BoxConstraints(maxHeight: MediaQuery.of(ctx).size.height - 190), child: InteractiveViewer(child: Image.memory(bytes, fit: BoxFit.contain)))), const SizedBox(height: 10)]))));
  }

  Future<void> _submit() async {
    if (_address.text.trim().length < 5 || !RegExp(r'[А-Яа-яЁёA-Za-z]').hasMatch(_address.text)) {
      toast(context, 'Выберите точку на карте: адрес будет определён автоматически');
      return;
    }
    if (_point == null) {
      toast(context, 'Укажите точку на карте');
      return;
    }
    if (_date == null || _fromHour == null || _toHour == null) { toast(context, 'Выберите интервал времени «С — До»'); return; }
    final chosenPrice = int.tryParse(_priceController.text.trim());
    if (chosenPrice == null || chosenPrice < 90 || chosenPrice > 90000) { toast(context, 'Стоимость должна быть от 90 до 90 000 рублей'); return; }
    setState(() => _busy = true);
    try {
      final o = await Api.instance.createOrder({
        'waste_type': _type,
        'volume': '$_volumeKind:$_volumeCount',
        'address': _address.text.trim(),
        'lat': _point!.latitude,
        'lng': _point!.longitude,
        'floor': int.tryParse(_floor.text) ?? 1,
        'elevator': _elevator,
        'scheduled_at': DateTime(_date!.year, _date!.month, _date!.day, _fromHour!).millisecondsSinceEpoch ~/ 1000,
        'scheduled_until': DateTime(_date!.year, _date!.month, _date!.day, _toHour!).millisecondsSinceEpoch ~/ 1000,
        'comment': _comment.text.trim(),
        'price': chosenPrice,
        'photos': _photos.map((b) => base64Encode(b)).toList(),
      });
      if (o['offline'] == true) { if (mounted) { toast(context, 'Заявка сохранена. Она будет опубликована после подключения к интернету.'); Navigator.pop(context); } return; }
      final payUrl = o['pay_url'] as String?;
      if (payUrl != null) {
        await launchUrl(Uri.parse(payUrl), mode: LaunchMode.externalApplication);
      }
      if (mounted) {
        Navigator.pop(context, o['id'] as String);
      }
      return;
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
    final types = (cfg['types'] as List<dynamic>).map((e) => e as Map<String, dynamic>).toList();
    final volumeLitres = _volumeCount * (_volumeKind == 'bag' ? 50 : 200);
    final volumeM3 = volumeLitres / 1000;
    return Scaffold(
      appBar: AppBar(title: const Text('Новая заявка')),
      body: ListView(
        padding: const EdgeInsets.all(10),
        children: [
          if (!Api.instance.isOnline) Container(width: double.infinity, padding: const EdgeInsets.all(10), margin: const EdgeInsets.only(bottom: 14), decoration: BoxDecoration(color: Colors.orange.shade100, borderRadius: BorderRadius.circular(10)), child: const Text('Нет подключения к интернету. Заявка сохранится на телефоне и будет опубликована после восстановления соединения. Адрес будет проверен при отправке.', textAlign: TextAlign.center)),
          PickerField(
            label: 'Что нужно сделать',
            value: _type,
            items: types.map((t) => MapEntry(t['id'] as String, t['label'] as String)).toList(),
            onChanged: (v) => setState(() => _type = v),
          ),
          const SizedBox(height: 6),
          const Text('Объём', style: TextStyle(fontWeight: FontWeight.w600)),
          SegmentedButton<String>(segments: const [ButtonSegment(value: 'bag', label: Text('Пакет')), ButtonSegment(value: 'bigbag', label: Text('Большой мешок'))], selected: {_volumeKind}, onSelectionChanged: (v) => setState(() { _volumeKind = v.first; _volumeCount = 1; }), showSelectedIcon: false),
          Text(_volumeKind == 'bag' ? '1 пакет — до 50 л (0,05 м³)' : '1 большой мешок — до 200 л (0,2 м³)', style: const TextStyle(fontSize: 12, color: Colors.black54)),
          Wrap(spacing: 6, children: [for (final n in [1,2,3]) ChoiceChip(label: Text('$n ${_volumeKind == 'bag' ? (n == 1 ? 'пакет' : 'пакета') : (n == 1 ? 'мешок' : 'мешка')}'), selected: _volumeCount == n, onSelected: (_) => setState(() => _volumeCount = n))]),
          Row(children: [const Text('Количество'), const Spacer(), Text('$_volumeCount шт. · $volumeLitres л')]),
          Slider(value: _volumeCount.toDouble(), min: 1, max: 30, divisions: 29, label: '$_volumeCount', onChanged: (v) => setState(() => _volumeCount = v.round())),
          Text('Общий объём: ${volumeM3.toStringAsFixed(2).replaceAll('.', ',')} м³', style: const TextStyle(fontSize: 12, color: Colors.black54)),
          const SizedBox(height: 6),
          TextField(
            controller: _address,
            decoration: const InputDecoration(labelText: 'Адрес (автоматически с карты)', hintText: 'Сначала выберите точку на карте', border: OutlineInputBorder()),
          ),
          const SizedBox(height: 6),
          MapPickField(point: _point, onTap: _pickPoint),
          const SizedBox(height: 6),
          Row(
            children: [
              Expanded(
                child: TextField(
                  controller: _floor,
                  keyboardType: TextInputType.number,
                  onChanged: (_) => setState(() {}),
                  onTap: () => _floor.selection = TextSelection(baseOffset: 0, extentOffset: _floor.text.length),
                  decoration: const InputDecoration(labelText: 'Этаж', border: OutlineInputBorder()),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Есть лифт'),
                  value: _elevator,
                  onChanged: (v) => setState(() => _elevator = v),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          OutlinedButton.icon(
            onPressed: _pickWhen,
            icon: const Icon(Icons.schedule),
            label: Text(_date == null ? 'Время: выбрать интервал С — До' : '${two(_date!.day)}.${two(_date!.month)}.${_date!.year}  ${two(_fromHour!)}:00 — ${two(_toHour!)}:00'),
          ),
          const SizedBox(height: 6),
          TextField(
            controller: _comment,
            maxLines: 2,
            decoration: const InputDecoration(
                labelText: 'Комментарий', hintText: 'Домофон, куда выносить…', border: OutlineInputBorder()),
          ),
          const SizedBox(height: 6),
          const Text('Фото мусора (необязательно)', style: TextStyle(fontWeight: FontWeight.w600)),
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (var i = 0; i < _photos.length; i++)
                Stack(
                  children: [
                    ClipRRect(
                      borderRadius: BorderRadius.circular(8),
                      child: GestureDetector(onTap: () => _previewPhoto(_photos[i]), child: Image.memory(_photos[i], width: 80, height: 80, fit: BoxFit.cover)),
                    ),
                    Positioned(
                      right: 0,
                      top: 0,
                      child: GestureDetector(
                        onTap: () => setState(() => _photos.removeAt(i)),
                        child: const CircleAvatar(radius: 11, child: Icon(Icons.close, size: 14)),
                      ),
                    ),
                  ],
                ),
              OutlinedButton.icon(
                onPressed: () => _addPhoto(ImageSource.camera),
                icon: const Icon(Icons.photo_camera_outlined),
                label: const Text('Снять'),
              ),
              OutlinedButton.icon(
                onPressed: () => _addPhoto(ImageSource.gallery),
                icon: const Icon(Icons.photo_library_outlined),
                label: const Text('Галерея'),
              ),
            ],
          ),
          const SizedBox(height: 8),
          TextField(controller: _priceController, keyboardType: TextInputType.number, onChanged: (v) { final n = int.tryParse(v); if (n != null) setState(() => _priceValue = n.clamp(90, 90000).toInt()); }, decoration: const InputDecoration(labelText: 'Ваша цена (руб.)', helperText: 'От 90 до 90 000 ₽', border: OutlineInputBorder())),
          Slider(value: _priceValue.toDouble(), min: 90, max: 90000, divisions: 999, label: '$_priceValue ₽', onChanged: (v) { setState(() { _priceValue = v.round(); _priceController.text = '$_priceValue'; _priceController.selection = TextSelection.collapsed(offset: _priceController.text.length); }); }),
          const SizedBox(height: 4),
          const Text('Деньги удерживаются до подтверждения выполнения.', style: TextStyle(fontSize: 12)),
          const SizedBox(height: 12),
          FilledButton(
            onPressed: _busy ? null : _submit,
            child: Text(_busy ? 'Создаём…' : 'Создать заявку'),
          ),
        ],
      ),
    );
  }
}
