var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var DB_FILE = path.join(__dirname, '..', 'data', 'db.json');
var LOCK_FILE = DB_FILE + '.lock';
var delay = require('timers/promises').setTimeout;

function ensureStructure(db) {
  if (!db.products) db.products = [];
  if (!db.orders) db.orders = [];
  if (!db.customers) db.customers = [];
  if (!db.settlements) db.settlements = [];
  if (!db.auditLog) db.auditLog = [];
  if (!db.nextOrderId) db.nextOrderId = 1001;
  if (!db.nextSettlementId) db.nextSettlementId = 501;
  return db;
}

exports.read = function () {
  return ensureStructure(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
};

exports.write = function (db) {
  var contents = JSON.stringify(ensureStructure(db), null, 2);
  var tempFile = DB_FILE + '.' + crypto.randomBytes(8).toString('hex') + '.tmp.json';
  var existing = fs.statSync(DB_FILE, { throwIfNoEntry: false });
  var fd = fs.openSync(tempFile, 'wx', existing ? existing.mode & 0o777 : 0o600);
  try {
    try {
      fs.writeFileSync(fd, contents);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempFile, DB_FILE);
  } finally {
    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
  }
};

// An exclusive lock covers the read, decision and replacement across processes.
// If a process dies here, verify the recorded PID is gone before removing its lock.
exports.transaction = async function (update) {
  var deadline = Date.now() + 2000;
  var lock;
  for (;;) {
    try {
      lock = fs.openSync(LOCK_FILE, 'wx', 0o600);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) {
        var busy = new Error('ShopLedger storage is busy. Retry the same operation.');
        busy.code = 'STORE_BUSY';
        throw busy;
      }
      await delay(20);
    }
  }

  try {
    fs.writeFileSync(lock, String(process.pid));
    var db = exports.read();
    return update(db, function () { exports.write(db); });
  } finally {
    try {
      fs.closeSync(lock);
    } finally {
      fs.unlinkSync(LOCK_FILE);
    }
  }
};

exports.appendAudit = function (db, action, details) {
  if (!db.auditLog) db.auditLog = [];
  db.auditLog.unshift({
    ts: new Date().toISOString(),
    action: action,
    details: details || ''
  });
  if (db.auditLog.length > 100) {
    db.auditLog = db.auditLog.slice(0, 100);
  }
};
