var dates = require('./dates');

function round2(n) {
  return Math.round((Number(n) + 1e-9) * 100) / 100;
}

function decimalToPaise(decimal) {
  var parts = decimal.trim().split('.');
  return Number(parts[0] + (parts[1] || '').padEnd(2, '0'));
}

function toPaise(amount) {
  var decimal = String(Math.abs(amount));
  if (/^\d+(?:\.\d{1,2})?$/.test(decimal)) {
    return Math.sign(amount) * decimalToPaise(decimal);
  }
  return Math.round((Number(amount) + 1e-9) * 100);
}

function balanceDuePaise(customer) {
  var unpaidCharges = toPaise(customer.totalBilled || 0) - toPaise(customer.totalSettled || 0);
  return toPaise(customer.openingBalance || 0) + unpaidCharges;
}

function balanceDue(customer) {
  return balanceDuePaise(customer) / 100;
}

function findCustomer(db, id) {
  if (!id || !db.customers) return null;
  for (var i = 0; i < db.customers.length; i++) {
    if (db.customers[i].id == id) return db.customers[i];
  }
  return null;
}

exports.findCustomer = findCustomer;

function creditLimitPaise(customer) {
  return toPaise(customer.creditLimit == null ? 5000 : customer.creditLimit);
}

exports.listCustomers = function (db) {
  return (db.customers || []).map(function (c) {
    return {
      id: c.id,
      name: c.name,
      phone: c.phone,
      type: c.type || 'Retail',
      gstin: c.gstin || '',
      creditLimit: creditLimitPaise(c) / 100,
      openingBalance: c.openingBalance || 0,
      totalBilled: c.totalBilled || 0,
      totalSettled: c.totalSettled || 0,
      balance: balanceDue(c)
    };
  });
};

// Called when an order is placed with paymentMode === 'khata'
exports.chargeOrderToKhata = function (db, customerId, orderTotal) {
  var c = findCustomer(db, customerId);
  if (!c) return { ok: false, error: 'Customer account not found for Khata billing' };

  var projectedPaise = balanceDuePaise(c) + toPaise(orderTotal);
  var limitPaise = creditLimitPaise(c);
  if (projectedPaise > limitPaise) {
    return {
      ok: false,
      error: 'Khata credit limit exceeded for ' + c.name + ' (Limit: ₹' + (limitPaise / 100).toFixed(2) + ', Projected: ₹' + (projectedPaise / 100).toFixed(2) + ')'
    };
  }

  c.totalBilled = (toPaise(c.totalBilled || 0) + toPaise(orderTotal)) / 100;
  c.balance = balanceDue(c);
  return { ok: true, customer: c };
};

exports.reverseOrderDebit = function (db, customerId, orderTotal) {
  var c = findCustomer(db, customerId);
  if (!c) return;
  c.totalBilled = Math.max(0, round2((c.totalBilled || 0) - Number(orderTotal)));
  c.balance = balanceDue(c);
};

// Records a customer payment settling their outstanding Khata balance
exports.recordSettlement = function (db, customerId, amount, mode, note) {
  var c = findCustomer(db, customerId);
  if (!c) return { ok: false, error: 'Customer not found' };

  var decimal = typeof amount === 'number' ? String(amount) : amount;
  if (typeof decimal !== 'string' || !/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(decimal.trim())) {
    return { ok: false, error: 'Enter a positive settlement amount with up to two decimal places' };
  }
  var paymentPaise = decimalToPaise(decimal);
  var payment = paymentPaise / 100;
  if (paymentPaise <= 0 || !Number.isSafeInteger(paymentPaise) || toPaise(payment) !== paymentPaise) {
    return { ok: false, error: 'Enter a positive settlement amount within the supported range' };
  }

  var settled = c.totalSettled == null ? 0 : c.totalSettled;
  var settledPaise = toPaise(settled);
  // The old write path stored concatenated totals as strings. Receipts may omit prior payments.
  if (typeof settled !== 'number' || !Number.isSafeInteger(settledPaise) || settled < 0) {
    return { ok: false, error: 'Existing settlement total needs reconciliation before recording a payment' };
  }
  var duePaise = balanceDuePaise(c);
  if (!Number.isSafeInteger(duePaise) || paymentPaise > duePaise) {
    return { ok: false, error: 'Settlement amount cannot exceed the outstanding balance' };
  }

  var totalSettledPaise = settledPaise + paymentPaise;
  var totalSettled = totalSettledPaise / 100;
  if (!Number.isSafeInteger(totalSettledPaise) || toPaise(totalSettled) !== totalSettledPaise) {
    return { ok: false, error: 'The resulting settlement total exceeds the supported range' };
  }
  c.totalSettled = totalSettled;
  c.balance = balanceDue(c);

  var entry = {
    id: db.nextSettlementId++,
    customerId: c.id,
    customerName: c.name,
    date: dates.today(),
    amount: payment,
    mode: mode || 'upi',
    note: note || 'Khata settlement'
  };

  if (!db.settlements) db.settlements = [];
  db.settlements.unshift(entry);

  return {
    ok: true,
    settlement: entry,
    customer: c
  };
};
