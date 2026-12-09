// Сквозной тест: node test.js (Node 22+, без зависимостей)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start, calcPrice } from './server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'musor-'));
const app = start({ port: 0, dataDir: dir, devCode: '1234', adminToken: 'adm', enabledTypes: 'carry_out,household,bulky,construction', noTimer: true });
await new Promise((r) => (app.server.listening ? r() : app.server.once('listening', r)));
const BASE = `http://localhost:${app.server.address().port}`;
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 1)]).toString('base64');
const arrivalJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 2)]).toString('base64');

async function call(method, p, { token, body, admin } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-token'] = admin;
  const r = await fetch(BASE + p, { method, headers, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, data };
}
const ok = async (...a) => { const r = await call(...a); assert.equal(r.status, 200, `${a[0]} ${a[1]} -> ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
const fail = async (code, ...a) => { const r = await call(...a); assert.equal(r.status, code, `${a[0]} ${a[1]} ожидался ${code}, получен ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
async function login(phone, role, name) {
  await ok('POST', '/auth/send', { body: { phone } });
  const r = await ok('POST', '/auth/verify', { body: { phone, code: '1234', role, name } });
  return r;
}
const orderBody = (extra = {}) => ({ waste_type: 'carry_out', volume: 'm', district: 'nevsky', address: 'ул. Тестовая, д. 1, кв. 5', floor: 5, elevator: false, scheduled_at: Math.floor(Date.now() / 1000) + 3600, comment: 'Звонок в домофон', photos: [jpeg], ...extra });

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('  ✓', name); };

const cust = await login('+7 (999) 111-22-33', 'customer', 'Анна');
const worker = await login('8 999 444 55 66', 'contractor', 'Иван');
const worker2 = await login('79995550000', 'contractor', 'Пётр');
let C = cust.token; const W = worker.token, W2 = worker2.token;

await t('цена считается на сервере', async () => {
  assert.equal(calcPrice('carry_out', 'm', 5, false), 40000 + 4 * 3000);
  assert.equal(calcPrice('carry_out', 'm', 5, true), 40000);
});
await t('SMS-код допускает три попытки, затем нужна минутная задержка', async () => {
  const phone = '79990001122';
  await ok('POST', '/auth/send', { body: { phone } });
  for (let i = 0; i < 3; i++) await fail(400, 'POST', '/auth/verify', { body: { phone, code: '0000', role: 'customer' } });
  await fail(429, 'POST', '/auth/verify', { body: { phone, code: '1234', role: 'customer' } });
  await fail(429, 'POST', '/auth/send', { body: { phone } });
  app.db.prepare('UPDATE codes SET sent_at=? WHERE phone=?').run(Math.floor(Date.now()/1000)-61, phone);
  await ok('POST', '/auth/send', { body: { phone } });
});
await t('лимит SMS: три в первый час, затем один в час', async () => {
  const phone = '79990001123';
  await ok('POST', '/auth/send', { body: { phone } });
  await ok('POST', '/auth/send', { body: { phone } });
  await ok('POST', '/auth/send', { body: { phone } });
  await fail(429, 'POST', '/auth/send', { body: { phone } });
  const old = Math.floor(Date.now()/1000)-3601;
  app.db.prepare('UPDATE sms_rate_limits SET first_sent_at=?, last_sent_at=? WHERE phone=?').run(old, old, phone);
  await ok('POST', '/auth/send', { body: { phone } });
  await fail(429, 'POST', '/auth/send', { body: { phone } });
});
await t('роли разделены', async () => {
  await fail(403, 'POST', '/orders', { token: W, body: orderBody() });
  await fail(403, 'GET', '/orders/nearby', { token: C });
});
await t('регистрация push-токена защищена авторизацией и привязывается к аккаунту', async () => {
  await fail(401, 'POST', '/devices/push-token', { body: { token: 'push-token-example-123456789012345', platform: 'android' } });
  const result = await ok('POST', '/devices/push-token', { token: C, body: { token: 'push-token-example-123456789012345', platform: 'android' } });
  assert.equal(result.ok, true);
  assert.equal(result.push_enabled, false, 'без Firebase сервер не должен обещать доставку');
  const row = app.db.prepare('SELECT user_id, platform FROM push_tokens WHERE token=?').get('push-token-example-123456789012345');
  assert.equal(row.user_id, cust.user.id);
  assert.equal(row.platform, 'android');
  await ok('DELETE', '/devices/push-token?token=push-token-example-123456789012345', { token: C });
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM push_tokens').get().n, 0);
});
await t('недоступный тип заявки отклоняется', async () => {
  await fail(400, 'POST', '/orders', { token: C, body: orderBody({ waste_type: 'not_a_service' }) });
});
await t('фотографии для заявки необязательны', async () => {
  const noPhotoOrder = await ok('POST', '/orders', { token: C, body: orderBody({ photos: [] }) });
  assert.equal(noPhotoOrder.photos.length, 0, 'фотографии необязательны');
  await ok('POST', `/orders/${noPhotoOrder.id}/cancel`, { token: C });
});

let order;
await t('создание заявки → ожидает оплаты', async () => {
  order = await ok('POST', '/orders', { token: C, body: orderBody() });
  assert.equal(order.status, 'awaiting_payment');
  assert.equal(order.price, 9000);
  assert.ok(order.pay_url);
  assert.deepEqual(order.actions, ['pay', 'cancel']);
});
await t('исполнитель видит неоплаченную заявку для торга', async () => {
  await ok('POST', '/me', { token: W, body: { home_district: 'nevsky' } });
  const pendingFeed = await ok('GET', '/orders/nearby', { token: W });
  assert.equal(pendingFeed.length, 1, 'исполнитель видит неоплаченную заявку для предложения цены');
  assert.equal(pendingFeed[0].status, 'awaiting_payment');
});
await t('демо-оплата открывает заявку, повторная оплата безопасна', async () => {
  const page = await call('GET', new URL(order.pay_url).pathname);
  assert.equal(page.status, 200);
  assert.match(page.data, /ДЕМО/);
  await ok('POST', new URL(order.pay_url).pathname + '/confirm');
  await ok('POST', new URL(order.pay_url).pathname + '/confirm');
  assert.equal((await ok('GET', `/orders/${order.id}`, { token: C })).status, 'open');
});
await t('исполнитель может принимать заявки без ИНН и юридической проверки', async () => {
  const list = await ok('GET', '/orders/nearby', { token: W });
  assert.equal(list.length, 1);
  assert.equal(list[0].address, undefined, 'адрес скрыт до принятия');
});
await t('статус профиля не требует ИНН', async () => {
  await fail(403, 'GET', '/admin/contractors');
  await ok('POST', `/admin/contractors/${worker.user.id}/verify`, { admin: 'adm' });
  await ok('POST', '/me', { token: W, body: { legal_type: 'individual' } });
  await ok('POST', '/me', { token: W2, body: { legal_type: 'company' } });
  await ok('POST', `/admin/contractors/${worker.user.id}/verify`, { admin: 'adm' });
  await ok('POST', `/admin/contractors/${worker2.user.id}/verify`, { admin: 'adm' });
});
await t('принять может только один (гонка)', async () => {
  const [a, b] = await Promise.all([call('POST', `/orders/${order.id}/accept`, { token: W }), call('POST', `/orders/${order.id}/accept`, { token: W2 })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const winner = a.status === 200 ? a.data : b.data;
  assert.equal(winner.address, 'ул. Тестовая, д. 1, кв. 5');
  assert.ok(winner.customer_phone);
  if (b.status === 200) { order.winnerToken = W2; order.loserToken = W; } else { order.winnerToken = W; order.loserToken = W2; }
});
await t('заказчик видит исполнителя', async () => {
  const o = await ok('GET', `/orders/${order.id}`, { token: C });
  assert.equal(o.status, 'accepted');
  assert.ok(o.contractor.phone);
});
await t('фото до начала работ необязательно, но может быть загружено до завершения', async () => {
  await fail(409, 'POST', `/orders/${order.id}/status`, { token: order.winnerToken, body: { status: 'done' } });
  await ok('POST', `/orders/${order.id}/status`, { token: order.winnerToken, body: { status: 'en_route' } });
  await ok('POST', `/orders/${order.id}/status`, { token: order.winnerToken, body: { status: 'arrived' } });
  await fail(400, 'POST', `/orders/${order.id}/photos`, { token: order.winnerToken, body: { data: jpeg } });
  const arrival = await ok('POST', `/orders/${order.id}/photos`, { token: order.winnerToken, body: { data: arrivalJpeg, similarity: 72.5 } });
  assert.ok(arrival.photos.some((p) => p.kind === 'arrival' && p.similarity === 72.5));
  assert.ok(arrival.photos.some((p) => p.kind === 'arrival' && p.vision_status === 'disabled'), 'внешний платный ИИ-анализ отключён' );
  const finished = await ok('POST', `/orders/${order.id}/status`, { token: order.winnerToken, body: { status: 'done' } });
  assert.equal(finished.status, 'done');
});
await t('чужой исполнитель не имеет доступа', async () => {
  await fail(404, 'GET', `/orders/${order.id}`, { token: order.loserToken });
  await fail(404, 'POST', `/orders/${order.id}/status`, { token: order.loserToken, body: { status: 'done' } });
});
await t('фото заказчика и прибытия доступны участникам заявки', async () => {
  const o = await ok('GET', `/orders/${order.id}`, { token: C });
  assert.ok(o.photos.some((p) => p.kind === 'before'));
  assert.ok(o.photos.some((p) => p.kind === 'arrival'));
  assert.equal(o.status, 'done');
  assert.deepEqual(o.actions, ['confirm_completion', 'dispute'], 'заказчик может подтвердить выполнение или открыть спор в течение 48 часов');
});
await t('фото доступно по ссылке', async () => {
  const o = await ok('GET', `/orders/${order.id}`, { token: C });
  const r = await fetch(o.photos[0].url);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/jpeg');
});
await t('явное согласие заказчика запускает 72 часа ожидания до выплаты', async () => {
  const o = await ok('POST', `/orders/${order.id}/confirm`, { token: C });
  assert.equal(o.status, 'done');
  assert.ok(o.customer_confirmed_at);
  assert.equal(o.payout_available_at, o.customer_confirmed_at + 72 * 3600);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM payouts WHERE order_id = ?').get(order.id).n, 0);
  await fail(409, 'POST', `/orders/${order.id}/confirm`, { token: C });
  await fail(409, 'POST', `/orders/${order.id}/dispute`, { token: C, body: { reason: 'Проверка после согласия' } });
  app.db.prepare('UPDATE orders SET payout_available_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-1, order.id);
  app.tick();
  assert.equal((await ok('GET', `/orders/${order.id}`, { token: C })).status, 'paid_out');
  const p = app.db.prepare('SELECT * FROM payouts WHERE order_id = ?').all(order.id);
  assert.equal(p.length, 1);
  assert.equal(p[0].amount, 9000 - Math.floor((9000 * 3) / 100));
});
await t('отзыв обновляет рейтинг, дубль игнорируется', async () => {
  await ok('POST', `/orders/${order.id}/review`, { token: C, body: { stars: 4, text: 'Хорошо' } });
  await ok('POST', `/orders/${order.id}/review`, { token: C, body: { stars: 1 } });
  const row = app.db.prepare('SELECT rating, rating_count FROM contractors WHERE user_id = ?').get(order.winnerToken === W ? worker.user.id : worker2.user.id);
  assert.equal(row.rating, 4);
  assert.equal(row.rating_count, 1);
});
await t('отмена открытой заявки возвращает всю сумму', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody() });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  const c = await ok('POST', `/orders/${o.id}/cancel`, { token: C });
  assert.equal(c.status, 'cancelled');
  const p = app.db.prepare('SELECT * FROM payments WHERE order_id = ?').get(o.id);
  assert.equal(p.refund, p.amount);
});
await t('отмена после принятия до 200 ₽: 80% исполнителю, 0% TrashOut, остаток заказчику', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody({ price: 90 }) });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  await ok('POST', `/orders/${o.id}/accept`, { token: W });
  await ok('POST', `/orders/${o.id}/cancel`, { token: C });
  const pay = app.db.prepare('SELECT * FROM payouts WHERE order_id = ?').get(o.id);
  assert.equal(pay.amount, 7200);
  const settlement = app.db.prepare('SELECT * FROM cancellation_settlements WHERE order_id = ?').get(o.id);
  assert.equal(settlement.contractor_amount, 7200);
  assert.equal(settlement.platform_amount, 0);
  assert.equal(settlement.refund_amount, 1800);
  assert.equal(app.db.prepare('SELECT refund FROM payments WHERE order_id = ?').get(o.id).refund, 1800);
});
await t('все диапазоны шкалы отмены до 1000 ₽ рассчитываются без дополнительной комиссии 3%', async () => {
  for (const [price, contractorPercent, platformPercent] of [[200,80,0],[201,60,10],[400,60,10],[401,50,10],[600,50,10],[601,40,10],[800,40,10],[801,30,10],[999,30,10]]) {
    const o = await ok('POST', '/orders', { token: C, body: orderBody({ price }) });
    await ok('POST', new URL(o.pay_url).pathname + '/confirm');
    await ok('POST', `/orders/${o.id}/accept`, { token: W });
    await ok('POST', `/orders/${o.id}/cancel`, { token: C });
    const row = app.db.prepare('SELECT * FROM cancellation_settlements WHERE order_id=?').get(o.id);
    assert.equal(row.contractor_amount, Math.floor(price * 100 * contractorPercent / 100), `исполнитель, заказ ${price} ₽`);
    assert.equal(row.platform_amount, Math.floor(price * 100 * platformPercent / 100), `TrashOut, заказ ${price} ₽`);
    assert.equal(row.refund_amount, price * 100 - row.contractor_amount - row.platform_amount, `возврат, заказ ${price} ₽`);
  }
});
await t('отмена заказа от 1000 ₽ ожидает индивидуального решения модератора', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody({ price: 1000 }) });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  await ok('POST', `/orders/${o.id}/accept`, { token: W2 });
  const waiting = await ok('POST', `/orders/${o.id}/cancel`, { token: C });
  assert.equal(waiting.status, 'cancel_review');
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM payouts WHERE order_id = ?').get(o.id).n, 0);
  const queue = await ok('GET', '/admin/cancellations', { admin: 'adm' });
  assert.ok(queue.some((x) => x.id === o.id));
  const result = await ok('POST', `/admin/cancellations/${o.id}/resolve`, { admin: 'adm', body: { contractor_compensation: 160 } });
  assert.equal(result.contractor_compensation, 160);
  assert.equal(result.refund, 840);
  assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'cancelled');
});
await t('отказ исполнителя возвращает заявку в ленту и даёт штрафной балл', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody() });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  await ok('POST', `/orders/${o.id}/accept`, { token: W2 });
  await ok('POST', `/orders/${o.id}/release`, { token: W2 });
  assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'open');
  assert.equal(app.db.prepare('SELECT penalty FROM contractors WHERE user_id = ?').get(worker2.user.id).penalty, 1);
  await ok('POST', `/orders/${o.id}/cancel`, { token: C });
});
await t('все типы заявок доступны физлицам и компаниям без ИНН', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody({ waste_type: 'bulky' }) });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  assert.equal((await ok('GET', '/orders/nearby', { token: W })).filter((x) => x.id === o.id).length, 1, 'физлицо видит вывоз');
  await ok('POST', `/orders/${o.id}/accept`, { token: W });
  assert.equal((await ok('GET', '/orders/nearby', { token: W })).filter((x) => x.id === o.id).length, 0, 'принятая заявка уходит из общей ленты');
  await ok('POST', `/orders/${o.id}/cancel`, { token: C });
});
await t('исполнитель может завершить заказ без фото до начала работ', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody() });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  await ok('POST', `/orders/${o.id}/accept`, { token: W2 });
  for (const status of ['en_route', 'arrived']) await ok('POST', `/orders/${o.id}/status`, { token: W2, body: { status } });
  const done = await ok('POST', `/orders/${o.id}/status`, { token: W2, body: { status: 'done' } });
  assert.equal(done.status, 'done');
  assert.equal(done.photos.some((p) => p.kind === 'arrival'), false);
  const after = await ok('POST', `/orders/${o.id}/photos`, { token: W2, body: { data: arrivalJpeg, kind: 'after' } });
  assert.ok(after.photos.some((p) => p.kind === 'after'));
});
await t('спор замораживает всю выплату исполнителю за заказ до решения (возврат)', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody() });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  await ok('POST', `/orders/${o.id}/accept`, { token: W2 });
  for (const s of ['en_route', 'arrived']) await ok('POST', `/orders/${o.id}/status`, { token: W2, body: { status: s } });
  await ok('POST', `/orders/${o.id}/photos`, { token: W2, body: { data: arrivalJpeg } });
  await ok('POST', `/orders/${o.id}/status`, { token: W2, body: { status: 'done' } });
  await fail(400, 'POST', `/orders/${o.id}/dispute`, { token: C, body: { reason: 'x' } });
  await ok('POST', `/orders/${o.id}/dispute`, { token: C, body: { reason: 'Мусор вывезен не весь' } });
  const frozen = app.db.prepare("SELECT * FROM payouts WHERE order_id = ? AND kind = 'work'").get(o.id);
  assert.ok(frozen, 'при открытии спора создаётся запись замороженной выплаты');
  assert.equal(frozen.amount, 9000 - Math.floor((9000 * 3) / 100), 'замораживается вся сумма исполнителя после комиссии, не часть и не сумма заказчика');
  assert.equal(frozen.status, 'frozen');
  const list = await ok('GET', '/admin/disputes', { admin: 'adm' });
  assert.equal(list.length, 1);
  await ok('POST', `/admin/disputes/${list[0].id}/resolve`, { admin: 'adm', body: { resolution: 'refund' } });
  assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'refunded');
  const resolvedPayout = app.db.prepare("SELECT * FROM payouts WHERE order_id = ? AND kind = 'work'").get(o.id);
  assert.equal(resolvedPayout.amount, frozen.amount);
  assert.equal(resolvedPayout.status, 'refunded', 'после решения о возврате замороженная выплата исполнителю разблокируется в пользу возврата');
});
await t('решение спора в пользу исполнителя разблокирует ту же полную сумму', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody() });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  await ok('POST', `/orders/${o.id}/accept`, { token: W2 });
  for (const s of ['en_route', 'arrived']) await ok('POST', `/orders/${o.id}/status`, { token: W2, body: { status: s } });
  await ok('POST', `/orders/${o.id}/photos`, { token: W2, body: { data: arrivalJpeg } });
  await ok('POST', `/orders/${o.id}/status`, { token: W2, body: { status: 'done' } });
  await ok('POST', `/orders/${o.id}/dispute`, { token: C, body: { reason: 'Работа выполнена некачественно' } });
  const frozen = app.db.prepare("SELECT * FROM payouts WHERE order_id = ? AND kind = 'work'").get(o.id);
  assert.equal(frozen.status, 'frozen');
  const list = await ok('GET', '/admin/disputes', { admin: 'adm' });
  const dispute = list.find((d) => d.order_id === o.id);
  assert.ok(dispute);
  await ok('POST', `/admin/disputes/${dispute.id}/resolve`, { admin: 'adm', body: { resolution: 'payout' } });
  const released = app.db.prepare("SELECT * FROM payouts WHERE order_id = ? AND kind = 'work'").get(o.id);
  assert.equal(released.amount, frozen.amount);
  assert.equal(released.status, 'paid');
  assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'paid_out');
});
await t('если заказчик молчит: 48 часов на возражение + следующие 72 часа до выплаты', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody() });
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  await ok('POST', `/orders/${o.id}/accept`, { token: W2 });
  for (const s of ['en_route', 'arrived']) await ok('POST', `/orders/${o.id}/status`, { token: W2, body: { status: s } });
  await ok('POST', `/orders/${o.id}/status`, { token: W2, body: { status: 'done' } });
  app.db.prepare('UPDATE orders SET done_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 49 * 3600, o.id);
  app.tick();
  assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'done', 'после 48 часов начинается дополнительное ожидание, выплата не происходит сразу');
  const row = app.db.prepare('SELECT done_at, payout_available_at FROM orders WHERE id=?').get(o.id);
  const scheduled = row.payout_available_at;
  assert.equal(scheduled, row.done_at + 120 * 3600, 'после 48 часов ожидания идут следующие 72 часа');
  assert.ok(scheduled > Math.floor(Date.now()/1000));
  app.db.prepare('UPDATE orders SET payout_available_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 1, o.id);
  app.tick();
  assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'paid_out');
});
await t('/config отдаёт все четыре типа работ и районы СПб', async () => {
  const c = await ok('GET', '/config');
  assert.deepEqual(c.types.map((x) => x.id), ['carry_out', 'household', 'bulky', 'construction']);
  assert.equal(c.districts.length, 18);
});

