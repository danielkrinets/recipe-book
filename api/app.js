// The one door between the app and the server: POST { action, ... }.
// Every request needs initData signed by Telegram. Only an approved person on a confirmed device gets the app and data;
// the admin panel additionally needs its password and second step
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { waitUntil } = require('@vercel/functions');
const { verifyInitData } = require('../lib/initdata');
const { cors } = require('../lib/cors');
const realStore = require('../lib/store');
const realAccounts = require('../lib/accounts');
const realAccess = require('../lib/access');
const realPhotos = require('../lib/photos');
const { createAi } = require('../lib/ai');
const { createBot } = require('../lib/bot');
const { createChat, obvious } = require('../lib/chat');
const { drawDish } = require('../lib/drawing');
const { createReader, DAILY_READS, DAILY_TRANSLATIONS, DAILY_BUDGET } = require('../lib/reader');
const { cutCover } = require('../lib/images');
const { cleanRecipe, validLang, translateRecipe } = require('../lib/translate');
const { cleanForStore, cleanPrefs } = require('../lib/recipe');
const { TEXTS, pickLang } = require('../lib/texts');

const WEEK = 7 * 24 * 60 * 60; // an app left open for days keeps working while its session lives
const MAX_TEXT = 20_000;
const MAX_UPLOADS = 20;
const DAILY_PHOTOS = 200;
const DAILY_MEDIA = 10; // videos and recordings uploaded in the app, per person
const MAX_PARTS = 25; // of 4 MB each
const DAILY_DRAWINGS = 20;
const APP_PAGE = path.join(__dirname, '_app.html'); // the underscore keeps it out of the public site
const LINK = /https?:\/\/[^\s<>"']+/g;

class Refusal extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    Object.assign(this, { status, code, extra });
  }
}
const need = (ok, status, code) => { if (!ok) throw new Refusal(status, code); };
const str = (v, max) => { need(typeof v === 'string' && v.length <= max, 400, 'bad_request'); return v; };

const bearer = (req) => /^Bearer ([\w-]{20,100})$/.exec(req.headers.authorization || '')?.[1] || '';

const header = (req, name) => String(req.headers[name] || '');
// Vercel fills these itself, a visitor cannot choose them
const visitorIp = (req) => header(req, 'x-real-ip') || header(req, 'x-forwarded-for').split(',')[0].trim();
function cityOf(req) {
  try { return decodeURIComponent(header(req, 'x-vercel-ip-city')).slice(0, 40); } catch { return ''; }
}

