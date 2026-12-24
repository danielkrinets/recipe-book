// Who may use Kirti: people ask in the bot, the admin approves. Telegram signs every request, so the ID cannot be faked
const crypto = require('node:crypto');
const { sql } = require('./db');
const store = require('./store');

const DAILY_ASKS = 2; // per account
const DAILY_NOTICES = 30; // requests and new devices reaching the admin's chat in one day, from everybody
const ACCOUNTS_PER_IP = 5; // a family behind one Wi-Fi fits, a farm of accounts does not
const MAX_STRIKES = 10;

// The Telegram ID of the one person who runs Kirti (server setting, never taken from a request)
const adminId = () => Number(process.env.ADMIN_ID) || 0;
const isAdmin = (id) => adminId() > 0 && Number(id) === adminId();

const person = (r) => ({
  id: Number(r.id), name: r.name, username: r.username, lang: r.lang, status: r.status, strikes: r.strikes, note: r.note,
  device: r.device, prefs: r.prefs, admin: isAdmin(r.id), allowed: r.status === 'approved' || isAdmin(r.id),
});

// Never null: a person we have not met has status 'none'
async function find(userId) {
  const [row] = await sql`SELECT id, name, username, lang, status, strikes, note, device, prefs FROM users WHERE id = ${userId}`;
  return person(row || { id: userId, name: '', username: '', lang: '', status: 'none', strikes: 0, note: '', device: '', prefs: {} });
}

const nameOf = (from) => [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 80);

// Keeps name and language fresh; from is the user object Telegram signed
const meet = (from, device = '') => sql`INSERT INTO users (id, name, username, lang, device)
  VALUES (${from.id}, ${nameOf(from)}, ${String(from.username || '').slice(0, 40)}, ${String(from.language_code || '').slice(0, 8)}, ${device.slice(0, 80)})
  ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, username = EXCLUDED.username, lang = EXCLUDED.lang,
    device = CASE WHEN EXCLUDED.device = '' THEN users.device ELSE EXCLUDED.device END`;

// 'sent', 'approved', 'denied', 'blocked' or 'limit'
async function ask(from) {
  await meet(from);
  const who = await find(from.id);
  if (who.allowed) return 'approved';
  if (who.status === 'denied' || who.status === 'blocked') return who.status;
  if ((await store.takeSlot(from.id, 'ask', DAILY_ASKS)) === null) return 'limit';
  if ((await store.takeSlot(0, 'notice', DAILY_NOTICES)) === null) return 'limit';
  await sql`UPDATE users SET status = 'pending', changed_at = now() WHERE id = ${from.id} AND status IN ('none', 'pending')`;
  return 'sent';
}

// The admin's answer. False when there is nothing to change (answered before, or the person is the admin)
async function decide(userId, approve) {
  if (isAdmin(userId)) return false;
  const rows = approve
    ? await sql`UPDATE users SET status = 'approved', strikes = 0, note = '', changed_at = now() WHERE id = ${userId} AND status IN ('pending', 'denied', 'none') RETURNING id`
    : await sql`UPDATE users SET status = 'denied', changed_at = now() WHERE id = ${userId} AND status = 'pending' RETURNING id`;
  return rows.length > 0;
}

// Takes access away; the recipes stay
async function block(userId, note = '') {
  if (isAdmin(userId)) return false;
  const [, rows] = await sql.transaction((tx) => [
    tx`DELETE FROM sessions WHERE user_id = ${userId}`,
    tx`UPDATE users SET status = 'blocked', note = ${String(note).slice(0, 200)}, changed_at = now() WHERE id = ${userId} RETURNING id`,
  ]);
  return rows.length > 0;
}

const unblock = async (userId) => (await sql`UPDATE users SET status = 'approved', strikes = 0, note = '', changed_at = now()
  WHERE id = ${userId} AND status IN ('blocked', 'denied') RETURNING id`).length > 0;

// An attempt to use Kirti for something it is not for. The tenth one closes the door
async function strike(userId, what) {
  if (isAdmin(userId)) return { left: MAX_STRIKES, blocked: false };
  const [row] = await sql`UPDATE users SET strikes = strikes + 1 WHERE id = ${userId} RETURNING strikes`;
  const strikes = row ? row.strikes : 1;
  if (strikes >= MAX_STRIKES) await block(userId, `${MAX_STRIKES} запросов не по правилам, последний: ${what}`);
  return { left: Math.max(0, MAX_STRIKES - strikes), blocked: strikes >= MAX_STRIKES };
}

const list = async () => (await sql`SELECT id, name, username, lang, status, strikes, note, device, prefs, changed_at,
    (SELECT count(*) FROM recipes r WHERE r.user_id = users.id AND r.deleted_at IS NULL)::int AS recipes,
    (SELECT max(seen_at) FROM sessions s WHERE s.user_id = users.id AND s.stage = 'full') AS seen
  FROM users WHERE status <> 'none' ORDER BY status = 'pending' DESC, changed_at DESC LIMIT 200`)
  // Counts only: what somebody cooks is nobody else's business
  .map((r) => ({ id: Number(r.id), name: r.name, username: r.username, status: r.status, note: r.note, device: r.device, recipes: r.recipes, seen: r.seen, changed: r.changed_at }));

const ipHash = (ip) => crypto.createHmac('sha256', String(process.env.TELEGRAM_BOT_TOKEN)).update(String(ip)).digest('hex').slice(0, 32);

// False when too many different accounts have come from this address today
async function fromIp(ip, userId) {
  if (!ip) return true;
  const hash = ipHash(ip);
  const [, rows] = await sql.transaction((tx) => [
    tx`INSERT INTO visits (ip, user_id) VALUES (${hash}, ${userId}) ON CONFLICT DO NOTHING`,
    tx`SELECT count(*)::int AS n FROM visits WHERE ip = ${hash} AND day = CURRENT_DATE`,
  ]);
  return rows[0].n <= ACCOUNTS_PER_IP;
}

const notice = async () => (await store.takeSlot(0, 'notice', DAILY_NOTICES)) !== null;

// The switch in the admin panel
const botOn = async () => !(await sql`SELECT 1 FROM meta WHERE key = 'bot' AND value = 'off'`).length;
const setBot = (on) => sql`INSERT INTO meta (key, value) VALUES ('bot', ${on ? 'on' : 'off'}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, at = now()`;

module.exports = { adminId, isAdmin, find, meet, ask, decide, block, unblock, strike, list, fromIp, notice, botOn, setBot, DAILY_ASKS, ACCOUNTS_PER_IP, MAX_STRIKES };
