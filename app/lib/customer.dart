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

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(const Duration(seconds: 20), (_) => _load());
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
      setState(() => _error = e.message);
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
      body: _body(),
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
              ),
            ),
    );
  }
}

class CreateOrderScreen extends StatefulWidget {
  const CreateOrderScreen({super.key});

  @override
  State<CreateOrderScreen> createState() => _CreateOrderScreenState();
}

class _CreateOrderScreenState extends State<CreateOrderScreen> {
  final cfg = Api.instance.config!;
  String? _type;
  String _volume = 'm';
  String? _district;
  final _address = TextEditingController();
  final _comment = TextEditingController();
  final _floor = TextEditingController(text: '1');
  bool _elevator = true;
  DateTime? _when;
  LatLng? _point;
  final List<Uint8List> _photos = [];
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    final types = (cfg['types'] as List<dynamic>);
    if (types.isNotEmpty) {
      _type = (types.first as Map<String, dynamic>)['id'] as String;
    }
  }

  @override
  void dispose() {
    _address.dispose();
    _comment.dispose();
    _floor.dispose();
    super.dispose();
  }

  int? get _price {
    if (_type == null) {
      return null;
    }
    final tariff = cfg['tariff'] as Map<String, dynamic>;
    final base = (tariff[_type] as Map<String, dynamic>?)?[_volume];
    if (base == null) {
      return null;
    }
    final floor = int.tryParse(_floor.text) ?? 1;
    final per = cfg['floor_surcharge'] as int;
    final int extra = _elevator ? 0 : (floor - 1).clamp(0, 10).toInt() * per;
    return (base as int) + extra;
  }

  Future<void> _pickPoint() async {
    if (_district == null) {
      toast(context, 'Сначала выберите район');
      return;
    }
    final p = await Navigator.push<LatLng>(
      context,
      MaterialPageRoute(
        builder: (_) => PickPointScreen(initialCenter: districtCenter(cfg, _district), initialPoint: _point),
      ),
    );
    if (p != null && mounted) {
      setState(() => _point = p);
    }
  }

  Future<void> _pickWhen() async {
    final now = DateTime.now();
    final d = await showDatePicker(
      context: context,
      initialDate: now,
      firstDate: now,
      lastDate: now.add(const Duration(days: 60)),
    );
    if (d == null || !mounted) {
      return;
    }
    final t = await showTimePicker(context: context, initialTime: TimeOfDay.fromDateTime(now.add(const Duration(hours: 2))));
    if (t == null) {
      return;
    }
    setState(() => _when = DateTime(d.year, d.month, d.day, t.hour, t.minute));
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

  Future<void> _submit() async {
    if (_district == null) {
      toast(context, 'Выберите район');
      return;
    }
    if (_address.text.trim().length < 5) {
      toast(context, 'Укажите адрес');
      return;
    }
    if (_point == null) {
      toast(context, 'Укажите точку на карте');
      return;
    }
    if (_when == null) {
      toast(context, 'Выберите дату и время');
      return;
    }
    if (_photos.isEmpty) {
      toast(context, 'Добавьте хотя бы одно фото мусора');
      return;
    }
    setState(() => _busy = true);
    try {
      final o = await Api.instance.createOrder({
        'waste_type': _type,
        'volume': _volume,
        'district': _district,
        'address': _address.text.trim(),
        'lat': _point!.latitude,
        'lng': _point!.longitude,
        'floor': int.tryParse(_floor.text) ?? 1,
        'elevator': _elevator,
        'scheduled_at': _when!.millisecondsSinceEpoch ~/ 1000,
        'comment': _comment.text.trim(),
        'photos': _photos.map((b) => base64Encode(b)).toList(),
      });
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
    final volumes = (cfg['volumes'] as List<dynamic>).map((e) => e as Map<String, dynamic>).toList();
    final districts = (cfg['districts'] as List<dynamic>).map((e) => e as Map<String, dynamic>).toList();
    final price = _price;
    return Scaffold(
      appBar: AppBar(title: const Text('Новая заявка')),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          PickerField(
            label: 'Что нужно сделать',
            value: _type,
            items: types.map((t) => MapEntry(t['id'] as String, t['label'] as String)).toList(),
            onChanged: (v) => setState(() => _type = v),
          ),
          const SizedBox(height: 14),
          PickerField(
            label: 'Объём',
            value: _volume,
            items: volumes.map((t) => MapEntry(t['id'] as String, t['label'] as String)).toList(),
            onChanged: (v) => setState(() => _volume = v ?? 'm'),
          ),
          const SizedBox(height: 14),
          PickerField(
            label: 'Район Санкт-Петербурга',
            value: _district,
            items: districts.map((t) => MapEntry(t['id'] as String, t['name'] as String)).toList(),
            onChanged: (v) => setState(() => _district = v),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: _address,
            decoration: const InputDecoration(
                labelText: 'Адрес', hintText: 'Улица, дом, подъезд, квартира', border: OutlineInputBorder()),
          ),
          const SizedBox(height: 14),
          MapPickField(point: _point, onTap: _pickPoint),
          const SizedBox(height: 14),
          Row(
            children: [
              Expanded(
                child: TextField(
                  controller: _floor,
                  keyboardType: TextInputType.number,
                  onChanged: (_) => setState(() {}),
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
            label: Text(_when == null
                ? 'Выбрать дату и время'
                : '${two(_when!.day)}.${two(_when!.month)}.${_when!.year}  ${two(_when!.hour)}:${two(_when!.minute)}'),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: _comment,
            maxLines: 2,
            decoration: const InputDecoration(
                labelText: 'Комментарий', hintText: 'Домофон, куда выносить…', border: OutlineInputBorder()),
          ),
          const SizedBox(height: 14),
          const Text('Фото мусора (обязательно)', style: TextStyle(fontWeight: FontWeight.w600)),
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
                      child: Image.memory(_photos[i], width: 80, height: 80, fit: BoxFit.cover),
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
          const SizedBox(height: 20),
          if (price != null)
            Text('Стоимость: ${rub(price)}',
                style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700)),
          const SizedBox(height: 4),
          const Text('Деньги удерживаются до подтверждения выполнения.', style: TextStyle(fontSize: 12)),
          const SizedBox(height: 12),
          FilledButton(
            onPressed: _busy ? null : _submit,
            child: Text(_busy ? 'Создаём…' : 'Создать и оплатить'),
          ),
        ],
      ),
    );
  }
}
