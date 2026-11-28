const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const router = require('../routes/orders');
const store = require('../lib/store');

function orderDesk(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-'));
  const storePath = path.join(directory, 'lib', 'store.js');
  const dbFile = path.join(directory, 'data', 'db.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.dirname(storePath));
  fs.mkdirSync(path.dirname(dbFile));
  fs.copyFileSync(require.resolve('../lib/store'), storePath);
  const disposableStore = require(storePath);
  disposableStore.write({
    products: [
      { id: 1, name: 'Rice', hsn: '1006', price: 100, stock: 1 },
      { id: 2, name: 'Tea', hsn: '0902', price: 150, stock: 5, reserved: 3 }
    ],
    customers: [{ id: 1, name: 'Account customer', creditLimit: 1000, totalBilled: 0, balance: 0 }]
  });
  t.mock.method(store, 'transaction', disposableStore.transaction);

  return {
    dbFile,
    read() {
      const { transactions, ...state } = disposableStore.read();
      return state;
    },
    post(url, body) {
      return new Promise((resolve, reject) => {
        const response = {
          statusCode: 200,
          set() {},
          status(code) {
            this.statusCode = code;
            return this;
          },
          json(data) {
            resolve({ status: this.statusCode, body: data });
          }
        };
        router.handle({ method: 'POST', url, body, headers: { 'idempotency-key': require('node:crypto').randomUUID() } }, response, err => {
          reject(err || new Error('No route matched ' + url));
        });
      });
    }
  };
}

test('rejects purchases exceeding sellable stock, including repeat lines and reserved units', async t => {
  const desk = orderDesk(t);
  const before = desk.read();
  for (const items of [
    [{ id: 1, qty: 2 }],
    [{ id: 2, qty: 3 }],
    [{ id: 2, qty: 2 }, { id: '2', qty: 1 }]
  ]) {
    const response = await desk.post('/orders', { items });
    assert.equal(response.status, 409);
    assert.match(response.body.error, /is out of stock/);
    assert.deepEqual(desk.read(), before);
  }
});

test('sells the exact sellable stock and restores every item of a pending order once', async t => {
  const desk = orderDesk(t);
  const before = desk.read();
  const sale = await desk.post('/orders', {
    status: 'pending',
    coupon: 'WELCOME',
    items: [{ id: 1, qty: 1 }, { id: 2, qty: 2 }]
  });
  assert.equal(sale.status, 201);
  assert.equal(sale.body.status, 'pending');
  assert.equal(sale.body.discount, 20);
  assert.deepEqual(desk.read().products.map(product => product.stock), [0, 3]);
  assert.equal(desk.read().products[1].reserved, 3);
  assert.equal((await desk.post('/orders', { items: [{ id: 2, qty: 1 }] })).status, 409);

  const route = '/orders/' + sale.body.id + '/cancel';
  const cancelled = await desk.post(route, { reason: 'Returned' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'cancelled');
  const after = desk.read();
  assert.deepEqual(after.products, before.products);
  assert.deepEqual(after.orders, [cancelled.body]);
  assert.equal(after.auditLog[0].action, 'ORDER_CANCELLED');

  const repeated = await desk.post(route, {});
  assert.equal(repeated.status, 400);
  assert.match(repeated.body.error, /already cancelled/);
  assert.deepEqual(desk.read(), after);
});

test('a failed cancellation leaves stock, order status, Khata and audit unchanged and can be retried', async t => {
  const desk = orderDesk(t);
  const sale = await desk.post('/orders', {
    paymentMode: 'khata',
    customerId: 1,
    items: [{ id: 1, qty: 1 }]
  });
  assert.equal(sale.status, 201);
  const before = desk.read();
  assert.equal(before.customers[0].balance, sale.body.total);
  const route = '/orders/' + sale.body.id + '/cancel';
  const rename = t.mock.method(fs, 'renameSync', () => {
    throw new Error('Could not replace database');
  });
  await assert.rejects(desk.post(route, {}), /Could not replace database/);
  rename.mock.restore();

  assert.deepEqual(desk.read(), before);
  assert.deepEqual(fs.readdirSync(path.dirname(desk.dbFile)), ['db.json']);
  assert.equal((await desk.post(route, {})).status, 200);
  const after = desk.read();
  assert.equal(after.products[0].stock, 1);
  assert.equal(after.customers[0].balance, 0);
});
