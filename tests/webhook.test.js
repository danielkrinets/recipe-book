// Run from the project root: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../api/webhook');

process.env.TELEGRAM_WEBHOOK_SECRET = 'webhook-secret';

async function call({ method = 'POST', secret = 'webhook-secret', body = { update_id: 1 }, handle = async () => {} }) {
  const seen = [];
  const deferred = [];
  const res = { status(code) { this.code = code; return this; }, json(data) { this.body = data; return this; } };
  const headers = secret === null ? {} : { 'x-telegram-bot-api-secret-token': secret };
  await createHandler({ bot: { handle: (u) => { seen.push(u); return handle(u); } }, defer: (p) => deferred.push(p) })({ method, headers, body }, res);
  await Promise.all(deferred);
  return { code: res.code, seen };
}

test('only Telegram, by POST and with the secret, reaches the bot', async () => {
  assert.equal((await call({ method: 'GET' })).code, 405);
  for (const secret of [null, '', 'nope', 'webhook-secret!']) {
    const res = await call({ secret });
    assert.equal(res.code, 401);
    assert.equal(res.seen.length, 0);
  }
  assert.deepEqual((await call({})).seen, [{ update_id: 1 }]);
});

test('without a configured secret everything is refused', async () => {
  delete process.env.TELEGRAM_WEBHOOK_SECRET;
  assert.equal((await call({ secret: '' })).code, 401);
  process.env.TELEGRAM_WEBHOOK_SECRET = 'webhook-secret';
});

test('Telegram gets its 200 at once, even when the work fails later', async () => {
  assert.equal((await call({ handle: async () => { throw new Error('boom'); } })).code, 200);
});
