const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ledger = require('../lib/ledger');
const store = require('../lib/store');
const router = require('../routes/customers');

function account(totalSettled = 1200) {
  return {
    customers: [{ id: 1, openingBalance: 450, totalBilled: 1982.01, totalSettled }],
    settlements: [{ id: 1, customerId: 1, amount: 1200 }],
    nextSettlementId: 2
  };
}

test('adds string payments numerically and keeps receipts through exact payoff', () => {
  const db = account();
  const partial = ledger.recordSettlement(db, 1, '500');
  assert.equal(partial.ok, true);
  assert.equal(partial.settlement.amount, 500);
  assert.equal(partial.customer.totalSettled, 1700);
  assert.equal(partial.customer.balance, 732.01);

  assert.equal(ledger.recordSettlement(db, 1, 732.01).ok, true);
  const [customer] = ledger.listCustomers(db);
  assert.equal(customer.totalSettled, 2432.01);
  assert.equal(customer.balance, 0);
  assert.deepEqual(db.settlements.map(receipt => receipt.amount), [732.01, 500, 1200]);
});

test('rejects invalid amounts and overpayments without changing the ledger', () => {
  const db = account();
  for (const amount of ['', '500xyz', '0.001', '1e2', 0, -1, true, Infinity, '200000']) {
    assert.equal(ledger.recordSettlement(db, 1, amount).ok, false, String(amount));
    assert.deepEqual(db, account());
  }
});

test('requires reconciliation of a concatenated total and preserves its receipts', () => {
  const db = account('1200500200000');
  assert.match(ledger.recordSettlement(db, 1, '500').error, /reconciliation/);
  assert.deepEqual(db, account('1200500200000'));
});

test('preserves a two-paise payment when decimal addition would round it up', () => {
  const db = account(40000000000000);
  db.customers[0].openingBalance = 0;
  db.customers[0].totalBilled = 40000000000000.05;

  const result = ledger.recordSettlement(db, 1, '0.02');
  assert.equal(result.ok, true);
  assert.equal(result.customer.totalSettled, 40000000000000.02);
  assert.equal(result.customer.balance, 0.03);
});

test('persists Meera’s consecutive payments and returns exact balances after refresh', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-khata-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const storePath = path.join(directory, 'lib', 'store.js');
  fs.mkdirSync(path.dirname(storePath));
  fs.mkdirSync(path.join(directory, 'data'));
  fs.copyFileSync(require.resolve('../lib/store'), storePath);
  const disposableStore = require(storePath);
  const db = account();
  db.customers[0].name = 'Meera Joshi';
  disposableStore.write(db);
  t.mock.method(store, 'read', disposableStore.read);
  t.mock.method(store, 'transaction', disposableStore.transaction);

  function request(method, url, body) {
    return new Promise((resolve, reject) => {
      const response = {
        statusCode: 200,
        set() {},
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(data) {
          resolve({ status: this.statusCode, data });
        }
      };
      router.handle({ method, url, body, headers: { 'idempotency-key': require('node:crypto').randomUUID() } }, response, error => {
        reject(error || new Error('No route matched ' + url));
      });
    });
  }

  const settleUrl = '/customers/1/settle';
  for (const [amount, totalSettled, balance] of [
    ['500', 1700, 732.01],
    ['.10', 1700.10, 731.91],
    ['0.20', 1700.30, 731.71],
    ['731.71', 2432.01, 0]
  ]) {
    const posted = await request('POST', settleUrl, { amount });
    assert.equal(posted.status, 201);
    assert.equal(posted.data.settlement.amount, Number(amount));
    for (const customer of [posted.data.customer, disposableStore.read().customers[0],
      (await request('GET', '/customers')).data.customers[0]]) {
      assert.equal(customer.totalSettled, totalSettled);
      assert.equal(customer.balance, balance);
    }
  }

  const { transactions: previousAttempts, ...before } = disposableStore.read();
  const rejected = await request('POST', settleUrl, { amount: '0.01' });
  assert.equal(rejected.status, 400);
  const { transactions: currentAttempts, ...after } = disposableStore.read();
  assert.deepEqual(after, before);
  assert.equal(Object.keys(currentAttempts).length, Object.keys(previousAttempts).length + 1);
  const refreshed = await request('GET', '/customers');
  assert.deepEqual(refreshed.data.settlements.map(receipt => receipt.amount), [731.71, 0.20, 0.10, 500, 1200]);
});