function createHandler({ store = realStore, accounts = realAccounts, access = realAccess, photos = realPhotos, ai, bot, reader, chat, page = () => fs.readFileSync(APP_PAGE, 'utf8'), defer = waitUntil } = {}) {
  const claude = () => (ai ||= createAi());
  const messenger = () => (bot ||= createBot({ store, accounts, access, photos }));
  const alert = (code) => messenger().alertOwner(code);
  const reading = () => (reader ||= createReader({ store, photos, ai: claude(), alert }));
  const talking = () => (chat ||= createChat({ store, ai: claude(), alert }));
  const notify = (work) => defer(Promise.resolve().then(work).catch((err) => console.error('notice failed', err.message)));

  const describe = (who) => ({ id: who.id, name: who.name, admin: who.admin, prefs: who.prefs });

  // A new phone of an approved person: the admin is told who and from where, and decides
  function askAboutDevice(who, token, device) {
    notify(() => messenger().say(access.adminId(), ['Вход с нового устройства', [who.name, who.username && `@${who.username}`].filter(Boolean).join(', ') || String(who.id), device].join('\n'), {
      inline_keyboard: [[{ text: 'Не знаю его', callback_data: `dev:n:${accounts.deviceRef(token)}` }, { text: 'Одобрить', callback_data: `dev:y:${accounts.deviceRef(token)}` }]],
    }));
  }

  // The first question of the app: what may this person see on this device?
  async function hello({ req, person, token, user: who, body }) {
    const device = [str(body.device || '', 60), cityOf(req)].filter(Boolean).join(', ');
    if (!who.allowed) {
      // Remember phone and city for the admin's question; many accounts from one address are not remembered
      if (await access.fromIp(visitorIp(req), who.id)) await access.meet(person, device);
      return { state: 'closed', status: who.status };
    }
    await access.meet(person, device);
    if (!who.admin && !(await access.botOn())) return { state: 'off' };
    const state = await accounts.deviceState(who.id, token);
    if (state === 'full') return { state: 'ready', user: describe(who) };
    if (state === 'pending') return { state: 'device_wait' };
    if (!person.fresh) return { state: 'reopen' }; // the signature is too old to add a device
    // The first device comes with the approval, every further one is confirmed by the admin
    if (who.admin || (await accounts.usedDevices(who.id)) === 0) {
      return { state: 'ready', token: await accounts.openSession(who.id, device), user: describe(who) };
    }
    if (!(await access.fromIp(visitorIp(req), who.id)) || !(await access.notice())) throw new Refusal(429, 'limit');
    const pending = await accounts.openSession(who.id, device, 'pending');
    askAboutDevice(who, pending, device);
    return { state: 'device_wait', token: pending };
  }

  // Runs a login step of the admin panel; a pause that has just begun is also reported in the chat
  async function guarded(who, step) {
    try {
      return await step();
    } catch (err) {
      if (!(err instanceof accounts.LoginError)) throw err;
      if (err.justNow) {
        const until = new Date(err.until).toLocaleString('ru-RU', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' });
        notify(() => messenger().say(who.id, `Кто-то несколько раз ввёл неверный пароль панели админа. Вход приостановлен до ${until}.`));
      }
      throw new Refusal(err.code === 'paused' ? 429 : 422, err.code, { left: err.left, until: err.until });
    }
  }

  // ---- For every confirmed device ----

  const actions = {
    async app() { return { html: page() }; },
    async sync({ user }) {
      notify(async () => { if (await store.onceIn('cleanup', 24)) await photos.removePhotos(await store.cleanUp()); });
      const [recipes, used] = await Promise.all([store.listRecipes(user.id), store.usageToday(user.id)]);
      return { recipes, user: describe(user), left: { read: Math.max(0, DAILY_READS - (used.read || 0)), translate: Math.max(0, DAILY_TRANSLATIONS - (used.translate || 0)) } };
    },
    async put({ user, body }) {
      const clean = cleanForStore(body.recipe, user.id);
      need(clean, 422, 'bad_recipe');
      need(await store.putRecipe(user.id, body.id, clean.recipe, clean.photo), 422, 'bad_recipe');
      return {};
    },
    async remove({ user, body }) {
      await store.removeRecipe(user.id, body.id);
      return {};
    },
    async prefs({ user, body }) {
      await accounts.setPrefs(user.id, cleanPrefs(body.prefs));
      return {};
    },

    async draft({ user, body }) {
      const draft = await store.getDraft(user.id, body.id);
      need(draft, 404, 'missing');
      return { saved: draft.saved, recipe: { ...draft.recipe, id: draft.id, photo: draft.photo } };
    },
    async approve({ user, body }) {
      const result = await store.approveDraft(user.id, body.id);
      need(result !== 'missing', 404, 'missing');
      return { result };
    },

    // job is chosen by the app: when the connection breaks, it asks for the result with "imported"
    async import({ user, lang, body }) {
      need(store.isId(body.job), 400, 'bad_request');
      const text = str(body.text || '', MAX_TEXT);
      const uploads = Array.isArray(body.uploads) ? body.uploads : [];
      need(uploads.length <= MAX_UPLOADS && uploads.every(store.isId), 400, 'bad_request');
      const media = body.media || null;
      need(!media || (store.isId(media.id) && ['video', 'audio'].includes(media.type)), 400, 'bad_request');
      need(text.trim() || uploads.length || media, 400, 'empty');
      if (obvious(text)) throw new Refusal(422, 'abuse', await access.strike(user.id, text));
      const items = uploads.map((upload) => ({ type: 'photo', upload }));
      if (media) items.push({ type: media.type, upload: media.id });
      if (text.trim()) items.push({ type: 'text', text, links: [...new Set((text.match(LINK) || []).map((l) => l.replace(/[).,;!?]+$/, '')))] });
      let result;
      try {
        result = await reading().read(user, items, { lang, careful: Boolean(body.careful) });
      } catch (err) {
        throw new Refusal(422, err.code, { host: err.host });
      }
      if (!result.recipes.length) throw new Refusal(422, 'nothing', { problem: result.problem });
      const ids = await store.saveDrafts(user.id, body.job, result.recipes.map(({ photo, ...recipe }) => ({ recipe, photo })));
      return { recipes: result.recipes.map((r, i) => ({ ...r, id: ids[i] })), trouble: result.trouble, left: result.left };
    },
    async imported({ user, body }) {
      return { recipes: await store.draftsOf(user.id, body.job) };
    },

    // The chat inside the app follows the same rules and limits as the one in Telegram
    async chat({ user, lang, body }) {
      const text = str(body.text || '', MAX_TEXT).trim();
      need(text, 400, 'empty');
      let found = { kind: 'recipe', answer: '' };
      if (obvious(text)) found = { kind: 'abuse', answer: '' };
      else if (text.length <= 600 && !text.match(LINK)) {
        try {
          found = await talking().talk(user, text, { lang });
        } catch (err) {
          throw new Refusal(422, err.code || 'internal');
        }
      }
      return found.kind === 'abuse' ? { ...found, ...(await access.strike(user.id, text)) } : found;
    },

    async draw({ user, body }) {
      const recipe = cleanRecipe(body.recipe);
      need(recipe, 400, 'bad_request');
      need((await store.spending()).today < DAILY_BUDGET, 429, 'budget');
      need((await store.takeSlot(user.id, 'draw', DAILY_DRAWINGS)) !== null, 429, 'limit');
      try {
        const done = await drawDish(recipe, claude());
        await store.addUsage(user.id, 'micros', done.micros);
        return { drawing: done.drawing };
      } catch (err) {
        if (err.micros) await store.addUsage(user.id, 'micros', err.micros);
        await store.addUsage(user.id, 'draw', -1);
        await store.logProblem(user.id, 'draw', err.code || 'internal', err.message);
        if (err.code === 'money' || err.code === 'key') notify(() => alert(err.code));
        throw new Refusal(422, err.code || 'internal');
      }
    },

    // Turns an uploaded picture into the photo of a recipe
    async photo({ user, body }) {
      // Only a picture that cannot be read is refused for good; after a failure of the database the app tries again
      const bytes = await store.getUpload(user.id, body.upload).catch((err) => { throw err.code === 'unreadable' ? new Refusal(422, 'unreadable') : err; });
      const cover = await cutCover(bytes, []).catch(() => { throw new Refusal(422, 'bad_image'); });
      need(cover, 422, 'small_photo');
      return photos.savePhoto(user.id, cover);
    },

    async translate({ user, body }) {
      const recipe = cleanRecipe(body.recipe);
      need(recipe && validLang(body.lang), 400, 'bad_request');
      need((await store.spending()).today < DAILY_BUDGET, 429, 'budget');
      const left = await store.takeSlot(user.id, 'translate', DAILY_TRANSLATIONS);
      need(left !== null, 429, 'limit');
      try {
        const done = await translateRecipe(recipe, body.lang, claude());
        await store.addUsage(user.id, 'micros', done.micros);
        return { recipe: done.recipe, left };
      } catch (err) {
        if (err.micros) await store.addUsage(user.id, 'micros', err.micros);
        await store.addUsage(user.id, 'translate', -1);
        await store.logProblem(user.id, 'translate', err.code || 'internal', err.message);
        if (err.code === 'money' || err.code === 'key') notify(() => alert(err.code));
        throw new Refusal(422, err.code || 'internal');
      }
    },

    async sessions({ user, token }) { return { sessions: await accounts.listSessions(user.id, token) }; },
    // Signs out every other phone; the next visit of one of them asks the admin again
    async lock({ user, token }) { await accounts.closeSessions(user.id, token); return {}; },
  };

  // ---- The admin panel: the admin's Telegram account, then password and second step ----

  const second = async (who, setup) => {
    const secret = await accounts.startSecondStep(who.id);
    const label = encodeURIComponent(`Kirti:${who.name || who.id}`);
    return { setup, secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=Kirti` };
  };

  const door = {
    async adminHello({ user, body }) {
      return { state: (await accounts.hasStage(user.id, body.admin, 'admin')) ? 'open' : await accounts.adminState(user.id) };
    },
    async adminCreate({ user, body, person }) {
      need(person.fresh, 401, 'reopen');
      await accounts.applyReset(user.id);
      const { setup } = await guarded(user, () => accounts.createPassword(user.id, body.password));
      return second(user, setup);
    },
    async adminLogin({ user, body, person }) {
      need(person.fresh, 401, 'reopen');
      await accounts.applyReset(user.id);
      const done = await guarded(user, () => accounts.login(user.id, str(body.password, 200), 'admin'));
      return done.setup ? second(user, done.setup) : done;
    },
    async adminStep2({ user, body }) {
      need(await accounts.hasStage(user.id, str(body.setup, 100), 'setup'), 422, 'expired');
      const recovery = await guarded(user, () => accounts.finishSecondStep(user.id, str(body.code, 40)));
      await accounts.closeSession(user.id, body.setup);
      return { recovery, admin: await accounts.openSession(user.id, '', 'admin') };
    },
    async adminCode({ user, body }) {
      return guarded(user, () => accounts.confirmLogin(user.id, str(body.ticket, 100), str(body.code, 40)));
    },
  };

  const panel = {
    async adminPanel() {
      const [on, people, money, problems] = await Promise.all([access.botOn(), access.list(), store.spending(), store.recentProblems(10)]);
      return {
        on, people, spending: { today: money.today, month: money.month, cap: DAILY_BUDGET },
        problems: problems.map((p) => ({ at: p.at, code: p.code, stage: p.stage })), // codes only, never what was sent
      };
    },
    async adminSwitch({ body }) { await access.setBot(Boolean(body.on)); return {}; },
    async adminDecide({ body }) {
      const id = Number(body.id);
      const done = await access.decide(id, Boolean(body.yes));
      if (done && body.yes) notify(() => messenger().welcome(id));
      return { done };
    },
    async adminBlock({ body }) { return { done: await access.block(Number(body.id), 'Закрыт из панели админа') }; },
    async adminUnblock({ body }) {
      const id = Number(body.id);
      const done = await access.unblock(id);
      if (done) notify(() => messenger().welcome(id));
      return { done };
    },
    async adminLogout({ user, body }) { await accounts.closeSession(user.id, body.admin); return {}; },
  };

  // Resolves to the person behind the request
  async function whoIs(req) {
    const init = req.headers['x-telegram-init-data'];
    const now = Math.floor(Date.now() / 1000);
    const person = verifyInitData(init, process.env.TELEGRAM_BOT_TOKEN, now, WEEK);
    need(person, 401, 'telegram');
    person.fresh = Boolean(verifyInitData(init, process.env.TELEGRAM_BOT_TOKEN, now));
    return { person, token: bearer(req), user: await access.find(person.id) };
  }

  return async (req, res) => {
    if (cors(req, res)) return null;
    try {
      need(req.method === 'POST', 405, 'bad_request');
      // Without a signature of Telegram there is nothing here at all
      const { person, token, user } = await whoIs(req);

      // What a confirmed device may do; the switch in the admin panel closes it to everybody else
      const enter = async () => {
        need(user.allowed, 403, 'closed');
        need(user.admin || (await access.botOn()), 503, 'off');
        need(await accounts.checkSession(user.id, token), 401, 'login');
      };

      // Photos and videos come as raw bytes, everything else as JSON
      if (Buffer.isBuffer(req.body)) {
        await enter();
        need(req.body.length > 0, 400, 'bad_request');
        const piece = header(req, 'x-upload');
        if (piece) {
          const [, id, part] = /^([0-9a-f-]{36}):(\d{1,2})$/.exec(piece) || [];
          need(store.isId(id) && Number(part) < MAX_PARTS, 400, 'bad_request');
          if (Number(part) === 0) need((await store.takeSlot(user.id, 'media', DAILY_MEDIA)) !== null, 429, 'limit');
          else need((await store.takeSlot(user.id, 'parts', DAILY_MEDIA * MAX_PARTS)) !== null, 429, 'limit');
          need(await store.addPart(user.id, id, Number(part), req.body), 400, 'bad_request');
          return res.status(200).json({ id });
        }
        need((await store.takeSlot(user.id, 'photos', DAILY_PHOTOS)) !== null, 429, 'limit');
        return res.status(200).json({ id: await store.addUpload(user.id, req.body) });
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const lang = pickLang(body.ui || person.language_code);
      const context = { req, person, token, user, body, lang };
      const { action } = body;
      const own = (map) => typeof action === 'string' && Object.hasOwn(map, action);
      if (action === 'hello') return res.status(200).json(await hello(context));
      const work = own(actions) ? actions[action] : own(door) ? door[action] : own(panel) ? panel[action] : null;
      need(work, 400, 'bad_request');
      await enter();
      if (!own(actions)) need(user.admin, 403, 'closed');
      if (own(panel)) need(await accounts.hasStage(user.id, body.admin, 'admin'), 401, 'admin_login');
      return res.status(200).json(await work(context));
    } catch (err) {
      if (err instanceof Refusal) return res.status(err.status).json({ error: err.code, ...err.extra });
      const id = crypto.randomUUID().slice(0, 8);
      console.error('app failed', id, err.message);
      return res.status(500).json({ error: 'internal', id });
    }
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
