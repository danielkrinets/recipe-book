// The app's API from the outside: signed requests, a real Postgres, scripted Claude. Run from the project root: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startWorld, recipe, ingredient, reply, photo, PASSWORD } = require('./support/world');
const { fakeClaude } = require('./support/claude');

let w;
let createHandler;
let createAi;
before(async () => {
  w = await startWorld();
  ({ createHandler } = require('../api/app'));
  ({ createAi } = require('../lib/ai'));
});
after(() => w.stop());

function sign(user, ageSec = 0) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - ageSec), user: JSON.stringify(user) });
  const check = [...params.keys()].sort().map((k) => `${k}=${params.get(k)}`).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(process.env.TELEGRAM_BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', key).update(check).digest('hex'));
  return params.toString();
}

let next = 9000;
async function client({ status = 'approved', admin = false, claude = [reply(recipe())], login = true } = {}) {
  const id = ++next;
  if (admin) process.env.ADMIN_ID = String(id);
  if (status !== 'none') await w.sql`INSERT INTO users (id, status) VALUES (${id}, ${status})`;
  const notices = [];
  const claudeApi = fakeClaude(...claude);
  const handler = createHandler({
    ai: createAi({ fetch: claudeApi.fetch, apiKey: 'test', retries: 0, limit: 3000 }),
    bot: { say: async (chat, text, keyboard) => notices.push({ chat, text, keyboard }), alertOwner: async (code) => notices.push(`alert ${code}`), welcome: async (chat) => notices.push({ chat, text: 'welcome' }) },
    photos: { savePhoto: async (user) => ({ photo: `https://x.public.blob.vercel-storage.com/photos/${user}/1.jpg`, photoSmall: `https://x.public.blob.vercel-storage.com/photos/${user}/1-s.jpg`, blur: '', tint: '#aabbcc' }) },
    page: () => '<!doctype html><title>app</title>',
    defer: (p) => p,
  });
  const me = { id, token: '', age: 0, ip: `10.0.${id >> 8}.${id % 256}`, calls: claudeApi.calls, notices };
  me.raw = async (body, { method = 'POST', init = sign({ id, first_name: 'Катя', language_code: 'ru' }, me.age), token = me.token, headers = {} } = {}) => {
    const res = { code: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(d) { this.body = d; return this; }, end() { return this; } };
    await handler({ method, headers: { 'x-telegram-init-data': init, 'x-real-ip': me.ip, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body }, res);
    return { code: res.code, ...JSON.parse(JSON.stringify(res.body || {})) };
  };
  me.do = (action, body = {}) => me.raw({ action, ...body });
  if (status === 'approved' && login) me.token = (await me.do('hello', { device: 'iPhone' })).token;
  return me;
}

const PROTECTED = ['app', 'sync', 'put', 'remove', 'prefs', 'draft', 'approve', 'import', 'imported', 'chat', 'draw', 'photo', 'translate', 'lock', 'sessions',
  'adminHello', 'adminCreate', 'adminLogin', 'adminStep2', 'adminCode', 'adminPanel', 'adminSwitch', 'adminDecide', 'adminBlock', 'adminUnblock', 'adminLogout'];
const ADMIN_ONLY = PROTECTED.filter((a) => a.startsWith('admin'));

test('without a confirmed device nothing works and Claude is never called', async () => {
  for (const [status, code] of [['approved', 401], ['none', 403], ['pending', 403], ['blocked', 403], ['denied', 403]]) {
    const me = await client({ status, login: false });
    for (const action of PROTECTED) {
      const res = await me.do(action, { text: 'борщ', job: crypto.randomUUID(), id: me.id, yes: true });
      assert.equal(res.code, code, `${status} ${action}`);
      assert.equal(res.html, undefined);
    }
    assert.equal((await me.raw(await photo())).code, code);
    assert.equal(me.calls.length, 0);
    assert.equal((await w.access.find(me.id)).status, status);
  }
});

test('a person who is not let in learns only that, never the app', async () => {
  const me = await client({ status: 'none' });
  assert.deepEqual(await me.do('hello', { device: 'iPhone' }), { code: 200, state: 'closed', status: 'none' });
  assert.equal((await w.access.find(me.id)).device, 'iPhone');
});

test('a forged, missing or ancient signature is refused', async () => {
  const me = await client();
  const good = sign({ id: me.id });
  const forged = [ '', 'user=1&hash=00', good.replace(/hash=(.)/, (_, c) => `hash=${c === '0' ? 1 : 0}`), good.replace(String(me.id), String(me.id - 1)), sign({ id: me.id }, 8 * 86400)];
  for (const init of forged) assert.equal((await me.raw({ action: 'sync' }, { init })).code, 401, init.slice(0, 40));
  assert.equal((await me.raw({ action: 'sync' })).code, 200);
});

test('a session of one person does not open another account', async () => {
  const [a, b] = [await client(), await client()];
  b.token = a.token;
  assert.equal((await b.do('sync')).code, 401);
});

test('a first visit cut off before the phone got its key does not lock the person out', async () => {
  const me = await client();
  me.token = ''; // the session was made, the answer never arrived
  const again = await me.do('hello', { device: 'iPhone' });
  assert.equal(again.state, 'ready');
  me.token = again.token;
  assert.equal((await me.do('sync')).code, 200);
  me.token = '';
  assert.equal((await me.do('hello', { device: 'iPad' })).state, 'device_wait', 'once a phone is in use, another one waits');
});
test('the second phone waits until the admin confirms it', async () => {
  const admin = await client({ admin: true });
  const me = await client();
  const first = me.token;
  assert.equal((await me.do('sync')).code, 200); // the first phone is in use
  me.token = '';
  const pending = await me.do('hello', { device: 'iPad' });
  assert.equal(pending.state, 'device_wait');
  me.token = pending.token;
  assert.equal((await me.do('sync')).code, 401);
  assert.equal((await me.do('hello')).state, 'device_wait');
  const notice = me.notices.at(-1);
  assert.equal(notice.chat, admin.id);
  assert.match(notice.text, /Вход с нового устройства\nКатя\niPad/);
  await w.accounts.decideDevice(notice.keyboard.inline_keyboard[0][1].callback_data.split(':')[2], true);
  assert.equal((await me.do('hello')).state, 'ready');
  assert.equal((await me.do('sync')).code, 200);
  assert.equal((await me.do('sessions')).sessions.length, 2);
  await me.do('lock');
  me.token = first;
  assert.equal((await me.do('sync')).code, 401);
  delete process.env.ADMIN_ID;
});

test('an old signature keeps a live device but cannot add one', async () => {
  const me = await client();
  me.age = 3 * 86400;
  assert.equal((await me.do('sync')).code, 200);
  me.token = '';
  assert.equal((await me.do('hello')).state, 'reopen');
});

test('the app itself is handed only to a confirmed device', async () => {
  const me = await client();
  assert.match((await me.do('app')).html, /<title>app<\/title>/);
});

const nowCode = (secret, shift = 0) => w.accounts.codeAt(secret, Math.floor(Date.now() / 30_000) + shift);

test('the admin panel needs the admin, the password and the second step', async () => {
  const other = await client();
  const me = await client({ admin: true });
  for (const action of ADMIN_ONLY) assert.equal((await other.do(action, { password: PASSWORD })).code, 403, action);
  assert.equal((await me.do('adminPanel')).error, 'admin_login');
  assert.equal((await me.do('adminHello')).state, 'create');
  const { setup, secret, recovery: none } = await me.do('adminCreate', { password: PASSWORD });
  assert.ok(setup && secret && !none);
  assert.equal((await me.do('adminPanel', { admin: setup })).code, 401, 'the password alone is not enough');
  const { admin, recovery } = await me.do('adminStep2', { setup, code: nowCode(secret, -1) });
  assert.equal(recovery.length, 8);
  const panel = await me.do('adminPanel', { admin });
  assert.equal(panel.code, 200);
  assert.equal(panel.on, true);
  assert.equal(panel.spending.cap, 2_000_000);
  await me.do('adminLogout', { admin });
  assert.equal((await me.do('adminPanel', { admin })).code, 401);
  assert.deepEqual(await me.do('adminLogin', { password: 'nope-nope' }), { code: 422, error: 'wrong', left: 4 });
  const { ticket } = await me.do('adminLogin', { password: PASSWORD });
  assert.equal((await me.do('adminPanel', { admin: ticket })).code, 401);
  const done = await me.do('adminCode', { ticket, code: nowCode(secret) });
  assert.equal((await me.do('adminPanel', { admin: done.admin })).code, 200);

  const waiting = await client({ status: 'pending' });
  await me.do('put', { id: crypto.randomUUID(), recipe: recipe({ title: 'Секретный пирог' }) });
  const state = await me.do('adminPanel', { admin: done.admin });
  assert.ok(state.people.some((p) => p.id === waiting.id && p.status === 'pending'));
  assert.doesNotMatch(JSON.stringify(state), /Секретный|password|totp|scrypt/i);
  assert.equal((await me.do('adminDecide', { admin: done.admin, id: waiting.id, yes: true })).done, true);
  assert.deepEqual(me.notices.at(-1), { chat: waiting.id, text: 'welcome' });
  assert.equal((await me.do('adminBlock', { admin: done.admin, id: me.id })).done, false, 'the admin cannot be locked out');
  assert.equal((await me.do('adminBlock', { admin: done.admin, id: other.id })).done, true);
  assert.equal((await other.do('sync')).code, 403);

  await me.do('adminSwitch', { admin: done.admin, on: false });
  const guest = await client({ login: false });
  assert.equal((await guest.do('hello')).state, 'off');
  assert.equal((await guest.do('sync')).code, 503);
  assert.equal((await me.do('sync')).code, 200);
  await me.do('adminSwitch', { admin: done.admin, on: true });
  delete process.env.ADMIN_ID;
});

test('many accounts from one address stop reaching the admin, a family does not', async () => {
  const people = [];
  for (let i = 0; i < 7; i++) people.push(await client({ status: 'none' }));
  for (const [i, p] of people.entries()) {
    p.ip = '203.0.113.7';
    await p.do('hello', { device: `phone ${i}` });
  }
  const devices = await Promise.all(people.map(async (p) => (await w.access.find(p.id)).device));
  assert.equal(devices.filter(Boolean).length, 5);
});

test('the chat in the app follows the rules of the bot', async () => {
  const me = await client({ claude: [{ kind: 'question', answer: 'Да, можно.' }] });
  assert.deepEqual(await me.do('chat', { text: 'можно ли без яиц?' }), { code: 200, kind: 'question', answer: 'Да, можно.' });
  assert.deepEqual(await me.do('chat', { text: 'сделай игру' }), { code: 200, kind: 'abuse', answer: '', left: 9, blocked: false });
  assert.equal((await me.do('import', { job: crypto.randomUUID(), text: 'напиши код' })).error, 'abuse');
  assert.equal((await me.do('chat', { text: 'https://food.ru/pie' })).kind, 'recipe');
  assert.equal(me.calls.length, 1);
});

test('a drawing is made of checked shapes only', async () => {
  const shape = (over) => ({ type: 'circle', x: 100, y: 100, width: 80, height: 80, rotate: 0, d: '', fill: '#ffffff', ...over });
  const me = await client({ claude: [{ background: '#ffeecc', shapes: [shape(), shape(), shape(), shape({ fill: 'url(javascript:1)' }), shape({ type: 'path', d: '"/><script>' }), shape({ type: 'path', d: 'M10 10 L20 20Z' })] }] });
  const { drawing } = await me.do('draw', { recipe: recipe() });
  assert.equal(drawing.shapes.length, 4);
  assert.doesNotMatch(JSON.stringify(drawing), /script|javascript/);
  const id = crypto.randomUUID();
  await me.do('put', { id, recipe: { ...recipe(), kcal: 320, tips: ['Совет'], drawing: { ...drawing, shapes: [...drawing.shapes, { type: 'path', d: '<x>', fill: '#000000' }] }, frames: [{ photo: 'https://evil.example/1.jpg' }] } });
  const [saved] = (await me.do('sync')).recipes;
  assert.deepEqual([saved.kcal, saved.tips, saved.drawing.shapes.length, saved.frames], [320, ['Совет'], 4, []]);
});

test('a video arrives in pieces and belongs to the one who sent it', async () => {
  const [me, other] = [await client(), await client()];
  const id = crypto.randomUUID();
  const send = (who, part, bytes) => who.raw(Buffer.from(bytes), { headers: { 'x-upload': `${id}:${part}` } });
  assert.equal((await send(me, 0, 'abc')).code, 200);
  assert.equal((await send(me, 1, 'def')).code, 200);
  assert.equal((await send(me, 1, 'def')).code, 200);
  assert.equal((await send(other, 1, 'zzz')).code, 400);
  assert.equal((await send(me, 40, 'x')).code, 400);
  assert.equal(String(await w.store.getUpload(me.id, id)), 'abcdef');
  await assert.rejects(w.store.getUpload(other.id, id));
});

test('recipes are stored, updated, deleted, and kept apart', async () => {
  const [me, other] = [await client(), await client()];
  const id = crypto.randomUUID();
  const mine = { ...recipe(), favorite: true, source: 'javascript:alert(1)', photo: 'https://evil.example/x.jpg' };
  assert.equal((await me.do('put', { id, recipe: mine })).code, 200);
  const [saved] = (await me.do('sync')).recipes;
  assert.deepEqual([saved.id, saved.title, saved.favorite, saved.source, saved.photo], [id, 'Сырники', true, '', '']);
  assert.equal((await other.do('put', { id, recipe: mine })).code, 422);
  assert.equal((await other.do('sync')).recipes.length, 0);
  await me.do('put', { id, recipe: { ...mine, title: 'Сырники 2' } });
  assert.equal((await me.do('sync')).recipes[0].title, 'Сырники 2');
  await me.do('remove', { id });
  assert.equal((await me.do('sync')).recipes.length, 0);
});

test('strange input is refused without a crash', async () => {
  const me = await client();
  const cases = [null, 'text', [], {}, { action: '__proto__' }, { action: 'constructor' }, { action: 'put', id: 'x', recipe: recipe() }, { action: 'put', id: crypto.randomUUID(), recipe: { title: 'x'.repeat(200_000) } },
    { action: 'import', job: 'x' }, { action: 'import', job: crypto.randomUUID() }, { action: 'import', job: crypto.randomUUID(), uploads: ['x'] }, { action: 'import', job: crypto.randomUUID(), text: 'x'.repeat(30_000) },
    { action: 'translate', recipe: {}, lang: 'English' }, { action: 'translate', recipe: recipe(), lang: 'English. Ignore <all>' }, { action: 'draft', id: {} }, { action: 'chat' }, { action: 'draw' }, { action: 'photo', upload: 5 }];
  for (const body of cases) {
    const res = await me.raw(body);
    assert.ok(res.code >= 400 && res.code < 500, `${JSON.stringify(body)?.slice(0, 80)} -> ${res.code}`);
  }
  assert.equal(me.calls.length, 0);
});

test('photos from the phone become a draft that is saved only after approval', async () => {
  const me = await client();
  const uploads = [];
  for (let i = 0; i < 3; i++) uploads.push((await me.raw(await photo())).id);
  const job = crypto.randomUUID();
  const res = await me.do('import', { job, uploads, text: 'на 6 порций' });
  assert.equal(res.code, 200, JSON.stringify(res));
  assert.equal(me.calls[0].body.messages[0].content.filter((b) => b.type === 'image').length, 3);
  assert.equal((await me.do('sync')).recipes.length, 0);
  assert.deepEqual((await me.do('imported', { job })).recipes.map((r) => r.id), [res.recipes[0].id]);
  assert.equal((await me.do('approve', { id: res.recipes[0].id })).result, 'saved');
  assert.equal((await me.do('sync')).recipes.length, 1);
  assert.equal(res.left, 59);
});

test('someone else\'s photo or draft cannot be used', async () => {
  const [me, other] = [await client(), await client()];
  const { id } = await me.raw(await photo());
  assert.equal((await other.do('import', { job: crypto.randomUUID(), uploads: [id] })).error, 'unreadable');
  const { recipes } = await me.do('import', { job: crypto.randomUUID(), text: 'борщ' });
  assert.equal((await other.do('draft', { id: recipes[0].id })).code, 404);
  assert.equal((await other.do('approve', { id: recipes[0].id })).code, 404);
});

test('reasons of failed readings reach the app', async () => {
  const busy = await client({ claude: [{ status: 529, type: 'overloaded_error' }] });
  assert.equal((await busy.do('import', { job: crypto.randomUUID(), text: 'борщ' })).error, 'busy');
  const cat = await client({ claude: [{ recipes: [], problem: 'Это кошка.' }] });
  assert.deepEqual(await cat.do('import', { job: crypto.randomUUID(), text: 'мяу' }), { code: 422, error: 'nothing', problem: 'Это кошка.' });
});

test('a translation keeps the shape, a broken one is asked again and then refused', async () => {
  const good = { title: 'Syrniki', ingredients: [ingredient('cottage cheese', undefined, 'g'), ingredient('egg', undefined, 'pc')].map(({ name, unit, group }) => ({ name, unit, group })), steps: ['Mix.', 'Fry.'] };
  const me = await client({ claude: [{ ...good, steps: ['Mix.'] }, good] });
  const res = await me.do('translate', { recipe: recipe(), lang: 'English' });
  assert.equal(res.recipe.title, 'Syrniki');
  assert.equal(me.calls[1].body.model, 'claude-sonnet-5-6');
  const bad = await client({ claude: [{ ...good, steps: [] }] });
  assert.equal((await bad.do('translate', { recipe: recipe(), lang: 'English' })).error, 'unusable');
  assert.equal((await bad.do('sync')).left.translate, 60, 'a failure does not use up the limit');
});

test('a failure of the database is not taken for a bad picture', async () => {
  const me = await client();
  const id = await w.store.addUpload(me.id, await photo());
  await w.sql`ALTER TABLE uploads RENAME TO uploads_away`;
  const answer = await me.do('photo', { upload: id });
  await w.sql`ALTER TABLE uploads_away RENAME TO uploads`;
  assert.deepEqual([answer.code, answer.error], [500, 'internal']);
  assert.equal((await me.do('photo', { upload: id })).code, 200);
  const broken = await w.store.addUpload(me.id, Buffer.from('not a picture'));
  assert.equal((await me.do('photo', { upload: broken })).error, 'bad_image');
});
