// Everything the bot and the app keep in Postgres, except accounts (lib/accounts.js)
const crypto = require('node:crypto');
const { sql } = require('./db');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isId = (id) => typeof id === 'string' && UUID.test(id);
const json = (value) => JSON.stringify(value);

// ---- Jobs: what a person sent, collected into one recipe ----

const JOIN_WINDOW = '2 minutes'; // a job nobody has claimed for this long was abandoned by a crashed worker

// Puts one message into the right job. An album page goes to the job of its album even if that one is already read,
// a burst (photos, texts) goes to the open job of the person, everything else starts its own.
// Returns { id, version, created }, or null when Telegram repeats an update that is already stored
async function addItem({ userId, chatId, messageId, lang = '', item, group = null, burst = false }) {
  try {
    const [, rows] = await sql.transaction((tx) => [
      tx`UPDATE jobs SET open = false WHERE user_id = ${userId} AND open AND open_until < now()`,
      tx`WITH fresh AS (
          SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM job_items WHERE user_id = ${userId} AND message_id = ${messageId})
        ), album AS (
          SELECT job_id FROM job_items WHERE user_id = ${userId} AND group_id = ${group} LIMIT 1
        ), joined AS (
          UPDATE jobs SET version = version + 1, updated_at = now()
          WHERE id = (SELECT job_id FROM album) AND EXISTS (SELECT 1 FROM fresh)
          RETURNING id, version
        ), started AS (
          INSERT INTO jobs (id, user_id, chat_id, lang, open, open_until)
          SELECT ${crypto.randomUUID()}::uuid, ${userId}, ${chatId}, ${lang}, ${burst}, now() + ${JOIN_WINDOW}::interval
          WHERE EXISTS (SELECT 1 FROM fresh) AND NOT EXISTS (SELECT 1 FROM album)
          ON CONFLICT (user_id) WHERE open DO UPDATE
            SET version = jobs.version + 1, updated_at = now(), open_until = greatest(jobs.open_until, EXCLUDED.open_until)
          RETURNING id, version
        ), job AS (SELECT * FROM joined UNION ALL SELECT * FROM started)
        INSERT INTO job_items (user_id, message_id, job_id, group_id, item)
        SELECT ${userId}, ${messageId}, id, ${group}, ${json(item)}::jsonb FROM job
        RETURNING job_id AS id, (SELECT version FROM job) AS version`,
    ]);
    return rows.length ? { id: rows[0].id, version: rows[0].version, created: rows[0].version === 1 } : null;
  } catch (err) {
    if (err.code === '23505') return null; // the same update twice at the same moment
    throw err;
  }
}

// True while further messages of the person still belong to what was sent before
const hasOpenJob = async (userId) => (await sql`SELECT 1 FROM jobs WHERE user_id = ${userId} AND open AND open_until >= now()`).length > 0;

// Takes the job for reading. Only the worker of its newest message gets it, and only once
async function claimJob(id, version) {
  const [job] = await sql`UPDATE jobs SET open = false, claimed = version, error = NULL, updated_at = now()
    WHERE id = ${id} AND version = ${version} AND claimed < version
    RETURNING id, user_id, chat_id, lang, version, status_message, draft_messages`;
  if (!job) return null;
  const items = await sql`SELECT message_id, item FROM job_items WHERE job_id = ${id} ORDER BY message_id`;
  return { ...job, userId: Number(job.user_id), chatId: Number(job.chat_id), items: items.map((i) => ({ ...i.item, message: Number(i.message_id) })) };
}

// Marks the job as answered and returns the messages to replace. Null when a newer page has arrived meanwhile:
// then its worker answers instead. After a failure the drafts read before stay in the chat
async function finishJob(id, version, error = null) {
  const [row] = await sql`UPDATE jobs SET finished = jobs.version, error = ${error}, status_message = NULL, draft_messages = CASE WHEN ${Boolean(error)} THEN jobs.draft_messages ELSE '[]' END, updated_at = now()
    FROM (SELECT id, status_message, draft_messages FROM jobs WHERE id = ${id} FOR UPDATE) old
    WHERE jobs.id = old.id AND jobs.version = ${version} AND jobs.finished < jobs.version RETURNING old.status_message, old.draft_messages`;
  return row ? { statusMessage: row.status_message && Number(row.status_message), draftMessages: error ? [] : row.draft_messages } : null;
}

