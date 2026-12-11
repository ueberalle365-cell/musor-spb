// TrashOut — бэкенд MVP. Без внешних зависимостей: Node.js 22+ (node:sqlite).
// Деньги — в копейках. Демо-оплата отключена по умолчанию; без платёжного адаптера реальные платежи недоступны.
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
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, phone TEXT UNIQUE NOT NULL, role TEXT NOT NULL, name TEXT, created_at INTEGER NOT NULL, birth_date TEXT, guardian_consent INTEGER NOT NULL DEFAULT 0, delete_requested_at INTEGER);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS push_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token TEXT NOT NULL UNIQUE, platform TEXT NOT NULL DEFAULT 'android', updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS codes (phone TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sms_rate_limits (phone TEXT PRIMARY KEY, first_sent_at INTEGER NOT NULL, first_hour_count INTEGER NOT NULL DEFAULT 0, last_sent_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contractors (user_id TEXT PRIMARY KEY, legal_type TEXT, inn TEXT, waste_license TEXT, verified INTEGER NOT NULL DEFAULT 0, rating REAL NOT NULL DEFAULT 0, rating_count INTEGER NOT NULL DEFAULT 0, penalty INTEGER NOT NULL DEFAULT 0, home_district TEXT);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, contractor_id TEXT, client_ref TEXT, status TEXT NOT NULL,
  waste_type TEXT NOT NULL, volume TEXT NOT NULL, floor INTEGER NOT NULL, elevator INTEGER NOT NULL,
  district TEXT NOT NULL, address TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
  scheduled_at INTEGER NOT NULL, scheduled_until INTEGER, expires_at INTEGER, expires_in_seconds INTEGER, comment TEXT, price INTEGER NOT NULL, commission INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER, accepted_at INTEGER, execution_deadline INTEGER, execution_extended INTEGER NOT NULL DEFAULT 0, hidden_customer INTEGER NOT NULL DEFAULT 0, hidden_contractor INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS orders_contractor ON orders(contractor_id);
CREATE INDEX IF NOT EXISTS orders_customer_created ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_contractor_created ON orders(contractor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_feed_lookup ON orders(status, contractor_id, district, scheduled_at);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, kind TEXT NOT NULL, file TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, actor_id TEXT, from_status TEXT, to_status TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, status TEXT NOT NULL, amount INTEGER NOT NULL, refund INTEGER NOT NULL DEFAULT 0, provider TEXT NOT NULL, created_at INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'order');
CREATE TABLE IF NOT EXISTS payouts (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, contractor_id TEXT NOT NULL, amount INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, available_at INTEGER);
CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, author_id TEXT NOT NULL, target_id TEXT NOT NULL, stars INTEGER NOT NULL, text TEXT, created_at INTEGER NOT NULL, UNIQUE(order_id, author_id));
CREATE TABLE IF NOT EXISTS disputes (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, opened_by TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL, resolution TEXT, created_at INTEGER NOT NULL, decision_gross INTEGER, decision_at INTEGER, appeal_deadline INTEGER, customer_accepted INTEGER NOT NULL DEFAULT 0, contractor_accepted INTEGER NOT NULL DEFAULT 0, appeal_reason TEXT, appeal_decision_gross INTEGER, appeal_decided_at INTEGER, appealed_by TEXT, decision_fee_percent INTEGER NOT NULL DEFAULT 3);
CREATE TABLE IF NOT EXISTS order_messages (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, sender_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, thread_id TEXT NOT NULL DEFAULT '', attachment_file TEXT, attachment_name TEXT, attachment_type TEXT);
CREATE INDEX IF NOT EXISTS order_messages_order ON order_messages(order_id, created_at);
CREATE TABLE IF NOT EXISTS order_offers (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, contractor_id TEXT NOT NULL, price INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS order_offers_order ON order_offers(order_id, created_at);
CREATE TABLE IF NOT EXISTS wallet_notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, order_id TEXT, title TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, read_at INTEGER);
CREATE TABLE IF NOT EXISTS auth_guard_limits (guard_key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, request_count INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cancellation_requests (id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE, customer_id TEXT NOT NULL, contractor_id TEXT NOT NULL, reason TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER, customer_loss INTEGER, executor_gross INTEGER, platform_fee INTEGER);
`;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const now = () => Math.floor(Date.now() / 1000);
const uid = () => crypto.randomUUID();
const bad = (m) => new HttpError(400, m);
function ageOn(birthDate, at = new Date()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(birthDate || ''))) return null;
  const d = new Date(`${birthDate}T00:00:00Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== birthDate || d > at) return null;
  let age = at.getUTCFullYear() - d.getUTCFullYear();
  if (at.getUTCMonth() < d.getUTCMonth() || (at.getUTCMonth() === d.getUTCMonth() && at.getUTCDate() < d.getUTCDate())) age--;
  return age;
}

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
    commission: opts.commission ?? +(env.COMMISSION_PERCENT || 3),
    enabledTypes: (opts.enabledTypes ?? 'carry_out,household,bulky,construction').split(',').map((s) => s.trim()),
    mockPayments: (opts.mockPayments === true || String(opts.mockPayments ?? env.MOCK_PAYMENTS ?? '0') === '1'),
    minorPayoutsEnabled: (opts.minorPayoutsEnabled === true || String(opts.minorPayoutsEnabled ?? env.MINOR_PAYOUTS_ENABLED ?? '0') === '1'),
    webhookSecret: opts.webhookSecret ?? env.WEBHOOK_SECRET ?? '',
    noTimer: opts.noTimer ?? false,
    validateAddresses: opts.validateAddresses ?? (opts.noTimer ? false : (env.VALIDATE_ADDRESSES ?? '1') === '1'),
    fcmServiceAccountJson: opts.fcmServiceAccountJson ?? env.FCM_SERVICE_ACCOUNT_JSON ?? '',
    trustProxy: (opts.trustProxy === true || String(opts.trustProxy ?? env.TRUST_PROXY ?? '0') === '1'),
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
  try { db.exec('ALTER TABLE orders ADD COLUMN expires_at INTEGER'); } catch {}
  try { db.exec('ALTER TABLE orders ADD COLUMN expires_in_seconds INTEGER'); } catch {}
  try { db.exec('ALTER TABLE orders ADD COLUMN accepted_at INTEGER'); } catch {}
  try { db.exec('ALTER TABLE orders ADD COLUMN execution_deadline INTEGER'); } catch {}
  try { db.exec('ALTER TABLE orders ADD COLUMN execution_extended INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE users ADD COLUMN birth_date TEXT'); } catch {}
  try { db.exec('ALTER TABLE users ADD COLUMN guardian_consent INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE users ADD COLUMN delete_requested_at INTEGER'); } catch {}
  try { db.exec("ALTER TABLE payments ADD COLUMN kind TEXT NOT NULL DEFAULT 'order'"); } catch {}
  try { db.exec('ALTER TABLE payouts ADD COLUMN available_at INTEGER'); } catch {}
  try { db.exec("ALTER TABLE order_messages ADD COLUMN thread_id TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec('ALTER TABLE order_messages ADD COLUMN attachment_file TEXT'); } catch {}
  try { db.exec('ALTER TABLE order_messages ADD COLUMN attachment_name TEXT'); } catch {}
  try { db.exec('ALTER TABLE order_messages ADD COLUMN attachment_type TEXT'); } catch {}
  try { db.exec('ALTER TABLE disputes ADD COLUMN appealed_by TEXT'); } catch {}
  try { db.exec('ALTER TABLE disputes ADD COLUMN decision_fee_percent INTEGER NOT NULL DEFAULT 3'); } catch {}
  for (const [column, definition] of [['decision_gross','INTEGER'],['decision_at','INTEGER'],['appeal_deadline','INTEGER'],['customer_accepted','INTEGER NOT NULL DEFAULT 0'],['contractor_accepted','INTEGER NOT NULL DEFAULT 0'],['appeal_reason','TEXT'],['appeal_decision_gross','INTEGER'],['appeal_decided_at','INTEGER']]) { try { db.exec(`ALTER TABLE disputes ADD COLUMN ${column} ${definition}`); } catch {} }
  // Старые ИНН/лицензии больше не используются; очищаем ранее сохранённые значения.
  try { db.exec('UPDATE contractors SET inn=NULL, waste_license=NULL'); } catch {}
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS orders_client_ref ON orders(customer_id, client_ref) WHERE client_ref IS NOT NULL');

  let fcmAccount = null;
  try { if (cfg.fcmServiceAccountJson) fcmAccount = JSON.parse(cfg.fcmServiceAccountJson); } catch { console.error('FCM_SERVICE_ACCOUNT_JSON is not valid JSON; push disabled'); }
  let fcmAccessToken = null, fcmAccessExpires = 0;
  async function getFcmAccessToken() {
    if (!fcmAccount?.client_email || !fcmAccount?.private_key || !fcmAccount?.project_id) return null;
    if (fcmAccessToken && Date.now() < fcmAccessExpires - 60000) return fcmAccessToken;
    const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const issued = Math.floor(Date.now() / 1000);
    const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: fcmAccount.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: issued, exp: issued + 3600 })}`;
    const signer = crypto.createSign('RSA-SHA256'); signer.update(unsigned);
    const assertion = `${unsigned}.${signer.sign(fcmAccount.private_key, 'base64url')}`;
    const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
    if (!response.ok) throw new Error(`Google OAuth ${response.status}: ${await response.text()}`);
    const data = await response.json(); fcmAccessToken = data.access_token; fcmAccessExpires = Date.now() + (data.expires_in || 3600) * 1000;
    return fcmAccessToken;
  }
  const fcmReady = () => !!(fcmAccount?.project_id && fcmAccount?.client_email && fcmAccount?.private_key);
  async function sendPush(userId, title, body, data = {}) {
    if (!fcmReady()) return;
    const devices = all('SELECT id, token FROM push_tokens WHERE user_id = ?', userId);
    if (!devices.length) return;
    try {
      const accessToken = await getFcmAccessToken();
      await Promise.all(devices.map(async (device) => {
        const response = await fetch(`https://fcm.googleapis.com/v1/projects/${fcmAccount.project_id}/messages:send`, {
          method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: { token: device.token, notification: { title, body }, data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])), android: { priority: 'HIGH', notification: { sound: 'default' } } } }),
        });
        if (!response.ok) {
          const detail = await response.text();
          if (response.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(detail)) run('DELETE FROM push_tokens WHERE id = ?', device.id);
          else console.error('FCM send failed:', response.status, detail.slice(0, 500));
        }
      }));
    } catch (e) { console.error('FCM delivery error:', e.message); }
  }
  const notifyOrderParties = (order, title, body) => {
    if (!order) return;
    if (order.customer_id) void sendPush(order.customer_id, title, body, { orderId: order.id });
    if (order.contractor_id) void sendPush(order.contractor_id, title, body, { orderId: order.id });
  };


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
    const out = { id: u.id, phone: u.phone, role: u.role, name: u.name || '', birth_date: u.birth_date || null, guardian_consent: !!u.guardian_consent, delete_requested_at: u.delete_requested_at || null }; 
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

  function notifyInApp(userId, orderId, title, body) {
    run('INSERT INTO wallet_notifications(id, user_id, order_id, title, body, created_at) VALUES (?,?,?,?,?,?)', uid(), userId, orderId || null, title, body, now());
    void sendPush(userId, title, body, orderId ? { orderId } : {});
  }
  function disputeWindowSeconds(price) { return price < 300000 ? 24 * 3600 : 48 * 3600; }
  function markPaid(paymentId) {
    tx(() => {
      const p = one('SELECT * FROM payments WHERE id = ?', paymentId);
      if (!p) throw new HttpError(404, 'Платёж не найден');
      if (p.status === 'succeeded') return;
      if (p.status !== 'pending') throw new HttpError(409, 'Платёж уже закрыт');
      const o = getOrder(p.order_id);
      if (!o || !['awaiting_payment', 'open'].includes(o.status)) throw new HttpError(409, 'Заявка уже закрыта');
      run("UPDATE payments SET status='succeeded' WHERE id=?", paymentId);
      const updatedOrder = getOrder(o.id);
      const received = all("SELECT amount, refund FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", o.id)
        .reduce((sum, row) => sum + Math.max(0, row.amount - row.refund), 0);
      if (o.contractor_id && received >= o.price) {
        transition(o.id, ['awaiting_payment', 'open'], 'accepted', null, { accepted_at: now(), execution_deadline: now() + 1800 });
        notifyInApp(o.contractor_id, o.id, 'Заказ оплачен', 'Заказ доступен для исполнения.');
      } else if (o.status === 'awaiting_payment' && !o.contractor_id) {
        // Срок жизни начинается при публикации оплаченной заявки, а не при сохранении черновика.
        const publishExpiry = now() + Math.max(1, Number(o.expires_in_seconds) || 72 * 3600);
        run("UPDATE orders SET expires_at=? WHERE id=? AND status='awaiting_payment' AND contractor_id IS NULL", publishExpiry, o.id);
        transition(o.id, 'awaiting_payment', 'open', null);
      }
    });
  }
  function refund(orderId, amount) {
    const p = one("SELECT COALESCE(SUM(amount),0) AS paid, COALESCE(SUM(refund),0) AS refunded FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", orderId);
    const target = Math.min(Math.max(0, Math.floor(amount)), Math.max(0, p.paid - p.refunded));
    if (!target) return 0;
    const payments = all("SELECT id, amount, refund FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded') ORDER BY created_at DESC", orderId);
    let left = target;
    for (const row of payments) {
      if (left <= 0) break;
      const part = Math.min(left, row.amount - row.refund);
      if (part > 0) {
        const next = row.refund + part;
        run("UPDATE payments SET refund=?, status=CASE WHEN ? >= amount THEN 'refunded' ELSE 'partially_refunded' END WHERE id=?", next, next, row.id);
        left -= part;
      }
    }
    return target - left;
  }
  function creditPayout(orderId, contractorId, amount, kind = 'work') {
    const cents = Math.max(0, Math.floor(amount));
    const existing = one('SELECT * FROM payouts WHERE order_id=? AND kind=?', orderId, kind);
    const availableAt = now() + 24 * 3600;
    if (existing) {
      run("UPDATE payouts SET contractor_id=?, amount=?, status=?, available_at=? WHERE id=?", contractorId, cents, cents > 0 ? 'credited' : 'zero', availableAt, existing.id);
    } else if (cents > 0) {
      run('INSERT INTO payouts(id, order_id, contractor_id, amount, kind, status, created_at, available_at) VALUES (?,?,?,?,?,?,?,?)', uid(), orderId, contractorId, cents, kind, 'credited', now(), availableAt);
    }
    if (cents > 0) notifyInApp(contractorId, orderId, 'Средства зачислены', `На виртуальный счёт зачислено ${(cents / 100).toFixed(2)} ₽. Внешний вывод станет доступен через 24 часа.`);
  }
  // «Выплата» — зачисление на виртуальный счёт партнёра; внешний вывод доступен спустя 24 часа.
  function settle(orderId, actorId) {
    tx(() => {
      const o = getOrder(orderId);
      if (!o || o.status !== 'done') throw new HttpError(409, 'Нельзя завершить заявку в этом статусе');
      if (one("SELECT id FROM payouts WHERE order_id=? AND kind='work'", o.id)) return;
      const net = Math.max(0, o.price - o.commission);
      creditPayout(o.id, o.contractor_id, net, 'work');
      transition(o.id, 'done', 'paid_out', actorId);
      notifyInApp(o.customer_id, o.id, 'Заказ завершён', 'Средства зачислены исполнителю.');
    });
  }
  function finalizeDispute(disputeId, grossExecutorAmount, feePercent = null) {
    tx(() => {
      const d = one('SELECT * FROM disputes WHERE id=?', disputeId);
      if (!d || !['decision_pending', 'appeal_open'].includes(d.status)) throw new HttpError(409, 'Спор не ожидает окончательного решения');
      const o = getOrder(d.order_id);
      const gross = Math.max(0, Math.min(o.price, Math.floor(grossExecutorAmount)));
      const appliedFeePercent = feePercent == null ? (d.decision_fee_percent || cfg.commission) : feePercent;
      const fee = Math.floor(gross * appliedFeePercent / 100);
      const net = gross - fee;
      const customerRefund = o.price - gross;
      const frozen = one("SELECT id FROM payouts WHERE order_id=? AND kind='work' AND status='frozen'", o.id);
      if (frozen) run("UPDATE payouts SET amount=?, status=?, available_at=? WHERE id=?", net, net > 0 ? 'credited' : 'zero', now() + 24 * 3600, frozen.id);
      else if (net > 0) creditPayout(o.id, o.contractor_id, net, 'work');
      if (customerRefund > 0) refund(o.id, customerRefund);
      transition(o.id, 'disputed', gross > 0 ? 'paid_out' : 'refunded', null);
      run("UPDATE disputes SET status='resolved', decision_gross=?, appeal_decision_gross=?, resolution=?, appeal_decided_at=? WHERE id=?", gross, gross, 'final', now(), disputeId);
      notifyInApp(o.customer_id, o.id, 'Спор разрешён', `Заказчику возвращено ${(customerRefund / 100).toFixed(2)} ₽.`);
      notifyInApp(o.contractor_id, o.id, 'Спор разрешён', `На виртуальный счёт зачислено ${(net / 100).toFixed(2)} ₽. Внешний вывод доступен через 24 часа.`);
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
    return file;
  }

  function actionsFor(o, viewer, isCustomer, isContractor) {
    const s = o.status, a = [];
    if (s === 'disputed') {
      const d = one('SELECT id, status, appeal_deadline FROM disputes WHERE order_id=? ORDER BY created_at DESC LIMIT 1', o.id);
      if (d?.status === 'decision_pending' && d.appeal_deadline >= now()) a.push('accept_decision', 'appeal');
    }
    if (isCustomer) {
      if (s === 'awaiting_payment') a.push('pay', 'cancel');
      else if (s === 'open') a.push('cancel');
      else if (['accepted', 'en_route', 'arrived'].includes(s)) a.push('cancel_fee');
      else if (s === 'done') a.push('confirm_no_claims', 'dispute');
    } else if (viewer.role === 'contractor') {
      if (s === 'open' && !o.contractor_id && o.customer_id !== viewer.id) a.push('accept');
      if (isContractor) {
        if (s === 'accepted') a.push('en_route', 'extend_time', 'release');
        if (s === 'en_route') a.push('arrived', 'extend_time', 'release');
        if (s === 'arrived') a.push('done', 'add_report_photo');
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
      scheduled_at: o.scheduled_at, scheduled_until: o.scheduled_until, expires_at: o.expires_at, created_at: o.created_at, accepted_at: o.accepted_at, execution_deadline: o.execution_deadline, execution_extended: !!o.execution_extended,
      photos: all('SELECT kind, file, created_at FROM photos WHERE order_id = ? ORDER BY created_at', o.id).map((p) => ({ kind: p.kind, url: `${baseUrl()}/uploads/${p.file}`, created_at: p.created_at })),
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
      out.contractor = { id: o.contractor_id, name: c?.name || '', phone: c?.phone || '', rating: p?.rating || 0 };
    }
    if (isCustomer || isContractor) {
      const d = one('SELECT id, status, reason, resolution, decision_gross, decision_fee_percent, decision_at, appeal_deadline, appeal_reason, appealed_by, appeal_decided_at FROM disputes WHERE order_id=? ORDER BY created_at DESC LIMIT 1', o.id);
      if (d) out.dispute = d;
    }
    out.can_chat = isCustomer
      ? !!(o.contractor_id || one('SELECT 1 AS x FROM order_offers WHERE order_id=? LIMIT 1', o.id))
      : (viewer.role === 'contractor' && !!one('SELECT 1 AS x FROM order_offers WHERE order_id=? AND contractor_id=?', o.id, viewer.id));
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
  add('GET', '/admin', null, () => ({ raw: true, type: 'text/html; charset=utf-8', body: fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'admin.html'), 'utf8') }));
  add('GET', '/health', null, () => ({ ok: true }));
  add('GET', '/config', null, () => ({
    city: 'Санкт-Петербург', districts: DISTRICTS,
    types: TYPES.filter((t) => cfg.enabledTypes.includes(t.id)), volumes: VOLUMES,
    tariff: TARIFF, floor_surcharge: FLOOR_SURCHARGE, commission_percent: cfg.commission,
    city_center: CITY_CENTER, bounds: CITY_BOUNDS,
  }));
  add('GET', '/uploads/:file', 'any', ({ user, params }) => {
    if (!/^[a-f0-9-]+\.(jpg|png)$/.test(params.file)) throw new HttpError(404, 'Не найдено');
    const photo = one('SELECT p.order_id, o.customer_id, o.contractor_id, o.status, o.expires_at, o.hidden_contractor FROM photos p JOIN orders o ON o.id=p.order_id WHERE p.file=?', params.file);
    if (!photo) throw new HttpError(404, 'Не найдено');
    const participant = photo.customer_id === user.id || photo.contractor_id === user.id;
    const priorOffer = user.role === 'contractor' && !!one('SELECT 1 AS x FROM order_offers WHERE order_id=? AND contractor_id=?', photo.order_id, user.id);
    const visibleToFeed = user.role === 'contractor' && photo.status === 'open' && photo.customer_id !== user.id && !photo.hidden_contractor && (photo.expires_at == null || photo.expires_at > now() + 1800);
    if (!participant && !priorOffer && !visibleToFeed) throw new HttpError(404, 'Не найдено');
    const f = path.join(uploadsDir, params.file);
    if (!fs.existsSync(f)) throw new HttpError(404, 'Не найдено');
    return { raw: true, type: params.file.endsWith('png') ? 'image/png' : 'image/jpeg', body: fs.readFileSync(f) };
  });
  add('GET', '/orders/:id/attachments/:messageId', 'any', ({ user, params, url }) => {
    const o = getOrder(params.id);
    const m = one('SELECT * FROM order_messages WHERE id=? AND order_id=? AND attachment_file IS NOT NULL', params.messageId, params.id);
    if (!m || !o) throw new HttpError(404, 'Вложение не найдено');
    const thread = chatThread(o, user, user.role === 'customer' ? m.thread_id : null);
    if (thread !== m.thread_id) throw new HttpError(404, 'Вложение не найдено');
    const file = path.join(uploadsDir, m.attachment_file);
    if (!fs.existsSync(file)) throw new HttpError(404, 'Вложение не найдено');
    return { raw: true, type: m.attachment_type, body: fs.readFileSync(file) };
  });

  async function sendSms(phone, text) {
    if (!cfg.smsruApiId) throw new HttpError(503, 'SMS-провайдер не настроен');
    const r = await fetch(`https://sms.ru/sms/send?api_id=${encodeURIComponent(cfg.smsruApiId)}&to=${phone}&msg=${encodeURIComponent(text)}&json=1`, { signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (j.status !== 'OK') throw new HttpError(502, 'Не удалось отправить SMS');
  }
  function guardAuth(key, max, windowSeconds) {
    if (!key) return;
    const t = now();
    const row = one('SELECT * FROM auth_guard_limits WHERE guard_key=?', key);
    if (row && t < row.window_start + windowSeconds && row.request_count >= max) throw new HttpError(429, 'Слишком много запросов с этого устройства или IP. Попробуйте позже');
    if (row && t < row.window_start + windowSeconds) run('UPDATE auth_guard_limits SET request_count=request_count+1 WHERE guard_key=?', key);
    else run('INSERT INTO auth_guard_limits(guard_key, window_start, request_count) VALUES (?,?,1) ON CONFLICT(guard_key) DO UPDATE SET window_start=excluded.window_start, request_count=1', key, t);
  }
  add('POST', '/auth/send', null, async ({ body, req }) => {
    const phone = normPhone(body.phone);
    const t = now();
    const forwardedIp = cfg.trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
    const ip = String(forwardedIp || req.socket?.remoteAddress || 'unknown').slice(0, 80);
    const device = String(body.device_id || '').trim().slice(0, 128);
    guardAuth(`ip:${ip}`, 20, 3600);
    if (device.length >= 16) guardAuth(`device:${device}`, 5, 3600);
    const currentCode = one('SELECT * FROM codes WHERE phone = ?', phone);
    if (currentCode && currentCode.attempts >= 3 && t - currentCode.sent_at < 60) {
      throw new HttpError(429, 'После трёх ошибок запрос нового кода доступен через 1 минуту');
    }
    // Первые 60 минут после первого SMS — максимум 3 отправки. Далее — не чаще одного раза за 60 минут.
    tx(() => {
      const limit = one('SELECT * FROM sms_rate_limits WHERE phone = ?', phone);
      if (!limit) {
        run('INSERT INTO sms_rate_limits(phone, first_sent_at, first_hour_count, last_sent_at) VALUES (?,?,1,?)', phone, t, t);
      } else if (t < limit.first_sent_at + 3600) {
        if (limit.first_hour_count >= 3) throw new HttpError(429, 'Лимит SMS на первый час исчерпан. Попробуйте позже');
        run('UPDATE sms_rate_limits SET first_hour_count=first_hour_count+1, last_sent_at=? WHERE phone=?', t, phone);
      } else {
        if (t - limit.last_sent_at < 3600) throw new HttpError(429, 'Повторный SMS-код можно запросить не чаще одного раза в час');
        run('UPDATE sms_rate_limits SET last_sent_at=? WHERE phone=?', t, phone);
      }
    });
    const code = cfg.devCode || String(crypto.randomInt(1000, 10000));
    if (!cfg.devCode) await sendSms(phone, `Код входа: ${code}`);
    run('INSERT INTO codes(phone, code, expires_at, attempts, sent_at) VALUES (?,?,?,?,?) ON CONFLICT(phone) DO UPDATE SET code=excluded.code, expires_at=excluded.expires_at, attempts=0, sent_at=excluded.sent_at', phone, code, t + 300, 0, t);
    return { ok: true };
  });
  add('POST', '/auth/verify', null, ({ body }) => {
    const phone = normPhone(body.phone);
    const row = one('SELECT * FROM codes WHERE phone = ?', phone);
    if (!row || row.expires_at <= now()) throw bad('Код не найден или устарел. Запросите новый');
    if (row.attempts >= 3) throw new HttpError(429, 'Три попытки использованы. Запросите новый код через 1 минуту');
    if (!safeEq(body.code ?? '', row.code)) {
      run('UPDATE codes SET attempts = attempts + 1 WHERE phone = ?', phone);
      throw bad('Неверный код');
    }
    run('DELETE FROM codes WHERE phone = ?', phone);
    let user = one('SELECT * FROM users WHERE phone = ?', phone);
    if (!user) {
      const role = body.role === 'contractor' ? 'contractor' : 'customer';
      const birthDate = body.birth_date || null;
      if (role === 'contractor') {
        const age = ageOn(birthDate);
        if (age == null) throw bad('Для регистрации исполнителем укажите дату рождения');
        if (age < 18 && !body.guardian_consent) throw bad('Для несовершеннолетнего исполнителя требуется согласие законного представителя');
        if (age < 18 && !cfg.minorPayoutsEnabled) throw new HttpError(403, 'Приём платных заказов несовершеннолетними пока отключён: банковский партнёр не подтвердил KYC и выплаты');
      }
      const id = uid();
      run('INSERT INTO users(id, phone, role, name, created_at, birth_date, guardian_consent) VALUES (?,?,?,?,?,?,?)', id, phone, role, String(body.name || '').slice(0, 60), now(), birthDate, body.guardian_consent ? 1 : 0);
      if (role === 'contractor') run('INSERT INTO contractors(user_id) VALUES (?)', id);
      user = one('SELECT * FROM users WHERE id = ?', id);
    }
    const token = crypto.randomBytes(32).toString('hex');
    // У аккаунта остаётся только одна активная сессия; старое устройство теряет доступ.
    tx(() => {
      run('DELETE FROM sessions WHERE user_id = ?', user.id);
      run('DELETE FROM push_tokens WHERE user_id = ?', user.id);
      run('INSERT INTO sessions(token, user_id, created_at) VALUES (?,?,?)', token, user.id, now());
    });
    return { token, user: publicUser(user) };
  });
  add('DELETE', '/auth/session', 'any', ({ req }) => {
    const token = String(req.headers.authorization || '').slice(7);
    run('DELETE FROM sessions WHERE token = ?', token);
    return { ok: true };
  });

  // ---------- профиль ----------
  add('GET', '/me', 'any', ({ user }) => publicUser(user));
  add('POST', '/devices/push-token', 'any', ({ user, body }) => {
    const token = String(body.token || '').trim();
    const platform = String(body.platform || 'android').toLowerCase();
    if (token.length < 20 || token.length > 4096) throw bad('Некорректный push-токен');
    if (!['android', 'ios', 'web'].includes(platform)) throw bad('Неизвестная платформа');
    run('INSERT INTO push_tokens(id, user_id, token, platform, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(token) DO UPDATE SET user_id=excluded.user_id, platform=excluded.platform, updated_at=excluded.updated_at', uid(), user.id, token, platform, now());
    return { ok: true, push_enabled: fcmReady() };
  });
  add('DELETE', '/devices/push-token', 'any', ({ user, url }) => {
    const token = String(url.searchParams.get('token') || '');
    if (token) run('DELETE FROM push_tokens WHERE user_id=? AND token=?', user.id, token);
    else run('DELETE FROM push_tokens WHERE user_id=?', user.id);
    return { ok: true };
  });
  add('POST', '/me', 'any', ({ user, body }) => {
    if (body.name !== undefined) run('UPDATE users SET name = ? WHERE id = ?', String(body.name).slice(0, 60), user.id);
    if (body.birth_date !== undefined) {
      const age = ageOn(body.birth_date);
      if (age == null) throw bad('Укажите корректную дату рождения');
      run('UPDATE users SET birth_date=? WHERE id=?', body.birth_date, user.id);
    }
    if (body.guardian_consent !== undefined) run('UPDATE users SET guardian_consent=? WHERE id=?', body.guardian_consent ? 1 : 0, user.id);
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
      run('UPDATE contractors SET legal_type=?, inn=NULL, waste_license=NULL, home_district=?, verified = CASE WHEN ? THEN 0 ELSE verified END WHERE user_id=?', legal, home, changed ? 1 : 0, user.id);
    }
    return publicUser(one('SELECT * FROM users WHERE id = ?', user.id));
  });

  // Один аккаунт — две роли. Сервер помнит, в каком режиме сейчас работает пользователь.
  add('POST', '/me/role', 'any', ({ user, body }) => {
    if (!['customer', 'contractor'].includes(body.role)) throw bad('Неверная роль');
    if (body.role === 'contractor') {
      const fresh = one('SELECT * FROM users WHERE id=?', user.id);
      const age = ageOn(fresh.birth_date);
      if (age == null) throw new HttpError(409, 'Для режима исполнителя укажите дату рождения в профиле');
      if (age < 18 && !fresh.guardian_consent) throw new HttpError(409, 'Для несовершеннолетнего исполнителя требуется согласие родителя или законного представителя');
      if (age < 18 && !cfg.minorPayoutsEnabled) throw new HttpError(403, 'Приём платных заказов несовершеннолетними пока отключён: банковский партнёр не подтвердил порядок KYC и выплат');
      run('INSERT OR IGNORE INTO contractors(user_id) VALUES (?)', user.id);
    }
    run('UPDATE users SET role = ? WHERE id = ?', body.role, user.id);
    return publicUser(one('SELECT * FROM users WHERE id = ?', user.id));
  });

  // ---------- единый кошелёк (виртуальные средства; внешний вывод пока отключён без партнёра) ----------
  add('GET', '/wallet', 'any', ({ user }) => {
    const t = now();
    const sums = all("SELECT status, available_at, COALESCE(SUM(amount),0) AS amount FROM payouts WHERE contractor_id=? AND kind IN ('work','cancel_fee') GROUP BY status, available_at", user.id);
    const credited = sums.filter(x => x.status === 'credited').reduce((a,x)=>a+x.amount,0);
    const withdrawable = sums.filter(x => x.status === 'credited' && (x.available_at || 0) <= t).reduce((a,x)=>a+x.amount,0);
    const waiting = sums.filter(x => x.status === 'credited' && (x.available_at || 0) > t).reduce((a,x)=>a+x.amount,0);
    const frozen = sums.filter(x => x.status === 'frozen').reduce((a,x)=>a+x.amount,0);
    const reserved = one("SELECT COALESCE(SUM(p.amount-p.refund),0) AS amount FROM payments p JOIN orders o ON o.id=p.order_id WHERE o.customer_id=? AND o.status IN ('awaiting_payment','open','accepted','en_route','arrived','done','disputed','cancellation_review') AND p.status IN ('succeeded','partially_refunded','refunded')", user.id).amount;
    return { available: credited, internal_available: credited, withdrawable, waiting_24h: waiting, reserved, frozen, external_withdrawal_enabled: false, note: 'Деньги зачисляются на виртуальный счёт сразу. На внешнее снятие действует 24-часовая задержка. Реальный вывод станет доступен после подключения банковского партнёра.' };
  });
  add('GET', '/wallet/notifications', 'any', ({ user }) => all('SELECT id, order_id, title, body, created_at, read_at FROM wallet_notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 100', user.id));
  add('POST', '/wallet/notifications/:id/read', 'any', ({ user, params }) => {
    run('UPDATE wallet_notifications SET read_at=? WHERE id=? AND user_id=? AND read_at IS NULL', now(), params.id, user.id);
    return { ok: true };
  });
  add('GET', '/wallet/transactions', 'any', ({ user }) => {
    const entries = [];
    const orders = all('SELECT id, price, commission, status FROM orders WHERE customer_id=? OR contractor_id=?', user.id, user.id);
    const byId = new Map(orders.map(o => [o.id, o]));
    {
      for (const p of all('SELECT p.*, o.customer_id FROM payments p JOIN orders o ON o.id=p.order_id WHERE o.customer_id=? ORDER BY p.created_at DESC', user.id)) {
        entries.push({ id: `payment:${p.id}`, order_id: p.order_id, direction: 'out', type: 'order_payment', label: 'Оплата заказа', amount: p.amount, status: p.status, created_at: p.created_at });
        if (p.refund > 0) entries.push({ id: `refund:${p.id}`, order_id: p.order_id, direction: 'in', type: 'refund', label: 'Возврат по заказу', amount: p.refund, status: p.status, created_at: p.created_at });
      }
    }
    for (const p of all('SELECT * FROM payouts WHERE contractor_id=? ORDER BY created_at DESC', user.id)) {
      const o = byId.get(p.order_id) || one('SELECT id, price, commission, status FROM orders WHERE id=?', p.order_id);
      const label = p.kind === 'cancel_fee' ? 'Компенсация при отмене' : 'Выплата за выполнение заказа';
      entries.push({ id: `payout:${p.id}`, order_id: p.order_id, direction: 'in', type: p.kind, label, amount: p.amount, status: p.status, available_at: p.available_at, created_at: p.created_at });
      if (p.status === 'frozen') entries.push({ id: `freeze:${p.id}`, order_id: p.order_id, direction: 'hold', type: 'dispute_freeze', label: 'Заморозка по спору', amount: p.amount, status: 'frozen', created_at: p.created_at });
      if (p.amount > 0 && o) {
        let fee = 0, feePercent = 3, feeLabel = 'Комиссия TrashOut 3%';
        if (p.kind === 'work') {
          const d = one("SELECT decision_gross, decision_fee_percent, status FROM disputes WHERE order_id=? AND status='resolved'", p.order_id);
          if (d) { feePercent = d.decision_fee_percent || 3; fee = Math.max(0, Math.floor((d.decision_gross || 0) * feePercent / 100)); }
          else fee = Math.max(0, (o.price || 0) - p.amount);
          feeLabel = feePercent === 10 ? 'Сбор TrashOut 10% при споре' : 'Комиссия TrashOut 3%';
        } else {
          const c = one('SELECT platform_fee FROM cancellation_requests WHERE order_id=? AND status=\'resolved\'', p.order_id);
          if (c) fee = c.platform_fee || 0;
          else {
            const paid = one("SELECT COALESCE(SUM(amount),0)-COALESCE(SUM(refund),0) AS received FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", p.order_id)?.received || 0;
            const customerLoss = Math.max(0, paid);
            fee = Math.max(0, customerLoss - p.amount);
          }
          feeLabel = 'Доля TrashOut 10% от потери заказчика';
        }
        if (fee > 0) entries.push({ id: `fee:${p.id}`, order_id: p.order_id, direction: 'fee', type: 'platform_fee', label: feeLabel, amount: fee, status: 'charged', created_at: p.created_at });
      }
    }
    return entries.sort((a,b) => b.created_at - a.created_at);
  });
  add('POST', '/me/delete-request', 'any', ({ user }) => {
    run('UPDATE users SET delete_requested_at=COALESCE(delete_requested_at, ?) WHERE id=?', now(), user.id);
    return { requested_at: one('SELECT delete_requested_at FROM users WHERE id=?', user.id).delete_requested_at, deletion_after_days: 25 };
  });
  add('POST', '/me/delete-request/cancel', 'any', ({ user }) => {
    run('UPDATE users SET delete_requested_at=NULL WHERE id=?', user.id);
    return { ok: true };
  });

  // ---------- заявки ----------
  add('POST', '/orders', 'customer', async ({ user, body }) => {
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
    const expiresRequested = body.expires_at == null ? t + 72 * 3600 : Math.floor(Number(body.expires_at));
    if (!Number.isFinite(expiresRequested) || expiresRequested <= t) throw bad('Срок актуальности должен быть в будущем');
    const expiresInSeconds = Math.max(1, Math.min(72 * 3600, expiresRequested - t));
    const needsInitialPayment = price <= 300000;
    // Неоплаченный черновик ещё не опубликован: его 72-часовой срок не тикает.
    const expiresAt = needsInitialPayment ? null : t + expiresInSeconds;
    // Без подключённого партнёра заказ сохраняется как черновик, но не публикуется и не считается оплаченным.
    const initialStatus = needsInitialPayment ? 'awaiting_payment' : 'open';
    tx(() => {
      run('INSERT INTO orders(id, customer_id, client_ref, status, waste_type, volume, floor, elevator, district, address, lat, lng, scheduled_at, scheduled_until, expires_at, expires_in_seconds, comment, price, commission, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id, user.id, clientRef || null, initialStatus, type, volume, floor, elevator ? 1 : 0, d.id, address, lat, lng, Math.floor(scheduled), scheduledUntil == null ? null : Math.floor(scheduledUntil), expiresAt, expiresInSeconds, String(body.comment || '').slice(0, 500), price, takeCommission(price), t, t);
      if (needsInitialPayment && cfg.mockPayments) run('INSERT INTO payments(id, order_id, status, amount, provider, created_at, kind) VALUES (?,?,?,?,?,?,?)', payId, id, 'pending', price, 'mock', t, 'order');
      logEvent(id, user.id, null, initialStatus);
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
    if (!cfg.enabledTypes.length) return [];
    const typeClause = `waste_type IN (${cfg.enabledTypes.map(() => '?').join(',')})`;
    const districtClause = allAreas ? '' : ` AND district IN (${requested.map(() => '?').join(',')})`;
    const t = now();
    const candidates = all(`SELECT * FROM orders WHERE status='open' AND contractor_id IS NULL AND customer_id != ? AND (expires_at IS NULL OR expires_at > ?) AND ${typeClause}${districtClause} ORDER BY scheduled_at`, user.id, t + 1800, ...cfg.enabledTypes, ...(allAreas ? [] : requested));
    return candidates
      .map((o) => ({ o, km: Math.min(...centers.map((d) => haversineKm(d.lat, d.lng, o.lat, o.lng))) }))
      .filter((x) => x.km <= maxKm)
      .sort((a, b) => a.km - b.km || a.o.scheduled_at - b.o.scheduled_at)
      .map((x) => ({ ...shapeOrder(x.o, user), distance_km: Math.round(x.km * 10) / 10 }));
  });
  add('GET', '/orders/:id', 'any', ({ user, params }) => {
    const o = getOrder(params.id);
    const existingThread = user.role === 'contractor' && o ? one('SELECT id FROM order_offers WHERE order_id=? AND contractor_id=? LIMIT 1', o.id, user.id) : null;
    const stillVisibleForNew = o && (o.expires_at == null || o.expires_at > now() + 1800);
    const ok = o && (user.role === 'customer' ? o.customer_id === user.id : o.contractor_id === user.id || (['open', 'awaiting_payment'].includes(o.status) && !o.contractor_id && o.customer_id !== user.id && (stillVisibleForNew || existingThread)));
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
    if (!o || o.status !== 'open' || o.customer_id === user.id || o.contractor_id) throw new HttpError(404, 'Заявка недоступна для предложения цены');
    if (o.expires_at != null && o.expires_at <= now()) throw new HttpError(409, 'Срок актуальности заявки истёк');
    const priorThread = one('SELECT id FROM order_offers WHERE order_id=? AND contractor_id=? LIMIT 1', o.id, user.id);
    if (o.expires_at != null && o.expires_at <= now() + 1800 && !priorThread) throw new HttpError(409, 'Приём новых откликов по этой заявке уже завершён');
    const prof = profileOf(user.id);
    const age = ageOn(one('SELECT birth_date FROM users WHERE id=?', user.id)?.birth_date);
    if (prof?.penalty >= 5 || !contractorCanTake(user.id, o.waste_type)) throw new HttpError(403, 'Приём заявок временно ограничен');
    if (age == null) throw new HttpError(403, 'Укажите дату рождения в профиле исполнителя');
    if (age < 18 && (!cfg.minorPayoutsEnabled || !one('SELECT guardian_consent FROM users WHERE id=?', user.id)?.guardian_consent)) throw new HttpError(403, 'Для несовершеннолетнего исполнителя нужны согласие представителя и подключённый банковский сценарий');
    const active = one("SELECT COUNT(*) AS n FROM orders WHERE contractor_id=? AND status IN ('accepted','en_route','arrived','awaiting_payment')", user.id).n;
    if (active >= 3) throw new HttpError(409, 'Не более 3 активных заявок одновременно');
    const priceRub = Number(body.price);
    if (!Number.isInteger(priceRub) || priceRub < 90 || priceRub > 90000) throw bad('Предложение должно быть от 90 до 90 000 рублей');
    const id = uid();
    tx(() => {
      const fresh = getOrder(o.id);
      if (!fresh || fresh.status !== 'open' || fresh.contractor_id) throw new HttpError(409, 'Заявка уже принята');
      run("UPDATE order_offers SET status='withdrawn' WHERE order_id=? AND contractor_id=? AND status='pending'", o.id, user.id);
      run("INSERT INTO order_offers(id, order_id, contractor_id, price, status, created_at) VALUES (?,?,?,?, 'pending', ?)", id, o.id, user.id, priceRub * 100, now());
    });
    void sendPush(o.customer_id, 'Новое предложение цены', `Исполнитель предложил ${priceRub} ₽ по вашей заявке`, { orderId: o.id, event: 'price_changed' });
    return { id, price: priceRub * 100, status: 'pending' };
  });
  add('GET', '/orders/:id/offers', 'any', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    return all("SELECT f.id, f.contractor_id, f.price, f.status, f.created_at, u.name AS contractor_name FROM order_offers f JOIN users u ON u.id=f.contractor_id WHERE f.order_id=? ORDER BY f.created_at DESC", o.id);
  });
  add('POST', '/orders/:id/offer/:offerId/accept', 'customer', ({ user, params }) => {
    const o = getOrder(params.id);
    const offer = one("SELECT * FROM order_offers WHERE id=? AND order_id=? AND status='pending'", params.offerId, params.id);
    if (!o || o.customer_id !== user.id || o.status !== 'open' || !offer) throw new HttpError(409, 'Предложение больше недоступно');
    if (o.expires_at != null && o.expires_at <= now()) throw new HttpError(409, 'Срок актуальности заявки истёк');
    const prof = profileOf(offer.contractor_id);
    const active = one("SELECT COUNT(*) AS n FROM orders WHERE contractor_id=? AND status IN ('accepted','en_route','arrived','awaiting_payment')", offer.contractor_id).n;
    if ((prof?.penalty || 0) >= 5 || active >= 3) throw new HttpError(409, 'Исполнитель достиг лимита активных заявок или штрафных баллов');
    let payId = null;
    let notifyExecutorOnAgreement = false;
    tx(() => {
      const fresh = getOrder(o.id);
      const freshOffer = one("SELECT * FROM order_offers WHERE id=? AND order_id=? AND status='pending'", offer.id, o.id);
      if (!fresh || fresh.status !== 'open' || fresh.contractor_id || !freshOffer) throw new HttpError(409, 'Заявка или предложение уже изменились');
      const received = all("SELECT amount, refund FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", o.id).reduce((sum, p) => sum + p.amount - p.refund, 0);
      const price = freshOffer.price;
      const due = Math.max(0, price - received);
      const excess = Math.max(0, received - price);
      run("UPDATE order_offers SET status='rejected' WHERE order_id=? AND status='pending'", o.id);
      run("UPDATE order_offers SET status='accepted' WHERE id=?", offer.id);
      run('UPDATE orders SET contractor_id=?, price=?, commission=?, updated_at=? WHERE id=? AND status=\'open\' AND contractor_id IS NULL', offer.contractor_id, price, takeCommission(price), now(), o.id);
      if (excess > 0) refund(o.id, excess);
      if (due > 0) {
        if (cfg.mockPayments) {
          payId = uid();
          run("INSERT INTO payments(id, order_id, status, amount, provider, created_at, kind) VALUES (?,?, 'pending', ?, 'mock', ?, 'topup')", payId, o.id, due, now());
        }
        transition(o.id, 'open', 'awaiting_payment', user.id);
      } else {
        transition(o.id, 'open', 'accepted', user.id, { accepted_at: now(), execution_deadline: now() + 1800 });
        notifyExecutorOnAgreement = true;
      }
    });
    // При необходимости ручной доплаты исполнитель уведомляется только из markPaid() после её поступления.
    if (notifyExecutorOnAgreement) void sendPush(offer.contractor_id, 'Предложение принято', `Заказчик согласовал цену: ${(offer.price / 100).toFixed(0)} ₽`, { orderId: o.id, event: 'price_changed' });
    const result = shapeOrder(getOrder(o.id), user);
    if (payId && cfg.mockPayments) result.pay_url = `${baseUrl()}/pay/${payId}`;
    return result;
  });
  function orderParticipant(o, user) { return o && (o.customer_id === user.id || o.contractor_id === user.id); }
  function chatThread(o, user, requestedContractorId = null) {
    if (!o) throw new HttpError(404, 'Заявка не найдена');
    let contractorId;
    if (user.role === 'customer') {
      if (o.customer_id !== user.id) throw new HttpError(404, 'Чат недоступен');
      contractorId = String(requestedContractorId || o.contractor_id || '');
      if (!contractorId) throw new HttpError(409, 'Сначала исполнитель должен откликнуться на заявку');
      const allowed = o.contractor_id === contractorId || !!one("SELECT 1 AS x FROM order_offers WHERE order_id=? AND contractor_id=?", o.id, contractorId);
      if (!allowed) throw new HttpError(404, 'Чат с этим исполнителем недоступен');
    } else if (user.role === 'contractor') {
      contractorId = user.id;
      if (o.contractor_id !== user.id && !one("SELECT 1 AS x FROM order_offers WHERE order_id=? AND contractor_id=?", o.id, user.id)) throw new HttpError(404, 'Сначала отправьте предложение по заявке');
    } else throw new HttpError(403, 'Чат недоступен');
    return contractorId;
  }
  add('GET', '/orders/:id/messages', 'any', ({ user, params, url }) => {
    const o = getOrder(params.id);
    const requested = url.searchParams.get('contractor_id');
    const thread = chatThread(o, user, requested);
    const after = Number(url.searchParams.get('after'));
    const rows = Number.isFinite(after) && after > 0
      ? all('SELECT m.id, m.sender_id, m.text, m.created_at, m.attachment_name, m.attachment_type, u.name AS sender_name FROM order_messages m JOIN users u ON u.id=m.sender_id WHERE m.order_id=? AND m.thread_id=? AND m.created_at>=? ORDER BY m.created_at, m.rowid LIMIT 300', o.id, thread, Math.max(0, Math.floor(after)))
      : all('SELECT m.id, m.sender_id, m.text, m.created_at, m.attachment_name, m.attachment_type, u.name AS sender_name FROM order_messages m JOIN users u ON u.id=m.sender_id WHERE m.order_id=? AND m.thread_id=? ORDER BY m.created_at, m.rowid LIMIT 300', o.id, thread);
    return rows.map(m => ({ ...m, attachment_url: m.attachment_name ? `/orders/${o.id}/attachments/${m.id}` : null }));
  });
  add('POST', '/orders/:id/messages', 'any', ({ user, params, body }) => {
    const o = getOrder(params.id);
    const thread = chatThread(o, user, body.contractor_id);
    const text = String(body.text || '').trim(); if (!text || text.length > 2000) throw bad('Сообщение должно содержать от 1 до 2000 символов');
    run('INSERT INTO order_messages(id, order_id, sender_id, text, created_at, thread_id) VALUES (?,?,?,?,?,?)', uid(), o.id, user.id, text, now(), thread);
    return { ok: true };
  });
  add('POST', '/orders/:id/attachments', 'any', ({ user, params, body }) => {
    const o = getOrder(params.id);
    const thread = chatThread(o, user, body.contractor_id);
    const buffer = Buffer.from(String(body.data || ''), 'base64');
    if (buffer.length < 16 || buffer.length > 8 * 1024 * 1024) throw bad('Файл должен быть не более 8 МБ');
    const filename = String(body.filename || 'attachment').replace(/[\\/\x00-\x1f]/g, '_').slice(0, 120) || 'attachment';
    const mime = String(body.mime_type || '').toLowerCase();
    let ext = null;
    if (mime === 'image/jpeg' && buffer[0] === 0xff && buffer[1] === 0xd8) ext = 'jpg';
    else if (mime === 'image/png' && buffer[0] === 0x89 && buffer[1] === 0x50) ext = 'png';
    else if (mime === 'application/pdf' && buffer.subarray(0, 5).toString('ascii') === '%PDF-') ext = 'pdf';
    if (!ext) throw bad('Разрешены только корректные JPG, PNG и PDF');
    const file = `${uid()}.${ext}`;
    fs.writeFileSync(path.join(uploadsDir, file), buffer, { flag: 'wx' });
    const id = uid();
    run('INSERT INTO order_messages(id, order_id, sender_id, text, created_at, thread_id, attachment_file, attachment_name, attachment_type) VALUES (?,?,?,?,?,?,?,?,?)', id, o.id, user.id, filename, now(), thread, file, filename, mime);
    return { ok: true, id, filename, mime_type: mime };
  });

  add('POST', '/orders/:id/accept', 'contractor', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o) throw new HttpError(404, 'Заявка не найдена');
    if (o.customer_id === user.id) throw new HttpError(403, 'Нельзя принять собственную заявку');
    const p = profileOf(user.id);
    if ((p?.penalty || 0) >= 5) throw new HttpError(403, 'Приём заявок временно ограничен из-за штрафных баллов');
    if (!contractorCanTake(user.id, o.waste_type)) throw new HttpError(403, 'Этот тип работ сейчас недоступен');
    const identity = one('SELECT birth_date, guardian_consent FROM users WHERE id=?', user.id);
    const age = ageOn(identity?.birth_date);
    if (age == null) throw new HttpError(403, 'Укажите дату рождения в профиле исполнителя');
    if (age < 18 && (!identity.guardian_consent || !cfg.minorPayoutsEnabled)) throw new HttpError(403, 'Для несовершеннолетнего исполнителя требуются согласие представителя и подтверждённый банковский сценарий');
    let payId = null;
    tx(() => {
      const fresh = getOrder(o.id);
      if (!fresh || fresh.status !== 'open' || fresh.contractor_id) throw new HttpError(409, 'Заявка уже принята или закрыта');
      if (fresh.expires_at != null && fresh.expires_at <= now()) throw new HttpError(409, 'Срок актуальности заявки истёк');
      const priorThread = one('SELECT id FROM order_offers WHERE order_id=? AND contractor_id=? LIMIT 1', fresh.id, user.id);
      if (fresh.expires_at != null && fresh.expires_at <= now() + 1800 && !priorThread) throw new HttpError(409, 'Приём новых исполнителей по заявке завершён');
      const pendingOffers = one("SELECT COUNT(*) AS n FROM order_offers WHERE order_id=? AND status='pending'", o.id).n;
      if (pendingOffers > 0) throw new HttpError(409, 'По заявке идёт торг. Сначала заказчик должен рассмотреть предложения');
      const active = one("SELECT COUNT(*) AS n FROM orders WHERE contractor_id=? AND status IN ('accepted','en_route','arrived','awaiting_payment')", user.id).n;
      if (active >= 3) throw new HttpError(409, 'Не более 3 активных заявок одновременно');
      const received = all("SELECT amount, refund FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", o.id).reduce((sum, x) => sum + x.amount - x.refund, 0);
      const due = Math.max(0, fresh.price - received);
      if (due > 0) {
        run('UPDATE orders SET contractor_id=?, updated_at=? WHERE id=? AND status=\'open\' AND contractor_id IS NULL', user.id, now(), o.id);
        if (cfg.mockPayments) {
          payId = uid();
          run("INSERT INTO payments(id, order_id, status, amount, provider, created_at, kind) VALUES (?,?, 'pending', ?, 'mock', ?, 'order')", payId, o.id, due, now());
        }
        transition(o.id, 'open', 'awaiting_payment', user.id);
      } else {
        transition(o.id, 'open', 'accepted', user.id, { contractor_id: user.id, accepted_at: now(), execution_deadline: now() + 1800 });
      }
    });
    const result = shapeOrder(getOrder(o.id), user);
    if (payId) result.payment_required = true;
    return result;
  });
  const NEXT = { en_route: 'accepted', arrived: 'en_route', done: 'arrived' };
  add('POST', '/orders/:id/status', 'contractor', ({ user, params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.contractor_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    const to = body.status;
    if (!NEXT[to]) throw bad('Неверный статус');
    if (o.status !== NEXT[to]) throw new HttpError(409, 'Этот шаг сейчас недоступен. Обновите экран');
    if (['en_route', 'arrived'].includes(to) && (!o.execution_deadline || o.execution_deadline <= now())) {
      tick();
      throw new HttpError(409, 'Срок прибытия истёк. Заказ возвращён в ленту, средства возвращаются заказчику');
    }
    tx(() => transition(o.id, NEXT[to], to, user.id, to === 'done' ? { done_at: now(), execution_deadline: null } : {}));
    if (to === 'done') notifyOrderParties(getOrder(o.id), 'Заказ завершён', 'Исполнитель отметил заказ выполненным. Вы можете подтвердить отсутствие претензий или открыть спор в установленный срок.');
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/extend-time', 'contractor', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o || o.contractor_id !== user.id || !['accepted', 'en_route'].includes(o.status)) throw new HttpError(409, 'Дополнительное время недоступно');
    if (o.execution_extended) throw new HttpError(409, 'Дополнительные 20 минут уже использованы');
    if (!o.execution_deadline || o.execution_deadline <= now()) throw new HttpError(409, 'Основное время уже закончилось');
    run('UPDATE orders SET execution_deadline=execution_deadline+1200, execution_extended=1, updated_at=? WHERE id=? AND execution_extended=0', now(), o.id);
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/photos', 'any', ({ user, params, body }) => {
    const o = getOrder(params.id);
    const mine = o && (user.role === 'customer' ? o.customer_id === user.id : o.contractor_id === user.id);
    if (!mine) throw new HttpError(404, 'Заявка не найдена');
    const kind = user.role === 'customer' ? 'before' : 'report';
    if (kind === 'before' && !['awaiting_payment', 'open', 'accepted', 'en_route', 'arrived', 'done'].includes(o.status)) throw new HttpError(409, 'Фото заказчика уже нельзя добавлять');
    if (kind === 'report' && !['arrived', 'done'].includes(o.status)) throw new HttpError(409, 'Фото отчёта доступно после отметки «Я на месте»');
    if (one('SELECT COUNT(*) AS n FROM photos WHERE order_id=? AND kind=?', o.id, kind).n >= 5) throw bad('Не больше 5 фотографий');
    const file = savePhoto(o.id, kind, body.data);
    return { ok: true, photo: file, order: shapeOrder(getOrder(o.id), user) };
  });
  add('POST', '/orders/:id/release', 'contractor', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o || o.contractor_id !== user.id || !['accepted', 'en_route'].includes(o.status)) throw new HttpError(409, 'Отказ доступен до отметки «Я на месте»');
    tx(() => {
      const received = all("SELECT amount, refund FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", o.id).reduce((sum, p) => sum + p.amount - p.refund, 0);
      if (received > 0) refund(o.id, received);
      transition(o.id, ['accepted', 'en_route'], 'open', user.id, { contractor_id: null, accepted_at: null, execution_deadline: null, execution_extended: 0 });
      run('UPDATE contractors SET rating=MAX(0, rating-0.1) WHERE user_id=?', user.id);
      run("UPDATE order_offers SET status='withdrawn' WHERE order_id=? AND contractor_id=? AND status='accepted'", o.id, user.id);
    });
    notifyInApp(o.customer_id, o.id, 'Исполнитель отказался от заказа', 'Средства возвращены. Заявка снова доступна исполнителям.');
    return { ok: true };
  });
  add('POST', '/orders/:id/confirm', 'customer', ({ user, params }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    if (o.status !== 'done') throw new HttpError(409, 'Подтвердить отсутствие претензий можно после выполнения');
    settle(o.id, user.id);
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/cancel', 'customer', ({ user, params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    tx(() => {
      const current = getOrder(o.id);
      const paid = all("SELECT amount, refund FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", o.id).reduce((sum, p) => sum + p.amount - p.refund, 0);
      if (current.status === 'awaiting_payment') {
        transition(o.id, 'awaiting_payment', 'cancelled', user.id, { contractor_id: null });
        run("UPDATE payments SET status='cancelled' WHERE order_id=? AND status='pending'", o.id);
        if (paid > 0) refund(o.id, paid);
      } else if (current.status === 'open') {
        transition(o.id, 'open', 'cancelled', user.id);
        if (paid > 0) refund(o.id, paid);
      } else if (['accepted', 'en_route', 'arrived'].includes(current.status)) {
        if (current.price > 100000) {
          const duplicate = one('SELECT id FROM cancellation_requests WHERE order_id=?', o.id);
          if (duplicate) throw new HttpError(409, 'Отмена уже передана модератору');
          transition(o.id, ['accepted', 'en_route', 'arrived'], 'cancellation_review', user.id);
          run('INSERT INTO cancellation_requests(id, order_id, customer_id, contractor_id, reason, status, created_at) VALUES (?,?,?,?,?,?,?)', uid(), o.id, user.id, current.contractor_id, String(body.reason || '').slice(0, 1000), 'open', now());
          return;
        }
        const rub = current.price / 100;
        const percent = rub <= 200 ? 80 : rub <= 400 ? 70 : rub <= 600 ? 60 : rub <= 800 ? 50 : 40;
        const customerLoss = Math.floor(current.price * percent / 100);
        const executorGross = Math.floor(customerLoss * 90 / 100);
        const platformFee = customerLoss - executorGross;
        transition(o.id, ['accepted', 'en_route', 'arrived'], 'cancelled', user.id);
        if (executorGross > 0) creditPayout(o.id, current.contractor_id, executorGross, 'cancel_fee');
        const returned = refund(o.id, Math.max(0, current.price - customerLoss));
        if (returned < current.price - customerLoss) throw new HttpError(409, 'Не удалось рассчитать возврат из фактически оплаченных средств');
        notifyInApp(user.id, o.id, 'Заявка отменена', `Потеря заказчика: ${(customerLoss / 100).toFixed(2)} ₽; исполнителю: ${(executorGross / 100).toFixed(2)} ₽; TrashOut: ${(platformFee / 100).toFixed(2)} ₽.`);
      } else throw new HttpError(409, 'Заявку в этом статусе отменить нельзя');
    });
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/dispute', 'customer', ({ user, params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    const reason = String(body.reason || '').trim();
    if (reason.length < 5) throw bad('Опишите, что не так (минимум 5 символов)');
    const deadline = o.done_at + disputeWindowSeconds(o.price);
    if (o.status !== 'done' || now() >= deadline) throw new HttpError(409, 'Срок открытия спора истёк либо заказ уже окончательно подтверждён');
    tx(() => {
      transition(o.id, 'done', 'disputed', user.id);
      const contractorAmount = Math.max(0, o.price - takeCommission(o.price));
      run('INSERT INTO payouts(id, order_id, contractor_id, amount, kind, status, created_at, available_at) VALUES (?,?,?,?,?,?,?,NULL)', uid(), o.id, o.contractor_id, contractorAmount, 'work', 'frozen', now());
      run('INSERT INTO disputes(id, order_id, opened_by, reason, status, created_at) VALUES (?,?,?,?,?,?)', uid(), o.id, user.id, reason.slice(0, 1000), 'open', now());
    });
    notifyInApp(o.contractor_id, o.id, 'Открыт спор по заказу', 'Выплата заморожена до окончательного решения.');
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
<p>После выполнения заказчик может подтвердить отсутствие претензий — тогда сумма сразу зачисляется исполнителю на виртуальный счёт. Если подтверждения нет, действует срок проверки 24 или 48 часов, в течение которого можно открыть спор. Внешний вывод зачисленных денег доступен через 24 часа.</p>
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
  add('GET', '/admin/disputes', 'admin', () => all("SELECT d.*, o.price AS order_price, o.customer_id, o.contractor_id FROM disputes d JOIN orders o ON o.id=d.order_id WHERE d.status IN ('open','appeal_open') ORDER BY d.created_at"));
  add('POST', '/admin/disputes/:id/resolve', 'admin', ({ params, body }) => {
    const d = one('SELECT * FROM disputes WHERE id=?', params.id);
    if (!d || d.status !== 'open') throw new HttpError(404, 'Открытый спор не найден');
    const o = getOrder(d.order_id);
    let gross;
    if (body.resolution === 'payout') gross = o.price;
    else if (body.resolution === 'refund') gross = 0;
    else if (body.resolution === 'partial') {
      const rub = Number(body.executor_amount_rub);
      if (!Number.isFinite(rub) || rub < 0 || rub > o.price / 100) throw bad('Укажите сумму исполнителю в рублях от 0 до полной цены заказа');
      gross = Math.round(rub * 100);
    } else throw bad('resolution: payout, refund или partial');
    tx(() => {
      run("UPDATE disputes SET status='decision_pending', resolution=?, decision_gross=?, decision_at=?, appeal_deadline=?, customer_accepted=0, contractor_accepted=0, decision_fee_percent=? WHERE id=? AND status='open'", body.resolution, gross, now(), now()+24*3600, body.service_not_rendered === true ? 10 : 3, d.id);
    });
    notifyInApp(o.customer_id, o.id, 'Решение модератора по спору', 'В течение 24 часов можно согласиться с решением или подать апелляцию.');
    notifyInApp(o.contractor_id, o.id, 'Решение модератора по спору', 'В течение 24 часов можно согласиться с решением или подать апелляцию.');
    return one('SELECT * FROM disputes WHERE id=?', d.id);
  });
  add('POST', '/disputes/:id/accept-decision', 'any', ({ user, params }) => {
    const d = one('SELECT * FROM disputes WHERE id=?', params.id);
    if (!d || d.status !== 'decision_pending' || now() >= d.appeal_deadline) throw new HttpError(409, 'Срок согласия или апелляции истёк');
    const o = getOrder(d.order_id);
    if (![o.customer_id, o.contractor_id].includes(user.id)) throw new HttpError(404, 'Спор не найден');
    const field = user.id === o.customer_id ? 'customer_accepted' : 'contractor_accepted';
    run(`UPDATE disputes SET ${field}=1 WHERE id=? AND status='decision_pending'`, d.id);
    const updated = one('SELECT * FROM disputes WHERE id=?', d.id);
    // Согласие любой из сторон делает решение окончательным; если никто не согласился и апелляции нет, действует 24-часовой срок.
    finalizeDispute(d.id, updated.decision_gross);
    return one('SELECT * FROM disputes WHERE id=?', d.id);
  });
  add('POST', '/disputes/:id/appeal', 'any', ({ user, params, body }) => {
    const d = one('SELECT * FROM disputes WHERE id=?', params.id);
    if (!d || d.status !== 'decision_pending' || now() >= d.appeal_deadline) throw new HttpError(409, 'Срок апелляции истёк');
    const o = getOrder(d.order_id);
    if (![o.customer_id, o.contractor_id].includes(user.id)) throw new HttpError(404, 'Спор не найден');
    const reason = String(body.reason || '').trim();
    if (reason.length < 5) throw bad('Укажите причину апелляции (не менее 5 символов)');
    run("UPDATE disputes SET status='appeal_open', appeal_reason=?, appealed_by=? WHERE id=? AND status='decision_pending'", reason.slice(0,1000), user.id, d.id);
    const otherParty = user.id === o.customer_id ? o.contractor_id : o.customer_id;
    notifyInApp(otherParty, o.id, 'Подана апелляция', 'Средства остаются замороженными до окончательного решения по апелляции.');
    return one('SELECT * FROM disputes WHERE id=?', d.id);
  });
  add('POST', '/admin/disputes/:id/appeal/resolve', 'admin', ({ params, body }) => {
    const d = one('SELECT * FROM disputes WHERE id=?', params.id);
    if (!d || d.status !== 'appeal_open') throw new HttpError(404, 'Апелляция не найдена');
    const o = getOrder(d.order_id);
    const rub = Number(body.executor_amount_rub);
    if (!Number.isFinite(rub) || rub < 0 || rub > o.price/100) throw bad('Укажите окончательную сумму исполнителю');
    const appealFee = body.service_not_rendered === true ? 10 : body.service_not_rendered === false ? 3 : null;
    finalizeDispute(d.id, Math.round(rub * 100), appealFee);
    return one('SELECT * FROM disputes WHERE id=?', d.id);
  });
  add('GET', '/admin/cancellations', 'admin', () => all("SELECT c.*, o.price AS order_price FROM cancellation_requests c JOIN orders o ON o.id=c.order_id WHERE c.status='open' ORDER BY c.created_at"));
  add('POST', '/admin/cancellations/:id/resolve', 'admin', ({ params, body }) => {
    const c = one('SELECT * FROM cancellation_requests WHERE id=? AND status=\'open\'', params.id);
    if (!c) throw new HttpError(404, 'Запрос отмены не найден');
    const o = getOrder(c.order_id);
    const lossRub = Number(body.customer_loss_rub);
    if (!Number.isFinite(lossRub) || lossRub < 0 || Math.round(lossRub * 100) > o.price) throw bad('Укажите сумму потери заказчика от 0 до цены заказа с точностью до копейки');
    const loss = Math.round(lossRub * 100);
    const executorGross = Math.floor(loss * 90 / 100);
    const platformFee = loss - executorGross;
    if (loss > 0 && executorGross < 16000) throw bad('При цене заказа свыше 1 000 ₽ доля исполнителя должна быть не менее 160 ₽ после распределения 90/10');
    tx(() => {
      if (executorGross > 0) creditPayout(o.id, c.contractor_id, executorGross, 'cancel_fee');
      refund(o.id, o.price - loss);
      transition(o.id, 'cancellation_review', 'cancelled', null);
      run("UPDATE cancellation_requests SET status='resolved', resolved_at=?, customer_loss=?, executor_gross=?, platform_fee=? WHERE id=?", now(), loss, executorGross, platformFee, c.id);
    });
    notifyInApp(c.customer_id, o.id, 'Отмена рассмотрена', `Потеря заказчика: ${lossRub} ₽. Возврат: ${((o.price-loss)/100).toFixed(2)} ₽.`);
    notifyInApp(c.contractor_id, o.id, 'Отмена рассмотрена', `На виртуальный счёт зачислено ${(executorGross/100).toFixed(2)} ₽. Внешний вывод — через 24 часа.`);
    return one('SELECT * FROM cancellation_requests WHERE id=?', c.id);
  });
  // ---------- фоновые задачи ----------
  function tick() {
    const t = now();
    for (const o of all("SELECT * FROM orders WHERE status IN ('accepted','en_route') AND execution_deadline IS NOT NULL AND execution_deadline<=?", t)) {
      try {
        tx(() => {
          const fresh = getOrder(o.id);
          if (!fresh || !['accepted','en_route'].includes(fresh.status) || fresh.execution_deadline > t) return;
          const paid = all("SELECT amount, refund FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", fresh.id).reduce((sum,p)=>sum+p.amount-p.refund,0);
          if (paid > 0) refund(fresh.id, paid);
          transition(fresh.id, ['accepted','en_route'], 'open', null, { contractor_id: null, accepted_at: null, execution_deadline: null, execution_extended: 0 });
          run('UPDATE contractors SET penalty=penalty+1 WHERE user_id=?', fresh.contractor_id);
          run("UPDATE order_offers SET status='withdrawn' WHERE order_id=? AND status='accepted'", fresh.id);
          notifyInApp(fresh.contractor_id, fresh.id, 'Время прибытия истекло', 'Заказ возвращён в ленту. Начислен 1 штрафной балл.');
          notifyInApp(fresh.customer_id, fresh.id, 'Исполнитель не прибыл вовремя', 'Заказ возвращён в общую ленту. Оплаченные средства возвращены.');
        });
      } catch (e) { console.error('execution-timeout', e.message); }
    }
    for (const o of all("SELECT * FROM orders WHERE status='done' AND done_at IS NOT NULL AND done_at + CASE WHEN price<300000 THEN 86400 ELSE 172800 END <= ?", t)) {
      try { settle(o.id, null); } catch (e) { console.error('scheduled-payout', e.message); }
    }
    for (const d of all("SELECT * FROM disputes WHERE status='decision_pending' AND appeal_deadline<=?", t)) {
      try { finalizeDispute(d.id, d.decision_gross); } catch (e) { console.error('dispute-finalize', e.message); }
    }
    for (const o of all("SELECT * FROM orders WHERE status='open' AND expires_at IS NOT NULL AND expires_at<=?", t)) {
      try {
        tx(() => {
          const current = getOrder(o.id);
          if (!current || current.status !== 'open') return;
          const paid = all("SELECT amount, refund FROM payments WHERE order_id=? AND status IN ('succeeded','partially_refunded','refunded')", current.id).reduce((sum,p)=>sum+p.amount-p.refund,0);
          transition(current.id, 'open', 'expired', null);
          if (paid > 0) refund(current.id, paid);
          notifyInApp(current.customer_id, current.id, 'Срок заявки истёк', 'Заявка снята с публикации. Оплаченные средства возвращены.');
        });
      } catch (e) { console.error('expire-open', e.message); }
    }
    // Удаление профиля после 25 дней — только после закрытия активных обязательств;
    // финансовые и аудиторские записи сохраняются, личные данные обезличиваются.
    for (const u of all('SELECT id FROM users WHERE delete_requested_at IS NOT NULL AND delete_requested_at<=?', t - 25*86400)) {
      const active = one("SELECT COUNT(*) AS n FROM orders WHERE (customer_id=? OR contractor_id=?) AND status IN ('awaiting_payment','open','accepted','en_route','arrived','done','disputed','cancellation_review')", u.id, u.id).n;
      const frozen = one("SELECT COUNT(*) AS n FROM payouts WHERE contractor_id=? AND status IN ('frozen','credited') AND (available_at IS NULL OR available_at>?)", u.id, t).n;
      if (active || frozen) continue;
      tx(() => {
        run('DELETE FROM sessions WHERE user_id=?', u.id);
        run('DELETE FROM push_tokens WHERE user_id=?', u.id);
        run("UPDATE users SET phone=?, name='Удалённый пользователь', birth_date=NULL, guardian_consent=0, delete_requested_at=NULL WHERE id=?", `deleted-${u.id}`, u.id);
      });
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
