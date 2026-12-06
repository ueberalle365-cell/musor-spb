import 'dart:convert';
import 'dart:typed_data';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

/// Адрес сервера задаётся при сборке: --dart-define=API_URL=https://example.ru
const String kApiUrl =
    String.fromEnvironment('API_URL', defaultValue: 'http://10.0.2.2:3000');

class ApiException implements Exception {
  final String message;
  ApiException(this.message);
  @override
  String toString() => message;
}

class Api {
  Api._();
  static final Api instance = Api._();

  String? token;
  Map<String, dynamic>? user;
  Map<String, dynamic>? config;

  bool get isContractor => user?['role'] == 'contractor';

  Future<void> load() async {
    final p = await SharedPreferences.getInstance();
    token = p.getString('token');
    final u = p.getString('user');
    if (u != null) {
      user = jsonDecode(u) as Map<String, dynamic>;
    }
  }

  Future<void> _save() async {
    final p = await SharedPreferences.getInstance();
    if (token == null) {
      await p.remove('token');
      await p.remove('user');
    } else {
      await p.setString('token', token!);
      await p.setString('user', jsonEncode(user));
    }
  }

  Future<void> logout() async {
    token = null;
    user = null;
    await _save();
  }

  Future<dynamic> _req(String method, String path,
      {Map<String, dynamic>? body, Map<String, String>? query}) async {
    var uri = Uri.parse(kApiUrl + path);
    if (query != null) {
      uri = uri.replace(queryParameters: query);
    }
    final headers = <String, String>{'Content-Type': 'application/json'};
    if (token != null) {
      headers['Authorization'] = 'Bearer $token';
    }
    http.Response r;
    try {
      if (method == 'GET') {
        r = await http.get(uri, headers: headers).timeout(const Duration(seconds: 30));
      } else {
        r = await http
            .post(uri, headers: headers, body: jsonEncode(body ?? <String, dynamic>{}))
            .timeout(const Duration(seconds: 60));
      }
    } catch (_) {
      throw ApiException('Нет связи с сервером. Проверьте интернет');
    }
    dynamic data;
    try {
      data = jsonDecode(utf8.decode(r.bodyBytes));
    } catch (_) {
      data = null;
    }
    if (r.statusCode >= 400) {
      if (r.statusCode == 401 && token != null) {
        await logout();
      }
      final msg = (data is Map && data['error'] is String)
          ? data['error'] as String
          : 'Ошибка ${r.statusCode}';
      throw ApiException(msg);
    }
    return data;
  }

  Future<void> loadConfig() async {
    config = (await _req('GET', '/config')) as Map<String, dynamic>;
  }

  Future<void> sendCode(String phone) async {
    await _req('POST', '/auth/send', body: {'phone': phone});
  }

  Future<void> verify(String phone, String code, String name) async {
    final d = (await _req('POST', '/auth/verify',
        body: {'phone': phone, 'code': code, 'name': name})) as Map<String, dynamic>;
    token = d['token'] as String;
    user = d['user'] as Map<String, dynamic>;
    await _save();
  }

  Future<void> refreshMe() async {
    user = (await _req('GET', '/me')) as Map<String, dynamic>;
    await _save();
  }

  /// Переключение режима: один аккаунт может быть и заказчиком, и исполнителем.
  Future<void> switchRole(String role) async {
    user = (await _req('POST', '/me/role', body: {'role': role})) as Map<String, dynamic>;
    await _save();
  }

  Future<void> updateProfile(Map<String, dynamic> data) async {
    user = (await _req('POST', '/me', body: data)) as Map<String, dynamic>;
    await _save();
  }

  Future<Map<String, dynamic>> createOrder(Map<String, dynamic> data) async =>
      (await _req('POST', '/orders', body: data)) as Map<String, dynamic>;

  Future<List<Map<String, dynamic>>> myOrders() async {
    final l = (await _req('GET', '/orders/mine')) as List<dynamic>;
    return l.map((e) => e as Map<String, dynamic>).toList();
  }

  Future<List<Map<String, dynamic>>> nearby(String district) async {
    final l = (await _req('GET', '/orders/nearby', query: {'district': district})) as List<dynamic>;
    return l.map((e) => e as Map<String, dynamic>).toList();
  }

  Future<Map<String, dynamic>> order(String id) async =>
      (await _req('GET', '/orders/$id')) as Map<String, dynamic>;

  Future<void> accept(String id) async {
    await _req('POST', '/orders/$id/accept');
  }

  Future<void> setStatus(String id, String status) async {
    await _req('POST', '/orders/$id/status', body: {'status': status});
  }

  Future<void> release(String id) async {
    await _req('POST', '/orders/$id/release');
  }

  Future<void> confirm(String id) async {
    await _req('POST', '/orders/$id/confirm');
  }

  Future<void> cancel(String id) async {
    await _req('POST', '/orders/$id/cancel');
  }

  Future<void> dispute(String id, String reason) async {
    await _req('POST', '/orders/$id/dispute', body: {'reason': reason});
  }

  Future<void> review(String id, int stars, String text) async {
    await _req('POST', '/orders/$id/review', body: {'stars': stars, 'text': text});
  }

  Future<void> uploadPhoto(String id, Uint8List bytes) async {
    await _req('POST', '/orders/$id/photos', body: {'data': base64Encode(bytes)});
  }
}