const setStatusMessage = (id, messageId) => sql`UPDATE jobs SET status_message = ${messageId} WHERE id = ${id}`;
const setDraftMessages = (id, messages) => sql`UPDATE jobs SET draft_messages = ${json(messages)}::jsonb WHERE id = ${id}`;

// Starts an answered job again. Returns its new version, or null when it is unknown, too old or still being read
async function reopenJob(userId, id) {
  if (!isId(id)) return null;
  const rows = await sql`UPDATE jobs SET version = version + 1, updated_at = now()
    WHERE id = ${id} AND user_id = ${userId} AND finished = version RETURNING version`;
  return rows.length ? rows[0].version : null;
}

// The next messages of the person will be added to this job instead of starting a new one
async function waitForPages(userId, id, minutes) {
  if (!isId(id)) return false;
  const [, , rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${userId})`,
    tx`UPDATE jobs SET open = false WHERE user_id = ${userId} AND open`,
    tx`UPDATE jobs SET open = true, open_until = now() + ${`${minutes} minutes`}::interval, updated_at = now()
      WHERE id = ${id} AND user_id = ${userId} RETURNING id`,
  ]);
  return rows.length > 0;
}

// Jobs whose worker died halfway (a crash, a deployment); each is returned once
const lostJobs = (userId) => sql`UPDATE jobs SET finished = version, error = 'lost', updated_at = now()
  WHERE user_id = ${userId} AND claimed > finished AND updated_at < now() - interval '6 minutes'
  RETURNING id, chat_id, status_message`;

// ---- Drafts: read recipes waiting for approval ----

// A re-read of the same job updates its drafts in place, and the saved recipe too unless the person has changed it.
// With several dishes the reader may change their order, so a dish is found by its title or its ingredients:
// a saved recipe is never replaced by another dish
const namesOf = (r) => new Set((r.ingredients || []).map((i) => i.name.toLowerCase()));
function sameDish(a, b) {
  const [x, y] = [namesOf(a), namesOf(b)];
  return [...x].filter((name) => y.has(name)).length * 2 >= Math.min(x.size, y.size);
}
async function saveDrafts(userId, jobId, drafts) {
  const old = await sql`SELECT id, position, draft FROM drafts WHERE job_id = ${jobId} ORDER BY position`;
  const single = old.length === 1 && drafts.length === 1; // one dish stays the same dish whatever its new title
  const ids = drafts.map(() => null);
  const match = (fits) => drafts.forEach(({ recipe }, i) => {
    const n = ids[i] ? -1 : old.findIndex((d) => fits(d, recipe, i));
    if (n >= 0) ids[i] = old.splice(n, 1)[0].id;
  });
  match((d, recipe) => single || d.draft.title === recipe.title);
  match((d, recipe, i) => d.position === i && sameDish(d.draft, recipe));
  drafts.forEach((_, i) => { ids[i] ||= crypto.randomUUID(); });
  await sql.transaction((tx) => [
    tx`DELETE FROM drafts WHERE job_id = ${jobId} AND NOT (id = ANY(${ids}::uuid[]))`,
    tx`UPDATE drafts SET position = -1 - position WHERE job_id = ${jobId}`, // frees the places before they are given out again
    ...drafts.map(({ recipe, photo }, i) => tx`INSERT INTO drafts (id, user_id, job_id, position, draft, photo_url)
      VALUES (${ids[i]}, ${userId}, ${jobId}, ${i}, ${json(recipe)}::jsonb, ${photo || null})
      ON CONFLICT (id) DO UPDATE SET position = EXCLUDED.position, draft = EXCLUDED.draft, photo_url = EXCLUDED.photo_url, updated_at = now()`),
    tx`UPDATE recipes r SET draft = d.draft, photo_url = d.photo_url, saved_at = now(), updated_at = now()
      FROM drafts d WHERE d.job_id = ${jobId} AND r.id = d.id AND r.deleted_at IS NULL AND r.updated_at = r.saved_at`,
  ]);
  return ids;
}

// Recipes read in the app under this job, or [] while it is still being read
const draftsOf = async (userId, jobId) => (isId(jobId) ? (await sql`SELECT id, draft, photo_url FROM drafts
  WHERE job_id = ${jobId} AND user_id = ${userId} ORDER BY position`).map((d) => ({ ...d.draft, id: d.id, photo: d.photo_url || '' })) : []);

async function getDraft(userId, id) {
  if (!isId(id)) return null;
  const [row] = await sql`SELECT d.id, d.draft, d.photo_url, r.id IS NOT NULL AS saved FROM drafts d
    LEFT JOIN recipes r ON r.id = d.id AND r.deleted_at IS NULL WHERE d.id = ${id} AND d.user_id = ${userId}`;
  return row ? { id: row.id, recipe: row.draft, photo: row.photo_url || '', saved: row.saved } : null;
}

// 'saved', 'already' (in the book before) or 'missing' (someone else's, or older than a month)
async function approveDraft(userId, id) {
  if (!isId(id)) return 'missing';
  const [row] = await sql`WITH draft AS (
      SELECT id, user_id, draft, photo_url FROM drafts WHERE id = ${id} AND user_id = ${userId}
    ), saved AS (
      INSERT INTO recipes (id, user_id, draft, photo_url) SELECT * FROM draft
      ON CONFLICT (id) DO UPDATE SET draft = EXCLUDED.draft, photo_url = EXCLUDED.photo_url, deleted_at = NULL, saved_at = now(), updated_at = now()
        WHERE recipes.deleted_at IS NOT NULL AND recipes.user_id = EXCLUDED.user_id
      RETURNING id
    )
    SELECT (SELECT count(*) FROM draft)::int AS found, (SELECT count(*) FROM saved)::int AS added`;
  return !row.found ? 'missing' : row.added ? 'saved' : 'already';
}

// ---- Recipes of the book, shared by the bot and the app ----

const listRecipes = async (userId) => (await sql`SELECT id, draft, photo_url, saved_at FROM recipes
  WHERE user_id = ${userId} AND deleted_at IS NULL ORDER BY saved_at DESC, id`)
  .map((r) => ({ ...r.draft, id: r.id, photo: r.photo_url || '' }));

// Writes a recipe as the app sent it; someone else's id is left alone
async function putRecipe(userId, id, recipe, photo) {
  if (!isId(id)) return false;
  const rows = await sql`INSERT INTO recipes (id, user_id, draft, photo_url) VALUES (${id}, ${userId}, ${json(recipe)}::jsonb, ${photo || null})
    ON CONFLICT (id) DO UPDATE SET draft = EXCLUDED.draft, photo_url = EXCLUDED.photo_url, deleted_at = NULL, updated_at = clock_timestamp()
      WHERE recipes.user_id = EXCLUDED.user_id RETURNING id`;
  return rows.length > 0;
}

// Kept for a month, so a slip of the finger can be undone
const removeRecipe = (userId, id) => (isId(id)
  ? sql`UPDATE recipes SET deleted_at = now(), updated_at = clock_timestamp() WHERE id = ${id} AND user_id = ${userId} AND deleted_at IS NULL`
  : null);

// ---- Pages photographed in the app ----

async function addUpload(userId, bytes) {
  const id = crypto.randomUUID();
  await sql`INSERT INTO uploads (id, user_id, bytes) VALUES (${id}, ${userId}, ${bytes})`;
  return id;
}

// A long video arrives in pieces numbered from 0; the same piece sent twice is stored once
async function addPart(userId, id, part, bytes) {
  if (!isId(id)) return false;
  const rows = await sql`INSERT INTO upload_parts (id, user_id, part, bytes)
    SELECT ${id}::uuid, ${userId}, ${part}, ${bytes}
    WHERE NOT EXISTS (SELECT 1 FROM upload_parts WHERE id = ${id} AND user_id <> ${userId})
    ON CONFLICT (id, part) DO UPDATE SET bytes = EXCLUDED.bytes WHERE upload_parts.user_id = EXCLUDED.user_id RETURNING id`;
  return rows.length > 0;
}

async function getUpload(userId, id) {
  let rows = isId(id) ? await sql`SELECT bytes FROM uploads WHERE id = ${id} AND user_id = ${userId}` : [];
  if (!rows.length && isId(id)) rows = await sql`SELECT bytes FROM upload_parts WHERE id = ${id} AND user_id = ${userId} ORDER BY part`;
  if (!rows.length) throw Object.assign(new Error('upload is gone'), { code: 'unreadable' });
  return rows.length === 1 ? rows[0].bytes : Buffer.concat(rows.map((r) => r.bytes));
}

// ---- Limits, costs and failures ----

// Counts one more use today; null when the limit is reached, otherwise how many are left
async function takeSlot(userId, kind, limit) {
  const [row] = await sql`INSERT INTO usage (user_id, day, kind, count) SELECT ${userId}, (now() AT TIME ZONE 'Asia/Jerusalem')::date, ${kind}, 1 WHERE ${limit} > 0
    ON CONFLICT (user_id, day, kind) DO UPDATE SET count = usage.count + 1 WHERE usage.count < ${limit} RETURNING count`;
  return row ? limit - row.count : null;
}

const addUsage = (userId, kind, amount) => sql`INSERT INTO usage (user_id, day, kind, count) VALUES (${userId}, (now() AT TIME ZONE 'Asia/Jerusalem')::date, ${kind}, ${Math.max(0, Math.round(amount))})
  ON CONFLICT (user_id, day, kind) DO UPDATE SET count = greatest(0, usage.count + ${Math.round(amount)})`;

// { read: 3, micros: 1200, ... } for one person today
const usageToday = async (userId) => Object.fromEntries((await sql`SELECT kind, count FROM usage
  WHERE user_id = ${userId} AND day = (now() AT TIME ZONE 'Asia/Jerusalem')::date`).map((r) => [r.kind, r.count]));

// Millionths of a dollar spent on Claude by everybody: { today, month }
async function spending() {
  const [row] = await sql`SELECT coalesce(sum(count) FILTER (WHERE day = (now() AT TIME ZONE 'Asia/Jerusalem')::date), 0)::float8 AS today, coalesce(sum(count), 0)::float8 AS month
    FROM usage WHERE kind = 'micros' AND day > (now() AT TIME ZONE 'Asia/Jerusalem')::date - 30`;
  return row;
}

const logProblem = (userId, stage, code, detail = '') => sql`INSERT INTO problems (user_id, stage, code, detail)
  VALUES (${userId || null}, ${stage}, ${String(code).slice(0, 60)}, ${String(detail).slice(0, 500)})`;
const recentProblems = (limit = 5) => sql`SELECT at, user_id, stage, code, detail FROM problems ORDER BY id DESC LIMIT ${limit}`;

// True at most once per period for the same key, however many workers ask
async function onceIn(key, hours) {
  const rows = await sql`INSERT INTO meta (key, value) VALUES (${`once:${key}`}, '') ON CONFLICT (key) DO UPDATE SET at = now()
    WHERE meta.at < now() - ${`${hours} hours`}::interval RETURNING key`;
  return rows.length > 0;
}

// Links, screenshots and unsaved drafts live for a month. Returns addresses of photos nobody needs any more
async function cleanUp() {
  const [, , , , , , , drafts, recipes] = await sql.transaction((tx) => [
    tx`DELETE FROM job_items WHERE created_at < now() - interval '30 days'`,
    tx`DELETE FROM jobs WHERE updated_at < now() - interval '30 days'`,
    tx`DELETE FROM uploads WHERE created_at < now() - interval '1 day'`,
    tx`DELETE FROM upload_parts WHERE created_at < now() - interval '1 day'`,
    tx`DELETE FROM visits WHERE day < CURRENT_DATE - 1`,
    tx`DELETE FROM problems WHERE at < now() - interval '90 days'`,
    tx`DELETE FROM usage WHERE day < now()::date - 90`,
    tx`DELETE FROM drafts d WHERE d.updated_at < now() - interval '30 days'
      RETURNING CASE WHEN EXISTS (SELECT 1 FROM recipes r WHERE r.id = d.id) THEN NULL ELSE d.photo_url END AS photo, d.draft->>'photoSmall' AS small,
        CASE WHEN EXISTS (SELECT 1 FROM recipes r WHERE r.id = d.id) THEN NULL ELSE d.draft->'frames' END AS frames`,
    tx`DELETE FROM recipes WHERE deleted_at < now() - interval '30 days' RETURNING photo_url AS photo, draft->>'photoSmall' AS small, draft->'frames' AS frames`,
  ]);
  const gone = [...drafts, ...recipes].flatMap((r) => [...(r.photo ? [r.photo, r.small] : []), ...(r.frames || []).flatMap((f) => [f.photo, f.photoSmall])]);
  return [...new Set(gone.filter(Boolean))];
}

module.exports = {
  isId, addItem, hasOpenJob, addPart, claimJob, finishJob, setStatusMessage, setDraftMessages, reopenJob, waitForPages, lostJobs,
  saveDrafts, draftsOf, getDraft, approveDraft, listRecipes, putRecipe, removeRecipe, addUpload, getUpload,
  takeSlot, addUsage, usageToday, spending, logProblem, recentProblems, onceIn, cleanUp,
};
