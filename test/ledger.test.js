const assert = require('node:assert/strict');
const test = require('node:test');
const ledger = require('../lib/ledger');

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
