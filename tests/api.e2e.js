/*
 * End-to-end API workflow tests. Runs against a live server with freshly seeded data:
 *
 *   npm run seed
 *   AUTH_RATE_LIMIT_MULTIPLIER=100 npm start          (separate terminal)
 *   npm run test:e2e                                  (API_URL defaults to http://localhost:4000/api)
 *
 * Every scenario from the requirements is exercised through the HTTP API, including the
 * unhappy paths: rejected / cancelled orders, unavailable partners, failed deliveries,
 * payment failures, expired offers and disputed settlements.
 */
const assert = require('node:assert/strict');

const API = process.env.API_URL || 'http://localhost:4000/api';
const rnd = () => Math.floor(Math.random() * 1e6);
const phone = () => `9${String(Math.floor(100000000 + Math.random() * 899999999))}`;
const money = (n) => Math.round(n * 100) / 100;
// Real UPI transaction references are 12 digits.
const utr12 = () => `${Date.now()}${Math.floor(Math.random() * 10)}`.slice(-12);

let passed = 0;
const failures = [];

async function call(method, path, { token, body, lang } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (lang) headers['Accept-Language'] = lang;
  const res = await fetch(`${API}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, body: json, headers: res.headers };
}

async function step(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  ✗ ${name}\n      ${err.message.split('\n').join('\n      ')}`);
  }
}

const expectStatus = (res, status, label = '') => {
  assert.equal(res.status, status, `${label} expected HTTP ${status}, got ${res.status}: ${JSON.stringify(res.body).slice(0, 400)}`);
  return res.body;
};

async function login(identifier, password) {
  const res = await call('POST', '/auth/login', { body: { identifier, password } });
  return expectStatus(res, 200, `login ${identifier}`);
}

