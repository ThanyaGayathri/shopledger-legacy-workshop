const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const appPath = require.resolve('../server');
const storePath = require.resolve('../lib/store');

async function worker(t, disposablePath) {
  const workerScript = `
    const store = require(process.argv[2]);
    Object.assign(require(process.argv[1]), store);
    const config = require(require('node:path').join(require('node:path').dirname(process.argv[3]), 'config'));
    const app = require(process.argv[3]);
    const server = require('node:http').createServer((req, res) => {
      if (req.headers['x-fixture-drop-response'] === 'yes') {
        res.end = () => req.socket.destroy();
      }
      app(req, res);
    });
    server.listen(0, '127.0.0.1', () => {
      process.send(server.address().port);
    });
    process.on('message', command => {
      if (command === 'pause after read') {
        const normalRead = store.read;
        store.read = function () {
          store.read = normalRead;
          const snapshot = normalRead();
          process.send('holding lock');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
          return snapshot;
        };
        process.send('armed');
        return;
      }
      config.tax.hsnSlabs['1006'] = 28;
      config.coupons.WELCOME.value = 25;
      process.send('configured');
    });
  `;
  const child = spawn(process.execPath, ['-e', workerScript, storePath, disposablePath, appPath], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const [port] = await Promise.race([
    once(child, 'message'),
    closed.then(([code]) => { throw new Error('Fixture server exited (' + code + ')'); })
  ]);
  const base = 'http://127.0.0.1:' + port;

  return {
    async request(url, body, key, extraHeaders = {}) {
      const options = body === undefined ? {} : {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { 'Idempotency-Key': key } : {}),
          ...extraHeaders
        },
        body: JSON.stringify(body)
      };
      const response = await fetch(base + url, { ...options, signal: AbortSignal.timeout(5000) });
      const contentType = response.headers.get('content-type') || '';
      return {
        status: response.status,
        data: contentType.includes('application/json') ? await response.json() : await response.text()
      };
    },
    async pauseAfterNextTransactionRead() {
      const armed = once(child, 'message');
      child.send('pause after read');
      assert.equal((await armed)[0], 'armed');
    },
    async waitForLock() {
      assert.equal((await once(child, 'message'))[0], 'holding lock');
    },
    async changeConfiguration() {
      const reply = once(child, 'message');
      child.send('change config');
      assert.equal((await reply)[0], 'configured');
    }
  };
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-409-'));
  const disposablePath = path.join(dir, 'lib', 'store.js');
  fs.mkdirSync(path.dirname(disposablePath));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.copyFileSync(storePath, disposablePath);
  const db = require(disposablePath);
  db.write({
    products: [
      { id: 1, name: 'Rice', hsn: '1006', price: 50.05, stock: 30, gstRate: 12 },
      { id: 2, name: 'Tea', hsn: '1006', price: 50.05, stock: 30, gstRate: 0 },
      { id: 3, name: 'Flour', hsn: '1006', price: 50.05, stock: 30 }
    ],
    customers: [
      { id: 1, name: 'Asha', creditLimit: 500, openingBalance: 80 },
      { id: 2, name: 'Priya', creditLimit: 0 },
      { id: 3, name: 'Chitra', openingBalance: 4950 }
    ]
  });
  const a = await worker(t, disposablePath);
  const b = await worker(t, disposablePath);
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return { a, b, db, dir };
}

function businessState(db) {
  const { transactions, ...state } = db.read();
  return state;
}

const checkout = { items: [{ id: 1, qty: 1 }], paymentMode: 'khata', customerId: 1 };

test('a checkout commits once when the connection drops before the response', { timeout: 15000 }, async t => {
  const { a, b, db } = await fixture(t);
  const url = '/api/orders';
  await assert.rejects(
    a.request(url, checkout, 'lost-response', { 'x-fixture-drop-response': 'yes' }),
    error => error.cause?.code === 'UND_ERR_SOCKET'
  );
  const committed = db.read();
  assert.equal(committed.orders.length, 1);
  assert.equal(committed.products[0].stock, 29);
  assert.equal(committed.customers[0].totalBilled, 56.06);
  assert.deepEqual(await b.request(url, checkout, 'lost-response'), { status: 201, data: committed.orders[0] });
  assert.deepEqual(db.read(), committed);
});