await t('точка на карте: проверка границ и приватность координат', async () => {
  await fail(400, 'POST', '/orders', { token: C, body: orderBody({ lat: 55.75, lng: 37.62 }) });
  await fail(400, 'POST', '/orders', { token: C, body: orderBody({ lat: 'abc', lng: 30.3 }) });
  const o = await ok('POST', '/orders', { token: C, body: orderBody({ lat: 59.9343, lng: 30.3351 }) });
  assert.equal(o.lat, 59.9343);
  assert.equal(o.lng, 30.3351);
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  await ok('POST', '/me', { token: W, body: { home_districts: [] } });
  const feed = (await ok('GET', '/orders/nearby', { token: W })).find((x) => x.id === o.id);
  assert.ok(feed, 'заявка в ленте');
  assert.equal(feed.lat, undefined, 'точная точка скрыта до принятия');
  assert.equal(feed.address, undefined);
  assert.equal(feed.approx_lat, 59.93);
  assert.equal(feed.approx_lng, 30.34);
  const taken = await ok('POST', `/orders/${o.id}/accept`, { token: W });
  assert.equal(taken.lat, 59.9343, 'после принятия точная точка видна');
  assert.equal(taken.approx_lat, undefined);
  await ok('POST', `/orders/${o.id}/cancel`, { token: C });
});
await t('район заявки определяется по точке без обязательного выбора района', async () => {
  const body = orderBody({ lat: 59.9343, lng: 30.3351 });
  delete body.district;
  const o = await ok('POST', '/orders', { token: C, body });
  assert.ok(o.district_name);
  assert.equal(o.lat, 59.9343);
  await ok('POST', `/orders/${o.id}/cancel`, { token: C });
});
await t('без точки используется центр района (обратная совместимость)', async () => {
  const o = await ok('POST', '/orders', { token: C, body: orderBody({ district: 'nevsky' }) });
  assert.equal(o.lat, 59.9);
  assert.equal(o.lng, 30.47);
  await ok('POST', `/orders/${o.id}/cancel`, { token: C });
});
await t('один номер — две роли, переключение на сервере', async () => {
  const mine = await ok('POST', '/orders', { token: C, body: orderBody({ lat: 59.95, lng: 30.31 }) });
  await ok('POST', new URL(mine.pay_url).pathname + '/confirm');
  const u = await ok('POST', '/me/role', { token: C, body: { role: 'contractor' } });
  assert.equal(u.role, 'contractor');
  assert.ok(u.profile, 'профиль исполнителя создан');
  assert.equal(u.profile.verified, false);
  await fail(400, 'POST', '/me/role', { token: C, body: { role: 'admin' } });
  await fail(403, 'POST', '/orders', { token: C, body: orderBody() }); // создавать заявки можно только в режиме заказчика
  await ok('POST', '/me', { token: C, body: { legal_type: 'npd', inn: '111222333444', home_district: 'petrogradsky' } });
  await ok('POST', `/admin/contractors/${cust.user.id}/verify`, { admin: 'adm' });
  assert.equal((await ok('GET', '/orders/nearby', { token: C })).filter((x) => x.id === mine.id).length, 0, 'своя заявка не в ленте');
  await fail(403, 'POST', `/orders/${mine.id}/accept`, { token: C });
  await fail(404, 'GET', `/orders/${mine.id}`, { token: C });
  const back = await ok('POST', '/me/role', { token: C, body: { role: 'customer' } });
  assert.equal(back.role, 'customer');
  assert.equal(back.profile.verified, true, 'профиль сохраняется при переключении');
  const own = await ok('GET', `/orders/${mine.id}`, { token: C });
  assert.ok(!own.actions.includes('accept'));
  assert.ok(own.actions.includes('cancel'));
  // повторный вход возвращает последний режим
  app.db.prepare('DELETE FROM codes').run();
  await ok('POST', '/auth/send', { body: { phone: '+7 (999) 111-22-33' } });
  const again = await ok('POST', '/auth/verify', { body: { phone: '+7 (999) 111-22-33', code: '1234' } });
  assert.equal(again.user.id, cust.user.id);
  assert.equal(again.user.role, 'customer');
  await fail(401, 'GET', '/me', { token: C });
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(cust.user.id).n, 1);
  C = again.token;
  await ok('POST', `/orders/${mine.id}/cancel`, { token: C });
});
await t('новая регистрация без выбора роли — заказчик', async () => {
  app.db.prepare('DELETE FROM codes').run();
  await ok('POST', '/auth/send', { body: { phone: '79997776655' } });
  const r = await ok('POST', '/auth/verify', { body: { phone: '79997776655', code: '1234', name: 'Новый' } });
  assert.equal(r.user.role, 'customer');
});
await t('/config отдаёт границы и центр города для карты', async () => {
  const c = await ok('GET', '/config');
  assert.ok(c.city_center.lat > 59 && c.city_center.lng > 30);
  assert.ok(c.bounds.south < c.bounds.north && c.bounds.west < c.bounds.east);
});


