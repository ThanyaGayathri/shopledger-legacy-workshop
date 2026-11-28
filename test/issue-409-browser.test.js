const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(require.resolve('../public/js/app.js'), 'utf8');
const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');

function browser(storage = new Map()) {
  const elements = new Map();
  const requests = [];
  const get = id => {
    if (!elements.has(id)) elements.set(id, {
      textContent: id === 'place' ? 'Place order' : 'Record settlement',
      value: '',
      style: {},
      checkValidity: () => true
    });
    return elements.get(id);
  };

  class Xhr {
    headers = {};
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(name, value) { this.headers[name] = value; }
    send(body) { this.body = body; requests.push(this); }
    getResponseHeader(name) { return this.responseHeaders[name]; }
    respond(status, body, confirmed = true) {
      this.responseHeaders = confirmed ? this.headers : {};
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.onload();
    }
  }

  const window = {
    crypto: webcrypto,
    sessionStorage: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    }
  };
  const chips = Array.from(html.matchAll(/<button type="button" class="promo-chip" data-code="([A-Z\d]+)"/g),
    ([, code]) => ({ getAttribute: () => code }));
  const document = {
    getElementById: get,
    querySelector: get,
    querySelectorAll: selector => selector.includes('promo-chip') ? chips : []
  };
  const context = { window, document, XMLHttpRequest: Xhr };
  vm.createContext(context);
  vm.runInContext(script, context);
  context.allProducts = [{ id: 1, name: 'Rice', price: 100 }];
  get('payment-mode').value = 'cash';
  get('order-status').value = 'completed';
  return { context, window, get, chips, requests, posts: url => requests.filter(x => x.method === 'POST' && x.url === url) };
}

function price(x, total) {
  x.respond(200, { totals: { subtotal: total, discount: 0, tax: 0, total }, couponStatus: { valid: true } });
}

test('cart ignores reversed preview responses and invalidates in-flight pricing on clear', () => {
  const page = browser();
  const url = '/api/pricing/preview';
  page.window.stepQty(1, 1);
  page.window.stepQty(1, 1);
  const [old, current] = page.posts(url);
  price(current, 200);
  price(old, 100);
  assert.equal(page.get('preview-total').textContent, '₹200.00');

  page.window.stepQty(1, 1);
  page.get('clear-cart').onclick();
  price(page.posts(url)[2], 300);
  assert.equal(page.get('preview-total').textContent, '₹0.00');
});

test('coupon shortcuts use native keyboard-activatable buttons wired to the preview', () => {
  const page = browser();
  assert.deepEqual(page.chips.map(chip => chip.getAttribute()), ['SAVE10', 'FLAT50', 'WELCOME', 'WHOLESALE15']);
  page.window.stepQty(1, 1);
  page.chips[2].onclick();
  assert.equal(page.get('coupon').value, 'WELCOME');
  assert.equal(JSON.parse(page.posts('/api/pricing/preview')[1].body).coupon, 'WELCOME');
});

test('checkout disables duplicate clicks and retries a network failure with the original payload after reload', () => {
  const storage = new Map();
  const page = browser(storage);
  const url = '/api/orders';
  page.window.stepQty(1, 1);
  const button = page.get('place');
  button.onclick();
  button.onclick();
  assert.equal(button.disabled, true);
  assert.equal(page.posts(url).length, 1);
  const [original] = page.posts(url);
  original.onerror();
  assert.equal(button.disabled, false);
  assert.match(page.get('msg').textContent, /Network connection lost.*Retry/);

  const fresh = browser(storage);
  fresh.get('place').onclick();
  const [retry] = fresh.posts(url);
  assert.equal(retry.body, original.body);
  assert.equal(retry.headers['Idempotency-Key'], original.headers['Idempotency-Key']);
  retry.respond(201, { id: 1001, total: 105 });
  assert.match(fresh.get('msg').innerHTML, /Order #1001 placed/);
  assert.equal(storage.size, 0);
});

test('checkout uses the advertised credit limit and includes outstanding balance', () => {
  const page = browser();
  page.context.customersList = [{ id: 1, balance: 4950, creditLimit: 5000 }];
  page.get('payment-mode').value = 'khata';
  page.get('customer-select').value = '1';
  page.window.stepQty(1, 1);
  price(page.posts('/api/pricing/preview')[0], 105);
  page.get('place').onclick();
  assert.equal(page.posts('/api/orders').length, 0);
  assert.match(page.get('msg').textContent, /5000.00/);

  page.context.customersList = [{ id: 1, balance: 0, creditLimit: 0 }];
  page.get('place').onclick();
  assert.equal(page.posts('/api/orders').length, 0);
  assert.match(page.get('msg').textContent, /₹0.00/);
});

test('settlement disables double submission and reuses its payment key and body after a timeout', () => {
  const page = browser();
  const url = '/api/customers/1/settle';
  page.get('settle-customer').value = '1';
  page.get('settle-amount').value = '0.01';
  const button = page.get('btn-record-settlement');
  button.onclick();
  button.onclick();
  assert.equal(button.disabled, true);
  assert.equal(page.posts(url).length, 1);
  const [original] = page.posts(url);
  assert.equal(original.timeout, 15000);
  original.ontimeout();
  assert.equal(button.disabled, false);
  assert.match(page.get('khata-msg').textContent, /timed out.*Retry/);
  page.get('settle-amount').value = '0.02';
  button.onclick();
  const retry = page.posts(url)[1];
  assert.equal(retry.headers['Idempotency-Key'], original.headers['Idempotency-Key']);
  assert.equal(retry.body, original.body);
  retry.respond(403, { error: 'Unexpected proxy response' }, false);
  assert.match(page.get('khata-msg').textContent, /Unexpected proxy response.*Retry/);
  button.onclick();
  const confirmed = page.posts(url)[2];
  assert.equal(confirmed.headers['Idempotency-Key'], original.headers['Idempotency-Key']);
  confirmed.respond(201, { customer: { name: 'Asha' }, settlement: { id: 501, amount: 0.01 } });
  assert.equal(button.disabled, false);
  assert.match(page.get('khata-msg').textContent, /Receipt #501 for ₹0.01/);
});

test('only pending orders render a dispatch action and dispatch failures restore the button', () => {
  const page = browser();
  const url = '/api/orders/1001/dispatch';
  page.context.loadOrders();
  const list = page.requests.find(request => request.url.startsWith('/api/orders?'));
  list.respond(200, [{ id: 1001, status: 'pending' }, { id: 1002, status: 'completed' }, { id: 1003, status: 'cancelled' }]);
  assert.match(page.get('#orders tbody').innerHTML, /dispatchOrder\(1001, this\)/);
  assert.doesNotMatch(page.get('#orders tbody').innerHTML, /dispatchOrder\(100[23], this\)/);
  const button = { disabled: false };
  page.window.dispatchOrder(1001, button);
  page.window.dispatchOrder(1001, button);
  assert.equal(page.posts(url).length, 1);
  page.posts(url)[0].ontimeout();
  assert.equal(button.disabled, false);
  assert.match(page.get('orders-action-msg').textContent, /timed out/);
  page.window.dispatchOrder(1001, button);
  page.posts(url)[1].respond(200, { id: 1001, status: 'completed' });
  assert.match(page.get('orders-action-msg').textContent, /was dispatched/);
});
