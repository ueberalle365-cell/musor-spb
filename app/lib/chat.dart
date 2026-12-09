import 'dart:async';
import 'package:flutter/material.dart';
import 'api.dart';
import 'ui.dart';

class OrderChatScreen extends StatefulWidget {
  final String orderId;
  const OrderChatScreen({super.key, required this.orderId});
  @override State<OrderChatScreen> createState() => _OrderChatScreenState();
}
class _OrderChatScreenState extends State<OrderChatScreen> {
  final _text = TextEditingController();
  List<Map<String, dynamic>> _messages = [];
  Timer? _timer;
  bool _busy = false;
  bool _loading = false;
  String? _error;
  @override void initState() { super.initState(); _load(); _timer = Timer.periodic(const Duration(seconds: 10), (_) => _load()); }
  @override void dispose() { _timer?.cancel(); _text.dispose(); super.dispose(); }
  Future<void> _load() async {
    if (_loading) return;
    _loading = true;
    try {
      final after = _messages.isEmpty ? null : (((_messages.last['created_at'] as num).toInt()) - 1).clamp(0, 0x7fffffff).toInt();
      final incoming = await Api.instance.messages(widget.orderId, after: after);
      if (mounted) setState(() {
        if (after == null) {
          _messages = incoming;
        } else {
          final merged = <String, Map<String, dynamic>>{for (final m in _messages) m['id'] as String: m};
          for (final m in incoming) { merged[m['id'] as String] = m; }
          _messages = merged.values.toList();
        }
        _error = null;
      });
    }
    on ApiException catch (e) { if (mounted) setState(() => _error = e.message); }
    finally { _loading = false; }
  }
  Future<void> _send() async {
    final text = _text.text.trim(); if (text.isEmpty || _busy) return;
    setState(() => _busy = true);
    try { await Api.instance.sendMessage(widget.orderId, text); _text.clear(); await _load(); }
    on ApiException catch (e) { if (mounted) toast(context, e.message); }
    if (mounted) setState(() => _busy = false);
  }
  @override Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Чат по заявке')),
    body: Column(children: [
      if (_error != null) Padding(padding: const EdgeInsets.all(8), child: Text(_error!, style: const TextStyle(color: Colors.red))),
      Expanded(child: _messages.isEmpty ? const Center(child: Text('Сообщений пока нет')) : ListView.builder(padding: const EdgeInsets.all(12), itemCount: _messages.length, itemBuilder: (_, i) {
        final m = _messages[i]; final mine = m['sender_id'] == Api.instance.user?['id'];
        return Align(alignment: mine ? Alignment.centerRight : Alignment.centerLeft, child: Container(margin: const EdgeInsets.symmetric(vertical: 4), padding: const EdgeInsets.all(10), constraints: const BoxConstraints(maxWidth: 300), decoration: BoxDecoration(color: mine ? Colors.green.shade100 : Colors.grey.shade200, borderRadius: BorderRadius.circular(12)), child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Text(m['sender_name'] ?? '', style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 12)), Text(m['text'] as String)])));
      })),
      SafeArea(top: false, child: Padding(padding: const EdgeInsets.all(8), child: Row(children: [Expanded(child: TextField(controller: _text, minLines: 1, maxLines: 4, decoration: const InputDecoration(hintText: 'Сообщение', border: OutlineInputBorder()))), const SizedBox(width: 8), IconButton(onPressed: _busy ? null : _send, icon: const Icon(Icons.send))]))),
    ]),
  );
}
