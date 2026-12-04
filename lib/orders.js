var dates = require('./dates');
var inventory = require('./inventory');
var ledger = require('./ledger');

exports.add = function (db, orderData) {
  var order = {
    id: db.nextOrderId++,
    date: orderData.date || dates.today(),
    customer: orderData.customer || 'Walk-in',
    customerId: orderData.customerId || null,
    paymentMode: orderData.paymentMode || 'cash',
    status: orderData.status || 'completed',
    items: orderData.items || [],
    coupon: orderData.coupon || '',
    subtotal: orderData.subtotal,
    discount: orderData.discount,
    tax: orderData.tax,
    total: orderData.total,
    pricingSnapshot: orderData.pricingSnapshot
  };

  db.orders.push(order);
  return order;
};

exports.get = function (db, id) {
  for (var i = 0; i < db.orders.length; i++) {
    if (db.orders[i].id == id) return db.orders[i];
  }
  return null;
};

exports.dispatch = function (db, id) {
  var order = exports.get(db, id);
  if (!order) return { ok: false, status: 404, error: 'Order not found' };
  if (order.status === 'completed' && order.dispatchedAt) {
    return { ok: true, changed: false, order: order };
  }
  if (order.status !== 'pending') {
    return { ok: false, status: 409, error: 'Only pending orders can be dispatched' };
  }
  // Checkout already deducted the stock for pending orders.
  order.status = 'completed';
  order.dispatchedAt = dates.today();
  return { ok: true, changed: true, order: order };
};

// Added Aug 2021 (Rohit): cancel an order and release its inventory
exports.cancel = function (db, id, reason) {
  var order = exports.get(db, id);
  if (!order) return { ok: false, error: 'Order not found' };
  if (order.status === 'cancelled') {
    return { ok: false, error: 'Order #' + order.id + ' is already cancelled' };
  }

  order.status = 'cancelled';
  order.cancelledAt = dates.today();
  order.cancelReason = reason || 'Cancelled by operator';

  // Return items to stock
  inventory.release(db.products, order.items);

  // If billed to customer khata, reverse the debit on their credit account
  if (order.paymentMode === 'khata' && order.customerId) {
    ledger.reverseOrderDebit(db, order.customerId, order.total);
  }

  return { ok: true, order: order };
};

// Lists orders with optional search, status, and date range filters (newest first)
exports.list = function (db, filters) {
  var opts = filters || {};
  var list = db.orders.slice();

  if (opts.status && opts.status !== 'all') {
    list = list.filter(function (o) {
      return (o.status || 'completed') === opts.status;
    });
  }

  if (opts.search) {
    var q = String(opts.search).toLowerCase().trim();
    list = list.filter(function (o) {
      var idMatch = String(o.id).indexOf(q) !== -1;
      var custMatch = String(o.customer || 'Walk-in').toLowerCase().indexOf(q) !== -1;
      var couponMatch = String(o.coupon || '').toLowerCase().indexOf(q) !== -1;
      return idMatch || custMatch || couponMatch;
    });
  }

  if (opts.from) {
    var fromKey = dates.calendarDateKey(opts.from);
    list = list.filter(function (o) {
      return dates.calendarDateKey(o.date) >= fromKey;
    });
  }

  if (opts.to) {
    var toKey = dates.calendarDateKey(opts.to);
    list = list.filter(function (o) {
      return dates.calendarDateKey(o.date) <= toKey;
    });
  }

  // Start with the last-added order so same-day orders keep that ordering.
  return list.reverse().sort(function (a, b) {
    return dates.calendarDateKey(b.date) - dates.calendarDateKey(a.date);
  });
};
