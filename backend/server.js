// TrashOut — бэкенд MVP. Без внешних зависимостей: Node.js 22+ (node:sqlite).
// Деньги — в копейках. Оплата: демо-провайдер (MOCK_PAYMENTS=1) либо внешний через вебхук.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const DISTRICTS = [
  ['admiralteysky', 'Адмиралтейский', 59.910, 30.270],
  ['vasileostrovsky', 'Василеостровский', 59.942, 30.250],
  ['vyborgsky', 'Выборгский', 60.040, 30.330],
  ['kalininsky', 'Калининский', 60.010, 30.400],
  ['kirovsky', 'Кировский', 59.870, 30.250],
  ['kolpinsky', 'Колпинский', 59.740, 30.590],
  ['krasnogvardeysky', 'Красногвардейский', 59.950, 30.470],
  ['krasnoselsky', 'Красносельский', 59.840, 30.130],
  ['kronshtadtsky', 'Кронштадтский', 60.000, 29.770],
  ['kurortny', 'Курортный', 60.170, 29.970],
  ['moskovsky', 'Московский', 59.850, 30.320],
  ['nevsky', 'Невский', 59.900, 30.470],
  ['petrogradsky', 'Петроградский', 59.965, 30.310],
  ['petrodvortsovy', 'Петродворцовый', 59.880, 29.910],
  ['primorsky', 'Приморский', 60.010, 30.250],
  ['pushkinsky', 'Пушкинский', 59.720, 30.420],
  ['frunzensky', 'Фрунзенский', 59.870, 30.380],
  ['tsentralny', 'Центральный', 59.935, 30.360],
].map(([id, name, lat, lng]) => ({ id, name, lat, lng }));

// Границы Санкт-Петербурга (с запасом) — точка заявки на карте должна лежать внутри.
export const CITY_BOUNDS = { south: 59.6, north: 60.25, west: 29.55, east: 30.85 };
export const CITY_CENTER = { lat: 59.9386, lng: 30.3141 };
const inCity = (lat, lng) => lat >= CITY_BOUNDS.south && lat <= CITY_BOUNDS.north && lng >= CITY_BOUNDS.west && lng <= CITY_BOUNDS.east;

