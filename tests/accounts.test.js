// Run from the project root: npm test. The SQL runs in a real Postgres (PGlite) behind the production driver
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startNeon } = require('./support/neon');

process.env.TELEGRAM_BOT_TOKEN = '1:test';
const PASSWORD = 'Рогалики-с-творогом';
let neon;
let a;
let sql;
before(async () => {
  neon = await startNeon();
  a = require('../lib/accounts');
  ({ sql } = require('../lib/db'));
});
after(() => neon.stop());

let person = 500;
async function member() {
  const id = ++person;
  await sql`INSERT INTO users (id, status) VALUES (${id}, 'approved')`;
  return id;
}
const codeOf = (promise) => promise.then(() => 'no error', (err) => err.code);
const nowCode = (secret, shift = 0) => a.codeAt(secret, Math.floor(Date.now() / 30_000) + shift);

test('one-time codes match the published examples of RFC 6238', () => {
  const secret = a.toBase32(Buffer.from('12345678901234567890'));
  assert.deepEqual([59, 1111111109, 1234567890, 20000000000].map((t) => a.codeAt(secret, Math.floor(t / 30))), ['287082', '081804', '005924', '353130']);
});

test('weak passwords are refused, an existing one cannot be replaced', async () => {
  const id = await member();
  for (const [password, code] of [['1234567', 'short'], ['12345678', 'common'], ['йцукенгш', 'common'], ['aaaaaaaaa', 'common'], ['x'.repeat(201), 'long'], [undefined, 'short']]) {
    assert.equal(await codeOf(a.createPassword(id, password)), code);
  }
  const { setup } = await a.createPassword(id, PASSWORD);
  assert.equal(await a.hasStage(id, setup, 'admin'), false, 'the password alone opens no panel');
  assert.equal(await a.adminState(id), 'step2');
  assert.equal(await codeOf(a.createPassword(id, PASSWORD)), 'exists');
  const [row] = await sql`SELECT password FROM users WHERE id = ${id}`;
  assert.doesNotMatch(row.password, /Рогалики/);
});

test('five wrong passwords pause the login, longer every time, even for the right one', async () => {
  const id = await member();
  await a.createPassword(id, PASSWORD);
  for (const left of [4, 3, 2, 1]) await assert.rejects(a.login(id, 'wrong-one'), (e) => e.code === 'wrong' && e.left === left);
  await assert.rejects(a.login(id, 'wrong-one'), (e) => e.code === 'paused' && e.justNow);
  assert.equal(await codeOf(a.login(id, PASSWORD)), 'paused');
  const minutes = async () => Math.round((await sql`SELECT extract(epoch FROM locked_until - now())::float8 / 60 AS m FROM users WHERE id = ${id}`)[0].m);
  const pauses = [await minutes()];
  for (let round = 0; round < 3; round++) {
    await sql`UPDATE users SET locked_until = now() - interval '1 second' WHERE id = ${id}`;
    for (let i = 0; i < 5; i++) await codeOf(a.login(id, 'wrong-one'));
    pauses.push(await minutes());
  }
  assert.deepEqual(pauses, [15, 60, 1440, 1440]);
  await sql`UPDATE users SET locked_until = now() - interval '1 second' WHERE id = ${id}`;
  assert.ok((await a.login(id, PASSWORD)).setup);
});

test('forty parallel guesses still get five tries', async () => {
  const id = await member();
  await a.createPassword(id, PASSWORD);
  const codes = await Promise.all(Array.from({ length: 40 }, () => codeOf(a.login(id, 'wrong-one'))));
  assert.ok(codes.every((c) => c === 'wrong' || c === 'paused'));
  assert.ok(codes.filter((c) => c === 'wrong').length <= 5, `${codes.filter((c) => c === 'wrong').length} guesses were compared`);
  assert.equal(await codeOf(a.login(id, PASSWORD)), 'paused');
});

async function withSecondStep() {
  const id = await member();
  await a.createPassword(id, PASSWORD);
  const secret = await a.startSecondStep(id);
  assert.equal(await codeOf(a.finishSecondStep(id, '000')), 'wrong');
  const recovery = await a.finishSecondStep(id, nowCode(secret, -1));
  return { id, secret, recovery };
}

