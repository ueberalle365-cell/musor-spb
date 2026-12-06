import 'dart:async';

import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';
import 'package:url_launcher/url_launcher.dart';

import 'api.dart';
import 'map.dart';
import 'ui.dart';

class OrderScreen extends StatefulWidget {
  final String orderId;
  const OrderScreen({super.key, required this.orderId});

  @override
  State<OrderScreen> createState() => _OrderScreenState();
}

class _OrderScreenState extends State<OrderScreen> {
  Map<String, dynamic>? _o;
  String? _error;
  bool _busy = false;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(const Duration(seconds: 8), (_) => _load());
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final o = await Api.instance.order(widget.orderId);
      if (mounted) {
        setState(() {
          _o = o;
          _error = null;
        });
      }
    } on ApiException catch (e) {
      if (mounted) {
        setState(() => _error = e.message);
      }
    }
  }

  Future<void> _run(Future<void> Function() f, {bool popAfter = false}) async {
    setState(() => _busy = true);
    try {
      await f();
      if (popAfter && mounted) {
        Navigator.pop(context);
        return;
      }
    } on ApiException catch (e) {
      if (mounted) {
        toast(context, e.message);
      }
    }
    await _load();
    if (mounted) {
      setState(() => _busy = false);
    }
  }

  Future<void> _pay() async {
    final url = _o?['pay_url'] as String?;
    if (url != null) {
      await launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
    }
  }

  Future<void> _review() async {
    var stars = 5;
    final c = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setD) => AlertDialog(
          title: const Text('Оцените работу'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  for (var i = 1; i <= 5; i++)
                    IconButton(
                      onPressed: () => setD(() => stars = i),
                      icon: Icon(i <= stars ? Icons.star : Icons.star_border, color: Colors.amber, size: 32),
                    ),
                ],
              ),
              TextField(controller: c, maxLines: 2, decoration: const InputDecoration(hintText: 'Комментарий (необязательно)')),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Позже')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Отправить')),
          ],
        ),
      ),
    );
    if (ok == true) {
      await _run(() => Api.instance.review(widget.orderId, stars, c.text.trim()));
    }
  }

  Future<void> _afterPhoto() async {
    try {
      final x = await ImagePicker().pickImage(source: ImageSource.camera, maxWidth: 1280, imageQuality: 70);
      if (x == null) {
        return;
      }
      final bytes = await x.readAsBytes();
      await _run(() => Api.instance.uploadPhoto(widget.orderId, bytes));
    } catch (_) {
      if (mounted) {
        toast(context, 'Не удалось получить фото');
      }
    }
  }

  Future<void> _act(String a) async {
    final id = widget.orderId;
    final api = Api.instance;
    switch (a) {
      case 'pay':
        await _pay();
        break;
      case 'cancel':
        if (await askConfirm(context, 'Отменить заявку?', 'Деньги будут возвращены.')) {
          await _run(() => api.cancel(id));
        }
        break;
      case 'cancel_fee':
        if (await askConfirm(context, 'Отменить заявку?',
            'Исполнитель уже назначен. Удерживается 20% стоимости, остальное вернётся.')) {
          await _run(() => api.cancel(id));
        }
        break;
      case 'confirm':
        if (await askConfirm(context, 'Всё выполнено?', 'Деньги будут переведены исполнителю.')) {
          await _run(() => api.confirm(id));
          await _review();
        }
        break;
      case 'dispute':
        final reason = await askText(context, 'Что не так?', 'Например: вывезен не весь мусор');
        if (reason != null && reason.isNotEmpty) {
          await _run(() => api.dispute(id, reason));
        }
        break;
      case 'review':
        await _review();
        break;
      case 'accept':
        await _run(() => api.accept(id));
        break;
      case 'en_route':
        await _run(() => api.setStatus(id, 'en_route'));
        break;
      case 'arrived':
        await _run(() => api.setStatus(id, 'arrived'));
        break;
      case 'done':
        await _run(() => api.setStatus(id, 'done'));
        break;
      case 'add_after_photo':
        await _afterPhoto();
        break;
      case 'release':
        if (await askConfirm(context, 'Отказаться от заявки?', 'Это даст штрафной балл.')) {
          await _run(() => api.release(id), popAfter: true);
        }
        break;
    }
  }

  static const Map<String, String> _labels = {
    'pay': 'Оплатить',
    'cancel': 'Отменить заявку',
    'cancel_fee': 'Отменить (штраф 20%)',
    'confirm': 'Подтвердить выполнение',
    'dispute': 'Есть проблема',
    'review': 'Оставить отзыв',
    'accept': 'Принять заявку',
    'en_route': 'Выехал',
    'arrived': 'Я на месте',
    'done': 'Работа завершена',
    'add_after_photo': 'Фото «после»',
    'release': 'Отказаться',
  };
  static const Set<String> _secondary = {'cancel', 'cancel_fee', 'dispute', 'release', 'add_after_photo', 'review'};

  Widget _row(String k, String v) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SizedBox(width: 110, child: Text(k, style: const TextStyle(color: Colors.grey))),
            Expanded(child: Text(v)),
          ],
        ),
      );

  @override
  Widget build(BuildContext context) {
    final o = _o;
    return Scaffold(
      appBar: AppBar(title: const Text('Заявка')),
      body: o == null
          ? (_error != null
              ? ErrorView(message: _error!, onRetry: _load)
              : const Center(child: CircularProgressIndicator()))
          : _content(o),
    );
  }

  Widget _content(Map<String, dynamic> o) {
    final status = o['status'] as String;
    final actions = (o['actions'] as List<dynamic>).map((e) => e as String).toList();
    final photos = (o['photos'] as List<dynamic>).map((e) => e as Map<String, dynamic>).toList();
    final amount = o['price'] ?? o['payout'];
    final isContractor = Api.instance.isContractor;
    final contractor = o['contractor'] as Map<String, dynamic>?;
    final exact = exactPoint(o);
    final approx = approxPoint(o);
    final routeStatuses = ['accepted', 'en_route', 'arrived'];
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Text(o['waste_label'] as String, style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700)),
        const SizedBox(height: 6),
        Text(statusLabel(status),
            style: TextStyle(color: statusColor(status), fontWeight: FontWeight.w700, fontSize: 16)),
        const SizedBox(height: 12),
        _row(isContractor ? 'Вам заплатят' : 'Стоимость', amount == null ? '' : rub(amount as num)),
        _row('Когда', fmtDate(o['scheduled_at'] as int)),
        _row('Район', '${o['district_name']}'),
        if (o['address'] != null) _row('Адрес', o['address'] as String),
        _row('Этаж', '${o['floor']}, лифт: ${(o['elevator'] as bool) ? 'есть' : 'нет'}'),
        _row('Объём', o['volume_label'] as String),
        if ((o['comment'] as String?)?.isNotEmpty == true) _row('Комментарий', o['comment'] as String),
        if (o['customer_phone'] != null)
          _row('Заказчик', '${o['customer_name'] ?? ''} ${o['customer_phone']}'),
        if (contractor != null)
          _row('Исполнитель', '${contractor['name']} +${contractor['phone']}  ★ ${(contractor['rating'] as num).toStringAsFixed(1)}'),
        if (exact != null || approx != null) ...[
          const SizedBox(height: 12),
          MapPreview(point: exact ?? approx!, approximate: exact == null),
          if (exact == null)
            const Padding(
              padding: EdgeInsets.only(top: 4),
              child: Text('Точное место и адрес откроются после принятия заявки.', style: TextStyle(fontSize: 12)),
            ),
          if (exact != null && isContractor && routeStatuses.contains(status))
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: FilledButton.tonalIcon(
                onPressed: () => showRouteSheet(context, exact),
                icon: const Icon(Icons.directions),
                label: const Text('Построить маршрут'),
              ),
            ),
        ],
        if (photos.isNotEmpty) ...[
          const SizedBox(height: 12),
          const Text('Фото', style: TextStyle(fontWeight: FontWeight.w600)),
          const SizedBox(height: 8),
          SizedBox(
            height: 110,
            child: ListView.separated(
              scrollDirection: Axis.horizontal,
              itemCount: photos.length,
              separatorBuilder: (_, __) => const SizedBox(width: 8),
              itemBuilder: (_, i) => Column(
                children: [
                  ClipRRect(
                    borderRadius: BorderRadius.circular(8),
                    child: Image.network(
                      photos[i]['url'] as String,
                      width: 96,
                      height: 84,
                      fit: BoxFit.cover,
                      errorBuilder: (_, __, ___) => const SizedBox(width: 96, height: 84, child: Icon(Icons.broken_image)),
                    ),
                  ),
                  Text(photos[i]['kind'] == 'before' ? 'до' : 'после', style: const TextStyle(fontSize: 12)),
                ],
              ),
            ),
          ),
        ],
        const SizedBox(height: 20),
        for (final a in actions)
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: _secondary.contains(a)
                ? OutlinedButton(onPressed: _busy ? null : () => _act(a), child: Text(_labels[a] ?? a))
                : FilledButton(onPressed: _busy ? null : () => _act(a), child: Text(_labels[a] ?? a)),
          ),
        if (status == 'awaiting_payment')
          const Text('После оплаты вернитесь в приложение — статус обновится сам.', style: TextStyle(fontSize: 12)),
      ],
    );
  }
}
