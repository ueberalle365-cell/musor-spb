import 'package:flutter/material.dart';
import 'api.dart';
import 'ui.dart';

String _money(dynamic cents) =>
    '${((cents as num? ?? 0) / 100).toStringAsFixed(2).replaceAll('.', ',')} ₽';

class WalletSummaryCard extends StatelessWidget {
  const WalletSummaryCard({super.key});

  @override
  Widget build(BuildContext context) => FutureBuilder<Map<String, dynamic>>(
        future: Api.instance.wallet(),
        builder: (context, snapshot) {
          if (snapshot.connectionState == ConnectionState.waiting &&
              !snapshot.hasData) {
            return const Card(
              child: Padding(
                padding: EdgeInsets.all(14),
                child: LinearProgressIndicator(),
              ),
            );
          }
          if (!snapshot.hasData) {
            return Card(
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Text('Кошелёк: ${snapshot.error ?? 'нет связи с сервером'}'),
              ),
            );
          }
          final w = snapshot.data!;
          return Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Row(children: [
                    Icon(Icons.account_balance_wallet_outlined),
                    SizedBox(width: 8),
                    Text('Единый кошелёк',
                        style: TextStyle(fontWeight: FontWeight.w600)),
                  ]),
                  const SizedBox(height: 8),
                  _line('Зачислено на виртуальный счёт', _money(w['available'])),
                  _line('Из них внешний вывод задержан на 24 ч',
                      _money(w['waiting_24h'])),
                  _line('Срок задержки истёк', _money(w['withdrawable'])),
                  _line('Зарезервировано по заказам', _money(w['reserved'])),
                  _line('Заморожено по спорам', _money(w['frozen'])),
                  const SizedBox(height: 8),
                  const Text(
                    'Средства принадлежат пользователю с момента зачисления на виртуальный счёт. Внешний вывод разрешён после 24 часов; сам банковский вывод появится после подключения партнёра.',
                    style: TextStyle(fontSize: 11, color: Colors.black54),
                  ),
                  const Divider(),
                  FutureBuilder<List<Map<String, dynamic>>>(
                    future: Api.instance.walletTransactions(),
                    builder: (context, ledger) {
                      if (ledger.connectionState == ConnectionState.waiting &&
                          !ledger.hasData) {
                        return const LinearProgressIndicator();
                      }
                      if (!ledger.hasData || ledger.data!.isEmpty) {
                        return const Text('История операций пока пуста.',
                            style: TextStyle(fontSize: 12));
                      }
                      return ExpansionTile(
                        tilePadding: EdgeInsets.zero,
                        title: Text('История операций (${ledger.data!.length})',
                            style: const TextStyle(
                                fontWeight: FontWeight.w600, fontSize: 13)),
                        children: ledger.data!.take(30).map((entry) {
                          final dir = entry['direction'] as String? ?? '';
                          final prefix = dir == 'out' || dir == 'fee'
                              ? '−'
                              : dir == 'in'
                                  ? '+'
                                  : '';
                          final label = entry['label'] as String? ?? 'Операция';
                          final amount = _money(entry['amount']);
                          final status = entry['status'] as String? ?? '';
                          return ListTile(
                            dense: true,
                            contentPadding: EdgeInsets.zero,
                            title: Text(label,
                                style: const TextStyle(fontSize: 12)),
                            subtitle: Text(
                                'Заказ ${entry['order_id']} · $status',
                                style: const TextStyle(fontSize: 10)),
                            trailing: Text('$prefix$amount',
                                style: const TextStyle(
                                    fontSize: 11, fontWeight: FontWeight.w600)),
                          );
                        }).toList(),
                      );
                    },
                  ),
                ],
              ),
            ),
          );
        },
      );

  Widget _line(String label, String value) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 2),
        child: Row(children: [
          Expanded(child: Text(label, style: const TextStyle(fontSize: 12))),
          Text(value,
              style:
                  const TextStyle(fontWeight: FontWeight.w600, fontSize: 12)),
        ]),
      );
}

class AccountDeletionCard extends StatefulWidget {
  const AccountDeletionCard({super.key});

  @override
  State<AccountDeletionCard> createState() => _AccountDeletionCardState();
}

class _AccountDeletionCardState extends State<AccountDeletionCard> {
  bool _busy = false;

  Future<void> _act(bool cancel) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(cancel
            ? 'Отменить удаление аккаунта?'
            : 'Запросить удаление аккаунта?'),
        content: Text(cancel
            ? 'Запрос на удаление будет отменён.'
            : 'Через 25 календарных дней личные данные будут обезличены. Удаление может быть отложено, пока остаются незавершённые заказы, споры или удержания. Финансовая история сохраняется в объёме, необходимом для учёта и закона.'),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('Назад')),
          FilledButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(cancel ? 'Отменить запрос' : 'Подтвердить')),
        ],
      ),
    );
    if (ok != true) return;
    setState(() => _busy = true);
    try {
      if (cancel) {
        await Api.instance.cancelAccountDeletion();
      } else {
        await Api.instance.requestAccountDeletion();
      }
      if (mounted) toast(context, cancel ? 'Запрос отменён' : 'Запрос принят');
    } on ApiException catch (e) {
      if (mounted) toast(context, e.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final requestedAt = Api.instance.user?['delete_requested_at'];
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('Удаление аккаунта',
                style: TextStyle(fontWeight: FontWeight.w600)),
            const SizedBox(height: 4),
            Text(
              requestedAt == null
                  ? 'Личные данные могут быть обезличены через 25 календарных дней после запроса и закрытия незавершённых обязательств. Финансовые записи сохраняются.'
                  : 'Запрос на удаление зарегистрирован. Он будет исполнен не ранее чем через 25 календарных дней и после закрытия незавершённых обязательств.',
              style: const TextStyle(fontSize: 11, color: Colors.black54),
            ),
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerRight,
              child: OutlinedButton(
                onPressed: _busy ? null : () => _act(requestedAt != null),
                child: Text(_busy
                    ? 'Выполняется…'
                    : requestedAt != null
                        ? 'Отменить запрос'
                        : 'Запросить удаление'),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
