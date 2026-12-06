import 'package:flutter/material.dart';

import 'api.dart';
import 'ui.dart';

class LoginScreen extends StatefulWidget {
  final VoidCallback onDone;
  const LoginScreen({super.key, required this.onDone});

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final _phone = TextEditingController();
  final _code = TextEditingController();
  final _name = TextEditingController();
  bool _codeSent = false;
  bool _busy = false;

  @override
  void dispose() {
    _phone.dispose();
    _code.dispose();
    _name.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    setState(() => _busy = true);
    try {
      await Api.instance.sendCode(_phone.text);
      if (mounted) {
        setState(() => _codeSent = true);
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

  Future<void> _verify() async {
    setState(() => _busy = true);
    try {
      await Api.instance.verify(_phone.text, _code.text.trim(), _name.text.trim());
      widget.onDone();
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
    return Scaffold(
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(24),
          children: [
            const SizedBox(height: 32),
            const TrashOutLogo(size: 76),
            const SizedBox(height: 12),
            const Text('TrashOut',
                textAlign: TextAlign.center, style: TextStyle(fontSize: 28, fontWeight: FontWeight.w700)),
            const SizedBox(height: 4),
            const Text('Вынос мусора в Санкт-Петербурге',
                textAlign: TextAlign.center),
            const SizedBox(height: 32),
            if (!Api.instance.isOnline) const Padding(padding: EdgeInsets.only(bottom: 14), child: Text('Нет подключения к интернету. Для входа нужен интернет; ранее авторизованный аккаунт откроется в офлайн-режиме.', textAlign: TextAlign.center, style: TextStyle(color: Colors.deepOrange))),
            TextField(
              controller: _phone,
              keyboardType: TextInputType.phone,
              enabled: !_codeSent,
              decoration: const InputDecoration(
                  labelText: 'Телефон', hintText: '+7 999 123-45-67', border: OutlineInputBorder()),
            ),
            const SizedBox(height: 16),
            if (!_codeSent)
              FilledButton(
                onPressed: _busy ? null : _send,
                child: Text(_busy ? 'Отправляем…' : 'Получить код'),
              ),
            if (_codeSent) ...[
              TextField(
                controller: _code,
                keyboardType: TextInputType.number,
                decoration: const InputDecoration(labelText: 'Код из SMS', border: OutlineInputBorder()),
              ),
              const SizedBox(height: 16),
              TextField(
                controller: _name,
                textCapitalization: TextCapitalization.words,
                decoration: const InputDecoration(
                    labelText: 'Ваше имя (при первом входе)', border: OutlineInputBorder()),
              ),
              const SizedBox(height: 16),
              const Text('Один номер — две роли: после входа переключайтесь между «Заказчик» и «Исполнитель» одной кнопкой.',
                  textAlign: TextAlign.center, style: TextStyle(fontSize: 12)),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: _busy ? null : _verify,
                child: Text(_busy ? 'Входим…' : 'Войти'),
              ),
              TextButton(
                onPressed: _busy ? null : () => setState(() => _codeSent = false),
                child: const Text('Изменить номер'),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
