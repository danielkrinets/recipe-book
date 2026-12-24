// Reads what a person sent into finished recipes. Shared by the bot and the app, so both obey the same limits
const { gather, coverOf, choicesOf } = require('./material');
const { extractRecipes, DEFAULT_CATEGORIES } = require('./extract');
const { createAi, HAIKU } = require('./ai');
const { readVideo, readSpeech } = require('./video');
const { downloadVideo } = require('./download');
const { youtubeInfo, youtubeThumbnail } = require('./youtube');
const { watchYoutube } = require('./gemini');
const { readPage } = require('./page');
const realStore = require('./store');
const realPhotos = require('./photos');

const DAILY_READS = 60; // per person
const DAILY_TRANSLATIONS = 60;
const DAILY_BUDGET = 2_000_000; // millionths of a dollar for everybody together
const DEADLINE_MS = 270_000; // Vercel stops the function at 300 seconds
const REFUND = new Set(['busy', 'money', 'key', 'bug', 'internal', 'telegram']); // not the person's fault and not paid for

const coded = (code, message = code) => Object.assign(new Error(message), { code });

function realTools({ ai, file }) {
  const speechKey = process.env.GROQ_API_KEY;
  const googleKey = process.env.GEMINI_API_KEY || process.env.katya4;
  return {
    ai, model: HAIKU, file,
    video: (bytes) => readVideo(bytes, speechKey),
    speech: (bytes) => readSpeech(bytes, speechKey).catch((err) => { throw coded('speech', err.message.slice(0, 200)); }),
    download: downloadVideo,
    youtube: youtubeInfo,
    thumbnail: youtubeThumbnail,
    watchYoutube: googleKey ? (url) => watchYoutube(url, googleKey) : null,
    page: readPage,
  };
}

const userCategories = (prefs) => [...DEFAULT_CATEGORIES, ...((prefs && prefs.cats) || []).map((c) => c.name)];

// alert(code, detail): tells the owner that money or the key ran out
function createReader({ file, tools, ai = createAi(), store = realStore, photos = realPhotos, alert = async () => {}, deadline = DEADLINE_MS } = {}) {
  const base = tools || realTools({ ai, file });

  async function work(user, items, { lang, careful }, spent, signal) {
    const own = { ...base, ai, upload: (id) => store.getUpload(user.id, id) };
    const ask = async (material) => {
      const res = await extractRecipes({ content: material.content, pages: material.pages, categories: userCategories(user.prefs), lang, careful, signal }, ai).catch((err) => { spent.micros += err.micros || 0; throw err; });
      spent.micros += res.micros;
      return res;
    };
    let material = await gather(items, own);
    let found = await ask(material);
    if (!found.recipes.length && material.skipped) {
      material = await gather(items, own, { followLinks: true });
      found = await ask(material);
    }
    const recipes = await Promise.all(found.recipes.map(async ({ cover, ...recipe }, i) => {
      const picture = await coverOf({ cover }, material, i === 0);
      const photo = picture ? await photos.savePhoto(user.id, picture).catch((err) => {
        console.error('photo upload failed', err.message); // a missing picture should not cost the recipe
        return {};
      }) : {};
      // For a video the other good frames are kept, so the person can pick the picture
      let frames = [];
      if (i === 0 && material.frames.length > 1) {
        const save = (cover) => photos.savePhoto(user.id, cover).catch(() => null);
        frames = (await Promise.all((await choicesOf({ cover }, material)).map(save))).filter(Boolean);
        if (frames.length && photo.photo) frames.unshift(photo);
      }
      return { ...recipe, source: material.source, ai: true, ...photo, ...(frames.length ? { frames } : {}) };
    }));
    return { recipes, problem: found.problem, trouble: material.trouble };
  }

  // Resolves to { recipes, problem, trouble, left }; recipes is empty when there is nothing about cooking.
  // Throws an error whose code says what the person can do
  async function read(user, items, { lang = 'en', careful = false } = {}) {
    const left = await store.takeSlot(user.id, 'read', DAILY_READS);
    if (left === null) throw coded('limit');
    const spent = { micros: 0 };
    const stop = new AbortController();
    let timer;
    try {
      if ((await store.spending()).today >= DAILY_BUDGET) throw coded('budget');
      const late = new Promise((_, reject) => { timer = setTimeout(() => { stop.abort(); timer = setTimeout(() => reject(coded('timeout')), 1000); }, deadline); }); // a second to learn what the stopped call has cost
      return { ...(await Promise.race([work(user, items, { lang, careful }, spent, stop.signal), late])), left };
    } catch (err) {
      const code = stop.signal.aborted ? 'timeout' : err.code && /^[a-z_]+$/.test(err.code) ? err.code : 'internal';
      console.error('reading failed', code, err.message);
      if (REFUND.has(code)) await store.addUsage(user.id, 'read', -1).catch(() => {});
      await store.logProblem(user.id, 'read', code, err.message).catch(() => {});
      if (code === 'money' || code === 'key' || code === 'budget') await alert(code).catch(() => {});
      throw Object.assign(coded(code, err.message), { host: err.host });
    } finally {
      clearTimeout(timer);
      if (spent.micros) await store.addUsage(user.id, 'micros', spent.micros).catch(() => {});
    }
  }

  return { read };
}

module.exports = { createReader, DAILY_READS, DAILY_TRANSLATIONS, DAILY_BUDGET };
