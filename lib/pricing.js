var tax = require('./tax');
var coupons = require('./coupons');
var inventory = require('./inventory');

exports.resolveItems = function (products, rawItems) {
  if (!Array.isArray(rawItems)) return { error: 'Items must be an array' };
  var items = [];
  for (var i = 0; i < rawItems.length; i++) {
    var raw = rawItems[i];
    var product = raw && inventory.find(products, raw.id);
    if (!product) return { error: 'Unknown product on line ' + (i + 1) };

    var qty = raw.qty;
    if (typeof qty === 'string' && /^\d+$/.test(qty)) qty = Number(qty);
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      return { error: 'Quantity must be a positive whole number for ' + product.name };
    }

    items.push({
      id: product.id,
      sku: product.sku,
      name: product.name,
      hsn: product.hsn,
      price: product.price,
      qty: qty,
      gstRate: tax.getRateForItem(product)
    });
  }
  return { items: items };
};

function round2(n) {
  return Math.round((Number(n) + 1e-9) * 100) / 100;
}

exports.round2 = round2;

exports.subtotal = function (items, legacy) {
  var s = 0;
  for (var i = 0; i < items.length; i++) {
    var gross = Number(items[i].price) * Number(items[i].qty);
    s += legacy ? gross : round2(gross);
  }
  return round2(s);
};

exports.discount = function (subtotal, code) {
  return coupons.calculateDiscount(subtotal, code);
};

// Updated Jul 2021 (Vikram):
// 1. Apportion cart-level coupon discount across line items proportionally
// 2. Apply item-specific HSN GST slab (5%, 12%, 18%) on post-discount taxable value
exports.computeTotals = function (items, code, legacy) {
  var sub = exports.subtotal(items, legacy);
  var disc = exports.discount(sub, code);
  var subtotalPaise = legacy ? 0n : BigInt(Math.round(sub * 100));
  var discountPaise = legacy ? 0n : BigInt(Math.round(disc * 100));
  var grossSoFar = 0n;
  var discountSoFar = 0n;

  var totalTax = 0;
  var lineBreakdowns = [];

  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    var lineGross = round2(Number(it.price) * Number(it.qty));
    var lineDiscount = 0;
    if (legacy && sub > 0) {
      lineDiscount = round2(lineGross * (disc / sub));
    } else if (subtotalPaise > 0n && discountPaise > 0n) {
      grossSoFar += BigInt(Math.round(lineGross * 100));
      // Round cumulative shares so the final allocation equals the coupon in paise.
      var allocated = (2n * grossSoFar * discountPaise + subtotalPaise) / (2n * subtotalPaise);
      lineDiscount = Number(allocated - discountSoFar) / 100;
      discountSoFar = allocated;
    }
    var lineTaxable = round2(lineGross - lineDiscount);
    var rate = tax.getRateForItem(it);
    var lineTax = round2(lineTaxable * rate);

    totalTax = round2(totalTax + lineTax);
    lineBreakdowns.push({
      id: it.id,
      name: it.name,
      hsn: it.hsn || '',
      gstPercent: legacy ? Math.round(rate * 100) : tax.getSlabPercent(it),
      gross: lineGross,
      discount: lineDiscount,
      taxable: lineTaxable,
      tax: lineTax,
      net: round2(lineTaxable + lineTax)
    });
  }

  var taxable = round2(sub - disc);
  var split = tax.splitCgstSgst(totalTax);

  return {
    subtotal: round2(sub),
    discount: round2(disc),
    taxable: taxable,
    tax: round2(totalTax),
    cgst: split.cgst,
    sgst: split.sgst,
    total: round2(taxable + totalTax),
    lines: lineBreakdowns
  };
};
