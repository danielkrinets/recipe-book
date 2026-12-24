// Run from the project root: npm test. The SQL runs in a real Postgres (PGlite) behind the production driver
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startNeon } = require('./support/neon');

let neon;
let store;
let sql;
before(async () => {
  neon = await startNeon();
  store = require('../lib/store');
  ({ sql } = require('../lib/db'));
});
after(() => neon.stop());

let person = 100;
let messageId = 0;
const newPerson = () => ++person;
const add = (userId, over = {}) => store.addItem({ userId, chatId: userId, messageId: ++messageId, item: { type: 'photo', file: `f${messageId}` }, burst: true, ...over });
const SOUP = { title: 'Борщ', ingredients: [], steps: ['Варить'] };

test('ten photos at the same moment make one job, and only the last worker reads it', async () => {
  const me = newPerson();
  const jobs = await Promise.all(Array.from({ length: 10 }, () => add(me, { group: 'album' })));
  assert.equal(new Set(jobs.map((j) => j.id)).size, 1);
  assert.deepEqual(jobs.map((j) => j.version).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(jobs.filter((j) => j.created).length, 1);
  const claims = (await Promise.all(jobs.map((j) => store.claimJob(j.id, j.version)))).filter(Boolean);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].items.length, 10);
  const order = claims[0].items.map((i) => i.message);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test('a repeated Telegram update changes nothing', async () => {
  const me = newPerson();
  const first = await add(me, { messageId: 5 });
  assert.equal(await add(me, { messageId: 5 }), null);
  assert.ok(await store.claimJob(first.id, first.version), 'the first worker is still the newest');
  const same = await Promise.all([add(me, { messageId: 6 }), add(me, { messageId: 6 })]);
  assert.equal(same.filter(Boolean).length, 1);
});

test('two people never share a job', async () => {
  const [a, b] = [await add(newPerson()), await add(newPerson())];
  assert.notEqual(a.id, b.id);
});

test('after reading has started, the next photo is a new recipe', async () => {
  const me = newPerson();
  const first = await add(me);
  await store.claimJob(first.id, first.version);
  assert.notEqual((await add(me)).id, first.id);
});

test('a late page of the same album returns to its job, and the earlier reading is dropped', async () => {
  const me = newPerson();
  const first = await add(me, { group: 'late' });
  assert.ok(await store.claimJob(first.id, first.version));
  const second = await add(me, { group: 'late' });
  assert.equal(second.id, first.id);
  assert.equal(second.version, 2);
  assert.equal(await store.finishJob(first.id, 1), null, 'the first reading is outdated');
  const claim = await store.claimJob(second.id, second.version);
  assert.equal(claim.items.length, 2);
  assert.ok(await store.finishJob(second.id, 2));
  assert.equal(await store.finishJob(second.id, 2), null, 'an answer is given once');
});

test('links and videos do not wait for photos', async () => {
  const me = newPerson();
  const link = await add(me, { burst: false });
  const photo = await add(me);
  assert.notEqual(link.id, photo.id);
});

test('photos do not join a job abandoned by a crashed worker', async () => {
  const me = newPerson();
  const old = await add(me);
  await sql`UPDATE jobs SET open_until = now() - interval '1 second' WHERE id = ${old.id}`;
  assert.notEqual((await add(me)).id, old.id);
});

test('"add a photo" returns the next photos to an answered job', async () => {
  const me = newPerson();
  const job = await add(me);
  await store.claimJob(job.id, 1);
  await store.finishJob(job.id, 1);
  await add(me); // another recipe is being collected
  assert.equal(await store.waitForPages(me, job.id, 10), true);
  const more = await add(me);
  assert.equal(more.id, job.id);
  assert.equal((await store.claimJob(more.id, more.version)).items.length, 2);
  assert.equal(await store.waitForPages(newPerson(), job.id, 10), false, 'not a job of this person');
});

test('a failed reading can be repeated, a running one cannot', async () => {
  const me = newPerson();
  const job = await add(me);
  await store.claimJob(job.id, 1);
  assert.equal(await store.reopenJob(me, job.id), null);
  await store.finishJob(job.id, 1, 'busy');
  assert.equal(await store.reopenJob(newPerson(), job.id), null);
  assert.equal(await store.reopenJob(me, job.id), 2);
  assert.equal((await store.claimJob(job.id, 2)).items.length, 1);
  assert.equal(await store.reopenJob(me, 'nonsense'), null);
});

test('a job whose worker died is found once', async () => {
  const me = newPerson();
  const job = await add(me);
  await store.claimJob(job.id, 1);
  assert.equal((await store.lostJobs(me)).length, 0, 'it may still be working');
  await sql`UPDATE jobs SET updated_at = now() - interval '7 minutes' WHERE id = ${job.id}`;
  assert.equal((await store.lostJobs(me)).length, 1);
  assert.equal((await store.lostJobs(me)).length, 0);
  assert.equal(await store.reopenJob(me, job.id), 2);
});

async function answered(me, ...recipes) {
  const job = await add(me);
  return { job, ids: await store.saveDrafts(me, job.id, recipes.map((recipe) => ({ recipe, photo: 'https://blob.test/1.jpg' }))) };
}

test('a draft gets into the book only after approval, and only once', async () => {
  const me = newPerson();
  const { ids } = await answered(me, SOUP, { ...SOUP, title: 'Плов' });
  assert.equal((await store.listRecipes(me)).length, 0);
  assert.equal(await store.approveDraft(me, ids[0]), 'saved');
  assert.equal(await store.approveDraft(me, ids[0]), 'already');
  assert.equal(await store.approveDraft(newPerson(), ids[1]), 'missing');
  assert.equal(await store.approveDraft(me, 'nonsense'), 'missing');
  const book = await store.listRecipes(me);
  assert.deepEqual(book.map((r) => [r.id, r.title, r.photo]), [[ids[0], 'Борщ', 'https://blob.test/1.jpg']]);
  assert.equal((await store.getDraft(me, ids[0])).saved, true);
  assert.equal((await store.getDraft(me, ids[1])).saved, false);
  assert.equal(await store.getDraft(newPerson(), ids[1]), null);
});

test('a second reading replaces the draft and an untouched saved recipe, but not an edited one', async () => {
  const me = newPerson();
  const { job, ids } = await answered(me, SOUP, { ...SOUP, title: 'Плов' });
  await store.approveDraft(me, ids[0]);
  await store.approveDraft(me, ids[1]);
  await store.putRecipe(me, ids[1], { ...SOUP, title: 'Мой плов' }, '');
  const again = await store.saveDrafts(me, job.id, [{ recipe: { ...SOUP, title: 'Борщ целиком' } }, { recipe: { ...SOUP, title: 'Плов целиком' } }]);
  assert.deepEqual(again, ids);
  assert.deepEqual((await store.listRecipes(me)).map((r) => r.title).sort(), ['Борщ целиком', 'Мой плов']);
  await store.saveDrafts(me, job.id, [{ recipe: SOUP }]);
  assert.equal(await store.getDraft(me, ids[1]), null, 'fewer recipes, fewer drafts');
});

test('a deleted recipe can come back from its draft', async () => {
  const me = newPerson();
  const { ids } = await answered(me, SOUP);
  await store.approveDraft(me, ids[0]);
  await store.removeRecipe(me, ids[0]);
  assert.equal((await store.listRecipes(me)).length, 0);
  assert.equal(await store.approveDraft(me, ids[0]), 'saved');
  assert.equal((await store.listRecipes(me)).length, 1);
});

test('nobody can overwrite or delete a recipe of another person', async () => {
  const [me, other] = [newPerson(), newPerson()];
  const id = crypto.randomUUID();
  assert.equal(await store.putRecipe(me, id, SOUP, ''), true);
  assert.equal(await store.putRecipe(other, id, { ...SOUP, title: 'взлом' }, ''), false);
  await store.removeRecipe(other, id);
  assert.deepEqual((await store.listRecipes(me)).map((r) => r.title), ['Борщ']);
});

test('photos from the app keep every byte and belong to one person', async () => {
  const me = newPerson();
  const bytes = crypto.randomBytes(300_000);
  const id = await store.addUpload(me, bytes);
  assert.ok((await store.getUpload(me, id)).equals(bytes));
  await assert.rejects(store.getUpload(newPerson(), id), (e) => e.code === 'unreadable');
  await assert.rejects(store.getUpload(me, 'x'), (e) => e.code === 'unreadable');
});

test('the daily limit holds under parallel requests', async () => {
  const me = newPerson();
  const left = await Promise.all(Array.from({ length: 8 }, () => store.takeSlot(me, 'read', 5)));
  assert.deepEqual(left.filter((n) => n !== null).sort(), [0, 1, 2, 3, 4]);
  assert.equal((await store.usageToday(me)).read, 5);
  await store.addUsage(me, 'read', -1);
  assert.equal(await store.takeSlot(me, 'read', 5), 0);
  assert.equal(await store.takeSlot(me, 'none', 0), null);
});

test('spending is added up over everybody', async () => {
  const before_ = await store.spending();
  await store.addUsage(newPerson(), 'micros', 1500.4);
  await store.addUsage(newPerson(), 'micros', 500);
  const after_ = await store.spending();
  assert.equal(after_.today - before_.today, 2000);
  assert.equal(after_.month - before_.month, 2000);
});

test('an alert goes out once per period', async () => {
  const asked = await Promise.all([1, 2, 3].map(() => store.onceIn('money', 6)));
  assert.equal(asked.filter(Boolean).length, 1);
  await sql`UPDATE meta SET at = now() - interval '7 hours' WHERE key = 'once:money'`;
  assert.equal(await store.onceIn('money', 6), true);
});

test('failures are remembered for the owner', async () => {
  await store.logProblem(null, 'read', 'busy', 'x'.repeat(2000));
  const [last] = await store.recentProblems(1);
  assert.equal(last.code, 'busy');
  assert.equal(last.detail.length, 500);
});

test('after a month links, screenshots and unsaved drafts disappear, the book stays', async () => {
  const me = newPerson();
  const { job, ids } = await answered(me, { ...SOUP, photoSmall: 'https://blob.test/kept-small.jpg' }, { ...SOUP, title: 'Плов', photoSmall: 'https://blob.test/small.jpg' });
  await store.approveDraft(me, ids[0]);
  await sql`UPDATE drafts SET updated_at = now() - interval '31 days' WHERE job_id = ${job.id}`;
  await sql`UPDATE job_items SET created_at = now() - interval '31 days' WHERE job_id = ${job.id}`;
  await sql`UPDATE jobs SET updated_at = now() - interval '31 days' WHERE id = ${job.id}`;
  assert.deepEqual(await store.cleanUp(), ['https://blob.test/1.jpg', 'https://blob.test/small.jpg']);
  assert.equal((await store.listRecipes(me)).length, 1);
  assert.equal((await sql`SELECT count(*)::int AS n FROM job_items WHERE job_id = ${job.id}`)[0].n, 0);
  await store.removeRecipe(me, ids[0]);
  assert.deepEqual(await store.cleanUp(), []);
  await sql`UPDATE recipes SET deleted_at = now() - interval '31 days' WHERE id = ${ids[0]}`;
  assert.deepEqual(await store.cleanUp(), ['https://blob.test/1.jpg', 'https://blob.test/kept-small.jpg']);
});

test('tables of the current production version are upgraded without losing anything', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const db = new PGlite();
  // exactly what lib/store.js in production creates today
  await db.exec(`CREATE TABLE drafts (id uuid PRIMARY KEY, user_id bigint NOT NULL, draft jsonb NOT NULL, photo_url text, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE recipes (id uuid PRIMARY KEY, user_id bigint NOT NULL, draft jsonb NOT NULL, photo_url text, saved_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE album_parts (group_id text NOT NULL, message_id bigint NOT NULL, user_id bigint NOT NULL, file_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (group_id, message_id));
    INSERT INTO recipes VALUES ('${crypto.randomUUID()}', 1, '{"title":"Старый рецепт"}', 'https://blob.test/old.jpg', '2026-11-14'), ('${crypto.randomUUID()}', 1, '{"title":"Второй"}', NULL, '2026-11-15');
    INSERT INTO drafts VALUES ('${crypto.randomUUID()}', 1, '{"title":"Черновик"}', NULL, '2026-11-14'), ('${crypto.randomUUID()}', 1, '{"title":"Черновик 2"}', NULL, '2026-11-14')`);
  const { schema } = require('../lib/db');
  const build = (strings, ...values) => ({ text: strings.reduce((out, s, i) => `${out}$${i}${s}`), values });
  for (const { text, values } of schema(build)) await db.query(text, values);
  for (const { text, values } of schema(build)) await db.query(text, values); // a second run does no harm
  const { rows } = await db.query('SELECT draft, deleted_at, updated_at IS NOT NULL AS stamped FROM recipes ORDER BY saved_at');
  assert.deepEqual(rows.map((r) => [r.draft.title, r.deleted_at, r.stamped]), [['Старый рецепт', null, true], ['Второй', null, true]]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM drafts')).rows[0].n, 2);
  await db.close();
});
