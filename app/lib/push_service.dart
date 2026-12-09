import 'dart:async';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import 'api.dart';
import 'order.dart';

final GlobalKey<NavigatorState> trashOutNavigatorKey = GlobalKey<NavigatorState>();

const String _firebaseApiKey = String.fromEnvironment('FIREBASE_API_KEY');
const String _firebaseAppId = String.fromEnvironment('FIREBASE_APP_ID');
const String _firebaseProjectId = String.fromEnvironment('FIREBASE_PROJECT_ID');
const String _firebaseSenderId = String.fromEnvironment('FIREBASE_MESSAGING_SENDER_ID');

final GlobalKey<ScaffoldMessengerState> trashOutMessengerKey = GlobalKey<ScaffoldMessengerState>();

class PushService {
  PushService._();
  static final PushService instance = PushService._();

  bool _initialized = false;
  bool _available = false;
  String? _currentToken;
  StreamSubscription<String>? _tokenSubscription;
  StreamSubscription<RemoteMessage>? _messageSubscription;
  StreamSubscription<RemoteMessage>? _openedSubscription;

  bool get configured => _available;

  Future<void> initialize() async {
    if (_initialized) return;
    _initialized = true;
    if ([_firebaseApiKey, _firebaseAppId, _firebaseProjectId, _firebaseSenderId].any((v) => v.isEmpty)) return;
    try {
      await Firebase.initializeApp(options: const FirebaseOptions(
        apiKey: _firebaseApiKey,
        appId: _firebaseAppId,
        messagingSenderId: _firebaseSenderId,
        projectId: _firebaseProjectId,
      ));
      _available = true;
      _messageSubscription = FirebaseMessaging.onMessage.listen((message) {
        final title = message.notification?.title ?? 'TrashOut';
        final body = message.notification?.body ?? 'Есть обновление по вашей заявке';
        trashOutMessengerKey.currentState?.showSnackBar(SnackBar(content: Text('$title\n$body')));
      });
      _openedSubscription = FirebaseMessaging.onMessageOpenedApp.listen(_openOrderFromMessage);
      final initialMessage = await FirebaseMessaging.instance.getInitialMessage();
      if (initialMessage != null) {
        WidgetsBinding.instance.addPostFrameCallback((_) => _openOrderFromMessage(initialMessage));
      }
      _tokenSubscription = FirebaseMessaging.instance.onTokenRefresh.listen((token) {
        _currentToken = token;
        if (Api.instance.token != null) unawaited(_register(token));
      });
    } catch (e) {
      _available = false;
      _initialized = false;
      debugPrint('Push initialization skipped: $e');
    }
  }

  Future<void> registerDevice() async {
    if (!_available || Api.instance.token == null) return;
    try {
      var settings = await FirebaseMessaging.instance.getNotificationSettings();
      if (settings.authorizationStatus == AuthorizationStatus.notDetermined) {
        settings = await FirebaseMessaging.instance.requestPermission(alert: true, badge: true, sound: true);
      }
      if (settings.authorizationStatus != AuthorizationStatus.authorized &&
          settings.authorizationStatus != AuthorizationStatus.provisional) return;
      final token = await FirebaseMessaging.instance.getToken();
      if (token == null || token.isEmpty) return;
      _currentToken = token;
      await _register(token);
    } catch (e) {
      debugPrint('Push token registration failed: $e');
    }
  }

  void _openOrderFromMessage(RemoteMessage message) {
    final orderId = message.data['orderId']?.toString();
    if (orderId == null || orderId.isEmpty) return;
    final navigator = trashOutNavigatorKey.currentState;
    if (navigator == null || Api.instance.token == null) return;
    navigator.push(MaterialPageRoute(builder: (_) => OrderScreen(orderId: orderId)));
  }

  Future<void> _register(String token) async {
    if (Api.instance.token == null) return;
    final platform = defaultTargetPlatform == TargetPlatform.iOS ? 'ios' :
        defaultTargetPlatform == TargetPlatform.android ? 'android' : 'web';
    await Api.instance.registerPushToken(token, platform);
  }

  Future<void> unregisterDevice() async {
    final token = _currentToken;
    if (token != null && Api.instance.token != null && Api.instance.isOnline) {
      try { await Api.instance.unregisterPushToken(token); } catch (_) {}
    }
    _currentToken = null;
  }

  Future<void> dispose() async {
    await _tokenSubscription?.cancel();
    await _messageSubscription?.cancel();
    await _openedSubscription?.cancel();
  }
}