// Любой зарегистрированный исполнитель может брать заявки: ИНН и лицензии в приложении не запрашиваются.
export const TYPES = [
  { id: 'carry_out', label: 'Вынос мусора (до контейнера)', licensed: false },
  { id: 'household', label: 'Вывоз бытового мусора', licensed: false },
  { id: 'bulky', label: 'Вывоз крупногабарита', licensed: false },
  { id: 'construction', label: 'Вывоз строительного мусора', licensed: false },
];
export const VOLUMES = [
  { id: 'bag', label: 'Пакет — до 50 л (0,05 м³)' },
  { id: 'bigbag', label: 'Большой мешок — до 200 л (0,2 м³)' },
];
// ТАРИФЫ — плейсхолдеры в копейках. Перед запуском замените на свои.
export const TARIFF = {
  carry_out: { s: 25000, m: 40000, l: 65000 },
  household: { s: 90000, m: 180000, l: 350000 },
  bulky: { s: 120000, m: 220000, l: 400000 },
  construction: { s: 150000, m: 300000, l: 550000 },
};
export const FLOOR_SURCHARGE = 3000; // за каждый этаж выше первого без лифта

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, phone TEXT UNIQUE NOT NULL, role TEXT NOT NULL, name TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS codes (phone TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contractors (user_id TEXT PRIMARY KEY, legal_type TEXT, inn TEXT, waste_license TEXT, verified INTEGER NOT NULL DEFAULT 0, rating REAL NOT NULL DEFAULT 0, rating_count INTEGER NOT NULL DEFAULT 0, penalty INTEGER NOT NULL DEFAULT 0, home_district TEXT);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, contractor_id TEXT, client_ref TEXT, status TEXT NOT NULL,
  waste_type TEXT NOT NULL, volume TEXT NOT NULL, floor INTEGER NOT NULL, elevator INTEGER NOT NULL,
  district TEXT NOT NULL, address TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
  scheduled_at INTEGER NOT NULL, scheduled_until INTEGER, comment TEXT, price INTEGER NOT NULL, commission INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER, hidden_customer INTEGER NOT NULL DEFAULT 0, hidden_contractor INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS orders_contractor ON orders(contractor_id);
CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, kind TEXT NOT NULL, file TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, actor_id TEXT, from_status TEXT, to_status TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, status TEXT NOT NULL, amount INTEGER NOT NULL, refund INTEGER NOT NULL DEFAULT 0, provider TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payouts (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, contractor_id TEXT NOT NULL, amount INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, author_id TEXT NOT NULL, target_id TEXT NOT NULL, stars INTEGER NOT NULL, text TEXT, created_at INTEGER NOT NULL, UNIQUE(order_id, author_id));
CREATE TABLE IF NOT EXISTS disputes (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, opened_by TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL, resolution TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS order_messages (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, sender_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS order_messages_order ON order_messages(order_id, created_at);
CREATE TABLE IF NOT EXISTS order_offers (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, contractor_id TEXT NOT NULL, price INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS order_offers_order ON order_offers(order_id, created_at);
`;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const now = () => Math.floor(Date.now() / 1000);
const uid = () => crypto.randomUUID();
const bad = (m) => new HttpError(400, m);

function normPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  if (!/^7\d{10}$/.test(d)) throw bad('Неверный номер телефона');
  return d;
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function haversineKm(aLat, aLng, bLat, bLng) {
  const r = (v) => (v * Math.PI) / 180;
  const dLat = r(bLat - aLat), dLng = r(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

async function verifyRealAddress(address, lat, lng) {
  const q = new URLSearchParams({
    format: 'jsonv2', lat: String(lat), lon: String(lng), zoom: '18', addressdetails: '1',
  });
  let response;
  try { response = await fetch(`https://nominatim.openstreetmap.org/reverse?${q}`, { headers: { 'User-Agent': 'TrashOut/1.0 (nearest-building lookup)' }, signal: AbortSignal.timeout(10000) }); }
  catch { throw new HttpError(503, 'Не удалось определить ближайшее здание. Проверьте подключение и повторите попытку'); }
  if (!response.ok) throw new HttpError(503, 'Сервис определения адреса временно недоступен');
  const match = await response.json();
  const a = match?.address || {};
  const hasBuilding = !!(a.house_number || a.building || ['building','house','apartments','residential'].includes(match?.type));
  const road = a.road || a.pedestrian || a.residential || a.footway;
  const resolved = (match?.display_name || '').trim();
  if (!match || !resolved || !hasBuilding) throw bad('Рядом с точкой не найдено здание. Передвиньте метку ближе к дому');
  // Точка выбирается на карте, поэтому доверяем reverse-geocoding по координатам,
  // а не повторному поиску введённой строки, который часто находил соседний дом.
  return resolved;
}

export function calcPrice(type, volume, floor, elevator) {
  const base = TARIFF[type]?.[volume];
  if (base == null) throw bad('Неверный тип или объём');
  const extra = elevator ? 0 : Math.min(Math.max(floor - 1, 0), 10) * FLOOR_SURCHARGE;
  return base + extra;
}

export function start(opts = {}) {
  const env = process.env;
  const cfg = {
    port: opts.port ?? +(env.PORT || 3000),
    dataDir: opts.dataDir ?? env.DATA_DIR ?? './data',
    adminToken: opts.adminToken ?? env.ADMIN_TOKEN ?? '',
    publicUrl: opts.publicUrl ?? env.PUBLIC_URL ?? '',
    devCode: opts.devCode ?? env.DEV_CODE ?? '',
    smsruApiId: opts.smsruApiId ?? env.SMSRU_API_ID ?? '',
    commission: opts.commission ?? +(env.COMMISSION_PERCENT || 15),
    enabledTypes: (opts.enabledTypes ?? 'carry_out,household,bulky,construction').split(',').map((s) => s.trim()),
    autoConfirmHours: opts.autoConfirmHours ?? +(env.AUTO_CONFIRM_HOURS || 24),
    mockPayments: (opts.mockPayments ?? env.MOCK_PAYMENTS ?? '1') === '1',
    webhookSecret: opts.webhookSecret ?? env.WEBHOOK_SECRET ?? '',
    noTimer: opts.noTimer ?? false,
    validateAddresses: opts.validateAddresses ?? (opts.noTimer ? false : (env.VALIDATE_ADDRESSES ?? '1') === '1'),
  };
  const uploadsDir = path.join(cfg.dataDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });
  const db = new DatabaseSync(path.join(cfg.dataDir, 'app.db'));
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(SCHEMA);
  try { db.exec('ALTER TABLE orders ADD COLUMN hidden_customer INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE orders ADD COLUMN hidden_contractor INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE orders ADD COLUMN client_ref TEXT'); } catch {}
  try { db.exec('ALTER TABLE orders ADD COLUMN scheduled_until INTEGER'); } catch {}
  // Старые ИНН/лицензии больше не используются; очищаем ранее сохранённые значения.
  try { db.exec('UPDATE contractors SET inn=NULL, waste_license=NULL'); } catch {}
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS orders_client_ref ON orders(customer_id, client_ref) WHERE client_ref IS NOT NULL');

  const server = http.createServer((req, res) => { handle(req, res); });
  const baseUrl = () => cfg.publicUrl || `http://localhost:${server.address().port}`;
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const all = (sql, ...p) => db.prepare(sql).all(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  // ---------- роутер ----------
  const routes = [];
  const add = (method, p, auth, fn) => {
    const keys = [];
    const re = new RegExp('^' + p.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, auth, fn });
  };
  function readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 25 * 1024 * 1024) { reject(new HttpError(413, 'Слишком большой запрос')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(bad('Некорректный JSON')); }
      });
      req.on('error', reject);
    });
  }
  function send(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  }
  function authUser(req) {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!token) throw new HttpError(401, 'Требуется вход');
    const u = one('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?', token);
    if (!u) throw new HttpError(401, 'Сессия истекла. Войдите заново');
    return u;
  }
  async function handle(req, res) {
    try {
      const url = new URL(req.url, 'http://x');
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const params = {};
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        const ctx = { req, url, params, user: null, body: {} };
        if (r.auth === 'admin') {
          if (!cfg.adminToken || !safeEq(req.headers['x-admin-token'] || '', cfg.adminToken)) throw new HttpError(403, 'Нет доступа');
        } else if (r.auth) {
          ctx.user = authUser(req);
          if (r.auth !== 'any' && ctx.user.role !== r.auth) throw new HttpError(403, 'Недоступно для вашей роли');
        }
        if (req.method === 'POST') ctx.body = await readJson(req);
        const out = await r.fn(ctx);
        if (out && out.raw) { res.writeHead(out.status || 200, { 'Content-Type': out.type }); res.end(out.body); } else send(res, 200, out ?? { ok: true });
        return;
      }
      throw new HttpError(404, 'Не найдено');
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      console.error(e);
      send(res, 500, { error: 'Внутренняя ошибка сервера' });
    }
  }

  // ---------- вспомогательное ----------
  const districtOf = (id) => DISTRICTS.find((d) => d.id === id);
  const getOrder = (id) => one('SELECT * FROM orders WHERE id = ?', id);
  const profileOf = (id) => one('SELECT * FROM contractors WHERE user_id = ?', id);
  function publicUser(u) {
    const out = { id: u.id, phone: u.phone, role: u.role, name: u.name || '' };
    const p = profileOf(u.id);
    if (p) {
      const status = ({ npd: 'individual', ip: 'company', ooo: 'company' })[p.legal_type] || p.legal_type || 'individual';
      out.profile = { legal_type: status, contractor_status: status, verified: !!p.verified, rating: p.rating || 0, rating_count: p.rating_count || 0, penalty: p.penalty || 0, home_district: p.home_district || '', home_districts: (p.home_district || '').split(',').filter(Boolean) };
    }
    return out;
  }
  function logEvent(orderId, actorId, from, to) {
    run('INSERT INTO events(order_id, actor_id, from_status, to_status, at) VALUES (?,?,?,?,?)', orderId, actorId, from, to, now());
  }
  // Атомарная смена статуса: меняется только если текущий статус в списке from.
  function transition(id, from, to, actorId, extra = {}) {
    const fromArr = Array.isArray(from) ? from : [from];
    const o = getOrder(id);
    const cols = Object.keys(extra);
    const sql = `UPDATE orders SET status=?, updated_at=?${cols.map((c) => `, ${c}=?`).join('')} WHERE id=? AND status IN (${fromArr.map(() => '?').join(',')})`;
    const r = run(sql, to, now(), ...cols.map((c) => extra[c]), id, ...fromArr);
    if (r.changes !== 1) throw new HttpError(409, 'Статус заявки уже изменился. Обновите экран');
    logEvent(id, actorId, o?.status ?? null, to);
  }
  const takeCommission = (amount) => Math.floor((amount * cfg.commission) / 100);

  function markPaid(paymentId) {
    tx(() => {
      const p = one('SELECT * FROM payments WHERE id = ?', paymentId);
      if (!p) throw new HttpError(404, 'Платёж не найден');
      if (p.status === 'succeeded') return;
      if (p.status !== 'pending') throw new HttpError(409, 'Платёж уже закрыт');
      const o = getOrder(p.order_id);
      if (o.status !== 'awaiting_payment') throw new HttpError(409, 'Заявка уже закрыта');
      run("UPDATE payments SET status='succeeded' WHERE id=?", paymentId);
      transition(o.id, 'awaiting_payment', o.contractor_id ? 'accepted' : 'open', null);
    });
  }
  function refund(orderId, amount) {
    run("UPDATE payments SET refund = ?, status = CASE WHEN ? >= amount THEN 'refunded' ELSE 'partially_refunded' END WHERE order_id = ? AND status IN ('succeeded','partially_refunded')", amount, amount, orderId);
  }
  // Выплата исполнителю: ДЕМО (в боевом режиме здесь вызов API «Безопасной сделки»).
  function settle(orderId, actorId) {
    tx(() => {
      const o = getOrder(orderId);
      if (!o || !['done', 'disputed'].includes(o.status)) throw new HttpError(409, 'Нельзя завершить заявку в этом статусе');
      run('INSERT INTO payouts(id, order_id, contractor_id, amount, kind, status, created_at) VALUES (?,?,?,?,?,?,?)', uid(), o.id, o.contractor_id, o.price - o.commission, 'work', 'paid', now());
      transition(o.id, ['done', 'disputed'], 'paid_out', actorId);
    });
  }

  function savePhoto(orderId, kind, b64) {
    const buf = Buffer.from(String(b64 || ''), 'base64');
    if (buf.length < 100 || buf.length > 8 * 1024 * 1024) throw bad('Недопустимый размер фото');
    const ext = buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg' : buf[0] === 0x89 && buf[1] === 0x50 ? 'png' : null;
    if (!ext) throw bad('Поддерживаются только JPEG и PNG');
    const file = `${uid()}.${ext}`;
    fs.writeFileSync(path.join(uploadsDir, file), buf);
    run('INSERT INTO photos(id, order_id, kind, file, created_at) VALUES (?,?,?,?,?)', uid(), orderId, kind, file, now());
  }

  function actionsFor(o, viewer, isCustomer, isContractor) {
    const s = o.status, a = [];
    if (isCustomer) {
      if (s === 'awaiting_payment') a.push('pay', 'cancel');
      else if (s === 'open') a.push('cancel');
      else if (['accepted', 'en_route', 'arrived'].includes(s)) a.push('cancel_fee');
      else if (s === 'done') a.push('confirm', 'dispute');
      else if (s === 'paid_out' && !one('SELECT 1 AS x FROM reviews WHERE order_id=? AND author_id=?', o.id, viewer.id)) a.push('review');
    } else if (viewer.role === 'contractor') {
      if (s === 'open' && !o.contractor_id && o.customer_id !== viewer.id) a.push('accept');
      if (isContractor) {
        if (s === 'accepted') a.push('en_route', 'release');
        if (s === 'en_route') a.push('arrived', 'release');
        if (s === 'arrived') a.push('add_after_photo', 'done');
      }
    }
    return a;
  }
  function shapeOrder(o, viewer) {
    const isCustomer = viewer.role === 'customer' && o.customer_id === viewer.id;
    const isContractor = viewer.role === 'contractor' && o.contractor_id === viewer.id;
    const d = districtOf(o.district);
    const out = {
      id: o.id, status: o.status, waste_type: o.waste_type,
      waste_label: TYPES.find((t) => t.id === o.waste_type)?.label ?? o.waste_type,
      volume: o.volume, volume_label: (() => { const m = /^(bag|bigbag):(\d+)$/.exec(o.volume); if (m) { const n = Number(m[2]); return m[1] === 'bag' ? `${n} пакет(ов), до ${(n * 0.05).toFixed(2).replace('.', ',')} м³` : `${n} × большой мешок, до ${(n * 0.2).toFixed(1).replace('.', ',')} м³`; } return VOLUMES.find((v) => v.id === o.volume)?.label ?? ({ s: 'Старый объём: небольшой', m: 'Старый объём: средний', l: 'Старый объём: большой' })[o.volume] ?? o.volume; })(),
      floor: o.floor, elevator: !!o.elevator, district: o.district, district_name: d?.name ?? '',
      scheduled_at: o.scheduled_at, scheduled_until: o.scheduled_until, created_at: o.created_at,
      photos: all('SELECT kind, file FROM photos WHERE order_id = ? ORDER BY created_at', o.id).map((p) => ({ kind: p.kind, url: `${baseUrl()}/uploads/${p.file}` })),
      actions: actionsFor(o, viewer, isCustomer, isContractor),
    };
    if (viewer.role === 'customer') out.price = o.price; else out.payout = o.price - o.commission;
    if (isCustomer || isContractor) {
      out.address = o.address; out.comment = o.comment || '';
      out.lat = o.lat; out.lng = o.lng; // точная точка — только участникам заявки
    } else {
      out.approx_lat = Math.round(o.lat * 100) / 100; out.approx_lng = Math.round(o.lng * 100) / 100; // ≈ 1 км
    }
    if (isContractor) {
      const c = one('SELECT name, phone FROM users WHERE id = ?', o.customer_id);
      out.customer_name = c?.name || ''; out.customer_phone = c?.phone || '';
    }
    if (isCustomer && o.contractor_id) {
      const c = one('SELECT name, phone FROM users WHERE id = ?', o.contractor_id);
      const p = profileOf(o.contractor_id);
      out.contractor = { name: c?.name || '', phone: c?.phone || '', rating: p?.rating || 0 };
    }
    if (isCustomer && o.status === 'awaiting_payment') {
      const p = one("SELECT id FROM payments WHERE order_id = ? AND status = 'pending'", o.id);
      if (p) out.pay_url = `${baseUrl()}/pay/${p.id}`;
    }
    return out;
  }
  function contractorCanTake(userId, wasteType) {
    const t = TYPES.find((x) => x.id === wasteType);
    return !!(t && cfg.enabledTypes.includes(t.id));
  }

  // ---------- публичные ----------
  add('GET', '/health', null, () => ({ ok: true }));
  add('GET', '/config', null, () => ({
    city: 'Санкт-Петербург', districts: DISTRICTS,
    types: TYPES.filter((t) => cfg.enabledTypes.includes(t.id)), volumes: VOLUMES,
    tariff: TARIFF, floor_surcharge: FLOOR_SURCHARGE, commission_percent: cfg.commission,
    city_center: CITY_CENTER, bounds: CITY_BOUNDS,
  }));
  add('GET', '/uploads/:file', null, ({ params }) => {
    if (!/^[a-f0-9-]+\.(jpg|png)$/.test(params.file)) throw new HttpError(404, 'Не найдено');
    const f = path.join(uploadsDir, params.file);
    if (!fs.existsSync(f)) throw new HttpError(404, 'Не найдено');
    return { raw: true, type: params.file.endsWith('png') ? 'image/png' : 'image/jpeg', body: fs.readFileSync(f) };
  });

  async function sendSms(phone, text) {
    if (!cfg.smsruApiId) throw new HttpError(503, 'SMS-провайдер не настроен');
    const r = await fetch(`https://sms.ru/sms/send?api_id=${encodeURIComponent(cfg.smsruApiId)}&to=${phone}&msg=${encodeURIComponent(text)}&json=1`);
    const j = await r.json().catch(() => ({}));
    if (j.status !== 'OK') throw new HttpError(502, 'Не удалось отправить SMS');
  }
  add('POST', '/auth/send', null, async ({ body }) => {
    const phone = normPhone(body.phone);
    const t = now();
    const row = one('SELECT * FROM codes WHERE phone = ?', phone);
    if (row && t - row.sent_at < 60) throw new HttpError(429, 'Код уже отправлен. Подождите минуту');
    const code = cfg.devCode || String(crypto.randomInt(1000, 10000));
    run('INSERT INTO codes(phone, code, expires_at, attempts, sent_at) VALUES (?,?,?,?,?) ON CONFLICT(phone) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at, attempts=0, sent_at=excluded.sent_at', phone, code, t + 300, 0, t);
    if (!cfg.devCode) await sendSms(phone, `Код входа: ${code}`);
    return { ok: true };
  });
  add('POST', '/auth/verify', null, ({ body }) => {
    const phone = normPhone(body.phone);
    const row = one('SELECT * FROM codes WHERE phone = ?', phone);
    if (!row || row.expires_at < now()) throw bad('Код не найден или устарел. Запросите новый');
    if (row.attempts >= 5) throw new HttpError(429, 'Слишком много попыток. Запросите новый код');
    if (!safeEq(body.code ?? '', row.code)) {
      run('UPDATE codes SET attempts = attempts + 1 WHERE phone = ?', phone);
      throw bad('Неверный код');
    }
    run('DELETE FROM codes WHERE phone = ?', phone);
    let user = one('SELECT * FROM users WHERE phone = ?', phone);
    if (!user) {
      const role = body.role === 'contractor' ? 'contractor' : 'customer';
      const id = uid();
      run('INSERT INTO users(id, phone, role, name, created_at) VALUES (?,?,?,?,?)', id, phone, role, String(body.name || '').slice(0, 60), now());
      if (role === 'contractor') run('INSERT INTO contractors(user_id) VALUES (?)', id);
      user = one('SELECT * FROM users WHERE id = ?', id);
    }
    const token = crypto.randomBytes(32).toString('hex');
    run('INSERT INTO sessions(token, user_id, created_at) VALUES (?,?,?)', token, user.id, now());
    return { token, user: publicUser(user) };
  });

  // ---------- профиль ----------
  add('GET', '/me', 'any', ({ user }) => publicUser(user));
  add('POST', '/me', 'any', ({ user, body }) => {
    if (body.name !== undefined) run('UPDATE users SET name = ? WHERE id = ?', String(body.name).slice(0, 60), user.id);
    if (user.role === 'contractor') {
      const p = profileOf(user.id);
      const rawLegal = body.legal_type ?? p.legal_type ?? 'individual';
      const legal = ({ npd: 'individual', ip: 'company', ooo: 'company' })[rawLegal] || rawLegal;
      const homeRaw = body.home_districts ?? body.home_district ?? p.home_district ?? '';
      const homes = Array.isArray(homeRaw) ? homeRaw : String(homeRaw).split(',').filter(Boolean);
      if (legal && !['company', 'individual'].includes(legal)) throw bad('Выберите статус: Компания или Физ.лицо');
      if (homes.some((id) => !districtOf(id))) throw bad('Неверный район');
      const home = [...new Set(homes)].join(',');
      const changed = legal !== (p.legal_type ?? '');
      // Старые поля оставлены в таблице только для совместимости со старыми базами.
      run('UPDATE contractors SET legal_type=?, inn=NULL, waste_license=NULL, home_district=?, verified = CASE WHEN ? THEN 0 ELSE verified END WHERE user_id=?', legal, home, changed ? 1 : 0, user.id);
    }
    return publicUser(one('SELECT * FROM users WHERE id = ?', user.id));
  });

  // Один аккаунт — две роли. Сервер помнит, в каком режиме сейчас работает пользователь.
  add('POST', '/me/role', 'any', ({ user, body }) => {
    if (!['customer', 'contractor'].includes(body.role)) throw bad('Неверная роль');
    run('UPDATE users SET role = ? WHERE id = ?', body.role, user.id);
    if (body.role === 'contractor') run('INSERT OR IGNORE INTO contractors(user_id) VALUES (?)', user.id);
    return publicUser(one('SELECT * FROM users WHERE id = ?', user.id));
  });

  // ---------- заявки ----------
  add('POST', '/orders', 'customer', async ({ user, body }) => {
    if (!cfg.mockPayments) throw new HttpError(503, 'Платёжный провайдер не подключён');
    const type = body.waste_type, volume = body.volume;
    if (!cfg.enabledTypes.includes(type)) throw bad('Этот тип заявок пока недоступен');
    const volMatch = /^(bag|bigbag):(\d{1,2})$/.exec(String(volume || ''));
    const legacyVolume = VOLUMES.some((v) => v.id === volume) || ['s', 'm', 'l'].includes(volume);
    if (!volMatch && !legacyVolume) throw bad('Выберите объём');
    if (volMatch && (+volMatch[2] < 1 || +volMatch[2] > 30)) throw bad('Количество должно быть от 1 до 30');
    let address = String(body.address || '').trim();
    const floor = Number.isInteger(body.floor) ? body.floor : 1;
    if (floor < 1 || floor > 40) throw bad('Неверный этаж');
    const elevator = !!body.elevator;
    const scheduled = Number(body.scheduled_at);
    if (!Number.isFinite(scheduled) || scheduled < now() - 60) throw bad('Выберите время в будущем');
    const scheduledUntil = body.scheduled_until == null ? null : Number(body.scheduled_until);
    if (scheduledUntil != null && (!Number.isFinite(scheduledUntil) || scheduledUntil <= scheduled)) throw bad('Время «До» должно быть позже времени «С»');
    const photos = Array.isArray(body.photos) ? body.photos : [];
    if (photos.length > 5) throw bad('Не больше 5 фото');
    const legacyDistrict = districtOf(body.district);
    let lat = legacyDistrict?.lat ?? CITY_CENTER.lat, lng = legacyDistrict?.lng ?? CITY_CENTER.lng;
    if (body.lat != null || body.lng != null) {
      lat = Number(body.lat); lng = Number(body.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw bad('Неверная точка на карте');
      if (!inCity(lat, lng)) throw bad('Точка должна быть в пределах Санкт-Петербурга');
    }
    if (cfg.validateAddresses) address = await verifyRealAddress(address, lat, lng);
    if (address.length < 5) throw bad('Не удалось определить адрес ближайшего здания по точке на карте');
    const d = DISTRICTS.reduce((best, item) => haversineKm(lat, lng, item.lat, item.lng) < haversineKm(lat, lng, best.lat, best.lng) ? item : best, DISTRICTS[0]);
    const priceRub = body.price == null ? 90 : Number(body.price);
    if (!Number.isInteger(priceRub) || priceRub < 90 || priceRub > 90000) throw bad('Цена должна быть от 90 до 90 000 рублей');
    const price = priceRub * 100;
    const clientRef = String(body.client_ref || '').trim().slice(0, 100);
    if (clientRef) { const existing = one('SELECT * FROM orders WHERE customer_id=? AND client_ref=?', user.id, clientRef); if (existing) return shapeOrder(existing, user); }
    const id = uid(), payId = uid(), t = now();
    tx(() => {
      run('INSERT INTO orders(id, customer_id, client_ref, status, waste_type, volume, floor, elevator, district, address, lat, lng, scheduled_at, scheduled_until, comment, price, commission, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, user.id, clientRef || null, 'awaiting_payment', type, volume, floor, elevator ? 1 : 0, d.id, address, lat, lng, Math.floor(scheduled), scheduledUntil == null ? null : Math.floor(scheduledUntil), String(body.comment || '').slice(0, 500), price, takeCommission(price), t, t);
      run('INSERT INTO payments(id, order_id, status, amount, provider, created_at) VALUES (?,?,?,?,?,?)', payId, id, 'pending', price, 'mock', t);
      logEvent(id, user.id, null, 'awaiting_payment');
      photos.forEach((p) => savePhoto(id, 'before', p));
    });
    return shapeOrder(getOrder(id), user);
  });
  add('GET', '/orders/mine', 'any', ({ user }) => {
    const col = user.role === 'customer' ? 'customer_id' : 'contractor_id';
    return all(`SELECT * FROM orders WHERE ${col} = ? AND ${user.role === 'customer' ? 'hidden_customer' : 'hidden_contractor'} = 0 ORDER BY created_at DESC LIMIT 100`, user.id).map((o) => shapeOrder(o, user));
  });
  add('GET', '/orders/nearby', 'contractor', ({ user, url }) => {
    const prof = profileOf(user.id);
    const requested = String(url.searchParams.get('district') || prof?.home_district || 'all').split(',').filter(Boolean);
    const allAreas = requested.includes('all') || requested.length === 0;
    const centers = allAreas ? [CITY_CENTER] : requested.map(districtOf).filter(Boolean);
    const maxKm = Math.min(Number(url.searchParams.get('max_km')) || 200, 200);
    return all("SELECT * FROM orders WHERE status IN ('open','awaiting_payment') AND contractor_id IS NULL AND customer_id != ?", user.id)
      .filter((o) => contractorCanTake(user.id, o.waste_type))
      .filter((o) => allAreas || requested.includes(o.district))
      .map((o) => ({ o, km: Math.min(...centers.map((d) => haversineKm(d.lat, d.lng, o.lat, o.lng))) }))
      .filter((x) => x.km <= maxKm)
      .sort((a, b) => a.km - b.km || a.o.scheduled_at - b.o.scheduled_at)
      .map((x) => ({ ...shapeOrder(x.o, user), distance_km: Math.round(x.km * 10) / 10 }));
  });
  add('GET', '/orders/:id', 'any', ({ user, params }) => {
    const o = getOrder(params.id);
    const ok = o && (user.role === 'customer' ? o.customer_id === user.id : o.contractor_id === user.id || (['open', 'awaiting_payment'].includes(o.status) && !o.contractor_id && o.customer_id !== user.id));
    if (!ok) throw new HttpError(404, 'Заявка не найдена');
    return shapeOrder(o, user);
  });
  add('DELETE', '/orders/:id', 'any', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o) throw new HttpError(404, 'Заявка не найдена');
    const mine = user.role === 'customer' ? o.customer_id === user.id : o.contractor_id === user.id;
    if (!mine) throw new HttpError(404, 'Заявка не найдена');
    if (!['paid_out', 'cancelled', 'expired', 'refunded'].includes(o.status)) throw new HttpError(409, 'Удалять можно только завершённые заявки из истории');
    run(user.role === 'customer' ? 'UPDATE orders SET hidden_customer = 1 WHERE id = ?' : 'UPDATE orders SET hidden_contractor = 1 WHERE id = ?', o.id);
    return { ok: true };
  });
  add('POST', '/orders/:id/offer', 'contractor', ({ user, params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.status !== 'awaiting_payment' || o.customer_id === user.id) throw new HttpError(404, 'Заявка недоступна для предложения цены');
    const prof = profileOf(user.id);
    if (prof?.penalty >= 5 || !contractorCanTake(user.id, o.waste_type)) throw new HttpError(403, 'Ваш профиль пока не может принимать эту заявку');
    const priceRub = Number(body.price);
    if (!Number.isInteger(priceRub) || priceRub < 90 || priceRub > 90000) throw bad('Предложение должно быть от 90 до 90 000 рублей');
    const id = uid();
    run("INSERT INTO order_offers(id, order_id, contractor_id, price, status, created_at) VALUES (?,?,?,?, 'pending', ?)", id, o.id, user.id, priceRub * 100, now());
    return { id, price: priceRub * 100, status: 'pending' };
  });
  add('GET', '/orders/:id/offers', 'any', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    return all("SELECT f.id, f.price, f.status, f.created_at, u.name AS contractor_name FROM order_offers f JOIN users u ON u.id=f.contractor_id WHERE f.order_id=? ORDER BY f.created_at DESC", o.id);
  });
  add('POST', '/orders/:id/offer/:offerId/accept', 'customer', ({ user, params }) => {
    const o = getOrder(params.id);
    const offer = one("SELECT * FROM order_offers WHERE id=? AND order_id=? AND status='pending'", params.offerId, params.id);
    if (!o || o.customer_id !== user.id || o.status !== 'awaiting_payment' || !offer) throw new HttpError(409, 'Предложение больше недоступно');
    const active = one("SELECT COUNT(*) AS n FROM orders WHERE contractor_id = ? AND status IN ('accepted','en_route','arrived')", offer.contractor_id).n;
    if (active >= 3) throw new HttpError(409, 'У исполнителя уже 3 активные заявки');
    tx(() => {
      const fresh = getOrder(o.id);
      const freshOffer = one("SELECT id FROM order_offers WHERE id=? AND order_id=? AND status='pending'", offer.id, o.id);
      if (!fresh || fresh.status !== 'awaiting_payment' || fresh.contractor_id || !freshOffer) throw new HttpError(409, 'Другое предложение уже принято');
      run("UPDATE order_offers SET status='rejected' WHERE order_id=? AND status='pending'", o.id);
      run("UPDATE order_offers SET status='accepted' WHERE id=?", offer.id);
      run("UPDATE orders SET contractor_id=?, price=?, commission=?, updated_at=? WHERE id=? AND status='awaiting_payment' AND contractor_id IS NULL", offer.contractor_id, offer.price, takeCommission(offer.price), now(), o.id);
      run("UPDATE payments SET amount=? WHERE order_id=? AND status='pending'", offer.price, o.id);
    });
    return shapeOrder(getOrder(o.id), user);
  });
  function orderParticipant(o, user) { return o && (o.customer_id === user.id || o.contractor_id === user.id); }
  add('GET', '/orders/:id/messages', 'any', ({ user, params }) => {
    const o = getOrder(params.id); if (!orderParticipant(o, user)) throw new HttpError(404, 'Чат недоступен');
    return all('SELECT m.id, m.sender_id, m.text, m.created_at, u.name AS sender_name FROM order_messages m JOIN users u ON u.id=m.sender_id WHERE m.order_id=? ORDER BY m.created_at LIMIT 300', o.id);
  });
  add('POST', '/orders/:id/messages', 'any', ({ user, params, body }) => {
    const o = getOrder(params.id); if (!orderParticipant(o, user)) throw new HttpError(404, 'Чат недоступен');
    const text = String(body.text || '').trim(); if (!text || text.length > 2000) throw bad('Сообщение должно содержать от 1 до 2000 символов');
    run('INSERT INTO order_messages(id, order_id, sender_id, text, created_at) VALUES (?,?,?,?,?)', uid(), o.id, user.id, text, now());
    return { ok: true };
  });

  add('POST', '/orders/:id/accept', 'contractor', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o) throw new HttpError(404, 'Заявка не найдена');
    if (o.customer_id === user.id) throw new HttpError(403, 'Нельзя принять собственную заявку');
    const p = profileOf(user.id);
    if (p.penalty >= 5) throw new HttpError(403, 'Приём заявок временно ограничен из-за штрафных баллов');
    if (!contractorCanTake(user.id, o.waste_type)) throw new HttpError(403, 'Этот тип работ сейчас недоступен');
    const active = one("SELECT COUNT(*) AS n FROM orders WHERE contractor_id = ? AND status IN ('accepted','en_route','arrived')", user.id).n;
    if (active >= 3) throw new HttpError(409, 'Не более 3 активных заявок одновременно');
    tx(() => transition(o.id, 'open', 'accepted', user.id, { contractor_id: user.id }));
    return shapeOrder(getOrder(o.id), user);
  });
  const NEXT = { en_route: 'accepted', arrived: 'en_route', done: 'arrived' };
  add('POST', '/orders/:id/status', 'contractor', ({ user, params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.contractor_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    const to = body.status;
    if (!NEXT[to]) throw bad('Неверный статус');
    if (o.status !== NEXT[to]) throw new HttpError(409, 'Этот шаг сейчас недоступен. Обновите экран');
    tx(() => transition(o.id, NEXT[to], to, user.id, to === 'done' ? { done_at: now() } : {}));
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/photos', 'any', ({ user, params, body }) => {
    const o = getOrder(params.id);
    const mine = o && (user.role === 'customer' ? o.customer_id === user.id : o.contractor_id === user.id);
    if (!mine) throw new HttpError(404, 'Заявка не найдена');
    const kind = user.role === 'customer' ? 'before' : 'after';
    if (kind === 'before' && !['awaiting_payment', 'open'].includes(o.status)) throw new HttpError(409, 'Фото «до» уже нельзя менять');
    if (kind === 'after' && o.status !== 'arrived') throw new HttpError(409, 'Фото «после» добавляется на месте');
    if (one('SELECT COUNT(*) AS n FROM photos WHERE order_id = ? AND kind = ?', o.id, kind).n >= 10) throw bad('Слишком много фото');
    savePhoto(o.id, kind, body.data);
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/release', 'contractor', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o || o.contractor_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    tx(() => {
      transition(o.id, ['accepted', 'en_route'], 'open', user.id, { contractor_id: null });
      run('UPDATE contractors SET penalty = penalty + 1 WHERE user_id = ?', user.id);
    });
    return { ok: true };
  });
  add('POST', '/orders/:id/confirm', 'customer', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    settle(o.id, user.id);
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/cancel', 'customer', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    tx(() => {
      if (o.status === 'awaiting_payment') {
        transition(o.id, 'awaiting_payment', 'cancelled', user.id);
        run("UPDATE payments SET status = 'cancelled' WHERE order_id = ? AND status = 'pending'", o.id);
      } else if (o.status === 'open') {
        transition(o.id, 'open', 'cancelled', user.id);
        refund(o.id, o.price);
      } else if (['accepted', 'en_route', 'arrived'].includes(o.status)) {
        const fee = Math.floor(o.price * 0.2); // штраф за отмену после принятия — 20%
        transition(o.id, ['accepted', 'en_route', 'arrived'], 'cancelled', user.id);
        run('INSERT INTO payouts(id, order_id, contractor_id, amount, kind, status, created_at) VALUES (?,?,?,?,?,?,?)', uid(), o.id, o.contractor_id, fee - takeCommission(fee), 'cancel_fee', 'paid', now());
        refund(o.id, o.price - fee);
      } else throw new HttpError(409, 'Заявку в этом статусе отменить нельзя');
    });
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/dispute', 'customer', ({ user, params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    const reason = String(body.reason || '').trim();
    if (reason.length < 5) throw bad('Опишите, что не так (минимум 5 символов)');
    tx(() => {
      transition(o.id, 'done', 'disputed', user.id);
      run('INSERT INTO disputes(id, order_id, opened_by, reason, status, created_at) VALUES (?,?,?,?,?,?)', uid(), o.id, user.id, reason.slice(0, 1000), 'open', now());
    });
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/review', 'customer', ({ user, params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    if (o.status !== 'paid_out') throw new HttpError(409, 'Отзыв доступен после завершения');
    const stars = body.stars;
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw bad('Оценка от 1 до 5');
    tx(() => {
      const r = run('INSERT OR IGNORE INTO reviews(id, order_id, author_id, target_id, stars, text, created_at) VALUES (?,?,?,?,?,?,?)', uid(), o.id, user.id, o.contractor_id, stars, String(body.text || '').slice(0, 500), now());
      if (r.changes === 1) run('UPDATE contractors SET rating = (rating * rating_count + ?) / (rating_count + 1), rating_count = rating_count + 1 WHERE user_id = ?', stars, o.contractor_id);
    });
    return { ok: true };
  });

  // ---------- оплата (ДЕМО) и вебхук ----------
  add('GET', '/pay/:id', null, ({ params }) => {
    if (!cfg.mockPayments) throw new HttpError(404, 'Не найдено');
    const p = one('SELECT * FROM payments WHERE id = ?', params.id);
    if (!p) throw new HttpError(404, 'Не найдено');
    const rub = (p.amount / 100).toFixed(2).replace('.', ',');
    const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TrashOut — оплата</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;text-align:center}button{font-size:18px;padding:14px 28px;border:0;border-radius:12px;background:#2e7d32;color:#fff}.tag{color:#b26a00;font-size:13px}</style></head><body>
<p class="tag">ДЕМО-ОПЛАТА (тестовый режим, деньги не списываются)</p><h2>К оплате: ${rub} ₽</h2>
<p>Деньги удерживаются до подтверждения выполнения.</p>
<button id="b">${p.status === 'pending' ? 'Оплатить' : 'Уже оплачено'}</button><p id="m"></p>
<script>document.getElementById('b').onclick=async()=>{const r=await fetch('/pay/${p.id}/confirm',{method:'POST'});document.getElementById('m').textContent=r.ok?'Оплачено. Вернитесь в приложение.':'Ошибка оплаты';};</script></body></html>`;
    return { raw: true, type: 'text/html; charset=utf-8', body: html };
  });
  add('POST', '/pay/:id/confirm', null, ({ params }) => {
    if (!cfg.mockPayments) throw new HttpError(404, 'Не найдено');
    markPaid(params.id);
    return { ok: true };
  });
  // Заготовка под реального провайдера: он дергает этот URL при успешной оплате.
  add('POST', '/webhooks/payments', null, ({ req, body }) => {
    if (!cfg.webhookSecret) throw new HttpError(404, 'Не найдено');
    if (!safeEq(req.headers['x-webhook-secret'] || '', cfg.webhookSecret)) throw new HttpError(403, 'Нет доступа');
    if (body.status === 'succeeded') markPaid(String(body.payment_id));
    return { ok: true };
  });

  // ---------- админ ----------
  add('GET', '/admin/contractors', 'admin', ({ url }) => {
    const only = url.searchParams.get('verified') === '0';
    return all(`SELECT u.id, u.phone, u.name, c.legal_type, c.verified, c.rating, c.penalty FROM users u JOIN contractors c ON c.user_id = u.id ${only ? 'WHERE c.verified = 0' : ''} ORDER BY u.created_at DESC`);
  });
  add('POST', '/admin/contractors/:id/verify', 'admin', ({ params, body }) => {
    const p = profileOf(params.id);
    if (!p) throw new HttpError(404, 'Исполнитель не найден');
    const v = body.verified === false ? 0 : 1;
    
    run('UPDATE contractors SET verified = ? WHERE user_id = ?', v, params.id);
    return { ok: true };
  });
  add('GET', '/admin/disputes', 'admin', () => all("SELECT * FROM disputes WHERE status = 'open' ORDER BY created_at"));
  add('POST', '/admin/disputes/:id/resolve', 'admin', ({ params, body }) => {
    const d = one('SELECT * FROM disputes WHERE id = ?', params.id);
    if (!d || d.status !== 'open') throw new HttpError(404, 'Спор не найден');
    if (!['payout', 'refund'].includes(body.resolution)) throw bad('resolution: payout или refund');
    const o = getOrder(d.order_id);
    tx(() => {
      if (body.resolution === 'payout') settle(o.id, null);
      else { transition(o.id, 'disputed', 'refunded', null); refund(o.id, o.price); }
      run("UPDATE disputes SET status = 'resolved', resolution = ? WHERE id = ?", body.resolution, d.id);
    });
    return { ok: true };
  });

  // ---------- фоновые задачи ----------
  function tick() {
    const t = now();
    // авто-подтверждение, если заказчик молчит
    for (const o of all("SELECT id FROM orders WHERE status = 'done' AND done_at < ?", t - cfg.autoConfirmHours * 3600)) {
      try { settle(o.id, null); } catch (e) { console.error('auto-confirm', e.message); }
    }
    // неоплаченные заявки живут 30 минут
    for (const o of all("SELECT id FROM orders WHERE status = 'awaiting_payment' AND created_at < ?", t - 1800)) {
      try { tx(() => { transition(o.id, 'awaiting_payment', 'cancelled', null); run("UPDATE payments SET status='cancelled' WHERE order_id=? AND status='pending'", o.id); }); } catch (e) { console.error('expire-unpaid', e.message); }
    }
    // никто не принял, а время уже прошло более чем на 2 часа — возврат денег
    for (const o of all("SELECT id, price FROM orders WHERE status = 'open' AND scheduled_at < ?", t - 7200)) {
      try { tx(() => { transition(o.id, 'open', 'expired', null); refund(o.id, o.price); }); } catch (e) { console.error('expire-open', e.message); }
    }
  }
  let timer = null;
  if (!cfg.noTimer) { timer = setInterval(tick, 60000); timer.unref(); }

  server.listen(cfg.port);
  return {
    server, cfg, tick, db,
    close: () => new Promise((resolve) => { if (timer) clearInterval(timer); server.close(() => { db.close(); resolve(); }); }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = start();
  console.log(`TrashOut: API слушает порт ${app.cfg.port}`);
  if (app.cfg.devCode) console.warn('ВНИМАНИЕ: включён DEV_CODE — SMS не отправляются. Не используйте в бою.');
  if (app.cfg.mockPayments) console.warn('ВНИМАНИЕ: включена ДЕМО-оплата (MOCK_PAYMENTS=1). Реальные деньги не принимаются.');
}
