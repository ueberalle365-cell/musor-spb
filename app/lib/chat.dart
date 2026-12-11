import 'dart:async';
import 'dart:io';
import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'package:file_picker/file_picker.dart';
import 'package:open_filex/open_filex.dart';
import 'package:path_provider/path_provider.dart';
import 'api.dart';
import 'ui.dart';

class OrderChatScreen extends StatefulWidget {
  final String orderId;
  final String? contractorId;
  const OrderChatScreen({super.key, required this.orderId, this.contractorId});
  @override State<OrderChatScreen> createState() => _OrderChatScreenState();
}
class _OrderChatScreenState extends State<OrderChatScreen> {
  final _text = TextEditingController();
  List<Map<String, dynamic>> _messages = [];
  Timer? _timer;
  bool _busy = false;
  bool _loading = false;
  String? _error;
  String? get _threadId => widget.contractorId ?? (Api.instance.isContractor ? Api.instance.user?['id']?.toString() : null);

  @override void initState() { super.initState(); _load(); _timer = Timer.periodic(const Duration(seconds: 10), (_) => _load()); }
  @override void dispose() { _timer?.cancel(); _text.dispose(); super.dispose(); }

  Future<void> _load() async {
    if (_loading) return;
    _loading = true;
    try {
      final after = _messages.isEmpty ? null : (((_messages.last['created_at'] as num).toInt()) - 1).clamp(0, 0x7fffffff).toInt();
      final incoming = await Api.instance.messages(widget.orderId, after: after, contractorId: _threadId);
      if (mounted) setState(() {
        if (after == null) {
          _messages = incoming;
        } else {
          final merged = <String, Map<String, dynamic>>{for (final m in _messages) m['id'] as String: m};
          for (final m in incoming) { merged[m['id'] as String] = m; }
          _messages = merged.values.toList()..sort((a,b) => (a['created_at'] as num).compareTo(b['created_at'] as num));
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
    try { await Api.instance.sendMessage(widget.orderId, text, contractorId: _threadId); _text.clear(); await _load(); }
    on ApiException catch (e) { if (mounted) toast(context, e.message); }
    if (mounted) setState(() => _busy = false);
  }

  Future<void> _attach() async {
    if (_busy) return;
    try {
      final result = await FilePicker.platform.pickFiles(type: FileType.custom, allowedExtensions: const ['jpg','jpeg','png','pdf'], withData: true);
      if (result == null || result.files.isEmpty) return;
      final file = result.files.single;
      final bytes = file.bytes;
      if (bytes == null || bytes.isEmpty) { if (mounted) toast(context, 'Не удалось прочитать файл'); return; }
      if (bytes.length > 8 * 1024 * 1024) { if (mounted) toast(context, 'Максимальный размер файла — 8 МБ'); return; }
      final ext = (file.extension ?? '').toLowerCase();
      final mime = ext == 'pdf' ? 'application/pdf' : (ext == 'png' ? 'image/png' : 'image/jpeg');
      setState(() => _busy = true);
      await Api.instance.sendChatAttachment(widget.orderId, file.name, mime, bytes, contractorId: _threadId);
      await _load();
    } on ApiException catch (e) { if (mounted) toast(context, e.message); }
    catch (_) { if (mounted) toast(context, 'Не удалось прикрепить файл'); }
    finally { if (mounted) setState(() => _busy = false); }
  }

  Future<void> _openAttachment(Map<String, dynamic> message) async {
    try {
      final bytes = await Api.instance.downloadChatAttachment(widget.orderId, message['id'] as String, contractorId: _threadId);
      final mime = message['attachment_type'] as String? ?? '';
      if (mime.startsWith('image/')) {
        if (!mounted) return;
        await showDialog<void>(context: context, builder: (ctx) => Dialog(
          insetPadding: const EdgeInsets.all(14),
          child: InteractiveViewer(child: Image.memory(bytes, fit: BoxFit.contain)),
        ));
      } else {
        final dir = await getTemporaryDirectory();
        final safeName = (message['attachment_name'] as String? ?? 'attachment.pdf').replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
        final file = File('${dir.path}/$safeName');
        await file.writeAsBytes(bytes, flush: true);
        final result = await OpenFilex.open(file.path);
        if (mounted && result.type != ResultType.done) toast(context, 'Не удалось открыть PDF: ${result.message}');
      }
    } on ApiException catch (e) { if (mounted) toast(context, e.message); }
    catch (_) { if (mounted) toast(context, 'Не удалось открыть вложение'); }
  }

  Widget _bubble(Map<String, dynamic> m) {
    final mine = m['sender_id'] == Api.instance.user?['id'];
    final type = m['attachment_type'] as String?;
    final isAttachment = type != null && type.isNotEmpty;
    return Align(alignment: mine ? Alignment.centerRight : Alignment.centerLeft, child: Container(
      margin: const EdgeInsets.symmetric(vertical: 4), padding: const EdgeInsets.all(10),
      constraints: const BoxConstraints(maxWidth: 320),
      decoration: BoxDecoration(color: mine ? Colors.green.shade100 : Colors.grey.shade200, borderRadius: BorderRadius.circular(12)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(m['sender_name'] ?? '', style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 12)),
        if (isAttachment) InkWell(onTap: () => _openAttachment(m), child: Padding(padding: const EdgeInsets.symmetric(vertical: 6), child: Row(mainAxisSize: MainAxisSize.min, children: [Icon(type.startsWith('image/') ? Icons.image_outlined : Icons.picture_as_pdf_outlined), const SizedBox(width: 8), Flexible(child: Text(m['attachment_name'] as String? ?? 'Вложение', overflow: TextOverflow.ellipsis)), const SizedBox(width: 6), const Icon(Icons.open_in_new, size: 16)]))),
        if (!isAttachment && (m['text'] as String? ?? '').isNotEmpty) Text(m['text'] as String),
      ]),
    ));
  }

  @override Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Чат по заявке')),
    body: Column(children: [
      if (_error != null) Padding(padding: const EdgeInsets.all(8), child: Text(_error!, style: const TextStyle(color: Colors.red))),
      Expanded(child: _messages.isEmpty ? const Center(child: Text('Сообщений пока нет')) : ListView.builder(padding: const EdgeInsets.all(12), itemCount: _messages.length, itemBuilder: (_, i) => _bubble(_messages[i]))),
      SafeArea(top: false, child: Padding(padding: const EdgeInsets.all(8), child: Row(children: [
        IconButton(onPressed: _busy ? null : _attach, tooltip: 'Прикрепить фото или PDF', icon: const Icon(Icons.attach_file)),
        Expanded(child: TextField(controller: _text, minLines: 1, maxLines: 4, decoration: const InputDecoration(hintText: 'Сообщение', border: OutlineInputBorder()))),
        const SizedBox(width: 8), IconButton(onPressed: _busy ? null : _send, icon: const Icon(Icons.send)),
      ]))),
    ]),
  );
}
