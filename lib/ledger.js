var dates = require('./dates');

function round2(n) {
  return Math.round((Number(n) + 1e-9) * 100) / 100;
}

function balanceDue(customer) {
  return round2((customer.openingBalance || 0) + (customer.totalBilled || 0) - (customer.totalSettled || 0));
}

function findCustomer(db, id) {
  if (!id || !db.customers) return null;
  for (var i = 0; i < db.customers.length; i++) {
    if (db.customers[i].id == id) return db.customers[i];
  }
  return null;
}

exports.findCustomer = findCustomer;

exports.listCustomers = function (db) {
  return (db.customers || []).map(function (c) {
    return {
      id: c.id,
      name: c.name,
      phone: c.phone,
      type: c.type || 'Retail',
      gstin: c.gstin || '',
      creditLimit: c.creditLimit || 5000,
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

  var currentBalance = balanceDue(c);
  var projected = round2(currentBalance + Number(orderTotal));

  if (c.creditLimit && projected > c.creditLimit) {
    return {
      ok: false,
      error: 'Khata credit limit exceeded for ' + c.name + ' (Limit: ₹' + c.creditLimit + ', Projected: ₹' + projected.toFixed(2) + ')'
    };
  }

  c.totalBilled = round2((c.totalBilled || 0) + Number(orderTotal));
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
  var payment = Number(decimal);
  if (payment <= 0 || !Number.isSafeInteger(Math.round(payment * 100))) {
    return { ok: false, error: 'Enter a positive settlement amount within the supported range' };
  }

  var settled = c.totalSettled == null ? 0 : c.totalSettled;
  // The old write path stored concatenated totals as strings. Receipts may omit prior payments.
  if (typeof settled !== 'number' || !Number.isSafeInteger(Math.round(settled * 100)) || settled < 0) {
    return { ok: false, error: 'Existing settlement total needs reconciliation before recording a payment' };
  }
  var due = balanceDue(c);
  if (!Number.isFinite(due) || payment > due) {
    return { ok: false, error: 'Settlement amount cannot exceed the outstanding balance' };
  }

  var totalSettled = round2(settled + payment);
  if (!Number.isSafeInteger(Math.round(totalSettled * 100))) {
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
