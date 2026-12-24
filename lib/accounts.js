// Devices and the admin's login: sessions, password, second step, protection against guessing. Who is let in: lib/access.js
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { sql } = require('./db');

const scrypt = promisify(crypto.scrypt);
const COST = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_PASSWORD = 8;
const MAX_TRIES = 5; // then the login pauses: 15 minutes, an hour, a day, a day...
const PAUSES = ['15 minutes', '1 hour', '24 hours'];
const SESSION_DAYS = 90; // counted from the last visit
const TICKET_MINUTES = 10; // between the password and the code
const ADMIN_HOURS = 12;
const PENDING_DAYS = 7; // a new device waits this long for the admin
const RECOVERY_CODES = 8;

const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const newToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// ---- Passwords ----

const normalize = (password) => String(password).normalize('NFKC'); // the same letters typed on different keyboards

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(normalize(password), salt, 32, COST);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function checkPassword(password, stored) {
  const [, salt, key] = String(stored).split('$');
  if (!key) return false;
  const actual = await scrypt(normalize(password), Buffer.from(salt, 'base64'), 32, COST);
  return crypto.timingSafeEqual(actual, Buffer.from(key, 'base64'));
}

const COMMON = /^(.)\1+$|^(0?123456789?0?|87654321|11223344|12341234|abcd1234|iloveyou|(qwerty|password|йцукен|пароль|1q2w3e4r|kirti|recipe4katya)[\p{L}\p{N}]*)$/iu;

// null when the password is fine, otherwise 'short', 'long' or 'common'
function passwordProblem(password) {
  if (typeof password !== 'string' || [...password].length < MIN_PASSWORD) return 'short';
  if (password.length > 200) return 'long';
  return COMMON.test(password) ? 'common' : null;
}

