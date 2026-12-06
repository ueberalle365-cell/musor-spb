import 'package:flutter/material.dart';
import 'api.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:http/http.dart' as http;
import 'dart:convert';
import 'package:latlong2/latlong.dart';
import 'package:url_launcher/url_launcher.dart';

import 'ui.dart';

export 'package:latlong2/latlong.dart' show LatLng;

/// Подложка карты — OpenStreetMap (бесплатно, без ключей). Для боевого запуска
/// замените на коммерческий тайл-сервер (MapTiler, Яндекс, 2ГИС и т. п.).
const String kTileUrl = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const String kUserAgent = 'ru.trashout.trashout';


/// Получает читаемый адрес по выбранной координате (OpenStreetMap Nominatim).
Future<String?> reverseAddress(LatLng point) async {
  try {
    final uri = Uri.https('nominatim.openstreetmap.org', '/reverse', {
      'format': 'jsonv2', 'lat': point.latitude.toString(), 'lon': point.longitude.toString(), 'zoom': '18', 'addressdetails': '1'
    });
    final r = await http.get(uri, headers: {'User-Agent': 'TrashOut/1.0 (address lookup)'}).timeout(const Duration(seconds: 10));
    if (r.statusCode != 200) return null;
    final d = jsonDecode(utf8.decode(r.bodyBytes)) as Map<String, dynamic>;
    final address = d['address'] as Map<String, dynamic>?;
    if (address == null) return null;
    final road = address['road'] ?? address['pedestrian'] ?? address['residential'] ?? address['footway'];
    final house = address['house_number'];
    final city = address['city'] ?? address['town'] ?? address['village'] ?? address['suburb'];
    final parts = [if (road != null) road, if (house != null) 'д. $house', if (city != null) city].map((e) => e.toString()).toList();
    return parts.isEmpty ? (d['display_name'] as String?) : parts.join(', ');
  } catch (_) { return null; }
}

double? _num(dynamic v) => v is num ? v.toDouble() : null;

/// Центр района из /config (если район не найден — центр города).
LatLng districtCenter(Map<String, dynamic> cfg, String? districtId) {
  final list = (cfg['districts'] as List<dynamic>? ?? <dynamic>[]);
  for (final e in list) {
    final d = e as Map<String, dynamic>;
    if (d['id'] == districtId) {
      return LatLng(_num(d['lat']) ?? 59.9386, _num(d['lng']) ?? 30.3141);
    }
  }
  final c = cfg['city_center'] as Map<String, dynamic>?;
  return LatLng(_num(c?['lat']) ?? 59.9386, _num(c?['lng']) ?? 30.3141);
}

/// Точная точка заявки (видна только участникам) или null.
LatLng? exactPoint(Map<String, dynamic> o) {
  final la = _num(o['lat']);
  final lo = _num(o['lng']);
  if (la == null || lo == null) {
    return null;
  }
  return LatLng(la, lo);
}

/// Приблизительная точка (≈1 км) для ленты, пока заявка не принята.
LatLng? approxPoint(Map<String, dynamic> o) {
  final la = _num(o['approx_lat']);
  final lo = _num(o['approx_lng']);
  if (la == null || lo == null) {
    return null;
  }
  return LatLng(la, lo);
}

Widget _attribution() => RichAttributionWidget(
      attributions: [TextSourceAttribution('OpenStreetMap contributors')],
    );

Marker _pin(LatLng p, {Color color = const Color(0xFFD32F2F), VoidCallback? onTap}) {
  return Marker(
    point: p,
    width: 44,
    height: 44,
    alignment: Alignment.topCenter,
    child: GestureDetector(
      onTap: onTap,
      child: Icon(Icons.location_on, size: 44, color: color),
    ),
  );
}

/// Небольшая карта без прокрутки пальцем (чтобы не мешать прокрутке экрана).
class MapPreview extends StatelessWidget {
  final LatLng point;
  final bool approximate;
  final double height;
  const MapPreview({super.key, required this.point, this.approximate = false, this.height = 180});

