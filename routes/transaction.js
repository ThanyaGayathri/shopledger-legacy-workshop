var crypto = require('crypto');
var store = require('../lib/store');

function fingerprint(value) {
  // Sort object keys so JSON property order does not affect retries.
  return crypto.createHash('sha256').update(JSON.stringify(value, function (key, item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(function (name) {
      return [name, item[name]];
    }));
  })).digest('hex');
}

module.exports = async function (req, res, next, operation, update) {
  var body = req.body || {};
  var key = operation && req.headers && req.headers['idempotency-key'];
  if (operation && (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(key))) {
    return res.status(400).json({ error: 'Send a valid Idempotency-Key for this transaction' });
  }

  try {
    var requestHash = key && fingerprint([operation, body]);
    var result = await store.transaction(function (db, save) {
      var transactions = db.transactions || {};
      var entry = key && transactions['key:' + key];
      if (entry) {
        if (entry.requestHash === requestHash) return entry.result;
        return { status: 409, data: { error: 'This idempotency key belongs to a different request' } };
      }

      var outcome = update(db, body);
      // Bind a declined attempt too. A delayed copy must not succeed later
      // after stock or the customer's balance changes.
      if (key) {
        transactions['key:' + key] = { requestHash: requestHash, result: outcome };
        db.transactions = transactions;
      }
      if (key || (outcome.status < 400 && !outcome.unchanged)) save();
      return outcome;
    });
    if (key) res.set('Idempotency-Key', key);
    return res.status(result.status).json(result.data);
  } catch (err) {
    if (err.code !== 'STORE_BUSY') return next(err);
    return res.status(503).json({ error: err.message });
  }
};
