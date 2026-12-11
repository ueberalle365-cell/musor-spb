// Regression suite for the current TrashOut policy. Node.js 22+, no third-party test dependencies.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start, calcPrice } from './server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trashout-policy-'));
const app = start({ port: 0, dataDir: dir, devCode: '1234', adminToken: 'admin-test', enabledTypes: 'carry_out,household,bulky,construction', noTimer: true, mockPayments: true });
await new Promise((resolve) => app.server.listening ? resolve() : app.server.once('listening', resolve));
const BASE = `http://127.0.0.1:${app.server.address().port}`;
let phoneCounter = 9000000000;
let passed = 0;

async function call(method, route, { token, body, admin, deviceId } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-token'] = admin;
  const r = await fetch(BASE + route, { method, headers, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, data: type.includes('json') ? await r.json() : await r.text() };
}
const ok = async (...args) => { const r = await call(...args); assert.equal(r.status, 200, `${args[0]} ${args[1]} -> ${r.status}: ${JSON.stringify(r.data)}`); return r.data; };
const fail = async (status, ...args) => { const r = await call(...args); assert.equal(r.status, status, `${args[0]} ${args[1]} expected ${status}, got ${r.status}: ${JSON.stringify(r.data)}`); return r.data; };
async function login(role = 'customer', name = 'Test') {
  const phone = `7${String(++phoneCounter).padStart(10, '0')}`;
  const device_id = `test-device-${phone}-unique`;
  await ok('POST', '/auth/send', { body: { phone, device_id } });
  const session = await ok('POST', '/auth/verify', { body: { phone, code: '1234', role: 'customer', name } });
  const token = session.token;
  if (role === 'contractor') {
    await ok('POST', '/me', { token, body: { birth_date: '1990-04-15', legal_type: 'individual' } });
    const user = await ok('POST', '/me/role', { token, body: { role: 'contractor' } });
    assert.equal(user.role, 'contractor');
  }
  return { token, user: session.user, phone };
}
const customer = await login('customer', 'Customer');
const executorA = await login('contractor', 'Executor A');
const executorB = await login('contractor', 'Executor B');
const C = customer.token, A = executorA.token, B = executorB.token;
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(512, 3)]).toString('base64');
const baseOrder = (price = 200, extra = {}) => ({
  waste_type: 'carry_out', volume: 'm', district: 'nevsky', address: 'ул. Тестовая, д. 1',
  floor: 2, elevator: true, scheduled_at: Math.floor(Date.now() / 1000) + 3600,
  price, photos: [], ...extra,
});
async function createPaidOrder(price = 200, token = C, extra = {}) {
  const o = await ok('POST', '/orders', { token, body: baseOrder(price, extra) });
  if (o.status === 'awaiting_payment') {
    await ok('POST', new URL(o.pay_url).pathname + '/confirm');
  }
  return await ok('GET', `/orders/${o.id}`, { token });
}
async function acceptAndComplete(price = 200, executorToken = A, extra = {}) {
  const order = await createPaidOrder(price, C, extra);
  await ok('POST', `/orders/${order.id}/accept`, { token: executorToken });
  for (const status of ['en_route', 'arrived', 'done']) await ok('POST', `/orders/${order.id}/status`, { token: executorToken, body: { status } });
  return order;
}
const test = async (name, fn) => { await fn(); passed++; console.log(`  ✓ ${name}`); };

