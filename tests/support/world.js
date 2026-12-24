// Everything around the bot and the app, for tests of whole situations: real Postgres, real photo code, the real Claude SDK.
// Only the network is played: Telegram, Claude, Blob and other sites
const sharp = require('sharp');
const { startNeon } = require('./neon');
const { fakeClaude } = require('./claude');
const { fakeTelegram } = require('./telegram');

process.env.TELEGRAM_BOT_TOKEN = '1:test';
const PASSWORD = 'Рогалики-с-творогом'; // of the admin panel
let photoBytes;
const photo = async () => (photoBytes ||= await sharp({ create: { width: 600, height: 800, channels: 3, background: '#c96' } }).jpeg().toBuffer());

const ingredient = (name, amount = '', unit = '', group = '') => ({ name, amount, unit, group });
const recipe = (over = {}) => ({
  title: 'Сырники', kind: 'recipe', category: 'Выпечка', categoryIcon: '', time: 30, timeEstimated: false, servings: 4,
  ingredients: [ingredient('творог', '500', 'г'), ingredient('яйцо', '1', 'шт')], steps: ['Смешать.', 'Жарить до золотистой корочки.'],
  cover: { image: 0, box: [] }, check: [], ...over,
});
const reply = (...recipes) => ({ recipes, problem: '' });

async function startWorld() {
  const neon = await startNeon();
  const store = require('../../lib/store');
  const accounts = require('../../lib/accounts');
  const access = require('../../lib/access');
  const { createChat } = require('../../lib/chat');
  const { sql } = require('../../lib/db');
  const { createBot } = require('../../lib/bot');
  const { createAi } = require('../../lib/ai');
  let nextPerson = 7000;
  let nextMessage = 1;

  // One situation: its own person, chat, Claude script and bot
  // status: 'none' for a stranger; chatClaude: what the model says about short messages
  async function scene({ claude = [reply(recipe())], chatClaude = [{ kind: 'recipe', answer: '' }], admin = false, status = 'approved', lang = 'ru', quiet = 40, tools = {} } = {}) {
    const id = ++nextPerson;
    const tg = fakeTelegram();
    const ai = fakeClaude(...claude);
    const chatAi = fakeClaude(...chatClaude);
    const blobs = [];
    const removed = [];
    let token;
    if (admin) process.env.ADMIN_ID = String(id);
    if (status !== 'none') await sql`INSERT INTO users (id, status) VALUES (${id}, ${status})`;
    if (status === 'approved') token = await accounts.openSession(id, 'test');
    const down = (code) => async () => { throw Object.assign(new Error('down'), { code }); };
    const client = createAi({ fetch: ai.fetch, apiKey: 'test', retries: 1, limit: 3000 });
    const bot = createBot({
      tg: tg.client, ai: client,
      chat: createChat({ store, ai: createAi({ fetch: chatAi.fetch, apiKey: 'test', retries: 1, limit: 3000 }) }),
      photos: {
        savePhoto: async (userId, cover) => { blobs.push(cover); return { photo: `https://blob.test/${userId}/${blobs.length}.jpg`, photoSmall: `https://blob.test/${userId}/${blobs.length}-s.jpg`, blur: cover.blur, tint: cover.tint }; },
        removePhotos: async (urls) => removed.push(...urls),
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms > 1000 ? quiet : 0)),
      tools: { file: tg.client.file, video: down('bad_video'), speech: down('speech'), download: down(), youtube: down(), thumbnail: down(), watchYoutube: null, page: down(), ai: client, model: 'claude-haiku-5-5', ...tools },
    });
    const from = { id, is_bot: false, first_name: 'Катя', language_code: lang };
    const base = (over) => ({ message_id: nextMessage++, from, chat: { id, type: 'private' }, date: 1, ...over });
    const makePhoto = async (over = {}, bytes) => {
      const file = `p${nextMessage}`;
      tg.files.set(file, bytes || (await photo()));
      return base({ photo: [{ file_id: 'small', width: 90, height: 90 }, { file_id: file, width: 600, height: 800, file_size: 1000 }], ...over });
    };
    const makeFile = (bytes, fields, kind = 'document', over = {}) => {
      const file = `d${nextMessage}`;
      tg.files.set(file, bytes);
      return base({ [kind]: { file_id: file, file_size: bytes.length, ...fields }, ...over });
    };
    const text = (value, over = {}) => base({
      text: value,
      entities: [...value.matchAll(/https?:\/\/\S+|\b[\w-]+\.(?:com|ru|co\.il)\/\S*/g)].map((m) => ({ type: 'url', offset: m.index, length: m[0].length })), ...over,
    });
    const send = (...messages) => Promise.all(messages.map((message) => bot.handle({ update_id: 1, message })));
    const seen = () => tg.chat(id);
    const buttons = () => seen().flatMap((m) => (m.reply_markup?.inline_keyboard?.flat() || []).map((b) => ({ ...b, message: m })));
    // Presses the last visible button whose action or label fits
    const press = (what) => {
      const b = buttons().findLast((x) => (x.callback_data || '').startsWith(what) || x.text === what);
      if (!b) throw new Error(`no button ${what} among ${buttons().map((x) => x.text).join(', ')}`);
      return bot.handle({ update_id: 2, callback_query: { id: `cb${nextMessage++}`, from, message: b.message, data: b.callback_data } });
    };
    return { id, tg, ai, chatAi, bot, blobs, removed, token, from, base, makePhoto, makeFile, text, send, seen, buttons, press, texts: () => seen().map((m) => m.text), last: () => seen().at(-1)?.text || '', book: () => store.listRecipes(id) };
  }
  return { neon, sql, store, accounts, access, scene, stop: neon.stop };
}

module.exports = { startWorld, recipe, ingredient, reply, photo, PASSWORD };