await t('объём пакетов и часовой интервал сохраняются', async () => {
  const start = Math.floor(Date.now() / 1000) + 7200;
  const o = await ok('POST', '/orders', { token: C, body: orderBody({ volume: 'bag:3', price: 90, scheduled_at: start, scheduled_until: start + 3600, photos: [] }) });
  assert.equal(o.volume, 'bag:3');
  assert.match(o.volume_label, /3 пакет/);
  assert.equal(o.scheduled_until, start + 3600);
  await ok('POST', `/orders/${o.id}/cancel`, { token: C });
  await fail(400, 'POST', '/orders', { token: C, body: orderBody({ volume: 'bigbag:31' }) });
  await fail(400, 'POST', '/orders', { token: C, body: orderBody({ price: 90001 }) });
});
await t('профиль хранит несколько районов работы', async () => {
  const p = await ok('POST', '/me', { token: W, body: { legal_type: 'individual', home_districts: ['nevsky', 'primorsky'] } });
  assert.deepEqual(p.profile.home_districts, ['nevsky', 'primorsky']);
});
await t('минимальная цена, торг, чат и скрытие из истории', async () => {
  await fail(400, 'POST', '/orders', { token: C, body: orderBody({ price: 89 }) });
  const o = await ok('POST', '/orders', { token: C, body: orderBody({ price: 90, photos: [] }) });
  assert.equal(o.price, 9000);
  await ok('POST', `/orders/${o.id}/offer`, { token: W2, body: { price: 120 } });
  const offers = await ok('GET', `/orders/${o.id}/offers`, { token: C });
  assert.equal(offers.length, 1);
  assert.equal(offers[0].price, 12000);
  await ok('POST', `/orders/${o.id}/offer/${offers[0].id}/accept`, { token: C });
  assert.equal(app.db.prepare('SELECT amount FROM payments WHERE order_id=?').get(o.id).amount, 12000);
  const assigned = await ok('GET', `/orders/${o.id}`, { token: C });
  assert.equal(assigned.price, 12000);
  await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'accepted');
  await ok('POST', `/orders/${o.id}/messages`, { token: C, body: { text: 'Здравствуйте!' } });
  const messages = await ok('GET', `/orders/${o.id}/messages`, { token: W2 });
  assert.equal(messages[0].text, 'Здравствуйте!');
  const incremental = await ok('GET', `/orders/${o.id}/messages?after=${messages[0].created_at - 1}`, { token: W2 });
  assert.equal(incremental.length, 1, 'инкрементальная загрузка возвращает только новые сообщения');
  await ok('POST', `/orders/${o.id}/cancel`, { token: C });
  await ok('DELETE', `/orders/${o.id}`, { token: C });
  await ok('DELETE', `/orders/${o.id}`, { token: W2 });
  assert.ok(!(await ok('GET', '/orders/mine', { token: C })).some((x) => x.id === o.id));
});


await t('повторная синхронизация офлайн-заявки не создаёт дубликат', async () => {
  const body = orderBody({ price: 90, photos: [], client_ref: 'offline-retry-example' });
  const first = await ok('POST', '/orders', { token: C, body });
  const retry = await ok('POST', '/orders', { token: C, body });
  assert.equal(retry.id, first.id);
});

await t('выход отзывает серверную сессию', async () => {
  await ok('DELETE', '/auth/session', { token: C });
  await fail(401, 'GET', '/me', { token: C });
});

await app.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\nВсе проверки пройдены: ${passed}`);