  @override
  Widget build(BuildContext context) {
    return ClipRRect(
      borderRadius: BorderRadius.circular(12),
      child: GestureDetector(
        onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => PickPointScreen(initialCenter: point, initialPoint: point))),
        child: SizedBox(
        height: height,
        child: FlutterMap(
          options: MapOptions(
            initialCenter: point,
            initialZoom: approximate ? 13 : 15,
            interactionOptions: const InteractionOptions(flags: InteractiveFlag.none),
          ),
          children: [
            TileLayer(urlTemplate: kTileUrl, userAgentPackageName: kUserAgent),
            if (approximate)
              CircleLayer(
                circles: [
                  CircleMarker(
                    point: point,
                    radius: 700,
                    useRadiusInMeter: true,
                    color: Colors.green.withAlpha(60),
                    borderColor: Colors.green,
                    borderStrokeWidth: 2,
                  ),
                ],
              )
            else
              MarkerLayer(markers: [_pin(point)]),
            _attribution(),
          ],
        ),
      ),
      ),
    );
  }
}

/// Поле формы: кнопка выбора точки или превью выбранной точки.
class MapPickField extends StatelessWidget {
  final LatLng? point;
  final VoidCallback onTap;
  const MapPickField({super.key, required this.point, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final p = point;
    if (p == null) {
      return OutlinedButton.icon(
        onPressed: onTap,
        icon: const Icon(Icons.place_outlined),
        label: const Text('Указать точку на карте'),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        MapPreview(point: p),
        TextButton.icon(
          onPressed: onTap,
          icon: const Icon(Icons.edit_location_alt_outlined),
          label: const Text('Изменить точку'),
        ),
      ],
    );
  }
}

/// Полноэкранный выбор точки: нажмите на карту, чтобы поставить метку.
class PickPointScreen extends StatefulWidget {
  final LatLng initialCenter;
  final LatLng? initialPoint;
  const PickPointScreen({super.key, required this.initialCenter, this.initialPoint});

  @override
  State<PickPointScreen> createState() => _PickPointScreenState();
}

class _PickPointScreenState extends State<PickPointScreen> {
  LatLng? _point;

  @override
  void initState() {
    super.initState();
    _point = widget.initialPoint;
  }

