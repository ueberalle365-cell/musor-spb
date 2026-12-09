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
CREATE TABLE IF NOT EXISTS push_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token TEXT NOT NULL UNIQUE, platform TEXT NOT NULL DEFAULT 'android', updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS codes (phone TEXT PRIMARY KEY, code TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sms_rate_limits (phone TEXT PRIMARY KEY, first_sent_at INTEGER NOT NULL, first_hour_count INTEGER NOT NULL DEFAULT 0, last_sent_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contractors (user_id TEXT PRIMARY KEY, legal_type TEXT, inn TEXT, waste_license TEXT, verified INTEGER NOT NULL DEFAULT 0, rating REAL NOT NULL DEFAULT 0, rating_count INTEGER NOT NULL DEFAULT 0, penalty INTEGER NOT NULL DEFAULT 0, home_district TEXT);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, contractor_id TEXT, client_ref TEXT, status TEXT NOT NULL,
  waste_type TEXT NOT NULL, volume TEXT NOT NULL, floor INTEGER NOT NULL, elevator INTEGER NOT NULL,
  district TEXT NOT NULL, address TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
  scheduled_at INTEGER NOT NULL, scheduled_until INTEGER, comment TEXT, price INTEGER NOT NULL, commission INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER, customer_confirmed_at INTEGER, payout_available_at INTEGER, hidden_customer INTEGER NOT NULL DEFAULT 0, hidden_contractor INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS orders_contractor ON orders(contractor_id);
CREATE INDEX IF NOT EXISTS orders_customer_created ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_contractor_created ON orders(contractor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_feed_lookup ON orders(status, contractor_id, district, scheduled_at);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, kind TEXT NOT NULL, file TEXT NOT NULL, created_at INTEGER NOT NULL, similarity REAL, is_duplicate INTEGER NOT NULL DEFAULT 0, sha256 TEXT, scene_match INTEGER, distinct_view INTEGER, vision_status TEXT, vision_note TEXT, vision_confidence REAL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, actor_id TEXT, from_status TEXT, to_status TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, status TEXT NOT NULL, amount INTEGER NOT NULL, refund INTEGER NOT NULL DEFAULT 0, provider TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payouts (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, contractor_id TEXT NOT NULL, amount INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, author_id TEXT NOT NULL, target_id TEXT NOT NULL, stars INTEGER NOT NULL, text TEXT, created_at INTEGER NOT NULL, UNIQUE(order_id, author_id));
CREATE TABLE IF NOT EXISTS disputes (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, opened_by TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL, resolution TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cancellation_settlements (order_id TEXT PRIMARY KEY, contractor_amount INTEGER NOT NULL, platform_amount INTEGER NOT NULL, refund_amount INTEGER NOT NULL, resolution_type TEXT NOT NULL, created_at INTEGER NOT NULL);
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
    commission: 3,
    enabledTypes: (opts.enabledTypes ?? 'carry_out,household,bulky,construction').split(',').map((s) => s.trim()),
    mockPayments: (opts.mockPayments ?? env.MOCK_PAYMENTS ?? '1') === '1',
    webhookSecret: opts.webhookSecret ?? env.WEBHOOK_SECRET ?? '',
    noTimer: opts.noTimer ?? false,
    validateAddresses: opts.validateAddresses ?? (opts.noTimer ? false : (env.VALIDATE_ADDRESSES ?? '1') === '1'),
    fcmServiceAccountJson: opts.fcmServiceAccountJson ?? env.FCM_SERVICE_ACCOUNT_JSON ?? '',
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
  try { db.exec('ALTER TABLE orders ADD COLUMN customer_confirmed_at INTEGER'); } catch {}
  try { db.exec('ALTER TABLE orders ADD COLUMN payout_available_at INTEGER'); } catch {}
  try { db.exec('ALTER TABLE photos ADD COLUMN similarity REAL'); } catch {}
  try { db.exec('ALTER TABLE photos ADD COLUMN is_duplicate INTEGER NOT NULL DEFAULT 0'); } catch {}
  try { db.exec('ALTER TABLE photos ADD COLUMN sha256 TEXT'); } catch {}
  try { db.exec('ALTER TABLE photos ADD COLUMN scene_match INTEGER'); } catch {}
  try { db.exec('ALTER TABLE photos ADD COLUMN distinct_view INTEGER'); } catch {}
  try { db.exec('ALTER TABLE photos ADD COLUMN vision_status TEXT'); } catch {}
  try { db.exec('ALTER TABLE photos ADD COLUMN vision_note TEXT'); } catch {}
  try { db.exec('ALTER TABLE photos ADD COLUMN vision_confidence REAL'); } catch {}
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
  function settle(orderId, actorId, disputeId = null) {
    tx(() => {
      const o = getOrder(orderId);
      if (!o || !['done', 'disputed'].includes(o.status)) throw new HttpError(409, 'Нельзя завершить заявку в этом статусе');
      const frozen = one("SELECT id, amount, status FROM payouts WHERE order_id = ? AND kind = 'work' AND status = 'frozen'", o.id);
      if (frozen) {
        // При решении спора в пользу исполнителя разблокируется та же полная сумма,
        // которая была заморожена при открытии спора.
        run("UPDATE payouts SET status = 'paid' WHERE id = ? AND status = 'frozen'", frozen.id);
      } else {
        run('INSERT INTO payouts(id, order_id, contractor_id, amount, kind, status, created_at) VALUES (?,?,?,?,?,?,?)', uid(), o.id, o.contractor_id, o.price - o.commission, 'work', 'paid', now());
      }
      transition(o.id, ['done', 'disputed'], 'paid_out', actorId);
      if (disputeId) run("UPDATE disputes SET status = 'resolved', resolution = 'payout' WHERE id = ? AND status = 'open'", disputeId);
    });
  }

  function savePhoto(orderId, kind, b64, similarity = null, isDuplicate = false, analysis = null) {
    const buf = Buffer.from(String(b64 || ''), 'base64');
    if (buf.length < 100 || buf.length > 8 * 1024 * 1024) throw bad('Недопустимый размер фото');
    const ext = buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg' : buf[0] === 0x89 && buf[1] === 0x50 ? 'png' : null;
    if (!ext) throw bad('Поддерживаются только JPEG и PNG');
    const file = `${uid()}.${ext}`;
    fs.writeFileSync(path.join(uploadsDir, file), buf);
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    run('INSERT INTO photos(id, order_id, kind, file, created_at, similarity, is_duplicate, sha256, scene_match, distinct_view, vision_status, vision_note, vision_confidence) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', uid(), orderId, kind, file, now(), similarity != null && Number.isFinite(Number(similarity)) ? Number(similarity) : null, isDuplicate ? 1 : 0, digest, analysis?.sceneMatch == null ? null : (analysis.sceneMatch ? 1 : 0), analysis?.distinctView == null ? null : (analysis.distinctView ? 1 : 0), analysis?.status ?? null, analysis?.note ?? null, analysis?.confidence ?? null);
  }

  function actionsFor(o, viewer, isCustomer, isContractor) {
    const s = o.status, a = [];
    if (isCustomer) {
      if (s === 'awaiting_payment') a.push('pay', 'cancel');
      else if (s === 'open') a.push('cancel');
      else if (['accepted', 'en_route', 'arrived'].includes(s)) a.push('cancel_fee');
      else if (s === 'done') {
        if (!o.customer_confirmed_at && o.done_at != null && now() <= o.done_at + 48 * 3600) a.push('confirm_completion', 'dispute');
      }
    } else if (viewer.role === 'contractor') {
      if (s === 'open' && !o.contractor_id && o.customer_id !== viewer.id) a.push('accept');
      if (isContractor) {
        if (s === 'accepted') a.push('en_route', 'release');
        if (s === 'en_route') a.push('arrived', 'release');
        if (s === 'arrived') {
          a.push('done');
          const beforeCount = one("SELECT COUNT(*) AS n FROM photos WHERE order_id=? AND kind='arrival'", o.id).n;
          if (beforeCount < 5) a.push('add_arrival_photo');
        }
        if (s === 'done') {
          const afterCount = one("SELECT COUNT(*) AS n FROM photos WHERE order_id=? AND kind='after'", o.id).n;
          if (afterCount < 5) a.push('add_after_photo');
        }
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
      done_at: o.done_at, customer_confirmed_at: o.customer_confirmed_at, payout_available_at: o.payout_available_at,
      photos: all('SELECT kind, file, similarity, is_duplicate, scene_match, distinct_view, vision_status, vision_note, vision_confidence FROM photos WHERE order_id = ? ORDER BY created_at', o.id).map((p) => ({ kind: p.kind, url: `${baseUrl()}/uploads/${p.file}`, similarity: p.similarity, is_duplicate: !!p.is_duplicate, scene_match: p.scene_match == null ? null : !!p.scene_match, distinct_view: p.distinct_view == null ? null : !!p.distinct_view, vision_status: p.vision_status, vision_note: p.vision_note, vision_confidence: p.vision_confidence })),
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
    const r = await fetch(`https://sms.ru/sms/send?api_id=${encodeURIComponent(cfg.smsruApiId)}&to=${phone}&msg=${encodeURIComponent(text)}&json=1`, { signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (j.status !== 'OK') throw new HttpError(502, 'Не удалось отправить SMS');
  }
  add('POST', '/auth/send', null, async ({ body }) => {
    const phone = normPhone(body.phone);
    const t = now();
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
      const id = uid();
      run('INSERT INTO users(id, phone, role, name, created_at) VALUES (?,?,?,?,?)', id, phone, role, String(body.name || '').slice(0, 60), now());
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
    if (!cfg.enabledTypes.length) return [];
    const typeClause = `waste_type IN (${cfg.enabledTypes.map(() => '?').join(',')})`;
    const districtClause = allAreas ? '' : ` AND district IN (${requested.map(() => '?').join(',')})`;
    const candidates = all(`SELECT * FROM orders WHERE status IN ('open','awaiting_payment') AND contractor_id IS NULL AND customer_id != ? AND ${typeClause}${districtClause} ORDER BY scheduled_at`, user.id, ...cfg.enabledTypes, ...(allAreas ? [] : requested));
    return candidates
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
    void sendPush(o.customer_id, 'Новое предложение цены', `Исполнитель предложил ${priceRub} ₽ по вашей заявке`, { orderId: o.id, event: 'price_changed' });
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
    void sendPush(offer.contractor_id, 'Предложение принято', `Заказчик принял вашу цену: ${(offer.price / 100).toFixed(0)} ₽`, { orderId: o.id, event: 'price_changed' });
    return shapeOrder(getOrder(o.id), user);
  });
  function orderParticipant(o, user) { return o && (o.customer_id === user.id || o.contractor_id === user.id); }
  add('GET', '/orders/:id/messages', 'any', ({ user, params, url }) => {
    const o = getOrder(params.id); if (!orderParticipant(o, user)) throw new HttpError(404, 'Чат недоступен');
    const after = Number(url.searchParams.get('after'));
    if (Number.isFinite(after) && after > 0) {
      return all('SELECT m.id, m.sender_id, m.text, m.created_at, u.name AS sender_name FROM order_messages m JOIN users u ON u.id=m.sender_id WHERE m.order_id=? AND m.created_at>=? ORDER BY m.created_at, m.rowid LIMIT 300', o.id, Math.max(0, Math.floor(after)));
    }
    return all('SELECT m.id, m.sender_id, m.text, m.created_at, u.name AS sender_name FROM order_messages m JOIN users u ON u.id=m.sender_id WHERE m.order_id=? ORDER BY m.created_at, m.rowid LIMIT 300', o.id);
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
    if (to === 'done') notifyOrderParties(getOrder(o.id), 'Заказ выполнен', 'Исполнитель отметил заказ выполненным. Фото до начала работ не является обязательным.');
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/photos', 'any', async ({ user, params, body }) => {
    const o = getOrder(params.id);
    const mine = o && (user.role === 'customer' ? o.customer_id === user.id : o.contractor_id === user.id);
    if (!mine) throw new HttpError(404, 'Заявка не найдена');
    let kind;
    if (user.role === 'customer') {
      kind = 'before';
      if (!['awaiting_payment', 'open'].includes(o.status)) throw new HttpError(409, 'Фото заказчика уже нельзя менять');
    } else {
      kind = String(body.kind || (o.status === 'done' ? 'after' : 'arrival'));
      if (kind === 'arrival' && o.status !== 'arrived') throw new HttpError(409, 'Фото до начала работ доступно после отметки «Я на месте»');
      if (kind === 'after' && o.status !== 'done') throw new HttpError(409, 'Фотоотчёт можно загрузить после нажатия «Выполнено»');
      if (!['arrival', 'after'].includes(kind)) throw bad('Неверный тип фотографии');
    }
    if (one('SELECT COUNT(*) AS n FROM photos WHERE order_id = ? AND kind = ?', o.id, kind).n >= 5) throw bad('Можно загрузить не более 5 фотографий этого типа');
    const buf = Buffer.from(String(body.data || ''), 'base64');
    if (buf.length < 100 || buf.length > 8 * 1024 * 1024) throw bad('Недопустимый размер фото');
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    let analysis = null;
    if (kind === 'arrival') {
      const reference = one("SELECT file, sha256 FROM photos WHERE order_id=? AND kind='before' ORDER BY created_at LIMIT 1", o.id);
      if (reference) {
        const referencePath = path.join(uploadsDir, reference.file);
        if (fs.existsSync(referencePath)) {
          const referenceBytes = fs.readFileSync(referencePath);
          const referenceDigest = reference.sha256 || crypto.createHash('sha256').update(referenceBytes).digest('hex');
          if (digest === referenceDigest) throw bad('Это точная копия фотографии заказчика. Сделайте новый кадр с другого положения');
          // Внешний платный ИИ-анализ отключён. Используется локальная оценка сходства,
          // а совпадение SHA-256 точного файла отклоняется независимо от неё.
          analysis = {
            status: 'disabled',
            sceneMatch: null,
            distinctView: null,
            note: 'Внешний ИИ-анализ отключён; доступна локальная оценка сходства фотографий',
          };
        }
      }
    }
    const similarity = body.similarity == null ? null : Math.max(0, Math.min(100, Number(body.similarity)));
    savePhoto(o.id, kind, body.data, similarity, false, analysis);
    if (kind === 'after') notifyOrderParties(getOrder(o.id), 'Заказ выполнен с фотоотчётом', 'Исполнитель добавил фотографии результата. Откройте заявку, чтобы посмотреть фотоотчёт.');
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
    if (o.status !== 'done') throw new HttpError(409, 'Подтвердить можно только выполненный заказ');
    if (o.customer_confirmed_at) throw new HttpError(409, 'Вы уже подтвердили выполнение');
    if (o.done_at == null || now() > o.done_at + 48 * 3600) throw new HttpError(409, 'Срок подтверждения или возражения уже завершён');
    const confirmedAt = now();
    run("UPDATE orders SET customer_confirmed_at=?, payout_available_at=?, updated_at=? WHERE id=? AND status='done' AND customer_confirmed_at IS NULL", confirmedAt, confirmedAt + 72 * 3600, confirmedAt, o.id);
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
        if (o.price >= 100000) {
          // Для заказов от 1000 ₽ компенсацию определяет модератор индивидуально.
          transition(o.id, ['accepted', 'en_route', 'arrived'], 'cancel_review', user.id);
          notifyOrderParties(getOrder(o.id), 'Отмена на рассмотрении', 'Заказчик запросил отмену. Размер компенсации исполнителю определит модератор; минимум — 160 ₽.');
        } else {
          let contractorPercent, platformPercent;
          if (o.price <= 20000) { contractorPercent = 80; platformPercent = 0; }
          else if (o.price <= 40000) { contractorPercent = 60; platformPercent = 10; }
          else if (o.price <= 60000) { contractorPercent = 50; platformPercent = 10; }
          else if (o.price <= 80000) { contractorPercent = 40; platformPercent = 10; }
          else { contractorPercent = 30; platformPercent = 10; }
          const contractorAmount = Math.floor(o.price * contractorPercent / 100);
          const platformAmount = Math.floor(o.price * platformPercent / 100);
          const refundAmount = o.price - contractorAmount - platformAmount;
          transition(o.id, ['accepted', 'en_route', 'arrived'], 'cancelled', user.id);
          run('INSERT INTO payouts(id, order_id, contractor_id, amount, kind, status, created_at) VALUES (?,?,?,?,?,?,?)', uid(), o.id, o.contractor_id, contractorAmount, 'cancel_fee', 'paid', now());
          run('INSERT INTO cancellation_settlements(order_id, contractor_amount, platform_amount, refund_amount, resolution_type, created_at) VALUES (?,?,?,?,?,?)', o.id, contractorAmount, platformAmount, refundAmount, 'automatic_scale', now());
          refund(o.id, refundAmount);
          notifyOrderParties(getOrder(o.id), 'Заявка отменена', `Компенсация исполнителю: ${contractorAmount} ₽. Возврат заказчику: ${refundAmount} ₽.`);
        }
      } else throw new HttpError(409, 'Заявку в этом статусе отменить нельзя');
    });
    return shapeOrder(getOrder(o.id), user);
  });
  add('POST', '/orders/:id/dispute', 'customer', ({ user, params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.customer_id !== user.id) throw new HttpError(404, 'Заявка не найдена');
    if (o.status !== 'done' || o.customer_confirmed_at || o.done_at == null || now() > o.done_at + 48 * 3600) throw new HttpError(409, 'Срок подачи возражения завершён или выполнение уже подтверждено');
    const reason = String(body.reason || '').trim();
    if (reason.length < 5) throw bad('Опишите, что не так (минимум 5 символов)');
    tx(() => {
      transition(o.id, 'done', 'disputed', user.id);
      // Спор всегда относится ко всему заказу: блокируем всю фактически
      // причитающуюся исполнителю сумму (цена минус комиссия TrashOut).
      const contractorAmount = o.price - o.commission;
      const existingPayout = one("SELECT id FROM payouts WHERE order_id = ? AND kind = 'work'", o.id);
      if (existingPayout) throw new HttpError(409, 'Выплата по заказу уже создана');
      run('INSERT INTO payouts(id, order_id, contractor_id, amount, kind, status, created_at) VALUES (?,?,?,?,?,?,?)', uid(), o.id, o.contractor_id, contractorAmount, 'work', 'frozen', now());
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
  add('GET', '/admin/cancellations', 'admin', () => all("SELECT o.id, o.price, o.status, o.customer_id, o.contractor_id, o.updated_at FROM orders o WHERE o.status = 'cancel_review' ORDER BY o.updated_at"));
  add('POST', '/admin/cancellations/:id/resolve', 'admin', ({ params, body }) => {
    const o = getOrder(params.id);
    if (!o || o.status !== 'cancel_review') throw new HttpError(404, 'Заявка на отмену не найдена');
    const compensationRub = Number(body.contractor_compensation);
    const compensation = compensationRub * 100;
    if (!Number.isInteger(compensationRub) || compensation < 16000 || compensation > o.price) throw bad('Компенсация должна быть целым числом от 160 ₽ до стоимости заказа');
    const refundAmount = o.price - compensation;
    tx(() => {
      transition(o.id, 'cancel_review', 'cancelled', null);
      run('INSERT INTO payouts(id, order_id, contractor_id, amount, kind, status, created_at) VALUES (?,?,?,?,?,?,?)', uid(), o.id, o.contractor_id, compensation, 'cancel_fee', 'paid', now());
      run('INSERT INTO cancellation_settlements(order_id, contractor_amount, platform_amount, refund_amount, resolution_type, created_at) VALUES (?,?,?,?,?,?)', o.id, compensation, 0, refundAmount, 'moderator', now());
      refund(o.id, refundAmount);
    });
    notifyOrderParties(getOrder(o.id), 'Отмена рассмотрена', `Модератор определил компенсацию исполнителю: ${compensation} ₽. Возврат заказчику: ${refundAmount} ₽.`);
    return { ok: true, contractor_compensation: compensationRub, refund: refundAmount / 100 };
  });
  add('GET', '/admin/disputes', 'admin', () => all("SELECT * FROM disputes WHERE status = 'open' ORDER BY created_at"));
  add('POST', '/admin/disputes/:id/resolve', 'admin', ({ params, body }) => {
    const d = one('SELECT * FROM disputes WHERE id = ?', params.id);
    if (!d || d.status !== 'open') throw new HttpError(404, 'Спор не найден');
    if (!['payout', 'refund'].includes(body.resolution)) throw bad('resolution: payout или refund');
    const o = getOrder(d.order_id);
    if (body.resolution === 'payout') {
      // settle сам выполняет атомарную транзакцию и закрывает спор вместе с выплатой.
      settle(o.id, null, d.id);
    } else {
      tx(() => {
        transition(o.id, 'disputed', 'refunded', null);
        run("UPDATE payouts SET status = 'refunded' WHERE order_id = ? AND kind = 'work' AND status = 'frozen'", o.id);
        refund(o.id, o.price);
        run("UPDATE disputes SET status = 'resolved', resolution = 'refund' WHERE id = ? AND status = 'open'", d.id);
      });
    }
    return { ok: true };
  });

  // ---------- фоновые задачи ----------
  function tick() {
    const t = now();
    // Если заказчик не ответил за 48 часов, начинается дополнительное ожидание 72 часа.
    for (const o of all("SELECT id, done_at, customer_confirmed_at, payout_available_at FROM orders WHERE status = 'done'")) {
      try {
        if (o.payout_available_at == null && o.customer_confirmed_at != null) {
          run('UPDATE orders SET payout_available_at=? WHERE id=? AND payout_available_at IS NULL', o.customer_confirmed_at + 72 * 3600, o.id);
        } else if (o.payout_available_at == null && o.done_at != null && o.done_at + 48 * 3600 <= t) {
          run('UPDATE orders SET payout_available_at=? WHERE id=? AND payout_available_at IS NULL', o.done_at + 120 * 3600, o.id);
        }
      } catch (e) { console.error('payout-schedule', e.message); }
    }
    for (const o of all("SELECT id FROM orders WHERE status = 'done' AND payout_available_at IS NOT NULL AND payout_available_at <= ?", t)) {
      try { settle(o.id, null); } catch (e) { console.error('scheduled-payout', e.message); }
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
