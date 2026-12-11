import 'dart:convert';
import 'dart:typed_data';
import 'dart:math' as math;
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

const String kApiUrl = String.fromEnvironment('API_URL', defaultValue: 'http://10.0.2.2:3000');

String _offlineVolumeLabel(String raw) {
  final parts = raw.split(':');
  if (parts.length == 2) {
    final count = int.tryParse(parts[1]);
    if (count != null && count >= 1 && count <= 30) {
      if (parts[0] == 'bag') return '$count пакет(ов), до ${(count * 0.05).toStringAsFixed(2).replaceAll('.', ',')} м³';
      if (parts[0] == 'bigbag') return '$count × большой мешок, до ${(count * 0.2).toStringAsFixed(1).replaceAll('.', ',')} м³';
    }
  }
  return raw;
}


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
  bool isOnline = false;
  bool get isContractor => user?['role'] == 'contractor';
  String? get userId {
    final u = user;
    if (u == null) return null;
    final id = u['id'];
    return id == null ? null : id.toString();
  }
  Map<String, String> get imageHeaders => token == null ? const {} : {'Authorization': 'Bearer $token'};

  Future<SharedPreferences> get _prefs => SharedPreferences.getInstance();

  Future<void> load() async {
    final p = await _prefs;
    token = p.getString('token');
    final u = p.getString('user');
    final c = p.getString('config');
    if (u != null) user = jsonDecode(u) as Map<String, dynamic>;
    if (c != null) config = jsonDecode(c) as Map<String, dynamic>;
    config ??= _offlineConfig;
  }

  Future<void> _save() async {
    final p = await _prefs;
    if (token == null) {
      await p.remove('token'); await p.remove('user');
    } else {
      await p.setString('token', token!); await p.setString('user', jsonEncode(user));
    }
  }

  Future<void> logout({bool revokeRemote = true}) async {
    if (revokeRemote && token != null && isOnline) {
      try { await _req('DELETE', '/auth/session'); } catch (_) { /* local logout must work offline */ }
    }
    token = null; user = null; await _save();
  }

  Future<dynamic> _req(String method, String path,
      {Map<String, dynamic>? body, Map<String, String>? query}) async {
    var uri = Uri.parse(kApiUrl + path);
    if (query != null) uri = uri.replace(queryParameters: query);
    final headers = <String, String>{'Content-Type': 'application/json'};
    if (token != null) headers['Authorization'] = 'Bearer $token';
    http.Response r;
    try {
      if (method == 'GET') {
        r = await http.get(uri, headers: headers).timeout(const Duration(seconds: 5));
      } else if (method == 'DELETE') {
        r = await http.delete(uri, headers: headers).timeout(const Duration(seconds: 20));
      } else {
        r = await http.post(uri, headers: headers, body: jsonEncode(body ?? <String, dynamic>{})).timeout(const Duration(seconds: 30));
      }
      isOnline = true;
    } catch (_) {
      isOnline = false;
      throw ApiException('Нет подключения к интернету или серверу');
    }
    dynamic data;
    try { data = jsonDecode(utf8.decode(r.bodyBytes)); } catch (_) { data = null; }
    if (r.statusCode >= 400) {
      if (r.statusCode == 401 && token != null) await logout(revokeRemote: false);
      final msg = (data is Map && data['error'] is String) ? data['error'] as String : 'Ошибка ${r.statusCode}';
      throw ApiException(msg);
    }
    return data;
  }

  Future<void> loadConfig() async {
    try {
      config = (await _req('GET', '/config')) as Map<String, dynamic>;
      final p = await _prefs; await p.setString('config', jsonEncode(config));
    } on ApiException {
      config ??= _offlineConfig;
    }
  }

  static final Map<String, dynamic> _offlineConfig = {
    'city': 'Санкт-Петербург', 'city_center': {'lat': 59.9386, 'lng': 30.3141},
    'districts': [
      {'id':'admiralteysky','name':'Адмиралтейский','lat':59.910,'lng':30.270}, {'id':'vasileostrovsky','name':'Василеостровский','lat':59.942,'lng':30.250},
      {'id':'vyborgsky','name':'Выборгский','lat':60.040,'lng':30.330}, {'id':'kalininsky','name':'Калининский','lat':60.010,'lng':30.400},
      {'id':'kirovsky','name':'Кировский','lat':59.870,'lng':30.250}, {'id':'kolpinsky','name':'Колпинский','lat':59.740,'lng':30.590},
      {'id':'krasnogvardeysky','name':'Красногвардейский','lat':59.950,'lng':30.470}, {'id':'krasnoselsky','name':'Красносельский','lat':59.840,'lng':30.130},
      {'id':'kronshtadtsky','name':'Кронштадтский','lat':60.000,'lng':29.770}, {'id':'kurortny','name':'Курортный','lat':60.170,'lng':29.970},
      {'id':'moskovsky','name':'Московский','lat':59.850,'lng':30.320}, {'id':'nevsky','name':'Невский','lat':59.900,'lng':30.470},
      {'id':'petrogradsky','name':'Петроградский','lat':59.965,'lng':30.310}, {'id':'petrodvortsovy','name':'Петродворцовый','lat':59.880,'lng':29.910},
      {'id':'primorsky','name':'Приморский','lat':60.010,'lng':30.250}, {'id':'pushkinsky','name':'Пушкинский','lat':59.720,'lng':30.420},
      {'id':'frunzensky','name':'Фрунзенский','lat':59.870,'lng':30.380}, {'id':'tsentralny','name':'Центральный','lat':59.935,'lng':30.360},
    ],
    'types': [{'id':'carry_out','label':'Вынос мусора (до контейнера)','licensed':false},{'id':'household','label':'Вывоз бытового мусора','licensed':false},{'id':'bulky','label':'Вывоз крупногабарита','licensed':false},{'id':'construction','label':'Вывоз строительного мусора','licensed':false}],
    'volumes': [{'id':'bag','label':'Пакет — до 50 л'},{'id':'bigbag','label':'Большой мешок — до 200 л'}],
    'tariff': {'carry_out': {'bag':9000,'bigbag':9000}}, 'floor_surcharge':3000,
    'bounds': {'south':59.6,'north':60.25,'west':29.55,'east':30.85},
  };
  Future<String> _deviceId() async {
    final p = await _prefs;
    var id = p.getString('trashout_device_id');
    if (id == null || id.length < 16) {
      final random = math.Random.secure();
      id = List.generate(48, (_) => random.nextInt(16).toRadixString(16)).join();
      await p.setString('trashout_device_id', id);
    }
    return id;
  }
  Future<void> sendCode(String phone) async { await _req('POST', '/auth/send', body: {'phone': phone, 'device_id': await _deviceId()}); }
  Future<void> verify(String phone, String code, String name) async {
    final d = (await _req('POST', '/auth/verify', body: {'phone': phone, 'code': code, 'name': name})) as Map<String, dynamic>;
    token = d['token'] as String; user = d['user'] as Map<String, dynamic>; await _save();
  }
  Future<void> refreshMe() async { user = (await _req('GET', '/me')) as Map<String, dynamic>; await _save(); }
  Future<void> switchRole(String role) async { user = (await _req('POST', '/me/role', body: {'role': role})) as Map<String, dynamic>; await _save(); }
  Future<void> updateProfile(Map<String, dynamic> data) async { user = (await _req('POST', '/me', body: data)) as Map<String, dynamic>; await _save(); }
  Future<bool> registerPushToken(String pushToken, String platform) async {
    final result = await _req('POST', '/devices/push-token', body: {'token': pushToken, 'platform': platform}) as Map<String, dynamic>;
    return result['push_enabled'] == true;
  }
  Future<void> unregisterPushToken(String pushToken) async {
    await _req('DELETE', '/devices/push-token', query: {'token': pushToken});
  }

  Future<List<Map<String, dynamic>>> _pending() async {
    final p = await _prefs; final raw = p.getString('pending_orders');
    if (raw == null) return [];
    return (jsonDecode(raw) as List).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }
  Future<void> _savePending(List<Map<String, dynamic>> rows) async {
    final p = await _prefs; await p.setString('pending_orders', jsonEncode(rows));
  }
  Future<Map<String, dynamic>> createOrder(Map<String, dynamic> data) async {
    try { return (await _req('POST', '/orders', body: data)) as Map<String, dynamic>; }
    on ApiException {
      if (isOnline) rethrow;
      final rows = await _pending();
      final id = 'local_${DateTime.now().microsecondsSinceEpoch}';
      final row = <String, dynamic>{...data, 'id': id, 'status': 'offline_pending', 'created_at': DateTime.now().millisecondsSinceEpoch ~/ 1000};
      rows.insert(0, row); await _savePending(rows);
      return {'id': id, 'status': 'offline_pending', 'offline': true};
    }
  }
  Future<void> syncPendingOrders() async {
    if (token == null) return;
    final rows = await _pending(); if (rows.isEmpty) return;
    final remain = <Map<String, dynamic>>[];
    for (final row in rows) {
      final data = Map<String, dynamic>.from(row)..remove('id')..remove('status')..remove('created_at');
      data['client_ref'] = row['id'];
      try { await _req('POST', '/orders', body: data); }
      on ApiException catch (e) { if (isOnline) row['sync_error'] = e.message; remain.add(row); }
    }
    await _savePending(remain);
  }
  Future<List<Map<String, dynamic>>> myOrders() async {
    final role = user?['role'] ?? 'customer';
    final cacheKey = 'cached_orders_$role';
    List<Map<String, dynamic>> server = [];
    try {
      server = (await _req('GET', '/orders/mine') as List).map((e) => Map<String, dynamic>.from(e as Map)).toList();
      final p = await _prefs; await p.setString(cacheKey, jsonEncode(server));
    } on ApiException {
      isOnline = false;
      final p = await _prefs; final raw = p.getString(cacheKey);
      if (raw != null) server = (jsonDecode(raw) as List).map((e) => Map<String, dynamic>.from(e as Map)).toList();
    }
    final pending = await _pending();
    final p = await _prefs;
    final hidden = p.getStringList('pending_deletions') ?? <String>[];
    server.removeWhere((o) => hidden.contains(o['id']));
    final locals = (role == 'customer' ? pending : <Map<String, dynamic>>[]).map((e) => <String, dynamic>{
      'id': e['id'], 'status': e['sync_error'] == null ? 'offline_pending' : 'offline_error', 'sync_error': e['sync_error'], 'waste_label': 'Заявка ожидает отправки',
      'price': (e['price'] as num) * 100, 'created_at': e['created_at'], 'scheduled_at': e['scheduled_at'],
      'district_name': e['district'], 'photos': <dynamic>[], 'actions': <dynamic>[], 'offline': true,
    }).toList();
    return [...locals, ...server];
  }

  Future<void> syncPendingDeletes() async {
    if (token == null || !isOnline) return;
    final p = await _prefs; final ids = p.getStringList('pending_deletions') ?? <String>[];
    final remain = <String>[];
    for (final id in ids) {
      try { await _req('DELETE', '/orders/$id'); }
      on ApiException { remain.add(id); }
    }
    await p.setStringList('pending_deletions', remain);
  }
  Future<Map<String, dynamic>> order(String id) async {
    if (id.startsWith('local_')) {
      final rows = await _pending(); final r = rows.firstWhere((e) => e['id'] == id);
      return {'id': id, 'status': 'offline_pending', 'waste_label': 'Заявка ожидает отправки', 'address': r['address'], 'comment': r['comment'], 'price': (r['price'] as num) * 100, 'scheduled_at': r['scheduled_at'], 'scheduled_until': r['scheduled_until'], 'district_name': r['district'] ?? 'Определён по карте', 'floor': r['floor'], 'elevator': r['elevator'], 'volume_label': _offlineVolumeLabel(r['volume'].toString()), 'photos': [], 'actions': [], 'offline': true};
    }
    try { return (await _req('GET', '/orders/$id')) as Map<String, dynamic>; }
    on ApiException {
      final p = await _prefs; final raw = p.getString('cached_orders_${user?['role'] ?? 'customer'}');
      if (raw != null) {
        final cached = (jsonDecode(raw) as List).map((e) => Map<String, dynamic>.from(e as Map));
        for (final item in cached) { if (item['id'] == id) return item; }
      }
      rethrow;
    }
  }
  Future<void> deleteOrder(String id) async {
    if (id.startsWith('local_')) { final rows = await _pending(); rows.removeWhere((e) => e['id'] == id); await _savePending(rows); return; }
    try { await _req('DELETE', '/orders/$id'); }
    on ApiException {
      if (isOnline) rethrow;
      final p = await _prefs; final ids = p.getStringList('pending_deletions') ?? <String>[];
      if (!ids.contains(id)) ids.add(id);
      await p.setStringList('pending_deletions', ids);
    }
  }
  Future<List<Map<String, dynamic>>> nearby(String district) async => (await _req('GET', '/orders/nearby', query: {'district': district}) as List).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  Future<void> accept(String id) async { await _req('POST', '/orders/$id/accept'); }
  Future<void> setStatus(String id, String status) async { await _req('POST', '/orders/$id/status', body: {'status': status}); }
  Future<void> release(String id) async { await _req('POST', '/orders/$id/release'); }
  Future<void> extendTime(String id) async { await _req('POST', '/orders/$id/extend-time'); }
  Future<void> confirm(String id) async { await _req('POST', '/orders/$id/confirm'); }
  Future<void> requestAccountDeletion() async { await _req('POST', '/me/delete-request'); await refreshMe(); }
  Future<void> cancelAccountDeletion() async { await _req('POST', '/me/delete-request/cancel'); await refreshMe(); }
  Future<Map<String, dynamic>> wallet() async => (await _req('GET', '/wallet')) as Map<String, dynamic>;
  Future<List<Map<String, dynamic>>> walletTransactions() async => (await _req('GET', '/wallet/transactions') as List).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  Future<List<Map<String, dynamic>>> walletNotifications() async => (await _req('GET', '/wallet/notifications') as List).map((e) => Map<String, dynamic>.from(e as Map)).toList();
  Future<void> cancel(String id) async { await _req('POST', '/orders/$id/cancel'); }
  Future<void> dispute(String id, String reason) async { await _req('POST', '/orders/$id/dispute', body: {'reason': reason}); }
  Future<void> acceptDisputeDecision(String disputeId) async { await _req('POST', '/disputes/$disputeId/accept-decision'); }
  Future<void> appealDisputeDecision(String disputeId, String reason) async { await _req('POST', '/disputes/$disputeId/appeal', body: {'reason': reason}); }
  Future<void> review(String id, int stars, String text) async { await _req('POST', '/orders/$id/review', body: {'stars': stars, 'text': text}); }
  Future<void> uploadPhoto(String id, Uint8List bytes) async { await _req('POST', '/orders/$id/photos', body: {'data': base64Encode(bytes)}); }

  Future<List<Map<String, dynamic>>> messages(String id, {int? after, String? contractorId}) async {
    final query = <String, String>{};
    if (after != null) query['after'] = '$after';
    if (contractorId != null) query['contractor_id'] = contractorId;
    return (await _req('GET', '/orders/$id/messages', query: query.isEmpty ? null : query) as List)
        .map((e) => Map<String, dynamic>.from(e as Map)).toList();
  }
  Future<void> sendMessage(String id, String text, {String? contractorId}) async {
    await _req('POST', '/orders/$id/messages', body: {'text': text, if (contractorId != null) 'contractor_id': contractorId});
  }
  Future<void> sendChatAttachment(String id, String filename, String mimeType, Uint8List bytes, {String? contractorId}) async {
    await _req('POST', '/orders/$id/attachments', body: {
      'filename': filename, 'mime_type': mimeType, 'data': base64Encode(bytes),
      if (contractorId != null) 'contractor_id': contractorId,
    });
  }
  Future<Uint8List> downloadChatAttachment(String id, String messageId, {String? contractorId}) async {
    var uri = Uri.parse('$kApiUrl/orders/$id/attachments/$messageId');
    if (contractorId != null) uri = uri.replace(queryParameters: {'contractor_id': contractorId});
    final headers = <String, String>{};
    if (token != null) headers['Authorization'] = 'Bearer $token';
    try {
      final response = await http.get(uri, headers: headers).timeout(const Duration(seconds: 30));
      if (response.statusCode >= 400) throw ApiException('Не удалось получить вложение (${response.statusCode})');
      isOnline = true;
      return response.bodyBytes;
    } catch (e) {
      isOnline = false;
      if (e is ApiException) rethrow;
      throw ApiException('Нет подключения к серверу');
    }
  }
  Future<void> offerPrice(String id, int rubles) async { await _req('POST', '/orders/$id/offer', body: {'price': rubles}); }
  Future<void> acceptOffer(String id, String offerId) async { await _req('POST', '/orders/$id/offer/$offerId/accept'); }
  Future<List<Map<String, dynamic>>> offers(String id) async => (await _req('GET', '/orders/$id/offers') as List).map((e) => Map<String, dynamic>.from(e as Map)).toList();
}