  @override
  Widget build(BuildContext context) {
    final p = _point;
    return Scaffold(
      appBar: AppBar(title: const Text('Точка на карте')),
      body: Stack(
        children: [
          FlutterMap(
            options: MapOptions(
              initialCenter: widget.initialPoint ?? widget.initialCenter,
              initialZoom: 15,
              minZoom: 9,
              maxZoom: 18,
              onTap: (tapPosition, latLng) => setState(() => _point = latLng),
            ),
            children: [
              TileLayer(urlTemplate: kTileUrl, userAgentPackageName: kUserAgent),
              MarkerLayer(markers: [if (p != null) _pin(p)]),
              _attribution(),
            ],
          ),
          if (!Api.instance.isOnline)
            const Positioned(left: 12, right: 12, top: 12, child: Card(child: Padding(padding: EdgeInsets.all(10), child: Text('Нет интернета: карта может отображаться без подложки. Выберите точку приблизительно и укажите адрес вручную; сервер проверит его после подключения.', textAlign: TextAlign.center)))),
          Positioned(
            left: 16,
            right: 16,
            bottom: 24,
            child: Card(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(p == null
                        ? 'Нажмите на карту там, где нужно забрать мусор'
                        : 'Точка выбрана. Можно нажать в другое место, чтобы переставить.'),
                    const SizedBox(height: 8),
                    FilledButton(
                      onPressed: p == null ? null : () => Navigator.pop(context, p),
                      child: const Text('Готово'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Карта со всеми заявками ленты (метки приблизительные, ≈1 км).
class OrdersMapView extends StatelessWidget {
  final List<Map<String, dynamic>> orders;
  final LatLng center;
  final void Function(String id) onOpen;
  const OrdersMapView({super.key, required this.orders, required this.center, required this.onOpen});

  @override
  Widget build(BuildContext context) {
    final pts = <LatLng>[];
    final markers = <Marker>[];
    for (final o in orders) {
      final p = approxPoint(o) ?? exactPoint(o);
      if (p == null) {
        continue;
      }
      pts.add(p);
      markers.add(_pin(p, color: Colors.green.shade700, onTap: () => onOpen(o['id'] as String)));
    }
    final key = orders.map((o) => o['id']).join(',');
    return Stack(
      children: [
        FlutterMap(
          key: ValueKey(key),
          options: MapOptions(
            initialCenter: pts.length == 1 ? pts.first : center,
            initialZoom: pts.length == 1 ? 14 : 11,
            initialCameraFit: pts.length >= 2
                ? CameraFit.coordinates(
                    coordinates: pts,
                    padding: const EdgeInsets.all(56),
                    maxZoom: 15,
                  )
                : null,
            minZoom: 8,
            maxZoom: 18,
          ),
          children: [
            TileLayer(urlTemplate: kTileUrl, userAgentPackageName: kUserAgent),
            MarkerLayer(markers: markers),
            _attribution(),
          ],
        ),
        if (markers.isEmpty)
          const Positioned(
            left: 16,
            right: 16,
            top: 16,
            child: Card(
              child: Padding(
                padding: EdgeInsets.all(12),
                child: Text('Подходящих заявок пока нет', textAlign: TextAlign.center),
              ),
            ),
          ),
      ],
    );
  }
}

Future<bool> _tryLaunch(String url) async {
  try {
    return await launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
  } catch (_) {
    return false;
  }
}

/// Открывает маршрут до точки во внешнем навигаторе.
Future<void> openRoute(BuildContext context, LatLng p, String app) async {
  final la = p.latitude.toStringAsFixed(6);
  final lo = p.longitude.toStringAsFixed(6);
  String url;
  switch (app) {
    case 'navi':
      url = 'yandexnavi://build_route_on_map?lat_to=$la&lon_to=$lo';
      break;
    case 'ymaps':
      url = 'yandexmaps://maps.yandex.ru/?rtext=~$la,$lo&rtt=auto';
      break;
    case 'dgis':
      url = 'dgis://2gis.ru/routeSearch/rsType/car/to/$lo,$la';
      break;
    case 'geo':
      url = 'geo:$la,$lo?q=$la,$lo';
      break;
    default:
      url = 'https://yandex.ru/maps/?rtext=~$la,$lo&rtt=auto';
  }
  final ok = await _tryLaunch(url);
  if (!ok && context.mounted) {
    toast(context, 'Не удалось открыть. Выберите другое приложение или откройте в браузере.');
  }
}

/// Нижнее меню «Построить маршрут».
Future<void> showRouteSheet(BuildContext context, LatLng p) async {
  final app = await showModalBottomSheet<String>(
    context: context,
    builder: (ctx) => SafeArea(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          const ListTile(title: Text('Построить маршрут', style: TextStyle(fontWeight: FontWeight.w700))),
          ListTile(
            leading: const Icon(Icons.navigation_outlined),
            title: const Text('Яндекс Навигатор'),
            onTap: () => Navigator.pop(ctx, 'navi'),
          ),
          ListTile(
            leading: const Icon(Icons.map_outlined),
            title: const Text('Яндекс Карты'),
            onTap: () => Navigator.pop(ctx, 'ymaps'),
          ),
          ListTile(
            leading: const Icon(Icons.explore_outlined),
            title: const Text('2ГИС'),
            onTap: () => Navigator.pop(ctx, 'dgis'),
          ),
          ListTile(
            leading: const Icon(Icons.place_outlined),
            title: const Text('Другое приложение с картами'),
            onTap: () => Navigator.pop(ctx, 'geo'),
          ),
          ListTile(
            leading: const Icon(Icons.public),
            title: const Text('Открыть в браузере'),
            onTap: () => Navigator.pop(ctx, 'web'),
          ),
        ],
      ),
    ),
  );
  if (app != null && context.mounted) {
    await openRoute(context, p, app);
  }
}