test('concurrent checkouts and deliveries share one commit across processes, without losing other orders', { timeout: 15000 }, async t => {
  const { a, b, db, dir } = await fixture(t);
  const pending = { ...checkout, status: 'pending' };
  await a.pauseAfterNextTransactionRead();
  const firstOrder = a.request('/api/orders', pending, 'order-a');
  await a.waitForLock();
  assert.equal(db.read().orders.length, 0);
  const rush = await Promise.all([
    firstOrder,
    b.request('/api/orders', pending, 'order-a'),
    b.request('/api/orders', checkout, 'order-b'),
    a.request('/api/orders', checkout, 'order-c')
  ]);
  assert.deepEqual(rush.map(result => result.status), [201, 201, 201, 201]);
  const order = rush[0].data;
  assert.deepEqual(rush[1].data, order);
  assert.equal(new Set(rush.map(result => result.data.id)).size, 3);

  const committed = db.read();
  assert.equal(committed.products[0].stock, 27);
  assert.equal(committed.customers[0].totalBilled, 168.18);
  assert.equal(committed.auditLog.length, 3);
  assert.equal((await b.request('/api/orders', { ...pending, coupon: 'WELCOME' }, 'order-a')).status, 409);
  assert.deepEqual(db.read(), committed);

  const dispatchUrl = '/api/orders/' + order.id + '/dispatch';
  const dispatched = await Promise.all([a.request(dispatchUrl, {}), b.request(dispatchUrl, {})]);
  assert.deepEqual(dispatched.map(result => result.status), [200, 200]);
  assert.equal(dispatched[0].data.status, 'completed');
  assert.deepEqual(dispatched[1].data, dispatched[0].data);
  assert.equal(db.read().products[0].stock, 27);
  assert.equal(db.read().auditLog.filter(entry => entry.action === 'ORDER_DISPATCHED').length, 1);
  assert.deepEqual((await a.request('/api/orders', pending, 'order-a')).data, order);
  assert.equal((await a.request('/api/orders/' + rush[2].data.id + '/dispatch', {})).status, 409);
  assert.equal((await b.request('/api/orders/0/dispatch', {})).status, 404);
  assert.equal((await a.request('/api/orders/' + order.id + '/cancel', {})).status, 200);
  assert.equal((await b.request(dispatchUrl, {})).status, 409);
  assert.equal(db.read().products[0].stock, 28);
  assert.equal(db.read().customers[0].totalBilled, 112.12);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'data')), ['db.json']);
});

test('preview and checkout reject bad quantities, statuses and credit violations before changing data', { timeout: 15000 }, async t => {
  const { a, db } = await fixture(t);
  const before = businessState(db);
  let attempt = 0;
  for (const qty of [0, -1, 1.5, '1.5', '1e1', '1abc', null, true, [], undefined, Number.MAX_SAFE_INTEGER + 1]) {
    const items = [{ id: 1, qty }];
    const preview = await a.request('/api/pricing/preview', { items });
    const order = await a.request('/api/orders', { ...checkout, items }, 'invalid-quantity-' + attempt++);
    assert.equal(preview.status, 400, String(qty));
    assert.deepEqual(order, preview);
  }

  for (const status of ['cancelled', 'dispatched', '', null, false]) {
    assert.match((await a.request('/api/orders', { ...checkout, status }, 'invalid-status-' + attempt++)).data.error, /Initial order status/);
  }
  assert.equal((await a.request('/api/orders', checkout)).status, 400);
  const customers = (await a.request('/api/customers')).data.customers;
  assert.equal(customers[1].creditLimit, 0);
  assert.equal(customers[2].creditLimit, 5000);
  for (const customerId of [2, 3]) {
    const outcome = await a.request('/api/orders', { ...checkout, customerId }, 'credit-check-' + customerId);
    assert.equal(outcome.status, 409);
    assert.match(outcome.data.error, /credit limit exceeded/);
  }
  assert.deepEqual(businessState(db), before);
  const valid = await a.request('/api/orders', { ...checkout, items: [{ id: 1, qty: '1' }] }, 'valid-quantity');
  assert.equal(valid.status, 201);
  assert.equal(valid.data.items[0].qty, 1);
});