// ---- One-time codes of authenticator apps (RFC 6238: SHA-1, 30 seconds, 6 digits) ----

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function toBase32(bytes) {
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  return bits.match(/.{1,5}/g).map((b) => BASE32[parseInt(b.padEnd(5, '0'), 2)]).join('');
}
function fromBase32(text) {
  const bits = [...text].map((c) => BASE32.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
}

function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// The step a code belongs to, or 0. Clocks may be half a minute off; a used step does not work twice
function matchCode(secret, code, usedStep = 0, now = Date.now()) {
  const current = Math.floor(now / 30_000);
  return [current, current - 1, current + 1].find((step) => step > usedStep && same(codeAt(secret, step), code)) || 0;
}

// The shared secret is kept encrypted: a copy of the database alone does not reveal it
const boxKey = () => Buffer.from(crypto.hkdfSync('sha256', process.env.TELEGRAM_BOT_TOKEN, '', 'kirti second step', 32));
function seal(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', boxKey(), iv);
  const data = Buffer.concat([cipher.update(text), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}
function unseal(sealed) {
  const bytes = Buffer.from(sealed, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', boxKey(), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString();
}

const setPrefs = (userId, prefs) => sql`UPDATE users SET prefs = ${JSON.stringify(prefs)}::jsonb WHERE id = ${userId}`;

// ---- Sessions ----

const LIFE = { full: `${SESSION_DAYS} days`, pending: `${PENDING_DAYS} days`, admin: `${ADMIN_HOURS} hours`, code: `${TICKET_MINUTES} minutes`, setup: `${TICKET_MINUTES} minutes` };

async function openSession(userId, device, stage = 'full') {
  const token = newToken();
  await sql`INSERT INTO sessions (token_hash, user_id, device, stage, expires_at)
    VALUES (${sha256(token)}, ${userId}, ${String(device || '').slice(0, 80)}, ${stage}, now() + ${LIFE[stage]}::interval)`;
  return token;
}

// 'full' (a confirmed device, prolonged by the visit), 'pending' (waits for the admin) or '' (unknown)
async function deviceState(userId, token) {
  if (typeof token !== 'string' || !token) return '';
  const [row] = await sql`UPDATE sessions SET seen_at = now(), expires_at = CASE WHEN stage = 'full' THEN now() + ${LIFE.full}::interval ELSE expires_at END
    WHERE token_hash = ${sha256(token)} AND user_id = ${userId} AND stage IN ('full', 'pending') AND expires_at > now() RETURNING stage`;
  return row ? row.stage : '';
}

const checkSession = async (userId, token) => (await deviceState(userId, token)) === 'full';

const countDevices = async (userId) => (await sql`SELECT count(*)::int AS n FROM sessions WHERE user_id = ${userId} AND stage = 'full' AND expires_at > now()`)[0].n;

// Phones that have really come back with their key. A key whose answer never reached the phone is not a phone
const usedDevices = async (userId) => (await sql`SELECT count(*)::int AS n FROM sessions WHERE user_id = ${userId} AND stage = 'full' AND expires_at > now() AND seen_at > created_at`)[0].n;

// The admin's answer about a new device; ref is the start of the token's hash (it fits into a Telegram button).
// Returns the owner of the device, or null when it is no longer waiting
async function decideDevice(ref, approve) {
  if (!/^[0-9a-f]{32}$/.test(ref)) return null;
  const [row] = approve
    ? await sql`UPDATE sessions SET stage = 'full', expires_at = now() + ${LIFE.full}::interval WHERE left(token_hash, 32) = ${ref} AND stage = 'pending' AND expires_at > now() RETURNING user_id`
    : await sql`DELETE FROM sessions WHERE left(token_hash, 32) = ${ref} AND stage = 'pending' RETURNING user_id`;
  return row ? Number(row.user_id) : null;
}
const deviceRef = (token) => sha256(token).slice(0, 32);

const closeSession = (userId, token) => sql`DELETE FROM sessions WHERE token_hash = ${sha256(token)} AND user_id = ${userId}`;
const closeSessions = (userId, exceptToken = '') => sql`DELETE FROM sessions WHERE user_id = ${userId} AND token_hash <> ${sha256(exceptToken)}`;
const listSessions = async (userId, token) => (await sql`SELECT device, created_at, seen_at, token_hash = ${sha256(token)} AS here FROM sessions
  WHERE user_id = ${userId} AND stage = 'full' AND expires_at > now() ORDER BY seen_at DESC`)
  .map((s) => ({ device: s.device, since: s.created_at, seen: s.seen_at, here: s.here }));

// ---- The admin panel ----

async function hasStage(userId, token, stage) {
  if (typeof token !== 'string' || !token) return false;
  return (await sql`SELECT 1 FROM sessions WHERE token_hash = ${sha256(token)} AND user_id = ${userId} AND stage = ${stage} AND expires_at > now()`).length > 0;
}

// Running scripts/setup-admin.sh again changes ADMIN_RESET: the old password and second step are forgotten once
async function applyReset(userId, mark = process.env.ADMIN_RESET || '') {
  if (!mark) return;
  const [fresh] = await sql`INSERT INTO meta (key, value) VALUES (${`admin-reset:${sha256(mark).slice(0, 32)}`}, ${String(userId)}) ON CONFLICT DO NOTHING RETURNING key`;
  if (!fresh) return;
  await sql.transaction((tx) => [
    tx`UPDATE users SET password = NULL, totp_secret = NULL, totp_pending = NULL, recovery = '[]', fails = 0, lock_level = 0, locked_until = NULL WHERE id = ${userId}`,
    tx`DELETE FROM sessions WHERE user_id = ${userId} AND stage IN ('admin', 'code', 'setup')`,
  ]);
}

// 'create' (no password yet), 'step2' (password, but the second step is not set up) or 'login'
async function adminState(userId) {
  await applyReset(userId);
  const [row] = await sql`SELECT password IS NOT NULL AS password, totp_secret IS NOT NULL AS step2 FROM users WHERE id = ${userId}`;
  return !row || !row.password ? 'create' : row.step2 ? 'login' : 'step2';
}

// ---- Login ----

class LoginError extends Error {
  // code: closed (not a member), exists, short/long/common (new password), wrong, paused, expired
  constructor(code, extra) {
    super(code);
    Object.assign(this, { name: 'LoginError', code }, extra);
  }
}

// Counts the try before anything is compared, so a thousand parallel guesses still get five
async function takeTry(userId) {
  // The last try closes the door at once: if the server dies before the answer, the pause still ends by itself
  const [user] = await sql`UPDATE users SET
      locked_until = CASE WHEN fails + 1 = ${MAX_TRIES} THEN now() + (${PAUSES}::text[])[least(lock_level, ${PAUSES.length - 1}) + 1]::interval END,
      fails = CASE WHEN fails >= ${MAX_TRIES} THEN 1 ELSE fails + 1 END
    WHERE id = ${userId} AND (locked_until IS NULL OR locked_until <= now())
    RETURNING password, totp_secret, totp_step, recovery`;
  if (user) return user;
  const [row] = await sql`SELECT locked_until FROM users WHERE id = ${userId}`;
  if (!row) throw new LoginError('closed');
  throw new LoginError('paused', { until: row.locked_until || new Date(Date.now() + 60_000) });
}

// The last allowed try failed: pause the login, longer every time
async function wrongTry(userId) {
  const [row] = await sql`UPDATE users SET
      locked_until = CASE WHEN fails >= ${MAX_TRIES} THEN now() + (${PAUSES}::text[])[least(lock_level, ${PAUSES.length - 1}) + 1]::interval ELSE locked_until END,
      lock_level = CASE WHEN fails >= ${MAX_TRIES} THEN lock_level + 1 ELSE lock_level END,
      fails = CASE WHEN fails >= ${MAX_TRIES} THEN 0 ELSE fails END
    WHERE id = ${userId} RETURNING fails, locked_until, locked_until > now() AS paused`;
  throw row.paused ? new LoginError('paused', { until: row.locked_until, justNow: true }) : new LoginError('wrong', { left: MAX_TRIES - row.fails });
}

const forgive = (userId) => sql`UPDATE users SET fails = 0, lock_level = 0, locked_until = NULL WHERE id = ${userId}`;

// Both ways lead to a setup ticket: without the second step there is no admin panel
async function createPassword(userId, password) {
  const problem = passwordProblem(password);
  if (problem) throw new LoginError(problem);
  const rows = await sql`UPDATE users SET password = ${await hashPassword(password)}, fails = 0, lock_level = 0, locked_until = NULL
    WHERE id = ${userId} AND password IS NULL RETURNING id`;
  if (!rows.length) throw new LoginError('exists');
  return { setup: await openSession(userId, '', 'setup') };
}

// Resolves to { ticket } (now the code), or to { setup } while the second step is not set up yet
async function login(userId, password, device) {
  const user = await takeTry(userId);
  if (!user.password || !(await checkPassword(password, user.password))) return wrongTry(userId);
  if (user.totp_secret) {
    // Forgiven only after the code; the right password gives back the one try it took
    await sql`UPDATE users SET fails = greatest(0, fails - 1), locked_until = NULL WHERE id = ${userId}`;
    return { ticket: await openSession(userId, device, 'code') };
  }
  await forgive(userId);
  return { setup: await openSession(userId, device, 'setup') };
}

const cleanCode = (code) => String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// True when the code of the app or an unused recovery code fits; either works once
async function spendCode(userId, user, code) {
  const text = cleanCode(code);
  if (/^\d{6}$/.test(text)) {
    let secret;
    try {
      secret = unseal(user.totp_secret);
    } catch {
      return false; // the bot token was replaced: only recovery codes are left
    }
    const step = matchCode(secret, text, Number(user.totp_step));
    return step > 0 && (await sql`UPDATE users SET totp_step = ${step} WHERE id = ${userId} AND totp_step < ${step} RETURNING id`).length > 0;
  }
  const hash = sha256(text);
  return user.recovery.includes(hash) && (await sql`UPDATE users SET recovery = recovery - ${hash}::text WHERE id = ${userId} AND recovery ? ${hash} RETURNING id`).length > 0;
}

async function confirmLogin(userId, ticket, code) {
  if (!(await hasStage(userId, ticket, 'code'))) throw new LoginError('expired');
  const user = await takeTry(userId);
  if (!(await spendCode(userId, user, code))) return wrongTry(userId);
  await Promise.all([forgive(userId), closeSession(userId, ticket)]);
  return { admin: await openSession(userId, '', 'admin') };
}

// ---- Setting up the second step ----

async function startSecondStep(userId) {
  const secret = toBase32(crypto.randomBytes(20));
  await sql`UPDATE users SET totp_pending = ${seal(secret)} WHERE id = ${userId}`;
  return secret;
}

// The first code proves that the app is set up. Returns the recovery codes, shown once
async function finishSecondStep(userId, code) {
  const [user] = await sql`SELECT totp_pending FROM users WHERE id = ${userId}`;
  if (!user || !user.totp_pending) throw new LoginError('expired');
  const step = matchCode(unseal(user.totp_pending), cleanCode(code));
  if (!step) throw new LoginError('wrong');
  const codes = Array.from({ length: RECOVERY_CODES }, () => toBase32(crypto.randomBytes(10)).toLowerCase().slice(0, 12));
  await sql`UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_step = ${step}, recovery = ${JSON.stringify(codes.map(sha256))}::jsonb WHERE id = ${userId}`;
  return codes.map((c) => c.match(/.{4}/g).join('-'));
}

module.exports = {
  setPrefs, openSession, deviceState, checkSession, countDevices, usedDevices, decideDevice, deviceRef, closeSession, closeSessions, listSessions,
  hasStage, adminState, applyReset, LoginError, createPassword, login, confirmLogin, startSecondStep, finishSecondStep,
  passwordProblem, codeAt, matchCode, toBase32, sha256, MIN_PASSWORD, MAX_TRIES,
};
