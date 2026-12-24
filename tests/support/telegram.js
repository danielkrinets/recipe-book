// A small Telegram: keeps the chat as the person sees it and checks what the bot sends against the real limits
const { createTelegram } = require('../../lib/telegram');

const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const visible = (html) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function balanced(html) {
  const open = [];
  for (const [, slash, tag] of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (!slash) open.push(tag);
    else if (open.pop() !== tag) return false;
  }
  return !open.length && !/&(?!lt;|gt;|amp;|quot;)/.test(html);
}

function fakeTelegram() {
  const chats = new Map(); // chat id -> messages still visible, oldest first
  const files = new Map();
  const log = [];
  const failures = [];
  let nextId = 10_000;
  const chat = (id) => { if (!chats.has(id)) chats.set(id, []); return chats.get(id); };
  const fail = (status, description, parameters) => json(status, { ok: false, error_code: status, description, parameters });

  function check(p) {
    if (!p.text) return 'message text is empty';
    if (visible(p.text).length > 4096) return 'message is too long';
    if (p.parse_mode === 'HTML' && !balanced(p.text)) return "can't parse entities";
    for (const b of p.reply_markup?.inline_keyboard?.flat() || []) {
      if (!b.text) return 'button text is empty';
      if (b.callback_data && Buffer.byteLength(b.callback_data) > 64) return 'BUTTON_DATA_INVALID';
    }
    return null;
  }

  const methods = {
    sendMessage(p) {
      const wrong = check(p);
      if (wrong) return fail(400, `Bad Request: ${wrong}`);
      const message = { message_id: nextId++, chat: { id: p.chat_id, type: 'private' }, text: visible(p.text), html: p.text, reply_markup: p.reply_markup, link_preview_options: p.link_preview_options };
      chat(p.chat_id).push(message);
      return message;
    },
    editMessageText(p) {
      const m = chat(p.chat_id).find((x) => x.message_id === p.message_id);
      if (!m) return fail(400, 'Bad Request: message to edit not found');
      if (m.text === p.text) return fail(400, 'Bad Request: message is not modified');
      m.text = p.text;
      m.reply_markup = p.reply_markup;
      return m;
    },
    editMessageReplyMarkup(p) {
      const m = chat(p.chat_id).find((x) => x.message_id === p.message_id);
      if (!m) return fail(400, 'Bad Request: message to edit not found');
      m.reply_markup = p.reply_markup;
      return m;
    },
    deleteMessage(p) {
      const list = chat(p.chat_id);
      const at = list.findIndex((x) => x.message_id === p.message_id);
      if (at < 0) return fail(400, 'Bad Request: message to delete not found');
      list.splice(at, 1);
      return true;
    },
    answerCallbackQuery(p) { return (p.text || '').length > 200 ? fail(400, 'Bad Request: MESSAGE_TOO_LONG') : true; },
    getFile(p) {
      if (!files.has(p.file_id)) return fail(400, 'Bad Request: invalid file_id');
      return { file_id: p.file_id, file_path: `f/${p.file_id}` };
    },
    getWebhookInfo: () => ({ url: 'https://recipe-book-tma.vercel.app/api/webhook', pending_update_count: 0 }),
    setMyDescription: (p) => ([...p.description].length > 512 ? fail(400, 'too long') : true),
    setMyShortDescription: (p) => ([...p.short_description].length > 120 ? fail(400, 'too long') : true),
  };

  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const file = /^\/file\/bot[^/]+\/f\/(.+)$/.exec(path);
    const method = file ? 'file' : path.split('/').pop();
    const planned = failures.find((f) => f.method === method && f.times > 0);
    if (planned) {
      planned.times--;
      if (planned.status === 0) throw new TypeError('fetch failed');
      return fail(planned.status, 'scripted', planned.parameters);
    }
    if (file) return new Response(files.get(file[1]));
    const params = JSON.parse(init.body);
    log.push({ method, ...params });
    if (!methods[method]) return fail(404, `unknown method ${method}`);
    const result = methods[method](params);
    return result instanceof Response ? result : json(200, { ok: true, result });
  };

  return {
    client: createTelegram({ token: '1:test', fetch, sleep: async () => {} }),
    log, files,
    chat: (id) => chat(id),
    answers: () => log.filter((c) => c.method === 'answerCallbackQuery'),
    failNext: (method, status, times = 1, parameters) => failures.push({ method, status, times, parameters }),
  };
}

module.exports = { fakeTelegram };