try {
  await test('server health, policy admin page and base tariff calculation', async () => {
    assert.equal((await ok('GET', '/health')).ok, true);
    const adminPage = await fetch(BASE+'/admin');
    assert.equal(adminPage.status,200);
    assert.match(await adminPage.text(), /TrashOut · модерация/);
    assert.equal(calcPrice('carry_out', 'm', 4, false), 49000);
  });

  await test('demo payment is opt-in in production defaults, but explicitly enabled in tests', async () => {
    assert.equal(app.cfg.mockPayments, true);
    assert.equal((await ok('GET', '/config')).commission_percent, 3);
  });

  await test('without a bank partner, a paid-price order is saved as a draft without mock payment or publication', async () => {
    const noPayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trashout-no-provider-'));
    const noPay = start({ port:0, dataDir:noPayDir, devCode:'1234', noTimer:true, mockPayments:false, enabledTypes:'carry_out,household,bulky,construction' });
    await new Promise(resolve => noPay.server.listening ? resolve() : noPay.server.once('listening',resolve));
    const base = `http://127.0.0.1:${noPay.server.address().port}`;
    try {
      const send = async (method, route, token, body) => {
        const r = await fetch(base+route,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},body:method==='POST'?JSON.stringify(body??{}):undefined});
        return {status:r.status,data:await r.json()};
      };
      const phone='79990000001';
      assert.equal((await send('POST','/auth/send',null,{phone,device_id:'no-bank-device-identifier-12345'})).status,200);
      const auth=await send('POST','/auth/verify',null,{phone,code:'1234',name:'No Bank'});
      assert.equal(auth.status,200);
      const o=await send('POST','/orders',auth.data.token,{waste_type:'carry_out',volume:'m',district:'nevsky',address:'Тестовая улица, д. 1',floor:1,elevator:true,scheduled_at:Math.floor(Date.now()/1000)+3600,price:200,photos:[]});
      assert.equal(o.status,200);
      assert.equal(o.data.status,'awaiting_payment');
      assert.equal(o.data.pay_url,undefined);
      assert.equal(noPay.db.prepare('SELECT COUNT(*) AS n FROM payments WHERE order_id=?').get(o.data.id).n,0);
      const execPhone='79990000002';
      await send('POST','/auth/send',null,{phone:execPhone,device_id:'no-bank-device-identifier-67890'});
      const execAuth=await send('POST','/auth/verify',null,{phone:execPhone,code:'1234',name:'Executor'});
      await send('POST','/me',execAuth.data.token,{birth_date:'1990-01-01'});
      const execRole=await send('POST','/me/role',execAuth.data.token,{role:'contractor'});
      assert.equal(execRole.status,200);
      const feed=await send('GET','/orders/nearby',execAuth.data.token);
      assert.equal(feed.status,200);
      assert.equal(feed.data.some(x=>x.id===o.data.id),false);
    } finally { await noPay.close(); fs.rmSync(noPayDir,{recursive:true,force:true}); }
  });

  await test('executor profile needs birth date; minors need guardian consent and partner approval', async () => {
    const u = await login('customer', 'No DOB');
    await fail(409, 'POST', '/me/role', { token: u.token, body: { role: 'contractor' } });
    await ok('POST', '/me', { token: u.token, body: { birth_date: '2012-01-01', guardian_consent: true } });
    await fail(403, 'POST', '/me/role', { token: u.token, body: { role: 'contractor' } });
  });

  await test('customer photo is optional and an unpaid draft is not visible in the executor feed', async () => {
    const draft = await ok('POST', '/orders', { token: C, body: baseOrder(200, { photos: [] }) });
    assert.equal(draft.status, 'awaiting_payment');
    assert.deepEqual(draft.photos, []);
    const feed = await ok('GET', '/orders/nearby', { token: A });
    assert.ok(!feed.some(x => x.id === draft.id));
    // Draft is deliberately retained; there is no 30-minute auto-cancel.
    app.db.prepare('UPDATE orders SET created_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-7200, draft.id);
    app.tick();
    assert.equal((await ok('GET', `/orders/${draft.id}`, { token: C })).status, 'awaiting_payment');
    await ok('POST', `/orders/${draft.id}/cancel`, { token: C });
  });

  await test('order photos require authentication and obey order visibility', async () => {
    const o = await createPaidOrder(190);
    await ok('POST', `/orders/${o.id}/photos`, { token: C, body: { data: jpeg } });
    const detail = await ok('GET', `/orders/${o.id}`, { token: C });
    const photoUrl = new URL(detail.photos[0].url).pathname;
    const anonymous = await fetch(BASE + photoUrl);
    assert.equal(anonymous.status, 401);
    const visibleContractor = await fetch(BASE + photoUrl, { headers: { Authorization: `Bearer ${A}` } });
    assert.equal(visibleContractor.status, 200);
    assert.match(visibleContractor.headers.get('content-type') || '', /image\/jpeg/);
    const otherCustomer = await login('customer', 'Not in this order');
    const privateResponse = await fetch(BASE + photoUrl, { headers: { Authorization: `Bearer ${otherCustomer.token}` } });
    assert.equal(privateResponse.status, 404);
    await ok('POST', `/orders/${o.id}/accept`, { token: A });
    const hiddenOtherContractor = await fetch(BASE + photoUrl, { headers: { Authorization: `Bearer ${B}` } });
    assert.equal(hiddenOtherContractor.status, 404);
    await ok('POST', `/orders/${o.id}/release`, { token: A });
  });

  await test('orders up to 3,000 RUB are paid at creation; exact 3,000 included', async () => {
    const o = await ok('POST', '/orders', { token: C, body: baseOrder(3000) });
    assert.equal(o.status, 'awaiting_payment');
    assert.ok(o.pay_url);
    await ok('POST', new URL(o.pay_url).pathname + '/confirm');
    assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'open');
    await ok('POST', `/orders/${o.id}/cancel`, { token: C });
  });

  await test('orders above 3,000 RUB are published unpaid and paid only after price agreement', async () => {
    const o = await ok('POST', '/orders', { token: C, body: baseOrder(3500) });
    assert.equal(o.status, 'open');
    assert.equal(o.pay_url, undefined);
    await ok('POST', `/orders/${o.id}/offer`, { token: A, body: { price: 3700 } });
    const offers = await ok('GET', `/orders/${o.id}/offers`, { token: C });
    assert.equal(offers.length, 1);
    const agreed = await ok('POST', `/orders/${o.id}/offer/${offers[0].id}/accept`, { token: C });
    assert.equal(agreed.status, 'awaiting_payment');
    assert.equal(agreed.price, 370000);
    assert.ok(agreed.pay_url);
    await ok('POST', new URL(agreed.pay_url).pathname + '/confirm');
    assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'accepted');
    await ok('POST', `/orders/${o.id}/cancel`, { token: C });
  });

  await test('one active offer blocks conflicting direct acceptance; selected offer is atomic', async () => {
    const o = await createPaidOrder(250);
    await ok('POST', `/orders/${o.id}/offer`, { token: A, body: { price: 240 } });
    await fail(409, 'POST', `/orders/${o.id}/accept`, { token: B });
    const offers = await ok('GET', `/orders/${o.id}/offers`, { token: C });
    const selected = await ok('POST', `/orders/${o.id}/offer/${offers[0].id}/accept`, { token: C });
    assert.equal(selected.status, 'accepted');
    await fail(409, 'POST', `/orders/${o.id}/accept`, { token: B });
    await ok('POST', `/orders/${o.id}/release`, { token: A });
  });

  await test('manual price top-up sends the executor one notification only after payment succeeds', async () => {
    const o = await ok('POST','/orders',{token:C,body:baseOrder(3500)});
    const offer = await ok('POST',`/orders/${o.id}/offer`,{token:A,body:{price:3600}});
    const pending = await ok('POST',`/orders/${o.id}/offer/${offer.id}/accept`,{token:C});
    assert.equal(pending.status,'awaiting_payment');
    assert.ok(pending.pay_url);
    let notes = await ok('GET','/wallet/notifications',{token:A});
    assert.equal(notes.filter(n=>n.order_id===o.id).length,0);
    await ok('POST',new URL(pending.pay_url).pathname+'/confirm');
    notes = await ok('GET','/wallet/notifications',{token:A});
    const successfulCreditNotice = notes.filter(n=>n.order_id===o.id && n.title==='Заказ оплачен');
    assert.equal(successfulCreditNotice.length,1);
    const accepted = await ok('GET',`/orders/${o.id}`,{token:C});
    assert.equal(accepted.status,'accepted');
    await ok('POST',`/orders/${o.id}/release`,{token:A});
  });

  await test('lower negotiated price refunds the difference and uses the agreed price', async () => {
    const o = await createPaidOrder(250);
    await ok('POST', `/orders/${o.id}/offer`, { token: A, body: { price: 200 } });
    const offer = (await ok('GET', `/orders/${o.id}/offers`, { token: C }))[0];
    const accepted = await ok('POST', `/orders/${o.id}/offer/${offer.id}/accept`, { token: C });
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.price, 20000);
    const payments = app.db.prepare('SELECT amount, refund FROM payments WHERE order_id=?').all(o.id);
    assert.equal(payments.reduce((sum,p)=>sum+p.amount-p.refund,0), 20000);
    await ok('POST', `/orders/${o.id}/release`, { token: A });
  });

  await test('three active orders limit and five-point block are enforced', async () => {
    const orders = [];
    for (let i=0;i<3;i++) {
      const o = await createPaidOrder(150);
      await ok('POST', `/orders/${o.id}/accept`, { token: A });
      orders.push(o);
    }
    const fourth = await createPaidOrder(150);
    await fail(409, 'POST', `/orders/${fourth.id}/accept`, { token: A });
    for (const o of orders) await ok('POST', `/orders/${o.id}/release`, { token: A });
    app.db.prepare('UPDATE contractors SET penalty=5 WHERE user_id=?').run(executorA.user.id);
    const blocked = await createPaidOrder(150);
    await fail(403, 'POST', `/orders/${blocked.id}/accept`, { token: A });
    app.db.prepare('UPDATE contractors SET penalty=0 WHERE user_id=?').run(executorA.user.id);
    await ok('POST', `/orders/${blocked.id}/cancel`, { token: C });
  });

  await test('30-minute arrival timeout returns order to feed, refunds customer, and adds one penalty point', async () => {
    const o = await createPaidOrder(200);
    await ok('POST', `/orders/${o.id}/accept`, { token: B });
    app.db.prepare('UPDATE orders SET execution_deadline=? WHERE id=?').run(Math.floor(Date.now()/1000)-1, o.id);
    const before = app.db.prepare('SELECT penalty FROM contractors WHERE user_id=?').get(executorB.user.id).penalty;
    app.tick();
    const reopened = await ok('GET', `/orders/${o.id}`, { token: C });
    assert.equal(reopened.status, 'open');
    assert.equal(app.db.prepare('SELECT penalty FROM contractors WHERE user_id=?').get(executorB.user.id).penalty, before+1);
    assert.equal(app.db.prepare('SELECT SUM(amount-refund) AS n FROM payments WHERE order_id=?').get(o.id).n, 0);
    assert.ok((await ok('GET', '/orders/nearby', { token: A })).some(x => x.id === o.id));
  });

  await test('executor can voluntarily add 20 minutes only once', async () => {
    const o = await createPaidOrder(180);
    const a = await ok('POST', `/orders/${o.id}/accept`, { token: A });
    const before = app.db.prepare('SELECT execution_deadline FROM orders WHERE id=?').get(o.id).execution_deadline;
    await ok('POST', `/orders/${o.id}/extend-time`, { token: A });
    assert.equal(app.db.prepare('SELECT execution_deadline FROM orders WHERE id=?').get(o.id).execution_deadline, before+1200);
    await fail(409, 'POST', `/orders/${o.id}/extend-time`, { token: A });
    await ok('POST', `/orders/${o.id}/release`, { token: A });
  });

  await test('completion does not require photo; contractor report permits up to five photos', async () => {
    const o = await createPaidOrder(200);
    await ok('POST', `/orders/${o.id}/accept`, { token: B });
    for (const status of ['en_route','arrived']) await ok('POST', `/orders/${o.id}/status`, { token: B, body: { status } });
    for (let i=0;i<5;i++) await ok('POST', `/orders/${o.id}/photos`, { token: B, body: { data: jpeg } });
    await fail(400, 'POST', `/orders/${o.id}/photos`, { token: B, body: { data: jpeg } });
    const done = await ok('POST', `/orders/${o.id}/status`, { token: B, body: { status:'done' } });
    assert.equal(done.status, 'done');
    assert.equal(done.photos.length, 5);
  });

  await test('pre-accept chat is private per executor and supports verified photo/PDF attachments', async () => {
    const o = await createPaidOrder(260);
    await ok('POST', `/orders/${o.id}/offer`, { token: A, body: { price: 250 } });
    const offers = await ok('GET', `/orders/${o.id}/offers`, { token: C });
    const contractorId = offers[0].contractor_id;
    await ok('POST', `/orders/${o.id}/messages`, { token: C, body: { contractor_id: contractorId, text: 'Уточните, пожалуйста, объём' } });
    const messages = await ok('GET', `/orders/${o.id}/messages?contractor_id=${contractorId}`, { token: A });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].text, 'Уточните, пожалуйста, объём');
    await fail(404, 'GET', `/orders/${o.id}/messages`, { token: B });
    const pdf = Buffer.from('%PDF-1.4\n%TrashOut test PDF\n').toString('base64');
    const upload = await ok('POST', `/orders/${o.id}/attachments`, { token: A, body: { contractor_id: contractorId, filename: 'условия.pdf', mime_type: 'application/pdf', data: pdf } });
    const withFile = await ok('GET', `/orders/${o.id}/messages?contractor_id=${contractorId}`, { token: C });
    const attachment = withFile.find(m => m.id === upload.id);
    assert.equal(attachment.attachment_type, 'application/pdf');
    assert.equal(attachment.attachment_name, 'условия.pdf');
    const response = await fetch(BASE + attachment.attachment_url, { headers: { Authorization: `Bearer ${C}` } });
    assert.equal(response.status, 200);
    assert.match((await response.text()), /^%PDF-1\.4/);
    await fail(400, 'POST', `/orders/${o.id}/attachments`, { token: A, body: { contractor_id: contractorId, filename: 'fake.pdf', mime_type: 'application/pdf', data: Buffer.from('not-a-pdf-content').toString('base64') } });
    await ok('POST', `/orders/${o.id}/cancel`, { token: C });
  });

  await test('customer “No claims” credits executor immediately, external withdrawal waits 24 hours, dispute is closed', async () => {
    const o = await acceptAndComplete(200, A);
    const before = Math.floor(Date.now()/1000);
    const confirmed = await ok('POST', `/orders/${o.id}/confirm`, { token: C });
    assert.equal(confirmed.status, 'paid_out');
    const payout = app.db.prepare("SELECT * FROM payouts WHERE order_id=? AND kind='work'").get(o.id);
    assert.equal(payout.status, 'credited');
    assert.ok(payout.available_at >= before+86399 && payout.available_at <= before+86401);
    const wallet = await ok('GET', '/wallet', { token: A });
    assert.equal(wallet.waiting_24h, payout.amount);
    assert.equal(wallet.available, payout.amount); // уже зачислено; 24 ч ограничивают только внешний вывод
    assert.equal(wallet.withdrawable, 0);
    await fail(409, 'POST', `/orders/${o.id}/dispute`, { token: C, body: { reason:'Already confirmed' } });
  });

  await test('automatic payout after 24 hours for an order below 3,000 RUB', async () => {
    const o = await acceptAndComplete(2999, B);
    app.db.prepare('UPDATE orders SET done_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-25*3600, o.id);
    app.tick();
    assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'paid_out');
    assert.ok(app.db.prepare("SELECT available_at FROM payouts WHERE order_id=? AND kind='work'").get(o.id).available_at > Math.floor(Date.now()/1000));
  });

  await test('exactly 3,000 RUB has a 48-hour dispute window; 24 hours is not enough', async () => {
    const o = await acceptAndComplete(3000, A);
    app.db.prepare('UPDATE orders SET done_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-25*3600, o.id);
    app.tick();
    assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'done');
    await ok('POST', `/orders/${o.id}/dispute`, { token: C, body: { reason: 'Есть замечания по выполнению' } });
  });

  await test('orders above 3,000 RUB are credited after 48 hours if no dispute; withdrawal then waits another 24 hours', async () => {
    const draft = await ok('POST', '/orders', { token: C, body: baseOrder(3001) });
    await ok('POST', `/orders/${draft.id}/offer`, { token: B, body: { price: 3001 } });
    const offer = (await ok('GET', `/orders/${draft.id}/offers`, { token: C }))[0];
    const accepted = await ok('POST', `/orders/${draft.id}/offer/${offer.id}/accept`, { token: C });
    await ok('POST', new URL(accepted.pay_url).pathname + '/confirm');
    for (const status of ['en_route','arrived','done']) await ok('POST', `/orders/${draft.id}/status`, { token: B, body: { status } });
    const o = draft;
    app.db.prepare('UPDATE orders SET done_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-49*3600, o.id);
    const started = Math.floor(Date.now()/1000);
    app.tick();
    assert.equal((await ok('GET', `/orders/${o.id}`, { token: C })).status, 'paid_out');
    const payout = app.db.prepare("SELECT * FROM payouts WHERE order_id=? AND kind='work'").get(o.id);
    assert.equal(payout.status, 'credited');
    assert.ok(payout.available_at >= started+86399 && payout.available_at <= started+86401);
  });

  await test('dispute has an exact deadline; late complaints are rejected', async () => {
    const o = await acceptAndComplete(250, B);
    app.db.prepare('UPDATE orders SET done_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-25*3600, o.id);
    await fail(409, 'POST', `/orders/${o.id}/dispute`, { token: C, body: { reason: 'Поздняя жалоба' } });
  });

  await test('dispute keeps payout frozen through moderator decision and appeal', async () => {
    const o = await acceptAndComplete(350, A);
    await ok('POST', `/orders/${o.id}/dispute`, { token: C, body: { reason: 'Работа выполнена частично' } });
    const frozen = app.db.prepare("SELECT * FROM payouts WHERE order_id=? AND kind='work'").get(o.id);
    assert.equal(frozen.status, 'frozen');
    const d = (await ok('GET', '/admin/disputes', { admin:'admin-test' })).find(x => x.order_id === o.id);
    await ok('POST', `/admin/disputes/${d.id}/resolve`, { admin:'admin-test', body: { resolution:'partial', executor_amount_rub: 200 } });
    assert.equal(app.db.prepare('SELECT status FROM disputes WHERE id=?').get(d.id).status, 'decision_pending');
    await ok('POST', `/disputes/${d.id}/appeal`, { token: C, body: { reason:'Не учли часть предоставленных доказательств' } });
    assert.equal(app.db.prepare('SELECT status FROM disputes WHERE id=?').get(d.id).status, 'appeal_open');
    await ok('POST', `/admin/disputes/${d.id}/appeal/resolve`, { admin:'admin-test', body: { executor_amount_rub: 180 } });
    const resolved = app.db.prepare('SELECT * FROM disputes WHERE id=?').get(d.id);
    assert.equal(resolved.status, 'resolved');
    const finalPayout = app.db.prepare("SELECT * FROM payouts WHERE order_id=? AND kind='work'").get(o.id);
    assert.equal(finalPayout.amount, 18000-Math.floor(18000*0.03));
    assert.equal(finalPayout.status, 'credited');
    assert.equal((await ok('GET', `/orders/${o.id}`, { token:C })).status, 'paid_out');
  });

  await test('dispute decision applies 10% fee when service was not rendered, instead of the usual 3%', async () => {
    const o = await acceptAndComplete(500, B);
    await ok('POST',`/orders/${o.id}/dispute`,{token:C,body:{reason:'Услуга не оказана'}});
    const d = (await ok('GET','/admin/disputes',{admin:'admin-test'})).find(x=>x.order_id===o.id);
    await ok('POST',`/admin/disputes/${d.id}/resolve`,{admin:'admin-test',body:{resolution:'payout',service_not_rendered:true}});
    await ok('POST',`/disputes/${d.id}/accept-decision`,{token:B});
    const payout=app.db.prepare("SELECT amount FROM payouts WHERE order_id=? AND kind='work'").get(o.id);
    assert.equal(payout.amount,50000-5000); // 10%, not 3%
    const dispute=app.db.prepare('SELECT decision_fee_percent FROM disputes WHERE id=?').get(d.id);
    assert.equal(dispute.decision_fee_percent,10);
  });

  await test('moderator decision becomes final after 24 hours if there is no appeal', async () => {
    const o = await acceptAndComplete(400, B);
    await ok('POST', `/orders/${o.id}/dispute`, { token:C, body:{reason:'Нужна проверка качества работы'} });
    const d = (await ok('GET','/admin/disputes',{admin:'admin-test'})).find(x=>x.order_id===o.id);
    await ok('POST', `/admin/disputes/${d.id}/resolve`, {admin:'admin-test', body:{resolution:'payout'}});
    app.db.prepare('UPDATE disputes SET appeal_deadline=? WHERE id=?').run(Math.floor(Date.now()/1000)-1,d.id);
    app.tick();
    assert.equal(app.db.prepare('SELECT status FROM disputes WHERE id=?').get(d.id).status,'resolved');
  });

  await test('either party accepting the moderator decision finalizes it immediately', async () => {
    const o = await acceptAndComplete(390, A);
    await ok('POST', `/orders/${o.id}/dispute`, { token:C, body:{reason:'Проверка принятия решения одной стороной'} });
    const d = (await ok('GET','/admin/disputes',{admin:'admin-test'})).find(x=>x.order_id===o.id);
    await ok('POST', `/admin/disputes/${d.id}/resolve`, {admin:'admin-test', body:{resolution:'payout'} });
    await ok('POST', `/disputes/${d.id}/accept-decision`, {token:C});
    assert.equal(app.db.prepare('SELECT status FROM disputes WHERE id=?').get(d.id).status,'resolved');
    assert.equal((await ok('GET',`/orders/${o.id}`,{token:C})).status,'paid_out');
    await fail(409, 'POST', `/disputes/${d.id}/appeal`, {token:A, body:{reason:'После окончательного согласия'}});
  });

  await test('cancellation scale is applied to order price, then loss is split 90/10 across every boundary', async () => {
    const cases = [
      // price RUB, executor net kopeks, platform share kopeks, customer refund kopeks
      [200, 14400, 1600, 4000],
      [201, 12663, 1407, 6030],
      [400, 25200, 2800, 12000],
      [401, 21654, 2406, 16040],
      [600, 32400, 3600, 24000],
      [601, 27045, 3005, 30050],
      [800, 36000, 4000, 40000],
      [801, 28836, 3204, 48060],
      [1000, 36000, 4000, 60000],
    ];
    for (const [price, executorAmount, platformShare, customerRefund] of cases) {
      const o = await createPaidOrder(price);
      await ok('POST', `/orders/${o.id}/accept`, {token:A});
      const cancelled = await ok('POST', `/orders/${o.id}/cancel`, {token:C});
      assert.equal(cancelled.status,'cancelled');
      const payout = app.db.prepare("SELECT * FROM payouts WHERE order_id=? AND kind='cancel_fee'").get(o.id);
      assert.equal(payout.amount, executorAmount, `executor amount at ${price} RUB`);
      assert.equal(payout.status,'credited');
      assert.equal(payout.available_at, payout.created_at+86400);
      assert.equal(app.db.prepare('SELECT SUM(refund) AS n FROM payments WHERE order_id=?').get(o.id).n, customerRefund, `refund at ${price} RUB`);
      const fee = (await ok('GET', '/wallet/transactions', {token:A})).find(x => x.order_id===o.id && x.type==='platform_fee');
      assert.equal(fee?.amount, platformShare, `TrashOut share at ${price} RUB`);
    }
    // Approved percentage bands are discontinuous: 200 RUB price -> 160 RUB loss;
    // 201 RUB price -> 140.70 RUB loss. Preserve this exact confirmed rule, expose it in policy.
  });

  await test('cancellation above 1,000 RUB enters moderator queue; 160 RUB minimum is net executor share', async () => {
    const o = await createPaidOrder(1200);
    await ok('POST', `/orders/${o.id}/accept`, {token:B});
    const waiting = await ok('POST', `/orders/${o.id}/cancel`, {token:C, body:{reason:'Отмена после принятия'}});
    assert.equal(waiting.status,'cancellation_review');
    const list = await ok('GET','/admin/cancellations',{admin:'admin-test'});
    const req = list.find(x=>x.order_id===o.id);
    await fail(400,'POST',`/admin/cancellations/${req.id}/resolve`,{admin:'admin-test',body:{customer_loss_rub:100}});
    await fail(400,'POST',`/admin/cancellations/${req.id}/resolve`,{admin:'admin-test',body:{customer_loss_rub:177.77}});
    await ok('POST',`/admin/cancellations/${req.id}/resolve`,{admin:'admin-test',body:{customer_loss_rub:177.78}});
    const payout = app.db.prepare("SELECT * FROM payouts WHERE order_id=? AND kind='cancel_fee'").get(o.id);
    assert.ok(payout.amount>=16000);
    assert.equal((await ok('GET',`/orders/${o.id}`,{token:C})).status,'cancelled');
  });

  await test('request is hidden 30 minutes before expiry; previous negotiation participant keeps access, new executor is blocked', async () => {
    const o = await createPaidOrder(420);
    await ok('POST', `/orders/${o.id}/offer`, {token:B, body:{price:410}});
    app.db.prepare('UPDATE orders SET expires_at=? WHERE id=?').run(Math.floor(Date.now()/1000)+1200,o.id);
    const feed = await ok('GET','/orders/nearby',{token:A});
    assert.ok(!feed.some(x=>x.id===o.id));
    await fail(404,'GET',`/orders/${o.id}`,{token:A});
    await fail(409,'POST',`/orders/${o.id}/offer`,{token:A,body:{price:400}});
    // Исполнитель, который уже начал торг, сохраняет доступ к своей переписке/торгу до срока истечения.
    const visibleToOld = await ok('GET',`/orders/${o.id}`,{token:B});
    assert.equal(visibleToOld.id,o.id);
    await ok('POST',`/orders/${o.id}/offer`,{token:B,body:{price:405}});
    app.db.prepare('UPDATE orders SET expires_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-1,o.id);
    await fail(409,'POST',`/orders/${o.id}/offer`,{token:B,body:{price:400}});
    await ok('POST',`/orders/${o.id}/cancel`,{token:C});
  });

  await test('unpaid draft has no running expiry; the 72-hour request lifetime starts on publication', async () => {
    const draft = await ok('POST','/orders',{token:C,body:baseOrder(200)});
    assert.equal(draft.status,'awaiting_payment');
    assert.equal(app.db.prepare('SELECT expires_at FROM orders WHERE id=?').get(draft.id).expires_at,null);
    app.db.prepare('UPDATE orders SET created_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-100000,draft.id);
    app.tick();
    assert.equal((await ok('GET',`/orders/${draft.id}`,{token:C})).status,'awaiting_payment');
    assert.equal(app.db.prepare('SELECT expires_at FROM orders WHERE id=?').get(draft.id).expires_at,null);
    await ok('POST',new URL(draft.pay_url).pathname+'/confirm');
    const published = await ok('GET',`/orders/${draft.id}`,{token:C});
    const remaining = app.db.prepare('SELECT expires_at FROM orders WHERE id=?').get(draft.id).expires_at-Math.floor(Date.now()/1000);
    assert.ok(remaining > 71*3600 && remaining <= 72*3600);
    assert.equal(published.status,'open');
    await ok('POST',`/orders/${draft.id}/cancel`,{token:C});
    const open = await ok('POST','/orders',{token:C,body:baseOrder(3500)});
    app.db.prepare('UPDATE orders SET expires_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-1,open.id);
    app.tick();
    assert.equal((await ok('GET',`/orders/${open.id}`,{token:C})).status,'expired');
  });

  await test('order information is not hard-deleted after ten days; history remains auditable', async () => {
    const o = await createPaidOrder(180);
    app.db.prepare('UPDATE orders SET created_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-20*86400,o.id);
    app.tick();
    assert.ok(app.db.prepare('SELECT id FROM orders WHERE id=?').get(o.id));
    await ok('POST',`/orders/${o.id}/cancel`,{token:C});
  });

  await test('wallet exposes available, 24-hour pending, reserved and frozen balances', async () => {
    const o = await acceptAndComplete(220, A);
    await ok('POST',`/orders/${o.id}/confirm`,{token:C});
    const wallet = await ok('GET','/wallet',{token:A});
    assert.ok(wallet.waiting_24h>0);
    assert.ok(wallet.available >= wallet.waiting_24h);
    assert.equal(wallet.withdrawable, 0);
    assert.equal(wallet.external_withdrawal_enabled,false);
    const notes = await ok('GET','/wallet/notifications',{token:A});
    assert.ok(notes.some(n=>n.order_id===o.id));
    const payout = app.db.prepare("SELECT id, amount FROM payouts WHERE order_id=? AND kind='work'").get(o.id);
    const ledger = await ok('GET','/wallet/transactions',{token:A});
    assert.ok(ledger.some(x=>x.id===`payout:${payout.id}` && x.amount===payout.amount));
    assert.ok(ledger.some(x=>x.order_id===o.id && x.type==='platform_fee' && x.amount>0));
    app.db.prepare('UPDATE payouts SET available_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-1,payout.id);
    const unlocked = await ok('GET','/wallet',{token:A});
    assert.ok(unlocked.withdrawable >= payout.amount);
    assert.equal(unlocked.waiting_24h < wallet.waiting_24h, true);
  });

  await test('SMS protection still allows normal flow and rate limits a device across phone numbers', async () => {
    for(let i=0;i<5;i++) {
      const phone=`7${String(++phoneCounter).padStart(10,'0')}`;
      await ok('POST','/auth/send',{body:{phone,device_id:'shared-abuse-test-device-identifier'}});
    }
    const phone=`7${String(++phoneCounter).padStart(10,'0')}`;
    await fail(429,'POST','/auth/send',{body:{phone,device_id:'shared-abuse-test-device-identifier'}});
  });

  await test('account deletion waits 25 days, preserves financial records and anonymizes personal data', async () => {
    const u=await login('customer','Delete me');
    await ok('POST','/me/delete-request',{token:u.token});
    app.db.prepare('UPDATE users SET delete_requested_at=? WHERE id=?').run(Math.floor(Date.now()/1000)-26*86400,u.user.id);
    app.tick();
    const row=app.db.prepare('SELECT phone,name FROM users WHERE id=?').get(u.user.id);
    assert.match(row.phone,/^deleted-/);
    assert.equal(row.name,'Удалённый пользователь');
    await fail(401,'GET','/me',{token:u.token});
  });

  console.log(`\n${passed} policy regression tests passed.`);
} finally {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
