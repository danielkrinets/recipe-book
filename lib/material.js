// Collects everything a person sent into one request for Claude: photos, texts, links, videos, voice, files
const { readablePages, shrinkPage, cutCover, MAX_PAGE_TOKENS } = require('./images');
const { isVideoLink } = require('./download');
const { youtubeId } = require('./youtube');
const { docxText } = require('./docx');

const MAX_PHOTOS = 20;
const MAX_LINKS = 3;
const IMAGE_BUDGET = 48_000; // tokens for all pictures together; keeps a long album under 10 cents
const MIN_IMAGE = 1_600;
const [MANY_IMAGES, SAFE_EDGE] = [20, 1_960]; // with more images in one request the API accepts them up to 2000 px only
const MAX_PDF_TOKENS = 150_000;
const ENOUGH_TEXT = 400; // a message this long carries the recipe itself, its links are usually advertising
const PARALLEL = 3; // decoded photos are large

const withCode = (code, message, extra) => Object.assign(new Error(message || code), { code }, extra);

// Runs jobs a few at a time and keeps the order of results
async function inOrder(list, work) {
  const results = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      results[i] = await work(list[i], i);
    }
  }));
  return results;
}

function plainText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1251').decode(bytes); // old Notepad files
  }
}

const pdfBlock = (bytes) => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') } });

async function readPdf(bytes, { ai, model }) {
  const block = pdfBlock(bytes);
  // Counting is free, reading a whole cookbook is not
  if ((await ai.countTokens(model, [block, { type: 'text', text: '.' }])) > MAX_PDF_TOKENS) throw withCode('long_pdf');
  return { blocks: [block] };
}

async function readVideoPart(bytes, caption, tools) {
  const { frames, transcript } = await tools.video(bytes);
  if (!frames.length) throw withCode('bad_video', 'no frames');
  const pages = await inOrder(frames, (frame) => readablePages(frame, { tokens: 1_200 }));
  return {
    groups: [{ about: 'frames of one video, in order', video: true, pictures: pages.flat() }],
    texts: [caption && `Caption of the video:\n${caption}`, transcript ? `Speech in the video:\n${transcript}` : 'The video has no readable speech.'].filter(Boolean),
  };
}

async function readYoutube(url, id, tools) {
  const thumbnail = tools.thumbnail(id).catch(() => null);
  if (tools.watchYoutube) {
    try {
      return { texts: [`Notes from watching the video:\n${await tools.watchYoutube(`https://www.youtube.com/watch?v=${id}`)}`], cover: await thumbnail };
    } catch (err) {
      console.error('gemini failed', err.message);
    }
  }
  const info = await tools.youtube(id).catch((err) => { throw withCode('link', err.message, { host: 'youtube.com' }); });
  return { texts: [`Title of the video: ${info.title}\n\nDescription of the video:\n${info.description}`], cover: await thumbnail };
}

async function readLink(url, tools) {
  const id = youtubeId(url);
  if (id) return readYoutube(url, id, tools);
  if (isVideoLink(url)) {
    try {
      const { bytes, caption } = await tools.download(url);
      return await readVideoPart(bytes, caption, tools);
    } catch (err) {
      console.error('video link failed, reading the page instead', err.message.slice(0, 200));
    }
  }
  let page;
  try {
    page = await tools.page(url);
  } catch (err) {
    throw withCode('link', err.message, { host: new URL(url).hostname.replace(/^(www|m)\./, '') });
  }
  if (page.type === 'application/pdf') return readPdf(page.bytes, tools);
  if (page.bytes) return { groups: [{ pictures: await readablePages(page.bytes) }] };
  const cover = page.image ? await tools.page(page.image).then((p) => p.bytes).catch(() => null) : null;
  return { texts: page.text ? [`Web page ${url}:\n${page.text}`] : [], cover };
}

const linkedPost = (url) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) && (u.hostname !== 't.me' || /\/\d+/.test(u.pathname)); } catch { return false; } };

const all = (parts, key) => parts.flatMap((part) => part[key] || []);

// Reads one item. Returns { groups: [{ about, pictures }], blocks, texts, cover, failed, skipped }
async function readItem(item, tools, tokens, followLinks) {
  const bytes = () => (item.upload ? tools.upload(item.upload) : tools.file(item.file));
  const words = item.text || ''; // not trimmed: a space at Telegram's cut separates two words
  const links = (item.links || []).filter(linkedPost).slice(0, MAX_LINKS);
  let part = {};
  if (item.type === 'photo') part = { groups: [{ pictures: await readablePages(await bytes(), { tokens }) }] };
  if (item.type === 'video') part = await readVideoPart(await bytes(), '', tools);
  if (item.type === 'audio') part = { texts: [`Voice message:\n${await tools.speech(await bytes())}`] };
  if (item.type === 'pdf') part = await readPdf(await bytes(), tools);
  if (item.type === 'docx') part = { texts: [`Word file:\n${docxText(await bytes())}`] };
  if (item.type === 'txt') part = { texts: [`Text file:\n${plainText(await bytes())}`] };

  // A dish photo with "recipe here: link" needs the page; a full recipe that ends with "subscribe: link" does not
  const own = words.replace(/https?:\/\/\S+/g, '').trim();
  const follow = links.length > 0 && (followLinks || own.length < ENOUGH_TEXT);
  const read = follow ? await Promise.all(links.map((url) => readLink(url, tools).catch((err) => ({ err })))) : [];
  const good = read.filter((r) => !r.err);
  if (follow && !good.length && item.type === 'text' && own.length < 40) throw read[0].err;
  const parts = [part, { texts: words.trim() ? [words] : [] }, ...good];
  return {
    groups: all(parts, 'groups'), blocks: all(parts, 'blocks'), texts: all(parts, 'texts'),
    cover: good.map((r) => r.cover).find(Boolean),
    failed: read.filter((r) => r.err).map((r) => r.err),
    skipped: links.length > 0 && !follow,
  };
}