test('settlement retries replay a single paisa-accurate receipt and reject conflicting payloads', { timeout: 15000 }, async t => {
  const { a, b, db } = await fixture(t);
  const url = '/api/customers/1/settle';
  const before = businessState(db);
  assert.equal((await a.request(url, { amount: 0.004 }, 'invalid-payment')).status, 400);
  assert.equal((await a.request(url, { amount: '0.01' })).status, 400);
  assert.deepEqual(businessState(db), before);

  const [first, retry] = await Promise.all([
    a.request(url, { amount: '0.01', mode: 'upi' }, 'payment'),
    b.request(url, { mode: 'upi', amount: '0.01' }, 'payment')
  ]);
  assert.equal(first.status, 201);
  assert.deepEqual(retry, first);
  assert.equal(first.data.settlement.amount, 0.01);
  assert.equal(first.data.customer.totalSettled, 0.01);
  assert.equal(first.data.customer.balance, 79.99);
  assert.equal((await b.request(url, { amount: '0.02' }, 'payment')).status, 409);
  assert.equal((await b.request('/api/customers/3/settle', { amount: '0.01' }, 'payment')).status, 409);
  assert.equal(db.read().settlements.length, 1);
  assert.equal(db.read().customers[0].totalSettled, 0.01);

  const declined = await b.request(url, { amount: '81' }, 'over-limit');
  assert.equal(declined.status, 400);
  assert.equal((await a.request('/api/orders', checkout, 'add-balance')).status, 201);
  assert.deepEqual(await a.request(url, { amount: '81' }, 'over-limit'), declined);
  assert.equal(db.read().settlements.length, 1);
  assert.equal((await b.request(url, { amount: '81' }, 'new-attempt')).status, 201);
});

test('catalog, preview and the saved invoice agree on GST and deterministic coupon allocation', { timeout: 15000 }, async t => {
  const { a, db } = await fixture(t);
  const json = { items: [{ id: 1, qty: 1 }, { id: 2, qty: 1 }], coupon: 'WELCOME' };
  const catalog = await a.request('/api/products');
  assert.deepEqual(catalog.data.map(product => product.gstPercent), [12, 0, 5]);
  const preview = (await a.request('/api/pricing/preview', json)).data.totals;
  assert.equal(preview.discount, 5.01);
  assert.deepEqual(preview.lines.map(line => line.discount), [2.51, 2.50]);
  assert.deepEqual(preview.lines.map(line => line.gstPercent), [12, 0]);

  const created = await a.request('/api/orders', json, 'gst');
  assert.equal(created.status, 201);
  assert.equal(created.data.tax, preview.tax);
  assert.equal(created.data.total, preview.total);
  assert.deepEqual(created.data.items.map(line => line.gstRate), [0.12, 0]);
  assert.deepEqual(db.read().orders[0].pricingSnapshot, preview);

  const fallback = await a.request('/api/orders', { items: [{ id: 3, qty: 1 }] }, 'hsn');
  assert.equal(fallback.data.items[0].gstRate, 0.05);
  const url = '/orders/' + created.data.id + '/invoice';
  const fallbackUrl = '/orders/' + fallback.data.id + '/invoice';
  const original = await a.request(url);
  const originalFallback = await a.request(fallbackUrl);
  assert.match(original.data, /12%/);
  assert.match(originalFallback.data, /5%/);
  await a.changeConfiguration();
  assert.deepEqual(await a.request(url), original);
  assert.deepEqual(await a.request(fallbackUrl), originalFallback);
  const updated = await a.request('/api/products');
  assert.equal(updated.data[2].gstPercent, 28);
});

test('legacy invoice records retain their original per-line rounding without a pricing snapshot', () => {
  const invoice = require('../lib/invoice');
  const totals = invoice.computeInvoiceFigures({
    coupon: 'WELCOME',
    items: [
      { name: 'Rice', hsn: '1006', price: 50.05, qty: 1 },
      { name: 'Tea', gstRate: 0.10, price: 50.05, qty: 1 }
    ]
  });
  assert.equal(totals.discount, 5.01);
  assert.deepEqual(totals.rows.map(row => row.lineTax), [2.38, 4.75]);
});
