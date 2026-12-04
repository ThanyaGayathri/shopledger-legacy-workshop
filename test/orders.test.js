const assert = require('node:assert/strict');
const test = require('node:test');
const orders = require('../lib/orders');

const db = {
  orders: [
    { id: 1004, date: '30/01/2022' },
    { id: 1001, date: '28/12/2021' },
    { id: 1008, date: '15/03/2022' },
    { id: 1005, date: '02/02/2022' },
    { id: 1007, date: '04/03/2022' }
  ]
};

function orderIds(filters) {
  return orders.list(db, filters).map(order => order.id);
}

test('lists newest orders first across days, months, and years', () => {
  assert.deepEqual(orderIds(), [1008, 1007, 1005, 1004, 1001]);
  assert.equal(orders.list(db)[0].date, '15/03/2022');
});

test('includes both date range boundaries and sorts the matches newest first', () => {
  assert.deepEqual(orderIds({ from: '2022-01-30', to: '2022-03-04' }), [1007, 1005, 1004]);
  assert.deepEqual(orderIds({ from: '2022-02-02', to: '2022-02-02' }), [1005]);
});

test('supports either date boundary on its own across calendar years', () => {
  assert.deepEqual(orderIds({ from: '2022-02-02' }), [1008, 1007, 1005]);
  assert.deepEqual(orderIds({ to: '2022-01-30' }), [1004, 1001]);
});

test('returns no orders when the date range falls between orders', () => {
  assert.deepEqual(orderIds({ from: '2022-02-10', to: '2022-02-16' }), []);
});