const textBlock = (text) => ({ type: 'text', text });

// items: what the person sent, oldest first. tools: functions that fetch and read the parts.
// Returns { content, images, pages, cover, source, trouble, skipped }; throws the first problem when nothing could be read
async function gather(items, tools, { followLinks = false } = {}) {
  const photos = items.filter((i) => i.type === 'photo');
  const extra = new Set(photos.slice(MAX_PHOTOS));
  const used = items.filter((i) => !extra.has(i));
  const tokens = Math.min(MAX_PAGE_TOKENS, Math.max(MIN_IMAGE, Math.floor(IMAGE_BUDGET / Math.max(1, Math.min(photos.length, MAX_PHOTOS)))));

  const parts = await inOrder(used, (item) => readItem(item, tools, tokens, followLinks).catch((err) => ({ err })));
  const groups = parts.flatMap((p) => p.groups || []);
  if (groups.flatMap((g) => g.pictures).length > MANY_IMAGES) {
    await inOrder(groups, async (g) => { g.pictures = await inOrder(g.pictures, (p) => shrinkPage(p, SAFE_EDGE)); });
  }
  const trouble = extra.size ? [{ code: 'too_many', count: MAX_PHOTOS }] : [];
  const content = [];
  const images = [];
  let pages = 0;
  let photoNumber = 0;
  let previous = null;
  for (const [i, part] of parts.entries()) {
    const item = used[i];
    if (item.type === 'photo') photoNumber++;
    for (const err of [part.err, ...(part.failed || [])].filter(Boolean)) {
      console.error('could not read', item.type, err.code || err.name, err.message);
      trouble.push({ code: err.code || 'unreadable', ...(err.host ? { host: err.host } : {}), ...(item.type === 'photo' && err === part.err ? { photo: photoNumber } : {}) });
    }
    if (part.err) continue;
    for (const { about, pictures } of part.groups) {
      const [first, last] = [images.length + 1, images.length + pictures.length];
      content.push(textBlock(first === last ? `Image ${first}:` : `Images ${first}-${last} are ${about || 'parts of one long screenshot from top to bottom, overlapping a little'}:`));
      for (const picture of pictures) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: picture.bytes.toString('base64') } });
      images.push(...pictures);
      if (item.type === 'photo') pages += pictures.length;
    }
    content.push(...part.blocks);
    for (const text of part.texts) {
      // Telegram cuts long texts at 4096 characters, often in the middle of a word
      if (item.type === 'text' && previous?.long && previous.block === content.at(-1)) previous.block.text += text;
      else content.push(textBlock(text));
    }
    previous = item.type === 'text' ? { long: (item.text || '').length >= 4000, block: content.at(-1) } : null;
  }
  if (!content.length) throw parts.find((p) => p.err)?.err || withCode('empty');
  const frames = parts.flatMap((p) => p.groups || []).filter((g) => g.video).flatMap((g) => g.pictures);
  return {
    content, images, pages, trouble, frames,
    cover: parts.map((p) => p.cover).find(Boolean) || null,
    source: items.map((i) => i.source).find(Boolean) || items.flatMap((i) => (i.links || []).filter(linkedPost))[0] || '',
    skipped: parts.some((p) => p.skipped && !p.err),
  };
}

// The picture of the finished dish for one recipe, or null when there is none
async function coverOf(recipe, material, first) {
  const page = recipe.cover && material.images[recipe.cover.image - 1];
  try {
    if (page) return await cutCover(page.bytes, recipe.cover.box);
    if (material.cover && first) return await cutCover(material.cover, []);
  } catch (err) {
    console.error('no cover', err.message);
  }
  return null;
}

const CHOICES = 5;

// Other frames of the video the person may prefer to the one the model picked
async function choicesOf(recipe, material) {
  const best = recipe.cover ? material.images[recipe.cover.image - 1] : null;
  const rest = material.frames.filter((f) => f !== best);
  const picked = rest.length <= CHOICES ? rest : Array.from({ length: CHOICES }, (_, i) => rest[Math.round((i * (rest.length - 1)) / (CHOICES - 1))]);
  const covers = await inOrder(picked, (frame) => cutCover(frame.bytes, []).catch(() => null));
  return covers.filter(Boolean);
}

module.exports = { gather, coverOf, choicesOf, MAX_PHOTOS };
