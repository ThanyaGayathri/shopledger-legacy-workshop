const assert = require('node:assert/strict');
const test = require('node:test');
const coupons = require('../lib/coupons');
const invoice = require('../lib/invoice');
const ledger = require('../lib/ledger');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

test('an uncouponed 18% HSN order agrees with the billed total', () => {
  const items = [{ id: 1, name: 'Tea', sku: 'TEA', hsn: '0902', price: 50, qty: 2 }];
  const billed = pricing.computeTotals(items, '');
  assert.deepEqual(billed, {
    subtotal: 100, discount: 0, taxable: 100, tax: 18, cgst: 9, sgst: 9, total: 118,
    lines: [{
      id: 1, name: 'Tea', hsn: '0902', gstPercent: 18,
      gross: 100, discount: 0, taxable: 100, tax: 18, net: 118
    }]
  });

  const order = { ...billed, items };
  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 100, discount: 0, tax: 18, cgst: 9, sgst: 9, total: 118,
    rows: [{
      name: 'Tea', sku: 'TEA', hsn: '0902', qty: 2, price: 50,
      gstPercent: 18, line: 100, lineTax: 18
    }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('printed figures and reconciliation match a mixed-HSN Khata bill with a capped coupon', () => {
  const db = { nextOrderId: 1, orders: [], customers: [{ id: 1, name: 'Buyer', creditLimit: 5000 }] };
  const items = [
    { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 500, qty: 2 },
    { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 1000, qty: 1 }
  ];
  const coupon = coupons.normalizeCode(' save10 ');
  assert.equal(coupons.validate(coupon, pricing.subtotal(items)).valid, true);
  const billed = pricing.computeTotals(items, coupon);
  assert.deepEqual(billed, {
    subtotal: 2000, discount: 150, taxable: 1850, tax: 157.25,
    cgst: 78.63, sgst: 78.62, total: 2007.25,
    lines: [
      { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 1000,
        discount: 75, taxable: 925, tax: 46.25, net: 971.25 },
      { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12, gross: 1000,
        discount: 75, taxable: 925, tax: 111, net: 1036 }
    ]
  });
  assert.equal(ledger.chargeOrderToKhata(db, 1, billed.total).ok, true);
  assert.equal(db.customers[0].totalBilled, 2007.25);
  assert.equal(db.customers[0].balance, 2007.25);

  orders.add(db, {
    date: '2024-01-02', customer: 'Buyer', customerId: 1, paymentMode: 'khata',
    items, coupon, ...billed
  });
  const stored = orders.get(db, '1');
  assert.equal(stored.total, 2007.25);
  assert.equal(stored.tax, 157.25);
  assert.equal(stored.discount, 150);
  assert.deepEqual(invoice.computeInvoiceFigures(stored), {
    subtotal: 2000, discount: 150, tax: 157.25, cgst: 78.63, sgst: 78.62, total: 2007.25,
    rows: [
      { name: 'Rice', sku: 'RICE', hsn: '1006', qty: 2, price: 500,
        gstPercent: 5, line: 1000, lineTax: 46.25 },
      { name: 'Ghee', sku: 'GHEE', hsn: '0405', qty: 1, price: 1000,
        gstPercent: 12, line: 1000, lineTax: 111 }
    ]
  });

  const html = invoice.render(stored);
  assert.ok(html.includes('<td class="r">5%</td><td class="r">₹46.25</td>'));
  assert.ok(html.includes('<td class="r">12%</td><td class="r">₹111.00</td>'));
  assert.ok(html.includes('<td>CGST + SGST (Total GST)</td><td class="r">₹157.25</td>'));
  assert.ok(html.includes('Coupon Discount (SAVE10)</td><td class="r" style="color:#16a34a">-₹150.00'));
  assert.ok(html.includes('<td>Invoice Total</td><td class="r">₹2007.25</td>'));
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  assert.deepEqual(reports.getGstReconciliation(db), {
    totalChecked: 1, mismatchCount: 0, totalDelta: 0,
    rows: [{
      orderId: 1, date: '2024-01-02', customer: 'Buyer', coupon: 'SAVE10',
      ledgerSubtotal: 2000, ledgerDiscount: 150, ledgerTax: 157.25, ledgerTotal: 2007.25,
      invoiceDiscount: 150, invoiceTax: 157.25, invoiceTotal: 2007.25, delta: 0, matched: true
    }]
  });
});

test('printed invoice matches the billed total and per-line GST for a capped coupon', () => {
  const items = [
    { name: 'Rice', hsn: '1006', price: 500, qty: 2 },
    { name: 'Ghee', hsn: '0405', price: 1000, qty: 1 }
  ];
  const order = {
    id: 1001, items, coupon: 'SAVE10', subtotal: 2000, discount: 150, tax: 157.25, total: 2007.25
  };
  const printed = invoice.computeInvoiceFigures(order);
  assert.deepEqual({
    discount: printed.discount, tax: printed.tax, cgst: printed.cgst, sgst: printed.sgst,
    total: printed.total, lines: printed.rows.map(row => [row.gstPercent, row.lineTax])
  }, {
    discount: 150, tax: 157.25, cgst: 78.63, sgst: 78.62,
    total: 2007.25, lines: [[5, 46.25], [12, 111]]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('a flat coupon reduces taxable value at checkout and on the invoice', () => {
  const items = [{ name: 'Tea', hsn: '0902', price: 300, qty: 1 }];
  const coupon = 'FLAT50';
  const billed = pricing.computeTotals(items, coupon);
  const printed = invoice.computeInvoiceFigures({ items, coupon });
  assert.deepEqual([billed.discount, billed.taxable, billed.tax, billed.total], [50, 250, 45, 295]);
  assert.deepEqual([printed.discount, printed.tax, printed.total], [50, 45, 295]);
});

test('invoice and checkout resolve legacy GST rates the same way', () => {
  const cases = [
    { gstRate: 0, expected: [0, 0] },
    { gstRate: 0.05, expected: [5, 5] },
    { gstRate: 5, expected: [5, 5] },
    { gstRate: '5', expected: [18, 18] }
  ];
  for (const { gstRate, expected } of cases) {
    const items = [{ name: 'Legacy item', price: 100, qty: 1, gstRate }];
    const [billedLine] = pricing.computeTotals(items, '').lines;
    const [invoiceLine] = invoice.computeInvoiceFigures({ items }).rows;
    const label = `gstRate ${JSON.stringify(gstRate)}`;
    assert.deepEqual([billedLine.gstPercent, billedLine.tax], expected, label);
    assert.deepEqual([invoiceLine.gstPercent, invoiceLine.lineTax], expected, label);
  }
});

test('invoice tax sums rounded line taxes like checkout', () => {
  const items = [
    { name: 'Sample A', price: 0.03, qty: 1 },
    { name: 'Sample B', price: 0.03, qty: 1 }
  ];
  const billed = pricing.computeTotals(items, '');
  const order = { ...billed, items };
  const printed = invoice.computeInvoiceFigures(order);
  assert.deepEqual(billed.lines.map(line => line.tax), [0.01, 0.01]);
  assert.deepEqual(printed.rows.map(row => row.lineTax), [0.01, 0.01]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.08]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('CURRENT BEHAVIOUR: the report flags a GST-only mismatch without a printed notice', () => {
  const order = {
    id: 1, items: [{ name: 'Tea', price: 100, qty: 1 }],
    subtotal: 100, discount: 0, tax: 17.99, total: 118
  };
  const db = { orders: [order, { ...order, id: 2, status: 'cancelled' }] };
  const result = reports.getGstReconciliation(db);
  assert.deepEqual(
    [result.totalChecked, result.mismatchCount, result.totalDelta],
    [1, 1, 0]
  );
  const [row] = result.rows;
  assert.deepEqual([row.orderId, row.ledgerTax, row.invoiceTax, row.delta, row.matched], [1, 17.99, 18, 0, false]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});
