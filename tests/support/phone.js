// The real app in the real Chrome on a phone-sized screen, talking to the real server code.
// Only Telegram, Claude and the photo storage are played
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { startWorld, recipe, reply, PASSWORD } = require('./world');
const { fakeClaude } = require('./claude');

const ROOT = path.join(__dirname, '../..');
const API = 'https://recipe-book-tma.vercel.app/api/app';
const TYPES = { '.html': 'text/html', '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.png': 'image/png' };
const BLOB = 'https://x.public.blob.vercel-storage.com';

function sign(user) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify(user) });
  const check = [...params.keys()].sort().map((k) => `${k}=${params.get(k)}`).join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(process.env.TELEGRAM_BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', key).update(check).digest('hex'));
  return params.toString();
}

// Runs inside the page instead of telegram-web-app.js
const telegram = (initData, user) => `window.tgLog = []; window.Telegram = { WebApp: new Proxy({
  initData: ${JSON.stringify(initData)}, initDataUnsafe: { user: ${JSON.stringify(user)} }, platform: 'ios',
  isVersionAtLeast: () => true, HapticFeedback: { impactOccurred() {}, selectionChanged() {}, notificationOccurred() {} },
  BackButton: { on: null, visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, onClick(f) { this.on = f; } },
}, { get: (o, k) => (k in o ? o[k] : (...a) => { window.tgLog.push([k, ...a]); }) }) };`;

async function startPhones() {
  const w = await startWorld();
  const { createHandler } = require('../../api/app');
  const { createAi } = require('../../lib/ai');
  const { createChat } = require('../../lib/chat');
  const server = http.createServer((req, res) => {
    const file = path.join(ROOT, path.normalize(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || !TYPES[path.extname(file)]) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/index.html`;
  const browser = await chromium.launch({ channel: 'chrome' });
  let next = 20_000;

  // One person with a phone. storage: what the old app left on it; slow: extra ms for every answer.
  // status: 'none' for a stranger. A confirmed device is opened by the app itself on the first visit
  async function phone({ status = 'approved', admin = false, lang = 'ru', claude = [reply(recipe())], chatClaude = [{ kind: 'recipe', answer: '' }], storage = {}, recipes = [], started = true, toured = true, telegramApp = true, query = '', width = 390, height = 844, reducedMotion = 'no-preference', slow = 0, id = ++next, open = true } = {}) {
    const user = { id, first_name: 'Катя', language_code: lang };
    const say = [];
    const blobs = new Map();
    const claudeApi = fakeClaude(...claude);
    const chatApi = fakeClaude(...chatClaude);
    const client = (fake) => createAi({ fetch: fake.fetch, apiKey: 'test', retries: 0, limit: 5000 });
    if (admin) process.env.ADMIN_ID = String(id);
    const handler = createHandler({
      ai: client(claudeApi),
      chat: createChat({ store: w.store, ai: client(chatApi) }),
      bot: { say: async (chat, text, keyboard) => say.push({ chat, text, keyboard }), welcome: async (chat) => say.push({ chat, text: 'welcome' }), alertOwner: async (code) => say.push({ text: `alert ${code}` }) },
      photos: {
        removePhotos: async (urls) => { for (const url of urls) blobs.delete(url); },
        savePhoto: async (owner, cover) => {
          const base = `${BLOB}/photos/${owner}/${crypto.randomUUID()}`;
          blobs.set(`${base}.jpg`, cover.full).set(`${base}-s.jpg`, cover.small);
          return { photo: `${base}.jpg`, photoSmall: `${base}-s.jpg`, blur: cover.blur, tint: cover.tint };
        },
      },
      defer: (work) => work,
    });
    const data = { ...storage };
    if (status !== 'none' && !(await w.sql`SELECT 1 FROM users WHERE id = ${id}`).length) {
      await w.sql`INSERT INTO users (id, status, name) VALUES (${id}, ${status}, 'Катя')`;
      await w.accounts.setPrefs(id, { cats: [], started, toured });
      for (const r of recipes) await w.store.putRecipe(id, crypto.randomUUID(), r, r.photo || '');
    }
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, reducedMotion, permissions: ['clipboard-write', 'clipboard-read'] });
    const page = await context.newPage();
    const me = { id, page, context, say, blobs, calls: claudeApi.calls, chatCalls: chatApi.calls, errors: [], requests: [], offline: false, slow };
    page.on('pageerror', (e) => me.errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|will save later|sync failed/.test(m.text())) me.errors.push(m.text()); });
    await page.addInitScript((items) => { if (sessionStorage.seeded) return; sessionStorage.seeded = 1; for (const [k, v] of Object.entries(items)) localStorage.setItem(k, JSON.stringify(v)); }, data);
    await context.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'text/javascript', body: telegramApp ? telegram(sign(user), user) : '' }));
    await context.route(`${BLOB}/**`, (r) => { const b = blobs.get(r.request().url()); return b ? r.fulfill({ contentType: 'image/jpeg', body: b }) : r.fulfill({ status: 404 }); });
    await context.route(API, async (r) => {
      const req = r.request();
      const headers = await req.allHeaders();
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type,x-telegram-init-data,authorization,x-upload' };
      if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      if (me.offline) return r.abort();
      const bytes = req.postDataBuffer();
      const json = (headers['content-type'] || '').includes('json');
      const body = json ? JSON.parse(bytes.toString()) : bytes;
      me.requests.push(json ? body.action : 'upload');
      const res = { code: 0, setHeader() {}, status(c) { this.code = c; return this; }, json(d) { this.body = d; return this; }, end() { return this; } };
      await handler({ method: 'POST', headers, body }, res);
      if (me.slow) await new Promise((ok) => setTimeout(ok, me.slow));
      if (me.offline) return r.abort();
      return r.fulfill({ status: res.code, headers: cors, contentType: 'application/json', body: JSON.stringify(res.body || {}) });
    });
    me.open = (q = query) => page.goto(url + q);
    me.tap = (name, options = {}) => page.getByRole('button', { name, ...options }).last().click();
    me.book = () => w.store.listRecipes(id);
    me.settle = () => page.waitForTimeout(700);
    if (open) await me.open();
    return me;
  }
  return { ...w, phone, browser, stop: async () => { await browser.close(); server.close(); await w.stop(); } };
}

module.exports = { startPhones, recipe, reply, PASSWORD, BLOB };
