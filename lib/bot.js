// What the bot does with every message and button
const realStore = require('./store');
const realAccounts = require('./accounts');
const realAccess = require('./access');
const { createChat, obvious, MAX_SHORT } = require('./chat');
const { createAi } = require('./ai');
const realPhotos = require('./photos');
const { createTelegram } = require('./telegram');
const { createReader } = require('./reader');
const { TEXTS, PROFILE, pickLang, errorText, troubleText } = require('./texts');

const APP_URL = 'https://danielkrinets.github.io/recipe-book/';
const BOT = 'recipe4katyabot';
const QUIET_MS = 2500; // photos of one recipe arrive within this time of each other
const MORE_MINUTES = 10;
const MAX_FILE = 20 * 1024 * 1024; // Telegram's cap for bots
const MAX_MESSAGE = 3900; // Telegram counts 4096 without the markup
const FEW_LEFT = 10;

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---- Messages to items ----

const withScheme = (url) => (/^[a-z][a-z\d+.-]*:/i.test(url) ? url : `https://${url}`);

function linksOf(text, entities) {
  return [...new Set(entities.flatMap((e) => (e.type === 'text_link' ? [e.url] : e.type === 'url' ? [withScheme(text.slice(e.offset, e.offset + e.length))] : [])))];
}

const FILES = [
  ['photo', /^image\/(?!svg)/, /\.(jpe?g|png|webp|heic|heif|gif|tiff?|avif)$/i],
  ['video', /^video\//, /\.(mp4|mov|m4v|webm|mkv|avi)$/i],
  ['audio', /^audio\//, /\.(mp3|m4a|ogg|oga|opus|wav|aac|flac)$/i],
  ['pdf', /^application\/pdf$/, /\.pdf$/i],
  ['docx', /wordprocessingml\.document$/, /\.docx$/i],
  ['txt', /^text\/(plain|markdown)$/, /\.(txt|md)$/i],
];

// Returns { item, burst }, { error } or null for service messages. burst: the next message may belong to the same recipe
function toItem(message) {
  const text = message.text ?? message.caption ?? '';
  const links = linksOf(text, message.entities ?? message.caption_entities ?? []);
  const from = message.forward_origin;
  const source = from?.type === 'channel' && from.chat?.username ? `https://t.me/${from.chat.username}/${from.message_id}` : '';
  const base = { ...(text ? { text } : {}), ...(links.length ? { links } : {}), ...(source ? { source } : {}) };

  let type;
  let file;
  if (message.photo?.length) [type, file] = ['photo', message.photo.at(-1)];
  else if (message.animation || message.video || message.video_note) [type, file] = ['video', message.animation || message.video || message.video_note];
  else if (message.voice || message.audio) [type, file] = ['audio', message.voice || message.audio];
  else if (message.document) {
    file = message.document;
    type = (FILES.find(([, mime]) => mime.test(file.mime_type || '')) || FILES.find(([, , name]) => name.test(file.file_name || '')) || [])[0];
    if (!type) return { error: 'unsupported' };
  }
  if (file) {
    if ((file.file_size || 0) > MAX_FILE) return { error: 'large' };
    return { item: { type, file: file.file_id, ...base }, burst: type === 'photo' || Boolean(message.voice) || Boolean(message.media_group_id) };
  }
  if (text.trim()) {
    const onlyLink = links.length > 0 && text.replace(/\S*[./]\S*/g, '').trim().length < 40;
    return { item: { type: 'text', ...base }, burst: !onlyLink };
  }
  return ['sticker', 'contact', 'location', 'poll', 'dice', 'story', 'venue', 'game'].some((k) => message[k]) ? { error: 'unsupported' } : null;
}

function statusText(t, items) {
  const photos = items.filter((i) => i.type === 'photo').length;
  if (photos > 1) return t.readingPhotos(photos);
  const { type, links = [] } = items.at(-1);
  if (type === 'video' || links.some((l) => /youtu\.?be|tiktok|instagram|facebook|fb\.watch/i.test(l))) return t.watching;
  if (type === 'audio') return t.listening;
  return links.length && type === 'text' && items.at(-1).text.length < 400 ? t.opening : t.reading;
}

// ---- Recipes to messages ----

function duration(minutes, t) {
  const [d, h, m] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
  return [d && `${d} ${t.d}`, h && `${h} ${t.h}`, m && `${m} ${t.min}`].filter(Boolean).join(' ');
}

// The chat shows only what is needed to decide; the recipe itself is read in the app
function draftLines(recipe, t, trouble) {
  const facts = [
    recipe.category && `${recipe.categoryIcon ? `${recipe.categoryIcon} ` : ''}${recipe.category}`,
    recipe.kind === 'note' ? t.note : recipe.time ? `${recipe.timeEstimated ? '≈ ' : ''}${duration(recipe.time, t)}` : '',
    recipe.kind === 'note' ? '' : t.servings(recipe.servings),
  ].filter(Boolean).join(' · ');
  const lines = [`<b>${esc(recipe.title)}</b>`, esc(facts), esc(t.counts(recipe.ingredients.length, recipe.steps.length)), ''];
  if (recipe.kind === 'idea') lines.push(`<i>${esc(t.idea)}</i>`, '');
  const notes = [...recipe.check, ...trouble.map((x) => troubleText(t, x))];
  if (notes.length) lines.push(`<b>${esc(t.check)}</b>`, ...notes.map((n) => `⚠️ ${esc(n)}`), '');
  lines.push(`<i>${esc(t.inApp)}</i>`);
  return lines;
}

// Whole lines only, so no tag is ever cut; a single endless line is cut without its markup
function splitMessage(lines, max = MAX_MESSAGE) {
  const parts = [''];
  for (const line of lines.flatMap((l) => (l.length <= max ? [l] : l.replace(/<[^>]+>/g, '').match(new RegExp(`(?:&\\w+;|[^&]){1,${Math.floor(max / 6)}}`, 'gsu'))))) {
    if (parts.at(-1).length + line.length + 1 > max) parts.push('');
    parts[parts.length - 1] += `${line}\n`;
  }
  return parts.map((p) => p.trim()).filter(Boolean);
}

const rows = (...list) => ({ inline_keyboard: list });
const button = (text, data) => ({ text, callback_data: data });
const appButton = (text, query = '') => ({ text, web_app: { url: `${APP_URL}${query}` } });

function createBot({
  tg = createTelegram(), store = realStore, accounts = realAccounts, access = realAccess, photos = realPhotos, reader, chat: talker, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tools, ai,
} = {}) {
  const send = (chat, text, extra = {}) => tg.call('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra });
  const say = (chat, text, keyboard) => send(chat, esc(text), keyboard ? { reply_markup: keyboard } : {});
  const quietly = (promise) => Promise.resolve(promise).catch((err) => console.error('ignored:', err.message)); // cosmetics must not stop the work
  const remove = (chat, id) => (id ? quietly(tg.call('deleteMessage', { chat_id: chat, message_id: id })) : null);

  async function alertOwner(code) {
    if (!(await store.onceIn(`alert-${code}`, 6))) return;
    const owner = access.adminId();
    if (!owner) return;
    const text = {
      money: 'На счёте Claude закончились деньги, рецепты не читаются. Пополнить: console.anthropic.com → Billing.',
      key: 'Claude не принимает ключ, рецепты не читаются. Проверьте ANTHROPIC_API_KEY в Vercel.',
      budget: 'Сработал дневной предохранитель: на Claude сегодня ушло $2. До завтра рецепты не читаются.',
    }[code];
    await say(owner, text);
  }

  let talking = talker;
  const conversation = () => (talking ||= createChat({ store, ai: ai || createAi(), alert: alertOwner }));
  const reading = reader || createReader({ file: tg.file, store, photos, alert: alertOwner, ...(tools ? { tools } : {}), ...(ai ? { ai } : {}) });

  // ---- Reading a job ----

  async function run(user, lang, id, version, { careful = false, status } = {}) {
    const job = await store.claimJob(id, version);
    if (!job) return; // a newer photo took over
    const t = TEXTS[lang];
    const chat = job.chatId;
    const text = statusText(t, job.items);
    const shown = status || job.status_message;
    if (!shown) await say(chat, text).then((m) => store.setStatusMessage(id, m.message_id)).catch((err) => console.error('no status', err.message));
    else if (status || job.items.length > 1) await quietly(tg.call('editMessageText', { chat_id: chat, message_id: Number(shown), text }));

    let result;
    let failure = null;
    try {
      result = await reading.read(user, job.items, { lang, careful });
      if (!result.recipes.length) failure = { code: 'nothing', problem: result.problem };
    } catch (err) {
      failure = err;
    }
    let ids = [];
    if (!failure) {
      try {
        const list = result.recipes.map(({ photo, ...recipe }) => ({ recipe, photo }));
        ids = await store.saveDrafts(user.id, id, list);
      } catch (err) {
        console.error('drafts not saved', err.message);
        failure = { code: 'internal' };
      }
    }
    const done = await store.finishJob(id, version, failure && failure.code);
    if (!done) return;
    if (failure) {
      const canRepeat = !['limit', 'budget', 'nothing', 'long_pdf', 'bad_image'].includes(failure.code);
      const buttons = canRepeat ? rows([button(t.again, `again:${id}`)]) : failure.code === 'nothing' ? rows([button(t.careful, `careful:${id}`)]) : undefined;
      await say(chat, [errorText(t, failure), failure.problem].filter(Boolean).join('\n'), buttons);
    } else {
      const sent = [];
      for (const [i, recipe] of result.recipes.entries()) sent.push(...(await sendDraft(chat, t, recipe, ids[i], id, i === 0 ? result.trouble : [])));
      await store.setDraftMessages(id, sent);
      if (result.left < FEW_LEFT) await quietly(say(chat, t.left(result.left)));
    }
    await Promise.all([done.statusMessage, ...done.draftMessages].map((m) => remove(chat, m)));
    if (await store.onceIn('cleanup', 24).catch(() => false)) await quietly(store.cleanUp().then((urls) => photos.removePhotos(urls)));
  }

  async function sendDraft(chat, t, recipe, draftId, jobId, trouble) {
    const parts = splitMessage(draftLines(recipe, t, trouble));
    const keyboard = rows(
      [button(t.save, `save:${draftId}`), appButton(t.open, `?draft=${draftId}`)],
      [button(t.more, `more:${jobId}`), button(t.careful, `careful:${jobId}`)],
    );
    const sent = [];
    for (const [i, text] of parts.entries()) {
      const message = await send(chat, text, {
        ...(i === 0 && recipe.photo ? { link_preview_options: { url: recipe.photo, prefer_large_media: true, show_above_text: true } } : {}),
        ...(i === parts.length - 1 ? { reply_markup: keyboard } : {}),
      });
      sent.push(message.message_id);
    }
    return sent;
  }

  // ---- People at the door ----

  const askButton = (t) => rows([button(t.askAccess, 'ask')]);
  const nameLine = (who) => [who.name || who.id, who.username && `@${who.username}`].filter(Boolean).join(', ');

  // Nothing is downloaded and no model is called for a person who is not let in: this works when the AI services are down
  async function onStranger(message, who, t) {
    if (message.media_group_id && !(await store.onceIn(`door-${message.media_group_id}`, 1))) return null; // one answer for an album
    const chat = message.chat.id;
    if (who.status === 'blocked') return say(chat, t.blocked);
    if (who.status === 'denied') return say(chat, t.denied);
    return say(chat, who.status === 'pending' ? `${t.confirmFirst}\n${t.waiting}` : t.confirmFirst, askButton(t));
  }

  async function tellAdmin(userId) {
    const admin = access.adminId();
    if (!admin) return;
    const who = await access.find(userId);
    await say(admin, ['Новый человек просит доступ', nameLine(who), who.device].filter(Boolean).join('\n'),
      rows([button('Не знаю его', `acc:n:${userId}`), button('Одобрить', `acc:y:${userId}`)]));
  }

  async function welcome(userId) {
    const who = await access.find(userId);
    const t = TEXTS[pickLang(who.lang)];
    await quietly(say(userId, `${t.welcome}\n\n${t.viewNote}`, rows([appButton(t.open)])));
  }

  async function onAsk(from, chat, t) {
    const result = await access.ask(from);
    if (result === 'sent') {
      await quietly(tellAdmin(from.id));
      return say(chat, t.asked);
    }
    return say(chat, { approved: t.hello, limit: t.askLimit, denied: t.denied, blocked: t.blocked }[result]);
  }

  async function refuse(chat, t, userId, what) {
    const { left, blocked } = await access.strike(userId, what);
    return say(chat, blocked ? t.blocked : t.abuse(left));
  }

  // A short message without a link or a file may be a question; true when it has been answered here
  async function talked(user, chat, lang, t, text) {
    let found;
    try {
      found = await conversation().talk(user, text, { lang });
    } catch (err) {
      await say(chat, err.code === 'chat_limit' ? t.chatLimit : errorText(t, err));
      return true;
    }
    if (found.kind === 'recipe') return false;
    if (found.kind === 'abuse') await refuse(chat, t, user.id, text);
    else await say(chat, found.kind === 'question' && found.answer ? found.answer : t.offtopic);
    return true;
  }

  async function onStatus(chat) {
    const [hook, money, people, problems, on] = await Promise.all([tg.call('getWebhookInfo'), store.spending(), access.list(), store.recentProblems(5), access.botOn()]);
    const dollars = (n) => `$${(n / 1e6).toFixed(3)}`;
    const time = (d) => new Date(d).toLocaleString('ru-RU', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' });
    const count = (status) => people.filter((p) => p.status === status).length;
    return say(chat, [
      `Бот: ${on ? 'включён' : 'выключен'}`, `Вебхук: ${hook.url || 'не подключён'}`, `В очереди: ${hook.pending_update_count}`,
      ...(hook.last_error_date ? [`Последняя ошибка доставки: ${time(hook.last_error_date * 1000)}, ${hook.last_error_message}`] : []),
      `Claude: сегодня ${dollars(money.today)}, за 30 дней ${dollars(money.month)}`,
      `Людей с доступом: ${count('approved')}, ждут: ${count('pending')}`, '',
      problems.length ? 'Последние сбои:' : 'Сбоев не было.', ...problems.map((p) => `• ${time(p.at)} ${p.code}: ${p.detail.slice(0, 120)}`),
    ].join('\n'), rows([button('Обновить описание бота', 'profile')]));
  }

  async function onMessage(message) {
    if (message.chat.type !== 'private' || !message.from || message.from.is_bot) return;
    const chat = message.chat.id;
    const lang = pickLang(message.from.language_code);
    const t = TEXTS[lang];
    const user = await access.find(message.from.id);
    const [, command] = /^\/(\w+)/.exec(message.text || '') || [];
    if (!user.allowed) return onStranger(message, user, t);
    if (user.admin) await access.meet(message.from);
    else if (!(await access.botOn())) return (await store.onceIn(`off-${user.id}`, 0.01)) ? say(chat, t.off) : null;
    if (command === 'status' && user.admin) return onStatus(chat);
    if (command) return say(chat, `${t.hello}\n\n${t.viewNote}`, rows([appButton(t.open)]));

    const parsed = toItem(message);
    if (!parsed) return;
    if (parsed.error) return say(chat, errorText(t, { code: parsed.error }));
    const words = parsed.item.text || '';
    if (obvious(words)) return refuse(chat, t, user.id, words);
    // Pages being collected take any text; otherwise a short note is looked at first
    if (parsed.item.type === 'text' && !parsed.item.links && !message.media_group_id && words.length <= MAX_SHORT
      && !(await store.hasOpenJob(user.id)) && (await talked(user, chat, lang, t, words))) return;

    for (const job of await store.lostJobs(user.id)) {
      await remove(Number(job.chat_id), job.status_message && Number(job.status_message));
      await quietly(say(Number(job.chat_id), t.errors.lost, rows([button(t.again, `again:${job.id}`)])));
    }
    const job = await store.addItem({ userId: user.id, chatId: chat, messageId: message.message_id, lang, item: parsed.item, group: message.media_group_id || null, burst: parsed.burst });
    if (!job) return;
    if (job.created) {
      await say(chat, statusText(t, [parsed.item])).then((m) => store.setStatusMessage(job.id, m.message_id)).catch((err) => console.error('no status', err.message));
    }
    if (parsed.burst) await sleep(QUIET_MS);
    await run(user, lang, job.id, job.version);
  }

  // ---- Buttons ----

  async function onButton(query) {
    const lang = pickLang(query.from.language_code);
    const t = TEXTS[lang];
    const [action, id = ''] = (query.data || '').split(':');
    const chat = query.message?.chat.id;
    const messageId = query.message?.message_id;
    let answered = false;
    const answer = (text, alert = false) => {
      answered = true;
      return quietly(tg.call('answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text, show_alert: alert } : {}) }));
    };
    try {
      if (action === 'ask') {
        await answer();
        return await onAsk(query.from, chat, t);
      }
      const user = await access.find(query.from.id);
      if (action === 'acc' || action === 'dev') {
        if (!user.admin) return await answer(t.stale, true);
        const [, yes, target = ''] = (query.data || '').split(':');
        const approve = yes === 'y';
        let who = action === 'acc' ? Number(target) : await accounts.decideDevice(target, approve);
        const changed = action === 'acc' ? await access.decide(who, approve) : Boolean(who);
        if (!changed) return await answer('Уже решено', true);
        const person = await access.find(who);
        await answer();
        await quietly(tg.call('editMessageText', { chat_id: chat, message_id: messageId, text: `${approve ? 'Одобрено' : 'Не пущен'}: ${nameLine(person)}${action === 'dev' ? ' (новое устройство)' : ''}` }));
        if (action === 'acc' && approve) return await welcome(who);
        if (action === 'dev') await quietly(say(who, approve ? TEXTS[pickLang(person.lang)].deviceOk : TEXTS[pickLang(person.lang)].deviceNo));
        return null;
      }
      if (!user.allowed) return await answer(user.status === 'blocked' ? t.blocked : t.confirmFirst, true);
      if (!user.admin && !(await access.botOn())) return await answer(t.off, true);
      if (action === 'save') {
        const result = await store.approveDraft(user.id, id);
        if (result === 'missing') return await answer(t.missing, true);
        await answer(t.saved);
        return await quietly(tg.call('editMessageReplyMarkup', { chat_id: chat, message_id: messageId, reply_markup: rows([appButton(`${t.saved} · ${t.open}`, `?recipe=${id}`)]) }));
      }
      if (action === 'more') {
        const ok = await store.waitForPages(user.id, id, MORE_MINUTES);
        return await answer(ok ? t.moreHint : t.stale, true);
      }
      if (action === 'again' || action === 'careful') {
        const version = await store.reopenJob(user.id, id);
        if (!version) return await answer(t.stale, true);
        await answer(t.running);
        // A failure message turns into the progress line; a draft stays until the better one arrives
        const isDraft = query.message?.reply_markup?.inline_keyboard?.flat().some((b) => (b.callback_data || '').startsWith('save:'));
        if (!isDraft) await store.setStatusMessage(id, messageId);
        return await run(user, lang, id, version, { careful: action === 'careful', status: isDraft ? undefined : messageId });
      }
      if (action === 'profile' && user.admin) {
        await answer();
        for (const [code, text] of Object.entries(PROFILE)) {
          const scope = code === 'en' ? {} : { language_code: code }; // English is the default for everybody else
          await tg.call('setMyDescription', { description: text.description, ...scope });
          await tg.call('setMyShortDescription', { short_description: text.about, ...scope });
        }
        return await say(chat, `Описание обновлено на четырёх языках:\n\n${PROFILE.ru.description}`);
      }
      return await answer();
    } catch (err) {
      console.error('button failed', action, err.message);
      if (!answered) await answer(t.errors.internal, true);
      return null;
    }
  }

  async function handle(update) {
    if (update.callback_query) return onButton(update.callback_query);
    if (!update.message?.chat) return null;
    try {
      return await onMessage(update.message);
    } catch (err) {
      console.error('message failed', err.message);
      await store.logProblem(update.message.from?.id, 'bot', err.code || 'internal', err.message).catch(() => {});
      // A person must never be left without an answer
      return quietly(say(update.message.chat.id, TEXTS[pickLang(update.message.from?.language_code)].errors.internal.split('. ')[0]));
    }
  }

  return { handle, alertOwner, say, tellAdmin, welcome };
}

module.exports = { createBot, toItem, splitMessage, draftLines, APP_URL, BOT };
