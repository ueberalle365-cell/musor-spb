import 'package:flutter/material.dart';

import 'api.dart';


class TrashOutLogo extends StatelessWidget {
  final double size;
  const TrashOutLogo({super.key, this.size = 64});
  @override Widget build(BuildContext context) => Container(width: size, height: size, decoration: BoxDecoration(color: const Color(0xFF176B43), borderRadius: BorderRadius.circular(size * .28)), child: Stack(alignment: Alignment.center, children: [Icon(Icons.location_on_rounded, color: Colors.white, size: size * .72), Positioned(bottom: size * .22, child: Container(width: size * .22, height: size * .22, decoration: const BoxDecoration(color: Color(0xFFB7E4C7), shape: BoxShape.circle))) ]));
}

String rub(num kop) {
  final rubles = (kop / 100).round();
  final s = rubles.toString();
  final buf = StringBuffer();
  for (var i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 == 0) {
      buf.write('\u00A0');
    }
    buf.write(s[i]);
  }
  return '$buf\u00A0₽';
}

String two(int n) => n < 10 ? '0$n' : '$n';

String fmtDate(int epochSeconds) {
  final d = DateTime.fromMillisecondsSinceEpoch(epochSeconds * 1000);
  return '${two(d.day)}.${two(d.month)} ${two(d.hour)}:${two(d.minute)}';
}

const Map<String, String> kStatusLabels = {
  'awaiting_payment': 'Ожидает оплаты',
  'open': 'Ищем исполнителя',
  'accepted': 'Исполнитель назначен',
  'en_route': 'Исполнитель в пути',
  'arrived': 'Исполнитель на месте',
  'done': 'Ждёт подтверждения',
  'paid_out': 'Выполнена',
  'cancelled': 'Отменена',
  'disputed': 'Спор',
  'refunded': 'Возврат средств',
  'expired': 'Истекла',
};

String statusLabel(String s) => s == 'offline_pending' ? 'Сохранена на устройстве' : s == 'offline_error' ? 'Не опубликована — проверьте данные' : (kStatusLabels[s] ?? s);

Color statusColor(String s) {
  switch (s) {
    case 'paid_out':
      return Colors.green;
    case 'cancelled':
    case 'expired':
    case 'refunded':
      return Colors.grey;
    case 'disputed':
      return Colors.red;
    case 'done':
      return Colors.orange;
    default:
      return Colors.blue;
  }
}

void toast(BuildContext context, String msg) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(msg)));
}

Future<bool> askConfirm(BuildContext context, String title, String text) async {
  final r = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: Text(text),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Нет')),
        FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Да')),
      ],
    ),
  );
  return r == true;
}

Future<String?> askText(BuildContext context, String title, String hint) async {
  final c = TextEditingController();
  final r = await showDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: TextField(controller: c, maxLines: 3, decoration: InputDecoration(hintText: hint)),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Отмена')),
        FilledButton(onPressed: () => Navigator.pop(ctx, c.text.trim()), child: const Text('Отправить')),
      ],
    ),
  );
  return r;
}

/// Выпадающий список с подписью.
class PickerField extends StatelessWidget {
  final String label;
  final String? value;
  final List<MapEntry<String, String>> items;
  final ValueChanged<String?> onChanged;

  const PickerField({
    super.key,
    required this.label,
    required this.value,
    required this.items,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    final has = items.any((e) => e.key == value);
    return InputDecorator(
      decoration: InputDecoration(labelText: label, isDense: true, contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7), border: const OutlineInputBorder()),
      child: DropdownButtonHideUnderline(
        child: DropdownButton<String>(
          isExpanded: true,
          value: has ? value : null,
          hint: const Text('Выберите'),
          items: items
              .map((e) => DropdownMenuItem<String>(
                  value: e.key, child: Text(e.value, overflow: TextOverflow.ellipsis)))
              .toList(),
          onChanged: onChanged,
        ),
      ),
    );
  }
}

/// Переключатель «Заказчик / Исполнитель» под заголовком экрана.
class RoleSwitchBar extends StatefulWidget implements PreferredSizeWidget {
  final VoidCallback onChanged;
  const RoleSwitchBar({super.key, required this.onChanged});

  @override
  Size get preferredSize => const Size.fromHeight(56);

  @override
  State<RoleSwitchBar> createState() => _RoleSwitchBarState();
}

class _RoleSwitchBarState extends State<RoleSwitchBar> {
  bool _busy = false;

  Future<void> _switch(String role) async {
    final current = Api.instance.isContractor ? 'contractor' : 'customer';
    if (_busy || role == current) {
      return;
    }
    setState(() => _busy = true);
    try {
      await Api.instance.switchRole(role);
      widget.onChanged();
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
    final role = Api.instance.isContractor ? 'contractor' : 'customer';
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
      child: SegmentedButton<String>(
        showSelectedIcon: false,
        segments: const [
          ButtonSegment(value: 'customer', label: Text('Заказчик'), icon: Icon(Icons.home_outlined)),
          ButtonSegment(value: 'contractor', label: Text('Исполнитель'), icon: Icon(Icons.local_shipping_outlined)),
        ],
        selected: {role},
        onSelectionChanged: (s) => _switch(s.first),
      ),
    );
  }
}

class ErrorView extends StatelessWidget {
  final String message;
  final VoidCallback onRetry;
  const ErrorView({super.key, required this.message, required this.onRetry});

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(message, textAlign: TextAlign.center),
            const SizedBox(height: 12),
            FilledButton(onPressed: onRetry, child: const Text('Повторить')),
          ],
        ),
      ),
    );
  }
}

class OrderCard extends StatelessWidget {
  final Map<String, dynamic> order;
  final VoidCallback onTap;
  final VoidCallback? onDelete;
  const OrderCard({super.key, required this.order, required this.onTap, this.onDelete});

  @override
  Widget build(BuildContext context) {
    final status = order['status'] as String;
    final amount = order['price'] ?? order['payout'];
    final km = order['distance_km'];
    final color = statusColor(status);
    return Card(
      child: InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(9),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(order['waste_label'] as String,
                        style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 16)),
                  ),
                  if (amount != null)
                    Text(rub(amount as num), style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
                  if (onDelete != null) IconButton(onPressed: onDelete, tooltip: 'Удалить из истории', icon: const Icon(Icons.delete_outline)),
                ],
              ),
              const SizedBox(height: 6),
              Text('${order['district_name'] ?? ''} р-н · ${order['scheduled_at'] is int ? fmtDate(order['scheduled_at'] as int) : ''}'
                  '${order['scheduled_until'] is int ? ' — ${fmtDate(order['scheduled_until'] as int)}' : ''}'
                  '${km != null ? ' · $km км' : ''}'),
              const SizedBox(height: 8),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                decoration: BoxDecoration(
                  color: color.withAlpha(30),
                  borderRadius: BorderRadius.circular(20),
                ),
                child: Text(statusLabel(status),
                    style: TextStyle(color: color, fontWeight: FontWeight.w600, fontSize: 13)),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
