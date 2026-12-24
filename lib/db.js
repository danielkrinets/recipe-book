// One door to Neon Postgres. The client is created on first use, so requiring this file needs no env vars.
const { neon } = require('@neondatabase/serverless');

const SCHEMA = 3; // raise it together with a new statement in schema()
let client;
const raw = () => (client ||= neon(process.env.DATABASE_URL));

const schema = (sql) => [
  // Several cold starts may arrive at once; the lock lets one of them create the tables while the others wait
  sql`SELECT pg_advisory_xact_lock(20261222)`,
  sql`CREATE TABLE IF NOT EXISTS meta (
    key text PRIMARY KEY, value text NOT NULL, at timestamptz NOT NULL DEFAULT now())`,

  // Everybody who has written to the bot or opened the app. Only status 'approved' (and the admin) gets past the door;
  // password and second step belong to the admin panel alone
  sql`CREATE TABLE IF NOT EXISTS users (
    id bigint PRIMARY KEY, name text NOT NULL DEFAULT '', lang text NOT NULL DEFAULT '', role text NOT NULL DEFAULT 'member',
    password text, totp_secret text, totp_pending text, totp_step bigint NOT NULL DEFAULT 0, recovery jsonb NOT NULL DEFAULT '[]',
    fails int NOT NULL DEFAULT 0, lock_level int NOT NULL DEFAULT 0, locked_until timestamptz,
    prefs jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now())`,
  sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'none'`, // none, pending, approved, denied, blocked
  sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS username text NOT NULL DEFAULT ''`,
  sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS strikes int NOT NULL DEFAULT 0`,
  sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS note text NOT NULL DEFAULT ''`, // why access was taken away
  sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS device text NOT NULL DEFAULT ''`, // phone and city, when the page was opened
  sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS changed_at timestamptz NOT NULL DEFAULT now()`,
  // One row per confirmed device (stage 'full'), per device waiting for the admin ('pending') and per admin visit ('admin')
  sql`CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY, user_id bigint NOT NULL, device text NOT NULL DEFAULT '', stage text NOT NULL DEFAULT 'full',
    created_at timestamptz NOT NULL DEFAULT now(), seen_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL)`,
  sql`CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)`,
  // Which accounts came from one address today, as hashes: stops one person from flooding the admin with many accounts
  sql`CREATE TABLE IF NOT EXISTS visits (
    ip text NOT NULL, user_id bigint NOT NULL, day date NOT NULL DEFAULT CURRENT_DATE, PRIMARY KEY (ip, day, user_id))`,

  // Recipes and the drafts they come from
  sql`CREATE TABLE IF NOT EXISTS drafts (
    id uuid PRIMARY KEY, user_id bigint NOT NULL, draft jsonb NOT NULL, photo_url text, created_at timestamptz NOT NULL DEFAULT now())`,
  sql`ALTER TABLE drafts ADD COLUMN IF NOT EXISTS job_id uuid`,
  sql`ALTER TABLE drafts ADD COLUMN IF NOT EXISTS position int`,
  sql`ALTER TABLE drafts ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
  sql`CREATE UNIQUE INDEX IF NOT EXISTS drafts_job ON drafts (job_id, position)`,
  sql`CREATE TABLE IF NOT EXISTS recipes (
    id uuid PRIMARY KEY, user_id bigint NOT NULL, draft jsonb NOT NULL, photo_url text, saved_at timestamptz NOT NULL DEFAULT now())`,
  sql`ALTER TABLE recipes ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
  sql`ALTER TABLE recipes ADD COLUMN IF NOT EXISTS deleted_at timestamptz`,
  sql`CREATE INDEX IF NOT EXISTS recipes_user ON recipes (user_id)`,

  // What people sent to the bot. A job collects everything that belongs together: ten photos, a photo and a text...
  // version goes up with every new item, claimed is the version a worker is reading, finished is the version already answered
  sql`CREATE TABLE IF NOT EXISTS jobs (
    id uuid PRIMARY KEY, user_id bigint NOT NULL, chat_id bigint NOT NULL, lang text NOT NULL DEFAULT '',
    open boolean NOT NULL DEFAULT false, open_until timestamptz NOT NULL DEFAULT now(),
    version int NOT NULL DEFAULT 1, claimed int NOT NULL DEFAULT 0, finished int NOT NULL DEFAULT 0,
    status_message bigint, draft_messages jsonb NOT NULL DEFAULT '[]', error text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
  sql`CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_open ON jobs (user_id) WHERE open`,
  sql`CREATE TABLE IF NOT EXISTS job_items (
    user_id bigint NOT NULL, message_id bigint NOT NULL, job_id uuid NOT NULL, group_id text, item jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, message_id))`,
  sql`CREATE INDEX IF NOT EXISTS job_items_job ON job_items (job_id)`,

  // Pages photographed in the app wait here until they are read
  sql`CREATE TABLE IF NOT EXISTS uploads (
    id uuid PRIMARY KEY, user_id bigint NOT NULL, bytes bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,

  // Videos and recordings come from the app in pieces, a request of Vercel holds 4.5 MB only
  sql`CREATE TABLE IF NOT EXISTS upload_parts (
    id uuid NOT NULL, user_id bigint NOT NULL, part int NOT NULL, bytes bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id, part))`,

  // Daily counters behind the limits, and a short memory of failures (Vercel keeps logs for an hour only)
  sql`CREATE TABLE IF NOT EXISTS usage (
    user_id bigint NOT NULL, day date NOT NULL, kind text NOT NULL, count int NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day, kind))`,
  sql`CREATE TABLE IF NOT EXISTS problems (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(),
    user_id bigint, stage text NOT NULL, code text NOT NULL, detail text NOT NULL DEFAULT '')`,

  sql`INSERT INTO meta (key, value) VALUES ('schema', ${String(SCHEMA)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, at = now()`,
];

async function installedSchema() {
  try {
    const [row] = await raw()`SELECT value FROM meta WHERE key = 'schema'`;
    return row ? Number(row.value) : 0;
  } catch (err) {
    if (err.code === '42P01') return 0; // the table does not exist yet
    throw err;
  }
}

let ready;
function ensureSchema() {
  ready ||= (async () => {
    if ((await installedSchema()) < SCHEMA) await raw().transaction(schema);
  })().catch((err) => {
    ready = null; // retry on the next call instead of remembering the failure
    throw err;
  });
  return ready;
}

// Usage: await sql`SELECT ... WHERE id = ${id}` returns the rows
async function sql(strings, ...values) {
  await ensureSchema();
  return raw()(strings, ...values);
}

// Usage: await sql.transaction((tx) => [tx`...`, tx`...`]) returns the rows of every statement
sql.transaction = async (build) => {
  await ensureSchema();
  return raw().transaction(build);
};

module.exports = { sql, schema };