(async () => {
  console.log(`API: ${API}\n`);
  const ctx = {};

  // ═══ 1. Authentication & access control ════════════════════════════════════
  console.log('1. Authentication & access control');

  await step('login requires a password', async () => {
    const r = await call('POST', '/auth/login', { body: { identifier: 'ramesh_patel' } });
    expectStatus(r, 400);
    assert.equal(r.body.code, 'AUTH_PASSWORD_REQUIRED');
  });

  await step('wrong password gives a clear error (English & Hindi)', async () => {
    const en = await call('POST', '/auth/login', { body: { identifier: 'gurpreet_singh', password: 'nope' } });
    expectStatus(en, 401);
    assert.equal(en.body.message, 'Incorrect username/mobile number or password.');
    const hi = await call('POST', '/auth/login', { body: { identifier: 'gurpreet_singh', password: 'nope' }, lang: 'hi' });
    expectStatus(hi, 401);
    assert.match(hi.body.message, /पासवर्ड गलत है/);
  });

  await step('unknown user gives the same generic error', async () => {
    const r = await call('POST', '/auth/login', { body: { identifier: 'no_such_user_x', password: 'whatever1' } });
    expectStatus(r, 401);
    assert.equal(r.body.code, 'AUTH_INVALID_CREDENTIALS');
  });

  await step('farmer logs in with mobile number and with username', async () => {
    const byPhone = await login('9999999999', '123456');
    const byUser = await login('Ramesh_Patel', '123456');
    assert.equal(byPhone.userType, 'farmer');
    assert.equal(byUser.data._id, byPhone.data._id);
    assert.equal(byPhone.data.password, undefined, 'password hash must never be returned');
    ctx.farmer = byPhone;
  });

  await step('all roles log in and get their permissions', async () => {
    ctx.superAdmin = await login('admin_username', 'Admin@123');
    ctx.opsAdmin = await login('ops_admin', 'Ops@1234');
    // There is no Moderator role any more: an Admin with only the order-desk permissions does that job.
    const bad = await call('POST', '/admins', { token: ctx.superAdmin.token, body: { username: `mod_${rnd()}`, name: 'Old role', password: 'Desk@1234', role: 'MODERATOR' } });
    expectStatus(bad, 400);
    assert.equal(bad.body.code, 'ADMIN_ROLE_INVALID');
    const deskUser = `desk_${rnd()}`;
    expectStatus(await call('POST', '/admins', { token: ctx.superAdmin.token, body: { username: deskUser, name: 'Order Desk', password: 'Desk@1234', role: 'ADMIN', permissions: ['ORDERS_APPROVE', 'ORDERS_ASSIGN'] } }), 201);
    ctx.orderDesk = await login(deskUser, 'Desk@1234');
    ctx.orderDesk.username = deskUser;
    ctx.partnerA = await login('9888877777', '123456');
    ctx.partnerB = await login('9777766666', '123456');
    assert.equal(ctx.superAdmin.userType, 'admin');
    assert.ok(ctx.superAdmin.permissions.includes('REPORTS_VIEW'));
    assert.deepEqual(ctx.orderDesk.permissions.sort(), ['ORDERS_APPROVE', 'ORDERS_ASSIGN']);
    assert.equal(ctx.orderDesk.data.role, 'ADMIN');
    assert.equal(ctx.partnerA.userType, 'partner');
  });

  await step('farmer / partner sessions are long-lived and renewed by /auth/me; admin sessions are not', async () => {
    const days = (token) => {
      const { iat, exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
      return (exp - iat) / 86400;
    };
    assert.ok(days(ctx.farmer.token) >= 90, 'farmer token lasts 90 days');
    assert.ok(days(ctx.partnerA.token) >= 90, 'partner token lasts 90 days');
    assert.ok(days(ctx.superAdmin.token) <= 7, 'admin token stays short');
    for (const s of [ctx.farmer, ctx.partnerA]) {
      const me = expectStatus(await call('GET', '/auth/me', { token: s.token }), 200);
      assert.ok(me.token, `${s.userType} gets a renewed token`);
      expectStatus(await call('GET', '/auth/me', { token: me.token }), 200);
    }
    const adminMe = expectStatus(await call('GET', '/auth/me', { token: ctx.superAdmin.token }), 200);
    assert.equal(adminMe.token, undefined, 'admin session is not renewed');
  });

  await step('farmer self-registration validates and requires a password', async () => {
    const p = phone();
    const u = `farmer_${rnd()}`;
    let r = await call('POST', '/auth/register', { body: { phoneNumber: p, username: u, name: 'Test Farmer' } });
    expectStatus(r, 400);
    assert.equal(r.body.code, 'PASSWORD_MIN_LENGTH');
    r = await call('POST', '/auth/register', { body: { phoneNumber: '12345', username: u, name: 'Test Farmer', password: 'secret1' } });
    assert.equal(r.body.code, 'PHONE_INVALID');
    r = await call('POST', '/auth/register', { body: { phoneNumber: p, username: 'ramesh_patel', name: 'Test', password: 'secret1' } });
    assert.equal(r.body.code, 'USERNAME_TAKEN');
    r = await call('POST', '/auth/register', { body: { phoneNumber: '9999999999', username: u, name: 'Test', password: 'secret1' } });
    assert.equal(r.body.code, 'PHONE_TAKEN');
    r = await call('POST', '/auth/register', { body: { phoneNumber: p, username: u, name: 'Lock Test Farmer', password: 'secret1', confirmPassword: 'secret1' } });
    const body = expectStatus(r, 201);
    assert.ok(body.token);
    ctx.lockFarmer = { phone: p, username: u, token: body.token };
  });

  await step('account locks after 5 failed attempts', async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await call('POST', '/auth/login', { body: { identifier: ctx.lockFarmer.username, password: 'wrong-pass' } });
    }
    const r = await call('POST', '/auth/login', { body: { identifier: ctx.lockFarmer.username, password: 'secret1' } });
    expectStatus(r, 429);
    assert.equal(r.body.code, 'AUTH_ACCOUNT_LOCKED');
  });

  await step('protected routes reject missing / invalid tokens', async () => {
    expectStatus(await call('GET', '/orders'), 401);
    expectStatus(await call('GET', '/orders', { token: 'garbage' }), 401);
    expectStatus(await call('GET', '/cart'), 401);
  });

  await step('roles cannot reach other roles\' APIs', async () => {
    const f = ctx.farmer.token;
    expectStatus(await call('GET', '/admins', { token: f }), 403);
    expectStatus(await call('GET', '/reports/summary', { token: f }), 403);
    expectStatus(await call('GET', '/farmers', { token: f }), 403);
    expectStatus(await call('POST', '/offers', { token: f, body: {} }), 403);
    expectStatus(await call('POST', '/orders', { token: ctx.partnerA.token, body: {} }), 403);
    expectStatus(await call('GET', '/cart', { token: ctx.partnerA.token }), 403);
    expectStatus(await call('GET', '/admins', { token: ctx.opsAdmin.token }), 403);
    expectStatus(await call('POST', '/admins', { token: ctx.opsAdmin.token, body: {} }), 403);
    expectStatus(await call('PUT', '/settings', { token: ctx.opsAdmin.token, body: {} }), 403);
    expectStatus(await call('POST', '/offers', { token: ctx.orderDesk.token, body: {} }), 403);
    expectStatus(await call('GET', '/reports/summary', { token: ctx.opsAdmin.token }), 403);
  });

  await step('forgot password → admin verifies by phone and resets', async () => {
    const r = await call('POST', '/auth/forgot-password', { body: { identifier: ctx.lockFarmer.phone } });
    const generic = expectStatus(r, 200).message;
    const unknown = expectStatus(await call('POST', '/auth/forgot-password', { body: { identifier: 'nobody_here' } }), 200).message;
    assert.equal(generic, unknown, 'must not reveal whether an account exists');
    const list = expectStatus(await call('GET', '/password-resets', { token: ctx.opsAdmin.token }), 200);
    const req = list.data.find((x) => x.phoneNumber === ctx.lockFarmer.phone);
    assert.ok(req, 'reset request visible to admin');
    expectStatus(await call('PATCH', `/password-resets/${req._id}/resolve`, { token: ctx.opsAdmin.token, body: { newPassword: 'newpass1', confirmPassword: 'newpass1' } }), 200);
    // Old session revoked, lock cleared, new password works.
    expectStatus(await call('GET', '/auth/me', { token: ctx.lockFarmer.token }), 401);
    const relog = await login(ctx.lockFarmer.phone, 'newpass1');
    ctx.lockFarmer.token = relog.token;
  });

  await step('password change requires current password and revokes other sessions', async () => {
    const t = ctx.lockFarmer.token;
    let r = await call('PUT', '/auth/update-password', { token: t, body: { oldPassword: 'bad', newPassword: 'another1', confirmPassword: 'another1' } });
    expectStatus(r, 401);
    r = await call('PUT', '/auth/update-password', { token: t, body: { oldPassword: 'newpass1', newPassword: 'another1', confirmPassword: 'another1' } });
    const body = expectStatus(r, 200);
    expectStatus(await call('GET', '/auth/me', { token: t }), 401);
    expectStatus(await call('GET', '/auth/me', { token: body.token }), 200);
  });

  // ═══ 2. Products, MRP pricing and offers ═══════════════════════════════════
  console.log('\n2. Products, pricing & offers');

  await step('products expose MRP, selling price, unit and offer pricing', async () => {
    const r = expectStatus(await call('GET', '/products?limit=200'), 200);
    ctx.products = r.data;
    const seed = r.data.find((p) => p.name.startsWith('Pusa Basmati'));
    assert.equal(seed.pricing.currency, 'INR');
    assert.equal(seed.mrp, 850);
    assert.equal(seed.price, 765);           // 10% below MRP
    assert.equal(seed.unit, 'kg');
    assert.ok(seed.nameHi.length > 0);
    assert.equal(seed.pricing.offer.discountType, 'PERCENT');
    assert.equal(seed.pricing.offerPrice, money(765 * 0.9));
    const pesticide = r.data.find((p) => p.name.startsWith('Bayer Confidor'));
    assert.equal(pesticide.pricing.offer, null, 'expired offer must not apply');
    const sprayer = r.data.find((p) => p.name.startsWith('ASPEE'));
    assert.equal(sprayer.pricing.offer, null, 'scheduled offer must not apply yet');
  });

  await step('farmer Offers section lists only currently active offers', async () => {
    const r = expectStatus(await call('GET', '/offers/active'), 200);
    const titles = r.data.map((o) => o.title);
    assert.ok(titles.some((t) => t.startsWith('Kharif Seed Sale')));
    assert.ok(!titles.some((t) => t.includes('expired')));
    assert.ok(!titles.some((t) => t.startsWith('Sprayer')));
    const offer = r.data[0];
    assert.ok(offer.products[0].offerPricing.offerPrice < offer.products[0].mrp);
  });

  await step('admin offer management: create, list by status, deactivate', async () => {
    const neem = ctx.products.find((p) => p.name.startsWith('Neemix'));
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const plus10 = new Date(Date.now() + 330 * 60000 + 10 * 864e5).toISOString().slice(0, 10);
    let r = await call('POST', '/offers', { token: ctx.opsAdmin.token, body: { title: 'Bad', discountType: 'PERCENT', discountValue: 95, products: [neem._id], startDate: today, endDate: plus10 } });
    assert.equal(r.body.code, 'OFFER_DISCOUNT_INVALID');
    r = await call('POST', '/offers', { token: ctx.opsAdmin.token, body: { title: 'Bad', discountType: 'FIXED', discountValue: neem.price, products: [neem._id], startDate: today, endDate: plus10 } });
    assert.equal(r.body.code, 'OFFER_DISCOUNT_INVALID', 'fixed discount cannot exceed price');
    r = await call('POST', '/offers', { token: ctx.opsAdmin.token, body: { title: 'Bad dates', discountType: 'PERCENT', discountValue: 5, products: [neem._id], startDate: plus10, endDate: today } });
    assert.equal(r.body.code, 'OFFER_DATES_INVALID');
    r = await call('POST', '/offers', {
      token: ctx.opsAdmin.token,
      body: { title: 'Neem Week', titleHi: 'नीम सप्ताह', discountType: 'FIXED', discountValue: 30, products: [neem._id], startDate: today, endDate: plus10, minQuantity: 2 },
    });
    const offer = expectStatus(r, 201).data;
    assert.equal(offer.status, 'ACTIVE');
    assert.equal(offer.createdByName, 'Operations Admin');
    ctx.neemOffer = offer;
    ctx.neem = neem;
    const active = expectStatus(await call('GET', '/offers?status=ACTIVE', { token: ctx.opsAdmin.token }), 200).data;
    assert.ok(active.some((o) => o._id === offer._id));
    const expired = expectStatus(await call('GET', '/offers?status=EXPIRED', { token: ctx.opsAdmin.token }), 200).data;
    assert.ok(expired.every((o) => o.status === 'EXPIRED') && expired.length >= 1);
    const scheduled = expectStatus(await call('GET', '/offers?status=SCHEDULED', { token: ctx.opsAdmin.token }), 200).data;
    assert.ok(scheduled.length >= 1);
  });

  await step('cart quote: offers, minimum purchase, delivery charge, no double discount', async () => {
    const basmati = ctx.products.find((p) => p.name.startsWith('Pusa Basmati'));
    const npk = ctx.products.find((p) => p.name.startsWith('IFFCO NPK'));
    ctx.basmati = basmati;
    ctx.npk = npk;
    // NPK alone: subtotal below ₹500 → fixed offer not eligible
    let q = expectStatus(await call('POST', '/orders/quote', { token: ctx.farmer.token, body: { items: [{ productId: npk._id, quantity: 2 }] } }), 200).data;
    assert.equal(q.discount, 0, 'min purchase not met');
    assert.equal(q.deliveryCharge, 50);
    assert.equal(q.totalAmount, money(npk.price * 2 + 50));
    // Neem: minQuantity 2
    q = expectStatus(await call('POST', '/orders/quote', { token: ctx.farmer.token, body: { items: [{ productId: ctx.neem._id, quantity: 1 }] } }), 200).data;
    assert.equal(q.discount, 0, 'min quantity not met');
    // Duplicate lines are merged; each product discounted once per unit.
    q = expectStatus(await call('POST', '/orders/quote', {
      token: ctx.farmer.token,
      body: { items: [{ productId: basmati._id, quantity: 1 }, { productId: basmati._id, quantity: 1 }, { productId: npk._id, quantity: 1 }] },
    }), 200).data;
    assert.equal(q.items.length, 2);
    const bLine = q.items.find((l) => l.productId === basmati._id);
    const nLine = q.items.find((l) => l.productId === npk._id);
    assert.equal(bLine.quantity, 2);
    assert.equal(bLine.lineDiscount, money(basmati.price * 0.1 * 2));
    assert.equal(nLine.lineDiscount, 25, 'subtotal ≥ 500 unlocks fixed offer');
    assert.equal(q.subtotal, money(basmati.price * 2 + npk.price));
    assert.equal(q.discount, money(bLine.lineDiscount + 25));
    assert.equal(q.totalAmount, money(q.subtotal - q.discount + 50));
    ctx.quote = q;
  });

  await step('server cart is per-farmer and returns a priced quote', async () => {
    const t = ctx.farmer.token;
    expectStatus(await call('DELETE', '/cart', { token: t }), 200);
    expectStatus(await call('POST', '/cart', { token: t, body: { productId: ctx.basmati._id, quantity: 2 } }), 201);
    const c = expectStatus(await call('PUT', `/cart/${ctx.npk._id}`, { token: t, body: { quantity: 1 } }), 200);
    assert.equal(c.count, 2);
    assert.equal(c.quote.totalAmount, ctx.quote.totalAmount);
    const tooMany = await call('PUT', `/cart/${ctx.npk._id}`, { token: t, body: { quantity: 999999 } });
    assert.equal(tooMany.body.code, 'PRODUCT_OUT_OF_STOCK');
  });

  // ═══ 3. Order placement & admin approval ═══════════════════════════════════
  console.log('\n3. Order placement & admin approval');

  const items = () => [{ productId: ctx.basmati._id, quantity: 2 }, { productId: ctx.npk._id, quantity: 1 }];

  await step('client cannot dictate prices: total mismatch is refused with a fresh quote', async () => {
    const r = await call('POST', '/orders', { token: ctx.farmer.token, body: { items: items(), deliveryAddress: 'Farm 42, Navli', paymentMethod: 'COD', expectedTotal: 1 } });
    expectStatus(r, 409);
    assert.equal(r.body.code, 'PRICE_CHANGED');
    assert.equal(r.body.data.totalAmount, ctx.quote.totalAmount);
  });

  await step('COD order is created as Pending Admin Approval; duplicate submit is idempotent', async () => {
    const before = expectStatus(await call('GET', `/products/${ctx.basmati._id}`), 200).data.quantityAvailable;
    const key = `k-${rnd()}`;
    const body = { items: items(), deliveryAddress: 'Farm 42, Navli', paymentMethod: 'COD', expectedTotal: ctx.quote.totalAmount, idempotencyKey: key };
    const r1 = await call('POST', '/orders', { token: ctx.farmer.token, body });
    const o = expectStatus(r1, 201).data;
    assert.match(o.orderNumber, /^ORD-\d{6}-\d{4}$/);
    assert.equal(o.status, 'PENDING_APPROVAL');
    assert.equal(o.totalAmount, ctx.quote.totalAmount);
    assert.equal(o.discount, ctx.quote.discount);
    assert.equal(o.paymentStatus, 'PENDING');
    assert.equal(o.expectedCollection, o.totalAmount);
    const r2 = await call('POST', '/orders', { token: ctx.farmer.token, body });
    const dup = expectStatus(r2, 200);
    assert.equal(dup.duplicate, true);
    assert.equal(dup.data._id, o._id);
    const after = expectStatus(await call('GET', `/products/${ctx.basmati._id}`), 200).data.quantityAvailable;
    assert.equal(after, before - 2, 'stock reserved exactly once');
    const cart = expectStatus(await call('GET', '/cart', { token: ctx.farmer.token }), 200);
    assert.equal(cart.count, 0, 'ordered products removed from cart');
    ctx.order1 = o;
  });

  await step('pending orders are not visible or actionable for delivery partners', async () => {
    const pool = expectStatus(await call('GET', '/orders?scope=pool', { token: ctx.partnerA.token }), 200).data;
    assert.ok(!pool.some((x) => x._id === ctx.order1._id));
    const r = await call('PATCH', `/orders/${ctx.order1._id}/accept`, { token: ctx.partnerA.token });
    expectStatus(r, 409);
    expectStatus(await call('GET', `/orders/${ctx.order1._id}`, { token: ctx.partnerA.token }), 404);
  });

  await step('admin sees full order details incl. farmer mobile and payment info', async () => {
    const o = expectStatus(await call('GET', `/orders/${ctx.order1._id}`, { token: ctx.orderDesk.token }), 200).data;
    assert.equal(o.farmerPhone, '9999999999');
    assert.equal(o.items.length, 2);
    assert.ok(o.mrpTotal >= o.subtotal);
    const list = expectStatus(await call('GET', '/orders?status=PENDING_APPROVAL&sort=oldest', { token: ctx.orderDesk.token }), 200);
    assert.ok(list.data.some((x) => x._id === ctx.order1._id));
  });

  await step('approval requires a confirmed phone verification', async () => {
    const id = ctx.order1._id;
    let r = await call('PATCH', `/orders/${id}/approve`, { token: ctx.orderDesk.token });
    assert.equal(r.body.code, 'ORDER_VERIFICATION_REQUIRED');
    r = await call('PATCH', `/orders/${id}/verification`, { token: ctx.orderDesk.token, body: { outcome: 'NOT_REACHABLE', note: 'No answer' } });
    expectStatus(r, 200);
    r = await call('PATCH', `/orders/${id}/approve`, { token: ctx.orderDesk.token });
    assert.equal(r.body.code, 'ORDER_VERIFICATION_REQUIRED');
    r = await call('PATCH', `/orders/${id}/verification`, { token: ctx.orderDesk.token, body: { outcome: 'CONFIRMED', note: 'Farmer confirmed' } });
    assert.equal(expectStatus(r, 200).data.verificationCalls.length, 2);
    expectStatus(await call('PATCH', `/orders/${id}/approve`, { token: ctx.partnerA.token }), 403);
    expectStatus(await call('PATCH', `/orders/${id}/approve`, { token: ctx.farmer.token }), 403);
    const o = expectStatus(await call('PATCH', `/orders/${id}/approve`, { token: ctx.orderDesk.token }), 200).data;
    assert.equal(o.status, 'APPROVED');
    assert.equal(o.decisionByName, 'Order Desk');
    assert.ok(o.approvedAt);
    // Cannot approve twice
    expectStatus(await call('PATCH', `/orders/${id}/approve`, { token: ctx.orderDesk.token }), 409);
  });

  await step('farmer sees status history without internal admin identities', async () => {
    const o = expectStatus(await call('GET', `/orders/${ctx.order1._id}`, { token: ctx.farmer.token }), 200).data;
    assert.equal(o.status, 'APPROVED');
    assert.equal(o.verificationCalls, undefined);
    assert.ok(o.statusHistory.every((h) => h.byId === undefined));
  });

  await step('farmer cannot see another farmer\'s order', async () => {
    const other = await login('gurpreet_singh', '123456');
    expectStatus(await call('GET', `/orders/${ctx.order1._id}`, { token: other.token }), 404);
    ctx.farmer2 = other;
  });

  // ═══ 4. Delivery: open pool, unavailability, delivery & COD collection ═════
  console.log('\n4. Delivery workflow');

  await step('approved order appears in the pool; first partner to accept gets it', async () => {
    const pool = expectStatus(await call('GET', '/orders?scope=pool', { token: ctx.partnerA.token }), 200).data;
    assert.ok(pool.some((x) => x._id === ctx.order1._id));
    const a = expectStatus(await call('PATCH', `/orders/${ctx.order1._id}/accept`, { token: ctx.partnerA.token }), 200).data;
    assert.equal(a.status, 'ASSIGNED');
    assert.equal(a.assignedPartnerName, 'Harpreet Singh');
    const b = await call('PATCH', `/orders/${ctx.order1._id}/accept`, { token: ctx.partnerB.token });
    expectStatus(b, 409);
    assert.equal(b.body.code, 'ORDER_ALREADY_TAKEN');
  });

  await step('partner reports unavailability → back to the pool for others', async () => {
    let r = await call('PATCH', `/orders/${ctx.order1._id}/unavailable`, { token: ctx.partnerB.token, body: { reason: 'not mine' } });
    expectStatus(r, 403);
    r = await call('PATCH', `/orders/${ctx.order1._id}/unavailable`, { token: ctx.partnerA.token, body: {} });
    assert.equal(r.body.code, 'ORDER_REASON_REQUIRED');
    const o = expectStatus(await call('PATCH', `/orders/${ctx.order1._id}/unavailable`, { token: ctx.partnerA.token, body: { reason: 'Vehicle breakdown' } }), 200).data;
    assert.equal(o.status, 'APPROVED');
    assert.equal(o.assignedPartnerId, null);
    expectStatus(await call('PATCH', `/orders/${ctx.order1._id}/accept`, { token: ctx.partnerB.token }), 200);
  });

  await step('partner picks up and delivers; COD cash recorded and payment completed', async () => {
    const id = ctx.order1._id;
    let r = await call('PATCH', `/orders/${id}/deliver`, { token: ctx.partnerB.token, body: { amountCollected: 10 } });
    expectStatus(r, 409); // must pick up first
    const picked = expectStatus(await call('PATCH', `/orders/${id}/pickup`, { token: ctx.partnerB.token }), 200).data;
    assert.equal(picked.status, 'OUT_FOR_DELIVERY');
    r = await call('PATCH', `/orders/${id}/deliver`, { token: ctx.partnerB.token, body: {} });
    assert.equal(r.body.code, 'COLLECTION_AMOUNT_INVALID');
    const d = expectStatus(await call('PATCH', `/orders/${id}/deliver`, {
      token: ctx.partnerB.token,
      body: { amountCollected: ctx.order1.totalAmount, deliveryNote: 'Handed to farmer', deliveryProofUrl: 'file:///proof.jpg' },
    }), 200).data;
    assert.equal(d.status, 'DELIVERED');
    assert.equal(d.paymentStatus, 'PAID');
    assert.equal(d.collectionStatus, 'COLLECTED');
    assert.equal(d.settlementStatus, 'PENDING');
    assert.equal(d.amountCollected, ctx.order1.totalAmount);
    assert.equal(d.deliveryProofUrl, '', 'phone-local file paths are rejected');
    const farmerView = expectStatus(await call('PATCH', `/orders/${id}/cancel`, { token: ctx.farmer.token, body: { reason: 'Too late now' } }), 409);
    assert.equal(farmerView.code, 'ORDER_TRANSITION_INVALID');
  });

  const placeCod = async (token = ctx.farmer.token, its = [{ productId: ctx.npk._id, quantity: 1 }]) => {
    const r = await call('POST', '/orders', { token, body: { items: its, deliveryAddress: 'Plot 7, Khanna', paymentMethod: 'COD' } });
    return expectStatus(r, 201).data;
  };
  const approve = async (id) => {
    expectStatus(await call('PATCH', `/orders/${id}/verification`, { token: ctx.opsAdmin.token, body: { outcome: 'CONFIRMED' } }), 200);
    return expectStatus(await call('PATCH', `/orders/${id}/approve`, { token: ctx.opsAdmin.token }), 200).data;
  };

  await step('rejected order: reason required, stock restored, nothing to pay', async () => {
    const stockBefore = expectStatus(await call('GET', `/products/${ctx.npk._id}`), 200).data.quantityAvailable;
    const o = await placeCod();
    expectStatus(await call('PATCH', `/orders/${o._id}/verification`, { token: ctx.opsAdmin.token, body: { outcome: 'DENIED', note: 'Farmer says not placed' } }), 200);
    let r = await call('PATCH', `/orders/${o._id}/reject`, { token: ctx.opsAdmin.token, body: { reason: '' } });
    assert.equal(r.body.code, 'ORDER_REASON_REQUIRED');
    r = await call('PATCH', `/orders/${o._id}/reject`, { token: ctx.opsAdmin.token, body: { reason: 'Farmer denied placing the order' } });
    const rej = expectStatus(r, 200).data;
    assert.equal(rej.status, 'REJECTED');
    assert.equal(rej.paymentStatus, 'CANCELLED');
    assert.equal(rej.decisionByName, 'Operations Admin');
    const stockAfter = expectStatus(await call('GET', `/products/${ctx.npk._id}`), 200).data.quantityAvailable;
    assert.equal(stockAfter, stockBefore);
    const fv = expectStatus(await call('GET', `/orders/${o._id}`, { token: ctx.farmer.token }), 200).data;
    assert.equal(fv.rejectionReason, 'Farmer denied placing the order');
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 409);
    expectStatus(await call('PATCH', `/orders/${o._id}/assign`, { token: ctx.opsAdmin.token, body: { partnerId: ctx.partnerA.data._id } }), 409);
  });

  await step('farmer cancels own pending order with a reason; cancelled orders cannot be assigned', async () => {
    const o = await placeCod();
    const c = expectStatus(await call('PATCH', `/orders/${o._id}/cancel`, { token: ctx.farmer.token, body: { reason: 'Ordered by mistake' } }), 200).data;
    assert.equal(c.status, 'CANCELLED');
    assert.equal(c.cancelReason, 'Ordered by mistake');
    expectStatus(await call('PATCH', `/orders/${o._id}/assign`, { token: ctx.opsAdmin.token, body: { partnerId: ctx.partnerA.data._id } }), 409);
    expectStatus(await call('PATCH', `/orders/${o._id}/cancel`, { token: ctx.farmer2.token, body: { reason: 'not mine at all' } }), 404);
  });

  await step('failed delivery → admin reassigns → short cash collection is flagged', async () => {
    const o = await placeCod();
    await approve(o._id);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerB.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerB.token }), 200);
    const f = expectStatus(await call('PATCH', `/orders/${o._id}/fail`, { token: ctx.partnerB.token, body: { reason: 'Farmer not at home' } }), 200).data;
    assert.equal(f.status, 'DELIVERY_FAILED');
    assert.equal(f.failureReason, 'Farmer not at home');
    const re = expectStatus(await call('PATCH', `/orders/${o._id}/assign`, { token: ctx.orderDesk.token, body: { partnerId: ctx.partnerA.data._id } }), 200).data;
    assert.equal(re.status, 'ASSIGNED');
    assert.equal(re.assignedPartnerName, 'Harpreet Singh');
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerB.token }), 403);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerA.token }), 200);
    const d = expectStatus(await call('PATCH', `/orders/${o._id}/deliver`, { token: ctx.partnerA.token, body: { amountCollected: o.totalAmount - 20 } }), 200).data;
    assert.equal(d.collectionStatus, 'DISPUTED');
    assert.equal(d.paymentStatus, 'PARTIALLY_PAID', 'short cash leaves a balance due');
    assert.equal(d.balanceDue, 20);
    assert.equal(d.amountCollected, money(o.totalAmount - 20));
    ctx.shortOrder = d;
  });

  await step('partner going offline releases accepted orders; cannot go offline mid-delivery', async () => {
    const o = await placeCod();
    await approve(o._id);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PUT', '/auth/me', { token: ctx.partnerA.token, body: { online: false } }), 200);
    let cur = expectStatus(await call('GET', `/orders/${o._id}`, { token: ctx.opsAdmin.token }), 200).data;
    assert.equal(cur.status, 'APPROVED');
    const offlineAccept = await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token });
    assert.equal(offlineAccept.body.code, 'PARTNER_OFFLINE');
    expectStatus(await call('PUT', '/auth/me', { token: ctx.partnerA.token, body: { online: true } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerA.token }), 200);
    const off = await call('PUT', '/auth/me', { token: ctx.partnerA.token, body: { online: false } });
    assert.equal(off.body.code, 'PARTNER_OFFLINE_ACTIVE_DELIVERY');
    expectStatus(await call('PATCH', `/orders/${o._id}/deliver`, { token: ctx.partnerA.token, body: { amountCollected: o.totalAmount } }), 200);
    cur = expectStatus(await call('GET', `/orders/${o._id}`, { token: ctx.farmer.token }), 200).data;
    assert.equal(cur.status, 'DELIVERED');
  });

  await step('proof-of-delivery photo is stored inline and kept out of order lists', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const o = await placeCod();
    await approve(o._id);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/deliver`, { token: ctx.partnerA.token, body: { amountCollected: o.totalAmount, deliveryProofUrl: png } }), 200);
    const detail = expectStatus(await call('GET', `/orders/${o._id}`, { token: ctx.opsAdmin.token }), 200).data;
    assert.equal(detail.deliveryProofUrl, png);
    const list = expectStatus(await call('GET', `/orders?search=${o.orderNumber}`, { token: ctx.opsAdmin.token }), 200).data;
    assert.equal(list.length, 1);
    assert.equal(list[0].deliveryProofUrl, undefined);
  });

  // ═══ 5. Online payments (admin verified) & refunds ═════════════════════════
  console.log('\n5. Online payments');

  await step('online order needs a transaction reference and awaits admin verification', async () => {
    let res = await call('POST', '/orders', { token: ctx.farmer.token, body: { items: [{ productId: ctx.npk._id, quantity: 1 }], deliveryAddress: 'Farm', paymentMethod: 'ONLINE' } });
    assert.equal(res.body.code, 'PAYMENT_REFERENCE_REQUIRED');
    res = await call('POST', '/orders', { token: ctx.farmer.token, body: { items: [{ productId: ctx.npk._id, quantity: 1 }], deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: '12' } });
    assert.equal(res.body.code, 'PAYMENT_REFERENCE_INVALID');
    res = await call('POST', '/orders', { token: ctx.farmer.token, body: { items: [{ productId: ctx.npk._id, quantity: 1 }], deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: 'TXN12345ABCDE' } });
    assert.equal(res.body.code, 'PAYMENT_REFERENCE_INVALID', 'only 12-digit UTRs are accepted');
    ctx.utr = utr12();
    const o = expectStatus(await call('POST', '/orders', { token: ctx.farmer.token, body: { items: [{ productId: ctx.npk._id, quantity: 1 }], deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: ctx.utr } }), 201).data;
    assert.equal(o.paymentStatus, 'AWAITING_VERIFICATION');
    assert.equal(o.expectedCollection, 0);
    res = await call('POST', '/orders', { token: ctx.farmer2.token, body: { items: [{ productId: ctx.npk._id, quantity: 1 }], deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: ctx.utr } });
    assert.equal(res.body.code, 'PAYMENT_REFERENCE_USED');
    ctx.online = o;
  });

  await step('payment failure → farmer resubmits → admin verifies → paid', async () => {
    const id = ctx.online._id;
    expectStatus(await call('PATCH', `/orders/${id}/payment/verify`, { token: ctx.orderDesk.token, body: { approved: true } }), 403);
    let o = expectStatus(await call('PATCH', `/orders/${id}/payment/verify`, { token: ctx.opsAdmin.token, body: { approved: false, reason: 'UTR not found in bank statement' } }), 200).data;
    assert.equal(o.paymentStatus, 'FAILED');
    const newUtr = utr12();
    o = expectStatus(await call('PATCH', `/orders/${id}/payment-reference`, { token: ctx.farmer.token, body: { paymentReference: newUtr } }), 200).data;
    assert.equal(o.paymentStatus, 'AWAITING_VERIFICATION');
    o = expectStatus(await call('PATCH', `/orders/${id}/payment/verify`, { token: ctx.opsAdmin.token, body: { approved: true } }), 200).data;
    assert.equal(o.paymentStatus, 'PAID');
    assert.equal(o.paymentVerifiedByName, 'Operations Admin');
  });

  await step('delivery partner can never mark an online payment as paid', async () => {
    const id = ctx.online._id;
    await approve(id);
    expectStatus(await call('PATCH', `/orders/${id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${id}/pickup`, { token: ctx.partnerA.token }), 200);
    const res = await call('PATCH', `/orders/${id}/deliver`, { token: ctx.partnerA.token, body: { markAsPaid: true } });
    expectStatus(res, 403);
    assert.equal(res.body.code, 'COLLECTION_ONLINE_FORBIDDEN');
    const d = expectStatus(await call('PATCH', `/orders/${id}/deliver`, { token: ctx.partnerA.token, body: {} }), 200).data;
    assert.equal(d.status, 'DELIVERED');
    assert.equal(d.collectionStatus, 'NOT_APPLICABLE');
  });

  await step('paid online order cancelled by admin → refund pending → refunded', async () => {
    const utr = utr12();
    const o = expectStatus(await call('POST', '/orders', { token: ctx.farmer.token, body: { items: [{ productId: ctx.npk._id, quantity: 1 }], deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: utr } }), 201).data;
    expectStatus(await call('PATCH', `/orders/${o._id}/payment/verify`, { token: ctx.opsAdmin.token, body: { approved: true } }), 200);
    let c = expectStatus(await call('PATCH', `/orders/${o._id}/cancel`, { token: ctx.opsAdmin.token, body: { reason: 'Product damaged in warehouse' } }), 200).data;
    assert.equal(c.status, 'CANCELLED');
    assert.equal(c.paymentStatus, 'REFUND_PENDING');
    assert.equal(c.refundAmount, o.totalAmount);
    // Never more than the farmer paid.
    const tooMuch = await call('PATCH', `/orders/${o._id}/payment/refund`, { token: ctx.opsAdmin.token, body: { amount: o.totalAmount + 100, refundReference: 'RFND1' } });
    expectStatus(tooMuch, 400);
    assert.equal(tooMuch.body.code, 'REFUND_AMOUNT_TOO_HIGH');
    c = expectStatus(await call('PATCH', `/orders/${o._id}/payment/refund`, { token: ctx.opsAdmin.token, body: { refundReference: 'RFND778899', reason: 'Order cancelled' } }), 200).data;
    assert.equal(c.paymentStatus, 'REFUNDED');
    expectStatus(await call('PATCH', `/orders/${o._id}/payment/refund`, { token: ctx.opsAdmin.token, body: {} }), 409);
  });

  // ═══ 6. Cash collection & settlement ═══════════════════════════════════════
  console.log('\n6. Collections & settlement');

  await step('partner sees outstanding cash and submits a handover with a difference', async () => {
    const mine = expectStatus(await call('GET', '/settlements/mine', { token: ctx.partnerA.token }), 200).data;
    assert.ok(mine.outstanding.orders.length >= 2);
    assert.ok(mine.outstanding.total > 0);
    let res = await call('POST', '/settlements', { token: ctx.partnerA.token, body: {} });
    assert.equal(res.body.code, 'SETTLEMENT_AMOUNT_INVALID');
    const s = expectStatus(await call('POST', '/settlements', { token: ctx.partnerA.token, body: { submittedAmount: mine.outstanding.total - 5, handoverReference: 'RCPT-1', handedOverTo: 'Hub cashier' } }), 201).data;
    assert.equal(s.status, 'SUBMITTED');
    assert.equal(s.expectedAmount, mine.outstanding.total);
    assert.equal(s.difference, -5);
    const again = await call('POST', '/settlements', { token: ctx.partnerA.token, body: { submittedAmount: 1 } });
    assert.equal(again.body.code, 'SETTLEMENT_NOTHING_OUTSTANDING');
    ctx.settlement = s;
  });

  await step('admin disputes then verifies settlement; orders follow the settlement status', async () => {
    const id = ctx.settlement._id;
    expectStatus(await call('PATCH', `/settlements/${id}/verify`, { token: ctx.orderDesk.token }), 403);
    let s = expectStatus(await call('PATCH', `/settlements/${id}/dispute`, { token: ctx.opsAdmin.token, body: { reason: '₹5 short in cash count' } }), 200).data;
    assert.equal(s.status, 'DISPUTED');
    let ord = expectStatus(await call('GET', `/orders/${ctx.shortOrder._id}`, { token: ctx.opsAdmin.token }), 200).data;
    assert.equal(ord.settlementStatus, 'DISPUTED');
    s = expectStatus(await call('PATCH', `/settlements/${id}/verify`, { token: ctx.opsAdmin.token, body: { note: 'Partner paid ₹5 later' } }), 200).data;
    assert.equal(s.status, 'VERIFIED');
    assert.equal(s.resolutionNote, 'Partner paid ₹5 later');
    ord = expectStatus(await call('GET', `/orders/${ctx.shortOrder._id}`, { token: ctx.opsAdmin.token }), 200).data;
    assert.equal(ord.settlementStatus, 'VERIFIED');
    const outstanding = expectStatus(await call('GET', '/settlements/outstanding', { token: ctx.opsAdmin.token }), 200).data;
    assert.ok(outstanding.some((row) => row.partnerName === 'Rajesh Patil' && row.pendingHandover > 0));
  });

  await step('admin records a handover on behalf of a partner', async () => {
    const s = expectStatus(await call('POST', '/settlements/record', { token: ctx.opsAdmin.token, body: { partnerId: ctx.partnerB.data._id, submittedAmount: ctx.order1.totalAmount, handoverReference: 'CASH-DESK-9' } }), 201).data;
    assert.equal(s.submittedByRole, 'ADMIN');
    assert.equal(s.difference, 0);
  });

  // ═══ 7. Super Admin: admin account management ══════════════════════════════
  console.log('\n7. Super Admin – admin accounts');

  await step('create admin with custom permissions; permissions are enforced', async () => {
    const username = `approver_${rnd()}`;
    let res = await call('POST', '/admins', { token: ctx.superAdmin.token, body: { username, name: 'Approver Only', password: 'Approve@1', role: 'SUPER_ADMIN' } });
    assert.equal(res.body.code, 'ADMIN_ROLE_INVALID');
    res = await call('POST', '/admins', { token: ctx.superAdmin.token, body: { username, name: 'Approver Only', password: 'Approve@1', role: 'ADMIN', permissions: ['ORDERS_APPROVE', 'BOGUS'] } });
    assert.equal(res.body.code, 'PERMISSION_INVALID');
    const a = expectStatus(await call('POST', '/admins', { token: ctx.superAdmin.token, body: { username, name: 'Approver Only', password: 'Approve@1', role: 'ADMIN', permissions: ['ORDERS_APPROVE'] } }), 201).data;
    assert.deepEqual(a.effectivePermissions, ['ORDERS_APPROVE']);
    const s = await login(username, 'Approve@1');
    expectStatus(await call('POST', '/offers', { token: s.token, body: {} }), 403);
    expectStatus(await call('GET', '/settlements', { token: s.token }), 403);
    const o = await placeCod();
    expectStatus(await call('PATCH', `/orders/${o._id}/verification`, { token: s.token, body: { outcome: 'CONFIRMED' } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/approve`, { token: s.token }), 200);
    ctx.approver = { ...a, token: s.token, username };
  });

  await step('edit permissions takes effect immediately', async () => {
    const a = expectStatus(await call('PUT', `/admins/${ctx.approver._id}`, { token: ctx.superAdmin.token, body: { permissions: ['ORDERS_APPROVE', 'OFFERS_MANAGE'], name: 'Approver & Offers' } }), 200).data;
    assert.equal(a.name, 'Approver & Offers');
    const list = await call('GET', '/offers', { token: ctx.approver.token });
    expectStatus(list, 200);
  });

  await step('deactivated admin cannot log in and existing sessions stop working', async () => {
    expectStatus(await call('PATCH', `/admins/${ctx.superAdmin.data._id}/status`, { token: ctx.superAdmin.token, body: { status: 'Deactivated' } }), 400);
    const a = expectStatus(await call('PATCH', `/admins/${ctx.approver._id}/status`, { token: ctx.superAdmin.token, body: { status: 'Deactivated', reason: 'Left company' } }), 200).data;
    assert.equal(a.status, 'Deactivated');
    expectStatus(await call('GET', '/orders', { token: ctx.approver.token }), 401);
    const res = await call('POST', '/auth/login', { body: { identifier: ctx.approver.username, password: 'Approve@1' } });
    expectStatus(res, 403);
    assert.equal(res.body.code, 'AUTH_ACCOUNT_INACTIVE');
    expectStatus(await call('PATCH', `/admins/${ctx.approver._id}/status`, { token: ctx.superAdmin.token, body: { status: 'Active' } }), 200);
    ctx.approver.token = (await login(ctx.approver.username, 'Approve@1')).token;
  });

  await step('super admin account cannot be modified; normal admins cannot manage admins', async () => {
    const list = expectStatus(await call('GET', '/admins', { token: ctx.superAdmin.token }), 200).data;
    const sa = list.find((x) => x.role === 'SUPER_ADMIN');
    expectStatus(await call('PUT', `/admins/${sa._id}`, { token: ctx.superAdmin.token, body: { name: 'x' } }), 403);
    expectStatus(await call('PATCH', `/admins/${ctx.approver._id}/status`, { token: ctx.opsAdmin.token, body: { status: 'Deactivated' } }), 403);
    expectStatus(await call('DELETE', `/admins/${ctx.approver._id}`, { token: ctx.opsAdmin.token, body: { confirmUsername: ctx.approver.username } }), 403);
  });

  await step('activity history shows who approved orders and managed offers', async () => {
    const act = expectStatus(await call('GET', `/admins/${ctx.approver._id}/activity`, { token: ctx.superAdmin.token }), 200);
    assert.ok(act.summary.some((s) => s.action === 'ORDER_APPROVED'));
    const opsList = expectStatus(await call('GET', '/admins', { token: ctx.superAdmin.token }), 200).data;
    const ops = opsList.find((x) => x.username === 'ops_admin');
    const opsAct = expectStatus(await call('GET', `/admins/${ops._id}/activity`, { token: ctx.superAdmin.token }), 200);
    const actions = opsAct.summary.map((s) => s.action);
    ['OFFER_CREATED', 'ORDER_REJECTED', 'PAYMENT_VERIFIED', 'SETTLEMENT_VERIFIED', 'SETTLEMENT_DISPUTED'].forEach((a) => assert.ok(actions.includes(a), `missing ${a}`));
  });

  await step('delete requires confirmation; deleted admin is blocked but history kept', async () => {
    let res = await call('DELETE', `/admins/${ctx.approver._id}`, { token: ctx.superAdmin.token, body: { confirmUsername: 'wrong' } });
    assert.equal(res.body.code, 'ADMIN_DELETE_CONFIRM');
    res = await call('DELETE', `/admins/${ctx.approver._id}`, { token: ctx.superAdmin.token, body: { confirmUsername: ctx.approver.username, reason: 'Account closed' } });
    expectStatus(res, 200);
    expectStatus(await call('GET', '/orders', { token: ctx.approver.token }), 401);
    expectStatus(await call('POST', '/auth/login', { body: { identifier: ctx.approver.username, password: 'Approve@1' } }), 403);
    const act = expectStatus(await call('GET', `/admins/${ctx.approver._id}/activity`, { token: ctx.superAdmin.token }), 200);
    assert.ok(act.total > 0, 'activity history preserved');
    const approvedOrders = expectStatus(await call('GET', `/reports/orders?adminId=${ctx.approver._id}`, { token: ctx.superAdmin.token }), 200);
    assert.ok(approvedOrders.total >= 1, 'orders decided by the deleted admin are preserved');
  });

  // ═══ 8. Reports & audit ════════════════════════════════════════════════════
  console.log('\n8. Reports & audit');

  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);

  await step('summary separates order value, sales, collections, refunds and settlements', async () => {
    const s = expectStatus(await call('GET', `/reports/summary?from=${today}&to=${today}`, { token: ctx.superAdmin.token }), 200).data;
    assert.ok(s.orders.total >= 8);
    assert.ok(s.orders.rejected >= 1 && s.orders.cancelled >= 2 && s.orders.delivered >= 4 && s.orders.accepted >= 4);
    assert.ok(s.financial.completedSales > 0 && s.financial.completedSales < s.financial.orderValue);
    assert.ok(s.financial.collected.cod > 0 && s.financial.collected.online > 0);
    assert.ok(s.financial.refunds.refunded > 0);
    assert.ok(s.financial.settlements.verified > 0);
    assert.ok(s.financial.discounts > 0);
    assert.equal(s.daily.length, 1);
    assert.ok(s.byPaymentMode.length === 2);
  });

  await step('filters: payment mode, status, partner, farmer, order id', async () => {
    const t = ctx.superAdmin.token;
    const online = expectStatus(await call('GET', '/reports/orders?paymentMethod=ONLINE', { token: t }), 200);
    assert.ok(online.data.every((o) => o.paymentMethod === 'ONLINE'));
    const rejected = expectStatus(await call('GET', '/reports/orders?status=REJECTED', { token: t }), 200);
    assert.ok(rejected.data.every((o) => o.status === 'REJECTED') && rejected.total >= 1);
    const byPartner = expectStatus(await call('GET', `/reports/orders?partnerId=${ctx.partnerB.data._id}`, { token: t }), 200);
    assert.ok(byPartner.total >= 1);
    const byFarmer = expectStatus(await call('GET', `/reports/orders?farmerId=${ctx.farmer2.data._id}`, { token: t }), 200);
    assert.equal(byFarmer.total, 0);
    const byNumber = expectStatus(await call('GET', `/reports/orders?orderNumber=${ctx.order1.orderNumber}`, { token: t }), 200);
    assert.equal(byNumber.total, 1);
    const future = expectStatus(await call('GET', '/reports/summary?from=2099-01-01&to=2099-01-31', { token: t }), 200).data;
    assert.equal(future.orders.total, 0);
  });

  await step('admin-wise, partner-wise, farmer-wise, offer and product reports', async () => {
    const t = ctx.superAdmin.token;
    const admins = expectStatus(await call('GET', '/reports/admins', { token: t }), 200).data;
    const mod = admins.find((a) => a.username === ctx.orderDesk.username);
    assert.ok(mod.approved >= 1 && mod.verificationCalls >= 2 && mod.reassigned >= 1);
    const partners = expectStatus(await call('GET', '/reports/partners', { token: t }), 200).data;
    const b = partners.find((p) => p.name === 'Rajesh Patil');
    assert.ok(b.delivered >= 1 && b.failed >= 1 && b.unavailable === 0);
    const a = partners.find((p) => p.name === 'Harpreet Singh');
    assert.ok(a.unavailable >= 2 && a.delivered >= 3);
    const farmers = expectStatus(await call('GET', '/reports/farmers', { token: t }), 200).data;
    assert.ok(farmers.find((f) => f.name === 'Ramesh Patel').orders >= 6);
    const offers = expectStatus(await call('GET', '/reports/offers', { token: t }), 200).data;
    assert.ok(offers.some((o) => o.title.startsWith('Kharif') && o.totalDiscount > 0));
    const products = expectStatus(await call('GET', `/reports/products?productId=${ctx.basmati._id}`, { token: t }), 200).data;
    assert.equal(products.length, 1);
  });

  await step('CSV export', async () => {
    const res = await fetch(`${API}/reports/orders?format=csv&from=${today}`, { headers: { Authorization: `Bearer ${ctx.superAdmin.token}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    const text = await res.text();
    assert.match(text, /Order ID,Placed at,Status/);
    assert.ok(text.includes(ctx.order1.orderNumber));
  });

  await step('audit log records logins, failures, denials and business actions', async () => {
    const t = ctx.superAdmin.token;
    const denied = expectStatus(await call('GET', '/reports/activity?action=ACCESS_DENIED', { token: t }), 200);
    assert.ok(denied.total >= 5);
    const failed = expectStatus(await call('GET', '/reports/activity?action=LOGIN_FAILED', { token: t }), 200);
    assert.ok(failed.total >= 5);
    const orderTrail = expectStatus(await call('GET', `/reports/activity?entityRef=${ctx.order1.orderNumber}`, { token: t }), 200).data.map((l) => l.action);
    ['ORDER_PLACED', 'ORDER_VERIFICATION_RECORDED', 'ORDER_APPROVED', 'DELIVERY_ACCEPTED', 'DELIVERY_UNAVAILABLE', 'DELIVERY_PICKED_UP', 'ORDER_DELIVERED']
      .forEach((a) => assert.ok(orderTrail.includes(a), `missing ${a}`));
    const farmerActivity = expectStatus(await call('GET', '/reports/activity?role=FARMER', { token: t }), 200);
    assert.ok(farmerActivity.data.every((l) => l.actorRole === 'FARMER'));
    // There is no API to edit or delete audit entries.
    expectStatus(await call('DELETE', '/reports/activity', { token: t }), 404);
  });

  // ═══ 9. Settings ═══════════════════════════════════════════════════════════
  console.log('\n9. Settings');

  await step('delivery fee and free-delivery threshold are applied by the server', async () => {
    const t = ctx.superAdmin.token;
    expectStatus(await call('PUT', '/settings', { token: t, body: { deliveryFee: -1 } }), 400);
    expectStatus(await call('PUT', '/settings', { token: t, body: { deliveryFee: 40, freeDeliveryAbove: 1000 } }), 200);
    const pub = expectStatus(await call('GET', '/settings/public'), 200).data;
    assert.equal(pub.deliveryFee, 40);
    let q = expectStatus(await call('POST', '/orders/quote', { token: ctx.farmer.token, body: { items: [{ productId: ctx.npk._id, quantity: 1 }] } }), 200).data;
    assert.equal(q.deliveryCharge, 40);
    q = expectStatus(await call('POST', '/orders/quote', { token: ctx.farmer.token, body: { items: [{ productId: ctx.basmati._id, quantity: 2 }] } }), 200).data;
    assert.equal(q.deliveryCharge, 0);
    expectStatus(await call('PUT', '/settings', { token: t, body: { deliveryFee: 50, freeDeliveryAbove: 0 } }), 200);
  });

  await step('UPI ID, when given, must be a real UPI ID', async () => {
    const t = ctx.superAdmin.token;
    for (const bad of ['abc', 'name@', '@ybl', 'my name@ybl', 'name@ybl.com']) {
      const res = await call('PUT', '/settings', { token: t, body: { upiId: bad } });
      assert.equal(res.body.code, 'UPI_ID_INVALID', bad);
    }
    // Online payments are made by scanning the uploaded QR, so the UPI ID itself is optional.
    expectStatus(await call('PUT', '/settings', { token: t, body: { upiId: '', onlineEnabled: true } }), 200);
    for (const good of ['9876543210@ybl', 'KamAgro@OKHDFCBANK', 'farm.store-1@paytm']) {
      const d = expectStatus(await call('PUT', '/settings', { token: t, body: { upiId: good } }), 200).data;
      assert.equal(d.upiId, good.toLowerCase());
    }
    const pub = expectStatus(await call('GET', '/settings/public'), 200).data;
    assert.equal(pub.upiId, 'farm.store-1@paytm');
  });

  await step('payment QR and helpline: Super Admin uploads, farmers see them', async () => {
    const t = ctx.superAdmin.token;
    const qr = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    let res = await call('PUT', '/settings', { token: t, body: { upiQrImage: 'file:///sdcard/qr.png' } });
    assert.equal(res.body.code, 'UPI_QR_INVALID');
    // With the business QR (seed-assets/payment-qr.*) on the server, clearing the uploaded QR
    // falls back to it, so farmers always see a QR; without it, a QR is required for online payments.
    const { DEFAULT_QR } = require('../utils/settings');
    res = await call('PUT', '/settings', { token: t, body: { upiQrImage: '', onlineEnabled: true } });
    if (DEFAULT_QR) {
      expectStatus(res, 200);
      assert.equal(expectStatus(await call('GET', '/settings/public'), 200).data.upiQrImage, DEFAULT_QR, 'falls back to the business QR');
    } else {
      assert.equal(res.body.code, 'UPI_QR_REQUIRED');
    }
    res = await call('PUT', '/settings', { token: t, body: { helplineNumber: '12' } });
    assert.equal(res.body.code, 'HELPLINE_INVALID');
    expectStatus(await call('PUT', '/settings', { token: t, body: { upiQrImage: qr, helplineNumber: '1800 222 333' } }), 200);
    const pub = expectStatus(await call('GET', '/settings/public'), 200).data;
    assert.equal(pub.upiQrImage, qr);
    assert.equal(pub.helplineNumber, '1800222333');
    res = await call('PUT', '/settings', { token: ctx.opsAdmin.token, body: { upiQrImage: '' } });
    assert.ok(res.status === 401 || res.status === 403, 'only the Super Admin changes the QR');
    // Turning online off lets the QR be removed; turn it back on with a QR.
    expectStatus(await call('PUT', '/settings', { token: t, body: { onlineEnabled: false, upiQrImage: '' } }), 200);
    expectStatus(await call('PUT', '/settings', { token: t, body: { onlineEnabled: true, upiQrImage: qr } }), 200);
  });

  await step('profile photo can be set when creating an account', async () => {
    const t = ctx.superAdmin.token;
    const photo = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z';
    const stamp = String(Date.now()).slice(-6);
    const reg = expectStatus(await call('POST', '/auth/register', { body: { phoneNumber: `76${stamp}01`, username: `photo_f${stamp}`, name: 'Photo Farmer', password: 'abc123', confirmPassword: 'abc123', profileUrl: photo } }), 201);
    assert.equal(reg.data.profileUrl, photo);
    const p = expectStatus(await call('POST', '/partners', { token: t, body: { phoneNumber: `76${stamp}02`, name: 'Photo Partner', password: 'abc123', confirmPassword: 'abc123', profileUrl: photo } }), 201);
    assert.equal(p.data.profileUrl, photo);
    const a = expectStatus(await call('POST', '/admins', { token: t, body: { username: `photo_a${stamp}`, name: 'Photo Admin', password: 'Abc@1234', confirmPassword: 'Abc@1234', role: 'ADMIN', profileUrl: photo } }), 201);
    assert.equal(a.data.profileUrl, photo);
    const bad = expectStatus(await call('POST', '/farmers', { token: t, body: { phoneNumber: `76${stamp}03`, username: `photo_g${stamp}`, name: 'Bad Photo', password: 'abc123', confirmPassword: 'abc123', profileUrl: 'content://media/1' } }), 201);
    assert.equal(bad.data.profileUrl, '', 'phone-local paths are never stored');
  });

  await step('login method setting is enforced', async () => {
    const t = ctx.superAdmin.token;
    expectStatus(await call('PUT', '/settings', { token: t, body: { loginMethod: 'MOBILE' } }), 200);
    let res = await call('POST', '/auth/login', { body: { identifier: 'ramesh_patel', password: '123456' } });
    assert.equal(res.body.code, 'AUTH_MOBILE_ONLY');
    expectStatus(await call('POST', '/auth/login', { body: { identifier: '9999999999', password: '123456' } }), 200);
    expectStatus(await call('POST', '/auth/login', { body: { identifier: 'admin_username', password: 'Admin@123' } }), 200);
    expectStatus(await call('PUT', '/settings', { token: t, body: { loginMethod: 'USERNAME' } }), 200);
    res = await call('POST', '/auth/login', { body: { identifier: '9999999999', password: '123456' } });
    assert.equal(res.body.code, 'AUTH_USERNAME_ONLY');
    expectStatus(await call('PUT', '/settings', { token: t, body: { loginMethod: 'USERNAME_OR_MOBILE' } }), 200);
  });

  await step('offer deactivation stops discounts on new orders but keeps history', async () => {
    expectStatus(await call('PATCH', `/offers/${ctx.neemOffer._id}/status`, { token: ctx.opsAdmin.token, body: { isActive: false } }), 200);
    const q = expectStatus(await call('POST', '/orders/quote', { token: ctx.farmer.token, body: { items: [{ productId: ctx.neem._id, quantity: 3 }] } }), 200).data;
    assert.equal(q.discount, 0);
    const active = expectStatus(await call('GET', '/offers/active'), 200).data;
    assert.ok(!active.some((o) => o._id === ctx.neemOffer._id));
  });

  // ═══ 10. Super Admin overview, user details & Excel ═══════════════════════
  console.log('\n10. Super Admin overview, user details & Excel');

  await step('business overview: Super Admin only (or REPORTS_VIEW), figures are consistent', async () => {
    expectStatus(await call('GET', '/reports/overview', { token: ctx.farmer.token }), 403);
    expectStatus(await call('GET', '/reports/overview', { token: ctx.partnerA.token }), 403);
    const o = expectStatus(await call('GET', '/reports/overview', { token: ctx.superAdmin.token }), 200).data;
    for (const p of ['today', 'month', 'allTime']) {
      assert.ok(o[p].orders >= o[p].delivered, `${p}: delivered <= orders`);
      assert.ok(o[p].sales <= o[p].orderValue + 0.01, `${p}: sales <= order value`);
    }
    assert.ok(o.allTime.orders >= o.month.orders && o.month.orders >= o.today.orders);
    assert.ok(o.people.farmers.total >= o.people.farmers.active && o.people.farmers.total > 0);
    assert.ok(o.people.partners.total >= 2 && o.people.admins.total >= 3);
    assert.ok(typeof o.attention.pendingApproval === 'number' && typeof o.attention.cashWithPartners === 'number');
    assert.ok(Array.isArray(o.topFarmers) && o.topFarmers.length <= 5);
    assert.ok(o.adminDecisions.some((a) => a.approved > 0), 'admin approvals this month are counted');
  });

  await step('farmer directory shows each farmer\'s orders; detail matches their order history', async () => {
    const list = expectStatus(await call('GET', '/farmers?search=9999999999', { token: ctx.superAdmin.token }), 200).data;
    const me = list[0];
    assert.ok(me.stats && me.stats.orders > 0, 'list carries order stats');
    assert.equal(me.password, undefined);
    const detail = expectStatus(await call('GET', `/farmers/${me._id}`, { token: ctx.superAdmin.token }), 200).data;
    const own = expectStatus(await call('GET', '/orders?limit=200', { token: ctx.farmer.token }), 200);
    assert.equal(detail.stats.orders, own.total);
    const active = own.data.filter((x) => !['REJECTED', 'CANCELLED'].includes(x.status));
    assert.equal(detail.stats.orderValue, money(active.reduce((s, x) => s + x.totalAmount, 0)));
    assert.equal(detail.stats.delivered, own.data.filter((x) => x.status === 'DELIVERED').length);
    assert.ok(detail.orders.length === Math.min(100, own.total) && detail.orders[0].orderNumber);
    assert.ok(detail.stats.mrpSavings >= detail.stats.discount);
  });

  await step('delivery partner detail: deliveries, cash position and handovers add up', async () => {
    const list = expectStatus(await call('GET', '/partners', { token: ctx.superAdmin.token }), 200).data;
    const a = list.find((p) => p.phoneNumber === '9888877777');
    assert.ok(a.stats.delivered >= 1);
    const d = expectStatus(await call('GET', `/partners/${a._id}`, { token: ctx.superAdmin.token }), 200).data;
    const st = d.stats;
    assert.equal(money(st.cashPendingHandover + st.cashSubmitted + st.cashDisputed + st.cashVerified), st.cashCollected);
    assert.ok(d.orders.length >= st.delivered);
    assert.ok(d.settlements.some((s) => s.settlementNumber === ctx.settlement.settlementNumber));
    assert.equal(d.password, undefined);
  });

  await step('Excel export: single-use link, real .xlsx, admin sheets only for Super Admin', async () => {
    const ExcelJS = require('exceljs');
    const fetchXlsx = async (url) => {
      const res = await fetch(url);
      return { status: res.status, type: res.headers.get('content-type') || '', buf: Buffer.from(await res.arrayBuffer()) };
    };
    expectStatus(await call('POST', '/reports/export-link', { token: ctx.farmer.token, body: {} }), 403);
    expectStatus(await call('POST', '/reports/export-link', { token: ctx.superAdmin.token, body: { from: 'not-a-date' } }), 400);

    const link = expectStatus(await call('POST', '/reports/export-link', { token: ctx.superAdmin.token, body: {} }), 200).data;
    const first = await fetchXlsx(link.url);
    assert.equal(first.status, 200);
    assert.ok(first.type.includes('spreadsheetml'));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(first.buf);
    const names = wb.worksheets.map((w) => w.name);
    for (const n of ['Summary', 'Orders', 'Farmers', 'Delivery partners', 'Admins', 'Admin decisions', 'Settlements', 'Activity log']) {
      assert.ok(names.includes(n), `sheet ${n}`);
    }
    const ordersSheet = wb.getWorksheet('Orders');
    const all = expectStatus(await call('GET', '/reports/orders?limit=1', { token: ctx.superAdmin.token }), 200);
    assert.equal(ordersSheet.rowCount - 1, all.total, 'every order is exported');

    assert.equal((await fetchXlsx(link.url)).status, 401, 'a link works once');
    assert.equal((await fetchXlsx(link.url.replace(/token=.*/, `token=${ctx.superAdmin.token}`))).status, 401, 'session tokens are not accepted');
    assert.equal((await fetchXlsx(link.url.replace(/token=.*/, 'token=garbage'))).status, 401);

    // An admin who was granted REPORTS_VIEW gets the business sheets but not the admin accounts.
    const username = `reports_${rnd()}`;
    const adm = expectStatus(await call('POST', '/admins', { token: ctx.superAdmin.token, body: { username, name: 'Reports Viewer', password: 'Report@123', role: 'ADMIN', permissions: ['REPORTS_VIEW'] } }), 201).data;
    const s = await login(username, 'Report@123');
    const l2 = expectStatus(await call('POST', '/reports/export-link', { token: s.token, body: {} }), 200).data;
    const wb2 = new ExcelJS.Workbook();
    await wb2.xlsx.load((await fetchXlsx(l2.url)).buf);
    const names2 = wb2.worksheets.map((w) => w.name);
    assert.ok(names2.includes('Orders') && !names2.includes('Admins') && !names2.includes('Admin decisions'));

    // Deactivating the admin invalidates a link that was already issued.
    const l3 = expectStatus(await call('POST', '/reports/export-link', { token: s.token, body: {} }), 200).data;
    expectStatus(await call('PATCH', `/admins/${adm._id}/status`, { token: ctx.superAdmin.token, body: { status: 'Deactivated', reason: 'test' } }), 200);
    assert.equal((await fetchXlsx(l3.url)).status, 401);

    const logs = expectStatus(await call('GET', '/reports/activity?action=REPORT_EXPORTED', { token: ctx.superAdmin.token }), 200);
    assert.ok(logs.total >= 2, 'exports are audit-logged');
  });

  // ═══ 11. Play Store requirements ════════════════════════════════════════
  console.log('\n11. Play Store requirements');

  await step('privacy policy and account-deletion pages are public', async () => {
    const base = API.replace(/\/api\/?$/, '');
    for (const p of ['/privacy', '/delete-account']) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 200, p);
      assert.ok((res.headers.get('content-type') || '').includes('text/html'), p);
      const html = await res.text();
      assert.ok(html.includes('AgriHarvest') && html.includes('हिंदी'), `${p} has English and Hindi`);
    }
  });

  await step('farmer can delete their own account; orders are kept, number is freed', async () => {
    const p = phone();
    const u = `del_${rnd()}`;
    const reg = expectStatus(await call('POST', '/auth/register', { body: { name: 'To Delete', phoneNumber: p, username: u, password: 'Delete@1', confirmPassword: 'Delete@1', addressLine: 'Farm 9' } }), 201);
    const token = reg.token;
    const placed = expectStatus(await call('POST', '/orders', { token, body: { items: [{ productId: ctx.npk._id, quantity: 1 }], deliveryAddress: 'Farm 9', paymentMethod: 'COD' } }), 201).data;

    expectStatus(await call('DELETE', '/auth/me', { token: ctx.partnerA.token, body: { password: '123456' } }), 403);
    let res = await call('DELETE', '/auth/me', { token, body: { password: 'wrong' } });
    assert.equal(res.status, 401);
    res = await call('DELETE', '/auth/me', { token, body: { password: 'Delete@1' } });
    assert.equal(res.body.code, 'ACCOUNT_HAS_OPEN_ORDERS', 'blocked while an order is in progress');

    expectStatus(await call('PATCH', `/orders/${placed._id}/cancel`, { token, body: { reason: 'Changed my mind' } }), 200);
    expectStatus(await call('DELETE', '/auth/me', { token, body: { password: 'Delete@1' } }), 200);

    expectStatus(await call('GET', '/auth/me', { token }), 401);
    res = await call('POST', '/auth/login', { body: { identifier: p, password: 'Delete@1' } });
    assert.ok(res.status === 401 || res.status === 403, 'deleted account cannot log in');

    const order = expectStatus(await call('GET', `/orders/${placed._id}`, { token: ctx.superAdmin.token }), 200).data;
    assert.equal(order.orderNumber, placed.orderNumber, 'order record kept');
    const list = expectStatus(await call('GET', `/farmers?search=${u}`, { token: ctx.superAdmin.token }), 200).data;
    assert.equal(list.length, 0, 'deleted farmer hidden from the directory');

    expectStatus(await call('POST', '/auth/register', { body: { name: 'New Owner', phoneNumber: p, username: `${u}x`, password: 'Fresh@12', confirmPassword: 'Fresh@12' } }), 201);
  });

  // ═══ 12. Part payments by QR & the Accounts team ═══════════════════════════
  console.log('\n12. Part payments by QR & the Accounts team');

  await step('Accounts team role: logs in with payment permission only; Super Admin can create one', async () => {
    ctx.accounts = await login('accounts_team', 'Acc@1234');
    assert.deepEqual(ctx.accounts.permissions, ['PAYMENTS_VERIFY']);
    const stamp = String(Date.now()).slice(-6);
    const a = expectStatus(await call('POST', '/admins', { token: ctx.superAdmin.token, body: { username: `acc_${stamp}`, name: 'Second Accountant', password: 'Acc@5678', confirmPassword: 'Acc@5678', role: 'ACCOUNTS' } }), 201).data;
    assert.equal(a.role, 'ACCOUNTS');
    assert.deepEqual(a.effectivePermissions, ['PAYMENTS_VERIFY']);
  });

  await step('farmer pays only part of the bill by QR; the rest becomes cash on delivery', async () => {
    const items = [{ productId: ctx.npk._id, quantity: 4 }];
    const q = expectStatus(await call('POST', '/orders/quote', { token: ctx.farmer.token, body: { items } }), 200).data;
    const total = q.totalAmount;
    let res = await call('POST', '/orders', { token: ctx.farmer.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: utr12(), paidAmount: total + 1 } });
    assert.equal(res.body.code, 'PAYMENT_AMOUNT_TOO_HIGH');
    res = await call('POST', '/orders', { token: ctx.farmer.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: utr12(), paidAmount: -5 } });
    assert.equal(res.body.code, 'PAYMENT_AMOUNT_INVALID');
    const part = Math.round(total / 2);
    ctx.partUtr = utr12();
    const o = expectStatus(await call('POST', '/orders', { token: ctx.farmer.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: ctx.partUtr, paidAmount: part } }), 201).data;
    assert.equal(o.paymentStatus, 'AWAITING_VERIFICATION');
    assert.equal(o.amountPendingOnline, part);
    assert.equal(o.amountPaidOnline, 0);
    assert.equal(o.expectedCollection, Math.round((total - part) * 100) / 100, 'partner collects the rest');
    assert.equal(o.collectionStatus, 'PENDING');
    assert.equal(o.balanceDue, total);
    assert.equal(o.payments.length, 1);
    ctx.partOrder = o;
    ctx.partTotal = total;
    ctx.part = part;
  });

  await step('Accounts team sees the payment; others without permission do not; report is Super Admin only', async () => {
    const list = expectStatus(await call('GET', '/payments?status=PENDING', { token: ctx.accounts.token }), 200).data;
    const row = list.find((r) => r.entry.reference === ctx.partUtr);
    assert.ok(row, 'pending QR payment listed');
    assert.equal(row.order.orderNumber, ctx.partOrder.orderNumber);
    assert.equal(row.order.balanceDue, ctx.partTotal);
    expectStatus(await call('GET', '/payments', { token: ctx.orderDesk.token }), 403);
    expectStatus(await call('GET', '/payments', { token: ctx.farmer.token }), 403);
    expectStatus(await call('GET', '/payments/summary', { token: ctx.accounts.token }), 403);
    // Accounts team cannot approve orders or edit entries.
    expectStatus(await call('PATCH', `/orders/${ctx.partOrder._id}/approve`, { token: ctx.accounts.token }), 403);
    expectStatus(await call('PATCH', `/orders/${ctx.partOrder._id}/payments/${ctx.partOrder.payments[0]._id}`, { token: ctx.accounts.token, body: { amount: 1, reason: 'test' } }), 403);
  });

  await step('Accounts team confirms what actually arrived (less than reported) → part paid, cash due goes up', async () => {
    const entryId = ctx.partOrder.payments[0]._id;
    const received = ctx.part - 100;
    let res = await call('PATCH', `/orders/${ctx.partOrder._id}/payments/${entryId}/review`, { token: ctx.accounts.token, body: { approved: true, amount: ctx.partTotal + 10 } });
    assert.equal(res.body.code, 'PAYMENT_AMOUNT_TOO_HIGH');
    const o = expectStatus(await call('PATCH', `/orders/${ctx.partOrder._id}/payments/${entryId}/review`, { token: ctx.accounts.token, body: { approved: true, amount: received } }), 200).data;
    assert.equal(o.paymentStatus, 'PARTIALLY_PAID');
    assert.equal(o.amountPaidOnline, received);
    assert.equal(o.amountPendingOnline, 0);
    assert.equal(o.expectedCollection, Math.round((ctx.partTotal - received) * 100) / 100);
    assert.equal(o.payments[0].reviewedByName, 'Accounts Team');
    res = await call('PATCH', `/orders/${ctx.partOrder._id}/payments/${entryId}/review`, { token: ctx.accounts.token, body: { approved: true } });
    assert.equal(res.body.code, 'PAYMENT_NOT_AWAITING', 'an entry is reviewed once');
    ctx.received = received;
  });

  await step('farmer pays more later by QR; the same UTR cannot be reused; rejected payment raises cash due again', async () => {
    let res = await call('PATCH', `/orders/${ctx.partOrder._id}/payment-reference`, { token: ctx.farmer.token, body: { paymentReference: ctx.partUtr, amount: 50 } });
    assert.equal(res.body.code, 'PAYMENT_REFERENCE_USED');
    res = await call('PATCH', `/orders/${ctx.partOrder._id}/payment-reference`, { token: ctx.farmer.token, body: { paymentReference: utr12(), amount: ctx.partTotal } });
    assert.equal(res.body.code, 'PAYMENT_AMOUNT_TOO_HIGH', 'cannot pay more than is still open');
    let o = expectStatus(await call('PATCH', `/orders/${ctx.partOrder._id}/payment-reference`, { token: ctx.farmer.token, body: { paymentReference: utr12(), amount: 100 } }), 200).data;
    assert.equal(o.paymentStatus, 'AWAITING_VERIFICATION');
    assert.equal(o.amountPendingOnline, 100);
    const due = Math.round((ctx.partTotal - ctx.received - 100) * 100) / 100;
    assert.equal(o.expectedCollection, due, 'partner is told the lower amount straight away');
    const second = o.payments[1]._id;
    res = await call('PATCH', `/orders/${ctx.partOrder._id}/payments/${second}/review`, { token: ctx.accounts.token, body: { approved: false } });
    assert.equal(res.body.code, 'ORDER_REASON_REQUIRED');
    o = expectStatus(await call('PATCH', `/orders/${ctx.partOrder._id}/payments/${second}/review`, { token: ctx.accounts.token, body: { approved: false, reason: 'Not in bank statement' } }), 200).data;
    assert.equal(o.paymentStatus, 'PARTIALLY_PAID');
    assert.equal(o.expectedCollection, Math.round((ctx.partTotal - ctx.received) * 100) / 100);
    const farmerView = expectStatus(await call('GET', `/orders/${ctx.partOrder._id}`, { token: ctx.farmer.token }), 200).data;
    assert.equal(farmerView.payments[1].status, 'REJECTED');
    assert.equal(farmerView.payments[1].rejectReason, 'Not in bank statement');
    assert.equal(farmerView.payments[1].reviewedById, undefined, 'farmers do not see staff ids');
  });

  await step('Super Admin records a payment and corrects an entry; partner sees the updated cash to collect', async () => {
    let res = await call('POST', `/orders/${ctx.partOrder._id}/payments`, { token: ctx.superAdmin.token, body: { amount: 100 } });
    assert.equal(res.body.code, 'ORDER_REASON_REQUIRED');
    expectStatus(await call('POST', `/orders/${ctx.partOrder._id}/payments`, { token: ctx.opsAdmin.token, body: { amount: 100, note: 'x' } }), 403);
    let o = expectStatus(await call('POST', `/orders/${ctx.partOrder._id}/payments`, { token: ctx.superAdmin.token, body: { amount: 100, note: 'Farmer paid by QR and called the helpline' } }), 201).data;
    assert.equal(o.amountPaidOnline, ctx.received + 100);
    const firstId = o.payments[0]._id;
    o = expectStatus(await call('PATCH', `/orders/${ctx.partOrder._id}/payments/${firstId}`, { token: ctx.superAdmin.token, body: { amount: ctx.part, reason: 'Bank statement shows the full amount' } }), 200).data;
    assert.equal(o.payments[0].confirmedAmount, ctx.part);
    assert.equal(o.payments[0].edits.length, 1);
    assert.equal(o.payments[0].edits[0].fromAmount, ctx.received);
    const paid = ctx.part + 100;
    assert.equal(o.amountPaidOnline, paid);
    ctx.cashDue = Math.round((ctx.partTotal - paid) * 100) / 100;
    assert.equal(o.expectedCollection, ctx.cashDue);
    assert.equal(o.balanceDue, ctx.cashDue);
  });

  await step('Super Admin report: totals and what each Accounts team member confirmed / rejected', async () => {
    const r = expectStatus(await call('GET', '/payments/summary', { token: ctx.superAdmin.token }), 200).data;
    const acc = r.byReviewer.find((x) => x.reviewerId === ctx.accounts.data._id);
    assert.ok(acc, 'accounts team member listed');
    assert.ok(acc.confirmedCount >= 1 && acc.rejectedCount >= 1);
    assert.ok(r.confirmed.received >= ctx.part + 100);
    assert.ok(r.recentEdits.some((e) => e.orderNumber === ctx.partOrder.orderNumber));
    const audit = expectStatus(await call('GET', '/reports/activity?action=PAYMENT_EDITED', { token: ctx.superAdmin.token }), 200).data;
    assert.ok(audit.some((a) => a.entityRef === ctx.partOrder.orderNumber || (a.metadata && a.metadata.fromAmount === ctx.received)));
  });

  await step('delivery partner collects exactly the balance; order becomes fully paid', async () => {
    const id = ctx.partOrder._id;
    expectStatus(await call('PATCH', `/orders/${id}/verification`, { token: ctx.orderDesk.token, body: { outcome: 'CONFIRMED', note: 'ok' } }), 200);
    expectStatus(await call('PATCH', `/orders/${id}/approve`, { token: ctx.orderDesk.token }), 200);
    const pool = expectStatus(await call('GET', `/orders/${id}`, { token: ctx.partnerA.token }), 200).data;
    assert.equal(pool.expectedCollection, ctx.cashDue, 'partner sees what is left to collect');
    assert.equal(pool.amountPaidOnline, ctx.part + 100);
    expectStatus(await call('PATCH', `/orders/${id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${id}/pickup`, { token: ctx.partnerA.token }), 200);
    const d = expectStatus(await call('PATCH', `/orders/${id}/deliver`, { token: ctx.partnerA.token, body: { amountCollected: ctx.cashDue } }), 200).data;
    assert.equal(d.status, 'DELIVERED');
    assert.equal(d.paymentStatus, 'PAID');
    assert.equal(d.collectionStatus, 'COLLECTED');
    assert.equal(d.balanceDue, 0);
    assert.equal(d.settlementStatus, 'PENDING', 'cash goes into the partner hand-over');
    const res = await call('PATCH', `/orders/${id}/payment-reference`, { token: ctx.farmer.token, body: { paymentReference: utr12(), amount: 1 } });
    assert.equal(res.body.code, 'PAYMENT_NOTHING_DUE');
  });

  await step('short cash on delivery leaves a balance the farmer can clear later by QR', async () => {
    const items = [{ productId: ctx.npk._id, quantity: 1 }];
    const o = expectStatus(await call('POST', '/orders', { token: ctx.farmer.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'COD' } }), 201).data;
    expectStatus(await call('PATCH', `/orders/${o._id}/verification`, { token: ctx.orderDesk.token, body: { outcome: 'CONFIRMED', note: 'ok' } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/approve`, { token: ctx.orderDesk.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerA.token }), 200);
    const short = Math.round((o.totalAmount - 50) * 100) / 100;
    let d = expectStatus(await call('PATCH', `/orders/${o._id}/deliver`, { token: ctx.partnerA.token, body: { amountCollected: short } }), 200).data;
    assert.equal(d.paymentStatus, 'PARTIALLY_PAID');
    assert.equal(d.balanceDue, 50);
    assert.equal(d.collectionStatus, 'DISPUTED');
    d = expectStatus(await call('PATCH', `/orders/${o._id}/payment-reference`, { token: ctx.farmer.token, body: { paymentReference: utr12(), amount: 50 } }), 200).data;
    d = expectStatus(await call('PATCH', `/orders/${o._id}/payments/${d.payments[0]._id}/review`, { token: ctx.accounts.token, body: { approved: true } }), 200).data;
    assert.equal(d.paymentStatus, 'PAID');
    assert.equal(d.balanceDue, 0);
    // Nothing is missing any more, so it is no longer a short collection against the partner.
    assert.equal(d.collectionStatus, 'COLLECTED');
  });

  await step('cancelled part-paid order: refund is what was actually confirmed', async () => {
    const items = [{ productId: ctx.npk._id, quantity: 1 }];
    let o = expectStatus(await call('POST', '/orders', { token: ctx.farmer.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: utr12(), paidAmount: 40 } }), 201).data;
    o = expectStatus(await call('PATCH', `/orders/${o._id}/payments/${o.payments[0]._id}/review`, { token: ctx.accounts.token, body: { approved: true } }), 200).data;
    assert.equal(o.paymentStatus, 'PARTIALLY_PAID');
    o = expectStatus(await call('PATCH', `/orders/${o._id}/cancel`, { token: ctx.farmer.token, body: { reason: 'Changed my mind' } }), 200).data;
    assert.equal(o.paymentStatus, 'REFUND_PENDING');
    assert.equal(o.refundAmount, 40);
    assert.equal(o.expectedCollection, 0);
  });

  // ═══ 13. Deleting a delivery partner ═══════════════════════════════════════
  console.log('\n13. Deleting a delivery partner');

  await step('Super Admin deletes a delivery partner only after deliveries and cash are settled', async () => {
    const phone = `97${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const p = expectStatus(await call('POST', '/partners', { token: ctx.superAdmin.token, body: { name: 'Temp Rider', phoneNumber: phone, password: 'Rider@123', confirmPassword: 'Rider@123', vehicleName: 'Bike' } }), 201).data;
    const rider = await login(phone, 'Rider@123');
    expectStatus(await call('PUT', '/auth/me', { token: rider.token, body: { online: true } }), 200);
    const items = [{ productId: ctx.npk._id, quantity: 1 }];
    const o = expectStatus(await call('POST', '/orders', { token: ctx.farmer.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'COD' } }), 201).data;
    expectStatus(await call('PATCH', `/orders/${o._id}/verification`, { token: ctx.orderDesk.token, body: { outcome: 'CONFIRMED', note: 'ok' } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/approve`, { token: ctx.orderDesk.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: rider.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: rider.token }), 200);

    // Only the Super Admin, and only with the right mobile number typed.
    expectStatus(await call('DELETE', `/partners/${p._id}`, { token: ctx.opsAdmin.token, body: { confirmPhone: phone } }), 403);
    let r = await call('DELETE', `/partners/${p._id}`, { token: ctx.superAdmin.token, body: { confirmPhone: '9000000000' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'PARTNER_DELETE_CONFIRM');
    // Not while goods are on the way.
    r = await call('DELETE', `/partners/${p._id}`, { token: ctx.superAdmin.token, body: { confirmPhone: phone } });
    expectStatus(r, 409); assert.equal(r.body.code, 'PARTNER_HAS_ACTIVE_DELIVERY');
    // Not while holding cash.
    expectStatus(await call('PATCH', `/orders/${o._id}/deliver`, { token: rider.token, body: { amountCollected: o.totalAmount } }), 200);
    r = await call('DELETE', `/partners/${p._id}`, { token: ctx.superAdmin.token, body: { confirmPhone: phone } });
    expectStatus(r, 409); assert.equal(r.body.code, 'PARTNER_HAS_CASH');
    // After handing the cash over it can be deleted.
    expectStatus(await call('POST', '/settlements', { token: rider.token, body: { submittedAmount: o.totalAmount, handoverReference: 'R-1' } }), 201);
    r = await call('DELETE', `/partners/${p._id}`, { token: ctx.superAdmin.token, body: { confirmPhone: phone, reason: 'Left the job' } });
    expectStatus(r, 200);
    assert.equal(r.body.data.status, 'Deleted');

    // Signed out, cannot log in, hidden from the list, history kept, number free again.
    expectStatus(await call('GET', '/auth/me', { token: rider.token }), 401);
    expectStatus(await call('POST', '/auth/login', { body: { identifier: phone, password: 'Rider@123' } }), 401);
    const list = expectStatus(await call('GET', '/partners', { token: ctx.superAdmin.token }), 200).data;
    assert.ok(!list.some((x) => String(x._id) === String(p._id)), 'deleted partner hidden from the list');
    const delivered = expectStatus(await call('GET', `/orders/${o._id}`, { token: ctx.superAdmin.token }), 200).data;
    assert.equal(delivered.status, 'DELIVERED');
    expectStatus(await call('POST', '/partners', { token: ctx.superAdmin.token, body: { name: 'New Rider', phoneNumber: phone, password: 'Rider@123', confirmPassword: 'Rider@123' } }), 201);
  });


  // ═══ 14. Refer & earn, wallet, deal discount ═══════════════════════════════
  console.log('\n14. Refer & earn, wallet and deal discount');

  const newFarmer = async (name, extra = {}) => {
    const p = phone();
    const u = `ref_${rnd()}`;
    const r = await call('POST', '/auth/register', { body: { phoneNumber: p, username: u, name, password: 'secret1', confirmPassword: 'secret1', ...extra } });
    return { res: r, phone: p, username: u };
  };
  const deliverAll = async (o) => {
    await approve(o._id);
    expectStatus(await call('PUT', '/auth/me', { token: ctx.partnerA.token, body: { online: true } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerA.token }), 200);
    const cur = expectStatus(await call('GET', `/orders/${o._id}`, { token: ctx.partnerA.token }), 200).data;
    return expectStatus(await call('PATCH', `/orders/${o._id}/deliver`, { token: ctx.partnerA.token, body: { amountCollected: cur.expectedCollection } }), 200).data;
  };
  const walletOf = async (token) => expectStatus(await call('GET', '/referrals/me', { token }), 200).data;
  const ref = {};

  await step('every farmer gets a referral code; old accounts get one on their next login', async () => {
    const a = await newFarmer('Asha Referrer');
    const body = expectStatus(a.res, 201);
    assert.match(body.data.referralCode, /^[A-Z2-9]{7,8}$/);
    ref.a = { token: body.token, code: body.data.referralCode, id: body.data._id };
    const me = expectStatus(await call('GET', '/auth/me', { token: ctx.farmer.token }), 200).data;
    assert.ok(me.referralCode, 'seeded farmer got a code');
    const mine = await walletOf(ref.a.token);
    assert.equal(mine.code, ref.a.code);
    assert.equal(mine.walletBalance, 0);
    assert.equal(mine.rewardAmount, 50);
    assert.equal(mine.stats.invited, 0);
  });

  await step('a wrong referral code is refused (English & Hindi); no account is created', async () => {
    let r = (await newFarmer('Wrong Code', { referralCode: 'NOPE999' })).res;
    expectStatus(r, 400); assert.equal(r.body.code, 'REFERRAL_CODE_INVALID');
    const p = phone();
    r = await call('POST', '/auth/register', { lang: 'hi', body: { phoneNumber: p, username: `ref_${rnd()}`, name: 'X', password: 'secret1', confirmPassword: 'secret1', referralCode: 'ZZZZ2222' } });
    expectStatus(r, 400); assert.match(r.body.message, /रेफ़रल कोड/);
    // The number is still free (nothing was saved).
    expectStatus(await call('POST', '/auth/register', { body: { phoneNumber: p, username: `ref_${rnd()}`, name: 'X', password: 'secret1', confirmPassword: 'secret1' } }), 201);
  });

  await step('friend joins with the code (any case / spaces) → PENDING; nothing is paid for a sign-up', async () => {
    const spaced = `${ref.a.code.slice(0, 3).toLowerCase()} ${ref.a.code.slice(3)}`;
    const b = await newFarmer('Bhola Friend', { referralCode: spaced });
    const body = expectStatus(b.res, 201);
    ref.b = { token: body.token, id: body.data._id };
    assert.equal(body.data.referredByCode, ref.a.code);
    const mine = await walletOf(ref.a.token);
    assert.equal(mine.stats.invited, 1);
    assert.equal(mine.stats.pending, 1);
    assert.equal(mine.stats.pendingAmount, 50);
    assert.equal(mine.walletBalance, 0);
    assert.equal(mine.referrals[0].name, 'Bhola Friend');
    assert.equal(mine.referrals[0].phone, undefined, 'friends\' numbers are not shown to farmers');
    const theirs = await walletOf(ref.b.token);
    assert.equal(theirs.referredBy.code, ref.a.code);
  });

  await step('staff see referrals (all three roles); partners and farmers do not', async () => {
    for (const who of [ctx.superAdmin, ctx.opsAdmin, ctx.accounts]) {
      const s = expectStatus(await call('GET', '/referrals/summary', { token: who.token }), 200).data;
      assert.ok(s.totals.pending >= 1);
      assert.ok(Array.isArray(s.daily) && s.daily.length >= 28);
    }
    const list = expectStatus(await call('GET', `/referrals?q=${encodeURIComponent('Bhola Friend')}`, { token: ctx.accounts.token }), 200);
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].referrerName, 'Asha Referrer');
    assert.equal(list.data[0].status, 'PENDING');
    expectStatus(await call('GET', '/referrals/summary', { token: ctx.partnerA.token }), 403);
    expectStatus(await call('GET', '/referrals', { token: ref.a.token }), 403);
    expectStatus(await call('GET', '/referrals/me', { token: ctx.opsAdmin.token }), 403);
  });

  await step('friend\'s first order delivered → ₹50 lands in the referrer\'s wallet, only once', async () => {
    const o = await placeCod(ref.b.token);
    // Approved is not enough.
    await approve(o._id);
    assert.equal((await walletOf(ref.a.token)).walletBalance, 0);
    expectStatus(await call('PUT', '/auth/me', { token: ctx.partnerA.token, body: { online: true } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/deliver`, { token: ctx.partnerA.token, body: { amountCollected: o.totalAmount } }), 200);
    let mine = await walletOf(ref.a.token);
    assert.equal(mine.walletBalance, 50);
    assert.equal(mine.stats.earned, 1);
    assert.equal(mine.stats.totalEarned, 50);
    assert.equal(mine.transactions[0].type, 'REFERRAL_REWARD');
    assert.equal(mine.transactions[0].orderNumber, o.orderNumber);
    // A second delivered order of the same friend pays nothing more.
    await deliverAll(await placeCod(ref.b.token));
    mine = await walletOf(ref.a.token);
    assert.equal(mine.walletBalance, 50);
    const r = expectStatus(await call('GET', `/referrals?referrerId=${ref.a.id}`, { token: ctx.superAdmin.token }), 200).data[0];
    assert.equal(r.status, 'EARNED');
    assert.equal(r.qualifyingOrderNumber, o.orderNumber);
  });

  await step('wallet at checkout: quote shows it, order uses it, cancelling gives it back', async () => {
    const items = [{ productId: ctx.npk._id, quantity: 1 }];
    const plain = expectStatus(await call('POST', '/orders/quote', { token: ref.a.token, body: { items } }), 200).data;
    assert.equal(plain.walletBalance, 50);
    assert.equal(plain.walletUsed, 0);
    const q = expectStatus(await call('POST', '/orders/quote', { token: ref.a.token, body: { items, useWallet: true } }), 200).data;
    const use = Math.min(50, plain.itemsTotal);
    assert.equal(q.walletUsed, use);
    assert.equal(q.totalAmount, money(plain.totalAmount - use));
    // The confirmed amount must match the wallet-adjusted total.
    let r = await call('POST', '/orders', { token: ref.a.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'COD', useWallet: true, expectedTotal: plain.totalAmount } });
    expectStatus(r, 409); assert.equal(r.body.code, 'PRICE_CHANGED'); assert.equal(r.body.data.totalAmount, q.totalAmount);
    const o = expectStatus(await call('POST', '/orders', { token: ref.a.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'COD', useWallet: true, expectedTotal: q.totalAmount } }), 201).data;
    assert.equal(o.walletUsed, use);
    assert.equal(o.totalAmount, q.totalAmount);
    assert.equal(o.expectedCollection, q.totalAmount);
    assert.equal((await walletOf(ref.a.token)).walletBalance, money(50 - use));
    expectStatus(await call('PATCH', `/orders/${o._id}/cancel`, { token: ref.a.token, body: { reason: 'Changed my mind' } }), 200);
    // Cancelling twice does not refund twice.
    expectStatus(await call('PATCH', `/orders/${o._id}/cancel`, { token: ref.a.token, body: { reason: 'Again' } }), 409);
    const mine = await walletOf(ref.a.token);
    assert.equal(mine.walletBalance, 50);
    assert.equal(mine.transactions[0].type, 'ORDER_REFUND');
    assert.equal(mine.stats.redeemed, 0);
  });

  await step('Accounts team pays wallet money out (UPI needs a reference); cannot pay more than the balance', async () => {
    let r = await call('POST', '/referrals/payout', { token: ctx.accounts.token, body: { farmerId: ref.a.id, amount: 20, method: 'UPI' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'PAYOUT_REFERENCE_REQUIRED');
    r = await call('POST', '/referrals/payout', { token: ctx.accounts.token, body: { farmerId: ref.a.id, amount: 20, method: 'GOLD' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'PAYOUT_METHOD_INVALID');
    const t = expectStatus(await call('POST', '/referrals/payout', { token: ctx.accounts.token, body: { farmerId: ref.a.id, amount: 20, method: 'UPI', reference: '998877665544' } }), 201).data;
    assert.equal(t.balanceAfter, 30);
    r = await call('POST', '/referrals/payout', { token: ctx.accounts.token, body: { farmerId: ref.a.id, amount: 31, method: 'CASH' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'WALLET_INSUFFICIENT');
    expectStatus(await call('POST', '/referrals/payout', { token: ctx.partnerA.token, body: { farmerId: ref.a.id, amount: 1, method: 'CASH' } }), 403);
    // Super Admin only: corrections.
    expectStatus(await call('POST', '/referrals/adjust', { token: ctx.accounts.token, body: { farmerId: ref.a.id, amount: 5, direction: 'CREDIT', reason: 'Bonus' } }), 403);
    const adj = expectStatus(await call('POST', '/referrals/adjust', { token: ctx.superAdmin.token, body: { farmerId: ref.a.id, amount: 5, direction: 'CREDIT', reason: 'Festival bonus' } }), 201).data;
    assert.equal(adj.balanceAfter, 35);
    const d = expectStatus(await call('GET', `/referrals/farmers/${ref.a.id}`, { token: ctx.accounts.token }), 200).data;
    assert.equal(d.farmer.walletBalance, 35);
    assert.equal(d.totals.earned, 50);
    assert.equal(d.totals.paidOut, 20);
    assert.equal(d.totals.adjusted, 5);
    const w = expectStatus(await call('GET', `/referrals/wallets?q=${ref.a.code}`, { token: ctx.opsAdmin.token }), 200).data;
    assert.equal(w.length, 1); assert.equal(w[0].walletBalance, 35); assert.equal(w[0].invited, 1);
    const ledger = expectStatus(await call('GET', '/referrals/transactions?type=PAYOUT', { token: ctx.accounts.token }), 200).data;
    assert.ok(ledger.some((x) => x.payoutReference === '998877665544' && x.byRole === 'ACCOUNTS'));
  });

  await step('admin gives a deal discount per product (₹ or %); total, cash to collect and farmer view follow', async () => {
    const o = await placeCod(ref.b.token, [{ productId: ctx.npk._id, quantity: 2 }]);
    const line = o.items[0];
    const base = money(line.lineSubtotal - line.lineDiscount);
    const path = `/orders/${o._id}/deal-discount`;
    // Permissions and validation.
    expectStatus(await call('PATCH', path, { token: ref.b.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: 10 }], reason: 'Deal' } }), 403);
    expectStatus(await call('PATCH', path, { token: ctx.accounts.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: 10 }], reason: 'Deal' } }), 403);
    let r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { lines: [{ productId: line.productId, type: 'PERCENT', value: 150 }], reason: 'Deal' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'DEAL_DISCOUNT_INVALID');
    r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: base + 1 }], reason: 'Deal' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'DEAL_DISCOUNT_TOO_HIGH');
    r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: 10 }] } });
    expectStatus(r, 400); assert.equal(r.body.code, 'ORDER_REASON_REQUIRED');
    // ₹100 off the line.
    const flat = Math.min(100, base);
    let d = expectStatus(await call('PATCH', path, { token: ctx.opsAdmin.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: flat }], reason: 'Bulk buyer, agreed on call' } }), 200).data;
    assert.equal(d.dealDiscount, flat);
    assert.equal(d.discount, money(o.discount + flat));
    assert.equal(d.totalAmount, money(o.totalAmount - flat));
    assert.equal(d.expectedCollection, d.totalAmount);
    assert.equal(d.items[0].lineTotal, money(base - flat));
    assert.equal(d.dealHistory.length, 1);
    // 10% instead.
    d = expectStatus(await call('PATCH', path, { token: ctx.superAdmin.token, body: { lines: [{ productId: line.productId, type: 'PERCENT', value: 10 }], reason: 'Changed to 10%' } }), 200).data;
    assert.equal(d.dealDiscount, money(base * 0.1));
    assert.equal(d.totalAmount, money(o.totalAmount - base * 0.1));
    // Farmer sees the new total but not who changed it.
    const fv = expectStatus(await call('GET', `/orders/${o._id}`, { token: ref.b.token }), 200).data;
    assert.equal(fv.totalAmount, d.totalAmount);
    assert.equal(fv.dealDiscount, d.dealDiscount);
    assert.equal(fv.dealHistory, undefined);
    // Partner collects the discounted amount; no more changes once out for delivery.
    const delivered = await deliverAll(fv);
    assert.equal(delivered.amountCollected, d.totalAmount);
    assert.equal(delivered.paymentStatus, 'PAID');
    r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: 0 }], reason: 'Too late' } });
    expectStatus(r, 409);
    // Reports count it.
    const s = expectStatus(await call('GET', '/reports/summary', { token: ctx.superAdmin.token }), 200).data;
    assert.ok(s.financial.dealDiscounts >= d.dealDiscount);
  });

  await step('admin gives one deal discount on the whole bill (₹ or %); it is spread over the lines', async () => {
    const o = await placeCod(ref.b.token, [{ productId: ctx.npk._id, quantity: 3 }, { productId: ctx.basmati._id, quantity: 1 }]);
    const bases = o.items.map((i) => money(i.lineSubtotal - i.lineDiscount));
    const itemsTotal = money(bases.reduce((s, b) => s + b, 0));
    const path = `/orders/${o._id}/deal-discount`;
    let r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { bill: { type: 'AMOUNT', value: itemsTotal + 1 }, reason: 'Deal' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'DEAL_DISCOUNT_BILL_TOO_HIGH');
    r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { bill: { type: 'PERCENT', value: 101 }, reason: 'Deal' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'DEAL_DISCOUNT_INVALID');
    // ₹333.33 off the bill: the lines add up to exactly that, each by its share.
    const off = Math.min(333.33, money(itemsTotal - 1));
    let d = expectStatus(await call('PATCH', path, { token: ctx.opsAdmin.token, body: { bill: { type: 'AMOUNT', value: off }, reason: 'Total bill deal on call' } }), 200).data;
    assert.equal(d.dealScope, 'BILL'); assert.equal(d.dealBillType, 'AMOUNT'); assert.equal(d.dealBillValue, off);
    assert.equal(d.dealDiscount, off);
    assert.equal(money(d.items.reduce((s, i) => s + i.dealDiscount, 0)), off);
    assert.equal(d.totalAmount, money(o.totalAmount - off));
    assert.equal(d.expectedCollection, d.totalAmount);
    d.items.forEach((i, k) => { assert.ok(i.dealDiscount > 0 && i.dealDiscount <= bases[k]); assert.equal(i.lineTotal, money(bases[k] - i.dealDiscount)); });
    // 5% on the bill.
    d = expectStatus(await call('PATCH', path, { token: ctx.superAdmin.token, body: { bill: { type: 'PERCENT', value: 5 }, reason: 'Changed to 5%' } }), 200).data;
    assert.equal(d.dealScope, 'BILL'); assert.equal(d.dealBillType, 'PERCENT');
    assert.equal(d.dealDiscount, money(d.items.reduce((s, i) => s + i.dealDiscount, 0)));
    d.items.forEach((i, k) => assert.ok(Math.abs(i.dealDiscount - bases[k] * 0.05) <= 0.01));
    assert.equal(d.dealHistory.length, 2); assert.equal(d.dealHistory[1].scope, 'BILL');
    // 0 removes it.
    d = expectStatus(await call('PATCH', path, { token: ctx.opsAdmin.token, body: { bill: { type: 'AMOUNT', value: 0 }, reason: 'Removed' } }), 200).data;
    assert.equal(d.dealDiscount, 0); assert.equal(d.dealScope, ''); assert.equal(d.totalAmount, o.totalAmount);
    expectStatus(await call('PATCH', `/orders/${o._id}/cancel`, { token: ref.b.token, body: { reason: 'test done' } }), 200);
  });

  await step('deal discount cannot go below money already paid online; wallet excess goes back', async () => {
    // Wallet order: Asha has ₹35. A big deal leaves less to pay than the wallet covered → excess returned.
    const items = [{ productId: ctx.npk._id, quantity: 1 }];
    const q = expectStatus(await call('POST', '/orders/quote', { token: ref.a.token, body: { items, useWallet: true } }), 200).data;
    const o = expectStatus(await call('POST', '/orders', { token: ref.a.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'COD', useWallet: true, expectedTotal: q.totalAmount } }), 201).data;
    assert.equal(o.walletUsed, 35);
    assert.equal((await walletOf(ref.a.token)).walletBalance, 0);
    const line = o.items[0];
    const base = money(line.lineSubtotal - line.lineDiscount);
    const keep = 10; // the items now cost only ₹10 → ₹25 of the wallet money comes back
    const d = expectStatus(await call('PATCH', `/orders/${o._id}/deal-discount`, { token: ctx.opsAdmin.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: money(base - keep) }], reason: 'Old stock clearance' } }), 200).data;
    assert.equal(d.walletUsed, keep);
    assert.equal(d.totalAmount, money(o.deliveryCharge));
    assert.equal((await walletOf(ref.a.token)).walletBalance, 25);
    // Rejecting returns the rest of the wallet money.
    expectStatus(await call('PATCH', `/orders/${o._id}/reject`, { token: ctx.opsAdmin.token, body: { reason: 'Out of area' } }), 200);
    assert.equal((await walletOf(ref.a.token)).walletBalance, 35);
  });

  const stockOf = async (id) => expectStatus(await call('GET', `/products/${id}`), 200).data.quantityAvailable;
  const lineOf = (o, id) => o.items.find((i) => String(i.productId) === String(id));
  const itemsBase = (o) => money(o.items.reduce((s, i) => s + i.lineSubtotal - i.lineDiscount, 0));

  await step('admin adds / removes products of an order before a partner has it; stock, totals and the bill deal follow', async () => {
    const o = await placeCod(ctx.farmer.token, [{ productId: ctx.npk._id, quantity: 2 }]);
    const path = `/orders/${o._id}/items`;
    const npk0 = await stockOf(ctx.npk._id);
    const bas0 = await stockOf(ctx.basmati._id);
    const unit = lineOf(o, ctx.npk._id).unitPrice;
    // Only order staff, with a reason.
    expectStatus(await call('PATCH', path, { token: ctx.farmer.token, body: { items: [{ productId: ctx.npk._id, quantity: 3 }], reason: 'More' } }), 403);
    expectStatus(await call('PATCH', path, { token: ctx.partnerA.token, body: { items: [{ productId: ctx.npk._id, quantity: 3 }], reason: 'More' } }), 403);
    let r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { items: [{ productId: ctx.npk._id, quantity: 3 }] } });
    expectStatus(r, 400); assert.equal(r.body.code, 'ORDER_REASON_REQUIRED');
    r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { items: [{ productId: ctx.npk._id, quantity: 0 }], reason: 'All gone' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'ORDER_ITEMS_EMPTY');
    r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { items: [{ productId: ctx.npk._id, quantity: 2 }], reason: 'Same' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'ORDER_ITEMS_UNCHANGED');

    // NPK 2 → 3 and Basmati added.
    let d = expectStatus(await call('PATCH', path, { token: ctx.opsAdmin.token, body: { items: [{ productId: ctx.npk._id, quantity: 3 }, { productId: ctx.basmati._id, quantity: 1 }], reason: 'Farmer wants more on call' } }), 200).data;
    assert.equal(d.items.length, 2);
    assert.equal(lineOf(d, ctx.npk._id).quantity, 3);
    assert.equal(lineOf(d, ctx.npk._id).unitPrice, unit, 'kept line keeps its price');
    assert.ok(lineOf(d, ctx.basmati._id));
    assert.equal(await stockOf(ctx.npk._id), npk0 - 1);
    assert.equal(await stockOf(ctx.basmati._id), bas0 - 1);
    assert.equal(d.totalAmount, money(itemsBase(d) + d.deliveryCharge));
    assert.equal(d.expectedCollection, d.totalAmount);
    assert.equal(d.itemHistory.length, 1); assert.equal(d.itemHistory[0].changes.length, 2);

    // 20% on the whole bill, then remove Basmati: still 20% of what is left, Basmati stock back.
    d = expectStatus(await call('PATCH', `/orders/${o._id}/deal-discount`, { token: ctx.opsAdmin.token, body: { bill: { type: 'PERCENT', value: 20 }, reason: '20% deal' } }), 200).data;
    d = expectStatus(await call('PATCH', path, { token: ctx.superAdmin.token, body: { items: [{ productId: ctx.npk._id, quantity: 3 }], reason: 'Basmati not needed' } }), 200).data;
    assert.equal(d.items.length, 1);
    assert.equal(d.dealScope, 'BILL'); assert.equal(d.dealBillType, 'PERCENT');
    assert.ok(Math.abs(d.dealDiscount - itemsBase(d) * 0.2) <= 0.01);
    assert.equal(d.totalAmount, money(itemsBase(d) - d.dealDiscount + d.deliveryCharge));
    assert.equal(await stockOf(ctx.basmati._id), bas0);
    // Farmer sees the new products but not who changed them.
    const fv = expectStatus(await call('GET', `/orders/${o._id}`, { token: ctx.farmer.token }), 200).data;
    assert.equal(fv.items.length, 1); assert.equal(fv.totalAmount, d.totalAmount); assert.equal(fv.itemHistory, undefined);

    // Still editable once approved; closed once a partner has it.
    await approve(o._id);
    expectStatus(await call('PATCH', path, { token: ctx.opsAdmin.token, body: { items: [{ productId: ctx.npk._id, quantity: 2 }], reason: 'One less' } }), 200);
    expectStatus(await call('PUT', '/auth/me', { token: ctx.partnerA.token, body: { online: true } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 200);
    r = await call('PATCH', path, { token: ctx.opsAdmin.token, body: { items: [{ productId: ctx.npk._id, quantity: 5 }], reason: 'Too late' } });
    expectStatus(r, 409); assert.equal(r.body.code, 'ORDER_EDIT_CLOSED');
    expectStatus(await call('PATCH', `/orders/${o._id}/release`, { token: ctx.opsAdmin.token, body: { reason: 'test done' } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/cancel`, { token: ctx.opsAdmin.token, body: { reason: 'test done' } }), 200);
    assert.equal(await stockOf(ctx.npk._id), npk0 + 2, 'all stock back after cancel');
  });

  await step('admin places a phone order for a farmer (existing or new): COD, approved straight away, deal applied, deliverable', async () => {
    const farmerId = ctx.farmer.data._id;
    const items = [{ productId: ctx.npk._id, quantity: 2 }, { productId: ctx.basmati._id, quantity: 1 }];
    expectStatus(await call('POST', '/orders/admin', { token: ctx.farmer.token, body: { farmerId, items } }), 403);
    expectStatus(await call('POST', '/orders/admin', { token: ctx.partnerA.token, body: { farmerId, items } }), 403);
    expectStatus(await call('POST', '/orders/admin', { token: ctx.opsAdmin.token, body: { farmerId: '64b000000000000000000000', items } }), 404);

    const o = expectStatus(await call('POST', '/orders/admin', { token: ctx.opsAdmin.token, body: { farmerId, items, deal: { type: 'PERCENT', value: 20 }, note: 'Ordered on phone, 20% agreed' } }), 201).data;
    assert.equal(o.status, 'APPROVED'); assert.equal(o.paymentMethod, 'COD');
    assert.equal(o.placedByAdmin, true); assert.equal(o.walletUsed, 0);
    assert.equal(o.dealScope, 'BILL');
    assert.ok(Math.abs(o.dealDiscount - itemsBase(o) * 0.2) <= 0.01);
    assert.equal(o.totalAmount, money(itemsBase(o) - o.dealDiscount + o.deliveryCharge));
    assert.ok(o.deliveryAddress.length > 3, 'farmer address used');
    // The farmer sees it in their list, without staff details.
    const mine = expectStatus(await call('GET', '/orders', { token: ctx.farmer.token }), 200).data;
    const seen = mine.find((x) => x._id === o._id);
    assert.ok(seen); assert.equal(seen.placedByName, undefined);
    // A partner picks it from the pool and delivers it for the discounted amount.
    expectStatus(await call('PUT', '/auth/me', { token: ctx.partnerA.token, body: { online: true } }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/accept`, { token: ctx.partnerA.token }), 200);
    expectStatus(await call('PATCH', `/orders/${o._id}/pickup`, { token: ctx.partnerA.token }), 200);
    const done = expectStatus(await call('PATCH', `/orders/${o._id}/deliver`, { token: ctx.partnerA.token, body: { amountCollected: o.totalAmount } }), 200).data;
    assert.equal(done.paymentStatus, 'PAID');

    // New farmer created by the admin, then a phone order for them.
    const p = phone();
    const nf = expectStatus(await call('POST', '/farmers', { token: ctx.opsAdmin.token, body: { phoneNumber: p, username: `ph_${rnd()}`, name: 'Phone Farmer', password: 'temp1234', confirmPassword: 'temp1234', village: 'Rampur' } }), 201).data;
    const o2 = expectStatus(await call('POST', '/orders/admin', { token: ctx.opsAdmin.token, body: { farmerId: nf._id, items: [{ productId: ctx.npk._id, quantity: 1 }], deliveryAddress: 'Near temple, Rampur' } }), 201).data;
    assert.equal(o2.farmerPhone, p); assert.equal(o2.dealDiscount || 0, 0); assert.equal(o2.status, 'APPROVED');
    expectStatus(await call('PATCH', `/orders/${o2._id}/cancel`, { token: ctx.opsAdmin.token, body: { reason: 'test done' } }), 200);
  });

  await step('deal discount is refused when it would drop the total below a QR payment already made', async () => {
    const items = [{ productId: ctx.npk._id, quantity: 1 }];
    const q = expectStatus(await call('POST', '/orders/quote', { token: ref.b.token, body: { items } }), 200).data;
    const paid = money(q.totalAmount - 5);
    const o = expectStatus(await call('POST', '/orders', { token: ref.b.token, body: { items, deliveryAddress: 'Farm', paymentMethod: 'ONLINE', paymentReference: utr12(), paidAmount: paid } }), 201).data;
    const line = o.items[0];
    const r = await call('PATCH', `/orders/${o._id}/deal-discount`, { token: ctx.opsAdmin.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: 10 }], reason: 'Try a deal' } });
    expectStatus(r, 400); assert.equal(r.body.code, 'DEAL_DISCOUNT_PAID');
    const ok = expectStatus(await call('PATCH', `/orders/${o._id}/deal-discount`, { token: ctx.opsAdmin.token, body: { lines: [{ productId: line.productId, type: 'AMOUNT', value: 5 }], reason: 'Small deal' } }), 200).data;
    assert.equal(ok.totalAmount, paid);
    assert.equal(ok.expectedCollection, 0);
  });

  await step('admin can add the referral code when creating a farmer; Super Admin can cancel a fake referral', async () => {
    const p = phone();
    const f = expectStatus(await call('POST', '/farmers', { token: ctx.opsAdmin.token, body: { phoneNumber: p, username: `ref_${rnd()}`, name: 'Chandu Offline', password: 'secret1', confirmPassword: 'secret1', referralCode: ref.a.code } }), 201).data;
    const row = expectStatus(await call('GET', `/referrals?q=${p}`, { token: ctx.superAdmin.token }), 200).data[0];
    assert.equal(row.referredId, f._id);
    assert.equal(row.createdByRole, 'ADMIN');
    expectStatus(await call('PATCH', `/referrals/${row._id}/cancel`, { token: ctx.opsAdmin.token, body: { reason: 'Fake' } }), 403);
    const c = expectStatus(await call('PATCH', `/referrals/${row._id}/cancel`, { token: ctx.superAdmin.token, body: { reason: 'Same person, second number' } }), 200).data;
    assert.equal(c.status, 'CANCELLED');
    expectStatus(await call('PATCH', `/referrals/${row._id}/cancel`, { token: ctx.superAdmin.token, body: { reason: 'Again' } }), 409);
    // Its delivery pays nothing.
    const chandu = await login(p, 'secret1');
    const before = (await walletOf(ref.a.token)).walletBalance;
    await deliverAll(await placeCod(chandu.token));
    assert.equal((await walletOf(ref.a.token)).walletBalance, before);
  });

  await step('Super Admin can switch refer & earn off and change the reward', async () => {
    expectStatus(await call('PUT', '/settings', { token: ctx.superAdmin.token, body: { referralReward: 75 } }), 200);
    let pub = expectStatus(await call('GET', '/settings/public'), 200).data;
    assert.equal(pub.referralReward, 75);
    expectStatus(await call('PUT', '/settings', { token: ctx.superAdmin.token, body: { referralEnabled: false } }), 200);
    const r = (await newFarmer('Late Joiner', { referralCode: ref.a.code })).res;
    expectStatus(r, 400); assert.equal(r.body.code, 'REFERRAL_DISABLED');
    expectStatus(await call('PUT', '/settings', { token: ctx.superAdmin.token, body: { referralEnabled: true, referralReward: 50 } }), 200);
    pub = expectStatus(await call('GET', '/settings/public'), 200).data;
    assert.equal(pub.referralEnabled, true);
  });

  await step('Excel export has the referral and wallet sheets', async () => {
    const link = expectStatus(await call('POST', '/reports/export-link', { token: ctx.superAdmin.token, body: {} }), 200).data;
    const res = await fetch(link.url.startsWith('http') ? link.url : `${API.replace(/\/api$/, '')}${link.url}`);
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    assert.ok(wb.getWorksheet('Referrals'), 'Referrals sheet');
    assert.ok(wb.getWorksheet('Wallet ledger'), 'Wallet ledger sheet');
    assert.ok(wb.getWorksheet('Referrals').rowCount >= 3);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  process.exit(failures.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
