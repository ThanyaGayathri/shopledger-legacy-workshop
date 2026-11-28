var express = require('express');
var store = require('../lib/store');
var inventory = require('../lib/inventory');
var pricing = require('../lib/pricing');
var coupons = require('../lib/coupons');
var orders = require('../lib/orders');
var ledger = require('../lib/ledger');
var transaction = require('./transaction');

var router = express.Router();

router.get('/orders', function (req, res) {
  var db = store.read();
  var filters = {
    status: req.query.status || 'all',
    search: req.query.search || '',
    from: req.query.from || '',
    to: req.query.to || ''
  };
  res.json(orders.list(db, filters));
});

router.get('/orders/:id', function (req, res) {
  var db = store.read();
  var o = orders.get(db, req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json(o);
});

function reject(status, error) {
  return { status: status, data: { error: error } };
}

router.post('/orders', function (req, res, next) {
  return transaction(req, res, next, 'checkout', function (db, body) {
    var status = body.status === undefined ? 'completed' : body.status;
    if (status !== 'completed' && status !== 'pending') {
      return reject(400, 'Initial order status must be completed or pending');
    }

    var cart = pricing.resolveItems(db.products, body.items);
    if (cart.error) return reject(400, cart.error);
    var items = cart.items;
    if (!items.length) return reject(400, 'Pick at least one item to place an order');

    var stock = inventory.check(db.products, items);
    if (!stock.ok) return reject(409, stock.msg);

    var rawCoupon = coupons.normalizeCode(body.coupon);
    var coupon = coupons.validate(rawCoupon, pricing.subtotal(items));
    if (!coupon.valid) return reject(400, coupon.error);

    var totals = pricing.computeTotals(items, rawCoupon);
    var paymentMode = String(body.paymentMode || 'cash').toLowerCase();
    var customerName = String(body.customer || '').trim() || 'Walk-in';
    var customerId = body.customerId ? Number(body.customerId) : null;
    var customer = ledger.findCustomer(db, customerId);
    if (customer) customerName = customer.name;

    if (paymentMode === 'khata') {
      if (!customerId) {
        return reject(400, 'Select a registered Khata customer account for credit billing');
      }
      var charge = ledger.chargeOrderToKhata(db, customerId, totals.total);
      if (!charge.ok) return reject(409, charge.error);
    }

    inventory.reserve(db.products, items);

    var order = orders.add(db, {
      customer: customerName,
      customerId: customerId,
      paymentMode: paymentMode,
      status: status,
      items: items,
      coupon: rawCoupon,
      subtotal: totals.subtotal,
      discount: totals.discount,
      tax: totals.tax,
      total: totals.total,
      pricingSnapshot: totals
    });

    store.appendAudit(db, 'ORDER_CREATED', 'Order #' + order.id + ' (' + customerName + ') ₹' + order.total.toFixed(2));
    return { status: 201, data: order };
  });
});

router.post('/orders/:id/cancel', function (req, res, next) {
  return transaction(req, res, next, null, function (db, body) {
    var result = orders.cancel(db, req.params.id, body.reason || 'Cancelled from order desk');
    if (!result.ok) return reject(400, result.error);
    store.appendAudit(db, 'ORDER_CANCELLED', 'Order #' + result.order.id + ' cancelled');
    return { status: 200, data: result.order };
  });
});

router.post('/orders/:id/dispatch', function (req, res, next) {
  return transaction(req, res, next, null, function (db) {
    var result = orders.dispatch(db, req.params.id);
    if (!result.ok) return reject(result.status, result.error);
    if (result.changed) store.appendAudit(db, 'ORDER_DISPATCHED', 'Order #' + result.order.id + ' dispatched');
    return { status: 200, data: result.order, unchanged: !result.changed };
  });
});

module.exports = router;