test('with the second step the password alone opens nothing', async () => {
  const { id, secret } = await withSecondStep();
  const { ticket, admin } = await a.login(id, PASSWORD, 'Mac');
  assert.equal(admin, undefined);
  assert.equal(await a.hasStage(id, ticket, 'admin'), false);
  assert.equal(await codeOf(a.confirmLogin(id, ticket, '123')), 'wrong');
  const code = nowCode(secret);
  const done = await a.confirmLogin(id, ticket, code);
  assert.equal(await a.hasStage(id, done.admin, 'admin'), true);
  assert.equal(await a.checkSession(id, done.admin), false, 'the panel session is not a device session');
  assert.equal(await codeOf(a.confirmLogin(id, ticket, nowCode(secret, 1))), 'expired', 'the ticket is used up');
  const next = await a.login(id, PASSWORD);
  assert.equal(await codeOf(a.confirmLogin(id, next.ticket, code)), 'wrong', 'a code works once');
});

test('guessing the code is limited like guessing the password', async () => {
  const { id } = await withSecondStep();
  const { ticket } = await a.login(id, PASSWORD);
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push(await codeOf(a.confirmLogin(id, ticket, 'aaaa-bbbb-cccc')));
  assert.deepEqual(codes, ['wrong', 'wrong', 'wrong', 'wrong', 'paused', 'paused']);
});

test('a recovery code replaces the phone, once', async () => {
  const { id, recovery } = await withSecondStep();
  assert.equal(new Set(recovery).size, 8);
  const first = await a.login(id, PASSWORD);
  assert.ok((await a.confirmLogin(id, first.ticket, recovery[0].toUpperCase())).admin);
  const second = await a.login(id, PASSWORD);
  assert.equal(await codeOf(a.confirmLogin(id, second.ticket, recovery[0])), 'wrong');
});

test('a new device waits for the admin; sessions belong to one person and expire', async () => {
  const [id, other] = [await member(), await member()];
  const first = await a.openSession(id, 'iPhone');
  const second = await a.openSession(id, 'iPad', 'pending');
  assert.equal(await a.checkSession(other, first), false);
  assert.equal(await a.deviceState(id, second), 'pending');
  assert.equal(await a.checkSession(id, second), false);
  assert.equal(await a.countDevices(id), 1);
  assert.equal(await a.decideDevice('x', true), null);
  assert.equal(await a.decideDevice(a.deviceRef(second), true), id);
  assert.equal(await a.decideDevice(a.deviceRef(second), true), null, 'answered once');
  assert.equal(await a.checkSession(id, second), true);
  assert.deepEqual((await a.listSessions(id, first)).map((s) => [s.device, s.here]).sort(), [['iPad', false], ['iPhone', true]]);
  await a.closeSessions(id, first);
  assert.equal(await a.checkSession(id, second), false);
  await sql`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = ${id}`;
  assert.equal(await a.checkSession(id, first), false);
});

test('running the setup script again forgets the admin password once', async () => {
  const { id } = await withSecondStep();
  assert.equal(await a.adminState(id), 'login');
  process.env.ADMIN_RESET = 'first';
  assert.equal(await a.adminState(id), 'create');
  await a.createPassword(id, PASSWORD);
  assert.equal(await a.adminState(id), 'step2', 'the same mark does not reset twice');
  delete process.env.ADMIN_RESET;
});

test('a server that dies on the fifth try does not close the login forever', async () => {
  const id = await member();
  await a.createPassword(id, PASSWORD);
  for (let i = 0; i < 4; i++) await codeOf(a.login(id, 'wrong-one'));
  // What stays behind when nothing runs after the try was taken
  await sql`UPDATE users SET fails = 5, locked_until = now() - interval '1 second' WHERE id = ${id}`;
  assert.ok((await a.login(id, PASSWORD)).setup);
  assert.deepEqual((await sql`SELECT fails, locked_until FROM users WHERE id = ${id}`)[0], { fails: 0, locked_until: null });
});
