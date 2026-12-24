// Run from the project root: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const sharp = require('sharp');
const ffmpegPath = require('ffmpeg-static');
const { gather, coverOf } = require('../lib/material');
const { readVideo, readSpeech, pickEvenly } = require('../lib/video');
const { docxText } = require('../lib/docx');

const picture = (width, height, background = '#fff') => sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();
const down = (code) => async () => { throw Object.assign(new Error('down'), { code }); };
const tools = (over = {}) => ({
  file: async (id) => over.files[id], upload: down(), video: down(), speech: down(), download: down(), youtube: down(), thumbnail: down(), page: down(),
  ai: { countTokens: async () => 1000 }, ...over,
});
const words = (material) => material.content.filter((b) => b.type === 'text').map((b) => b.text);
const imagesIn = (material) => material.content.filter((b) => b.type === 'image').length;
const sizes = (material) => Promise.all(material.content.filter((b) => b.type === 'image').map(async (b) => {
  const { width, height } = await sharp(Buffer.from(b.source.data, 'base64')).metadata();
  return Math.max(width, height);
}));

test('photos keep their order and their captions', async () => {
  const m = await gather(
    [{ type: 'photo', file: 'a', text: 'Бабушкин пирог' }, { type: 'photo', file: 'b' }],
    tools({ files: { a: await picture(300, 400), b: await picture(500, 400) } }),
  );
  assert.deepEqual(words(m), ['Image 1:', 'Бабушкин пирог', 'Image 2:']);
  assert.deepEqual(m.images.map((i) => i.width), [300, 500]);
  assert.equal(m.pages, 2);
});

test('one unreadable photo out of three does not stop the others', async () => {
  const good = await picture(300, 300);
  const m = await gather([1, 2, 3].map((n) => ({ type: 'photo', file: n })), tools({ files: { 1: good, 2: Buffer.from('broken'), 3: good } }));
  assert.equal(imagesIn(m), 2);
  assert.deepEqual(m.trouble, [{ code: 'bad_image', photo: 2 }]);
});

test('when nothing opens, the first problem is reported', async () => {
  await assert.rejects(gather([{ type: 'photo', file: 1 }], tools({ files: { 1: Buffer.from('broken') } })), (e) => e.code === 'bad_image');
});

test('twenty photos are read, the rest is named', async () => {
  const one = await picture(200, 200);
  const m = await gather(Array.from({ length: 23 }, (_, i) => ({ type: 'photo', file: i })), tools({ file: async () => one }));
  assert.equal(imagesIn(m), 20);
  assert.deepEqual(m.trouble, [{ code: 'too_many', count: 20 }]);
});

test('above twenty images every one stays under 2000 pixels, as the API demands', async () => {
  const long = await sharp({ create: { width: 1290, height: 26_000, channels: 3, background: '#fff' } }).png().toBuffer();
  const m = await gather([{ type: 'photo', file: 1 }, { type: 'photo', file: 2 }], tools({ file: async () => long }));
  assert.ok(imagesIn(m) > 20, `${imagesIn(m)}`);
  assert.ok((await sizes(m)).every((edge) => edge <= 2000));
  assert.match(words(m)[0], /^Images 1-\d+ are parts of one long screenshot/);
});

test('a long text cut by Telegram is glued back, even in the middle of a word', async () => {
  const full = `${'Мука 200 г, сахар. '.repeat(230)}Выпекать 40 минут.`;
  const m = await gather([{ type: 'text', text: full.slice(0, 4096) }, { type: 'text', text: full.slice(4096) }], tools());
  assert.deepEqual(words(m), [full]);
});

test('short separate messages stay separate', async () => {
  const m = await gather([{ type: 'text', text: 'Мука 200 г' }, { type: 'text', text: 'Сахар 100 г' }], tools());
  assert.deepEqual(words(m), ['Мука 200 г', 'Сахар 100 г']);
});

test('a link brings the page and its picture', async () => {
  const dish = await picture(900, 600, '#c0392b');
  const m = await gather([{ type: 'text', text: 'https://site.example/r', links: ['https://site.example/r'] }], tools({
    page: async (url) => (url.endsWith('.jpg') ? { type: 'image/jpeg', bytes: dish } : { url, text: 'Борщ. Свёкла 2 шт', image: 'https://site.example/dish.jpg' }),
  }));
  assert.match(words(m)[1], /Web page https:\/\/site\.example\/r:\nБорщ/);
  assert.equal(m.source, 'https://site.example/r');
  assert.ok((await coverOf({ cover: null }, m, true)).full.length > 1000);
  assert.equal(await coverOf({ cover: null }, m, false), null, 'the page picture belongs to the first recipe only');
});

test('a dish photo with "the recipe is here" follows the link', async () => {
  const m = await gather([{ type: 'photo', file: 1, text: 'Рецепт тут', links: ['https://site.example/r'] }], tools({ files: { 1: await picture(300, 300) }, page: async () => ({ text: 'Плов: рис 1 кг' }) }));
  assert.ok(words(m).some((t) => t.includes('рис 1 кг')));
  assert.equal(imagesIn(m), 1);
});

test('a full recipe with an advertising link does not wait for the link', async () => {
  const text = `Плов. ${'Рис 1 кг, морковь 1 кг, баранина 1 кг. '.repeat(12)}Подписывайтесь https://ads.example/x`;
  const item = [{ type: 'text', text, links: ['https://ads.example/x'] }];
  const m = await gather(item, tools({ page: async () => assert.fail('the link was opened') }));
  assert.equal(m.skipped, true);
  assert.equal((await gather(item, tools({ page: async () => ({ text: 'реклама' }) }), { followLinks: true })).skipped, false);
});

test('a dead link next to a real text is mentioned but does not get in the way; a dead link alone is an error', async () => {
  const links = ['https://www.instagram.com/p/1'];
  const m = await gather([{ type: 'text', text: 'Омлет: 3 яйца, 100 мл молока, щепотка соли, жарить 5 минут https://www.instagram.com/p/1', links }], tools());
  assert.deepEqual(m.trouble, [{ code: 'link', host: 'instagram.com' }]);
  await assert.rejects(gather([{ type: 'text', text: links[0], links }], tools()), (e) => e.code === 'link' && e.host === 'instagram.com');
});

test('the original of a forwarded channel post is kept as the source', async () => {
  const m = await gather([{ type: 'text', text: 'Сырники: творог 500 г', source: 'https://t.me/food/7' }], tools());
  assert.equal(m.source, 'https://t.me/food/7');
});

test('YouTube: notes from Gemini, otherwise the description, otherwise an honest error', async () => {
  const item = [{ type: 'text', text: 'https://youtu.be/cc578uViBpk', links: ['https://youtu.be/cc578uViBpk'] }];
  const thumb = await picture(480, 360);
  const seen = await gather(item, tools({ thumbnail: async () => thumb, watchYoutube: async () => 'Пицца: мука 500 г' }));
  assert.ok(words(seen).some((t) => /Пицца: мука 500 г/.test(t)));
  assert.equal(seen.cover, thumb);
  const described = await gather(item, tools({ watchYoutube: down(), youtube: async () => ({ title: 'Пицца', description: 'мука 400 г' }) }));
  assert.ok(words(described).some((t) => /мука 400 г/.test(t)));
  await assert.rejects(gather(item, tools({ watchYoutube: down() })), (e) => e.code === 'link' && e.host === 'youtube.com');
});

test('a cookbook of a thousand pages is refused before it costs money', async () => {
  const pdf = Buffer.from('%PDF-1.4');
  const m = await gather([{ type: 'pdf', file: 1 }], tools({ files: { 1: pdf } }));
  assert.equal(m.content[0].source.media_type, 'application/pdf');
  await assert.rejects(gather([{ type: 'pdf', file: 1 }], tools({ files: { 1: pdf }, ai: { countTokens: async () => 900_000 } })), (e) => e.code === 'long_pdf');
});

// The smallest valid .docx: one compressed entry in a ZIP archive
function docx(xml) {
  const name = Buffer.from('word/document.xml');
  const data = zlib.deflateRawSync(Buffer.from(xml));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

test('Word and text files are read, old Windows encoding included', async () => {
  const file = docx('<w:document><w:p><w:r><w:t>Хачапури</w:t></w:r></w:p><w:p><w:r><w:t>Сыр &amp; мука</w:t></w:r></w:p></w:document>');
  assert.equal(docxText(file), 'Хачапури\nСыр & мука');
  assert.throws(() => docxText(Buffer.from('not a zip')));
  const cp1251 = Buffer.from([...'Квас'].map((c) => c.charCodeAt(0) - 0x410 + 0xc0));
  const m = await gather([{ type: 'docx', file: 1 }, { type: 'txt', file: 2 }], tools({ files: { 1: file, 2: cp1251 } }));
  assert.match(words(m)[0], /Хачапури/);
  assert.match(words(m)[1], /Квас/);
});

function clip(...args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-'));
  const out = path.join(dir, args.pop());
  execFileSync(ffmpegPath, ['-v', 'error', ...args, out]);
  const bytes = fs.readFileSync(out);
  fs.rmSync(dir, { recursive: true });
  return bytes;
}

test('a vertical video gives readable frames; silence is not an error', async () => {
  const { frames, transcript } = await readVideo(clip('-f', 'lavfi', '-i', 'testsrc=size=1080x1920:rate=5:duration=9', '-pix_fmt', 'yuv420p', 'v.mp4'), 'key');
  assert.ok(frames.length >= 4 && frames.length <= 5, `${frames.length} frames`);
  const { width, height } = await sharp(frames[0]).metadata();
  assert.deepEqual([width, height], [720, 1280]);
  assert.equal(transcript, '');
});

test('a clip shorter than a second still gives a frame', async () => {
  const { frames } = await readVideo(clip('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=0.4', '-pix_fmt', 'yuv420p', 'v.mp4'), '');
  assert.equal(frames.length, 1);
});

test('a voice message in Telegram format reaches the speech service as MP3', async () => {
  const voice = clip('-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-c:a', 'libopus', 'v.ogg');
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const file = init.body.get('file');
    assert.equal(file.name, 'audio.mp3');
    assert.ok(file.size > 1000);
    return Response.json({ text: ' Берём триста грамм муки ' });
  };
  try {
    assert.equal(await readSpeech(voice, 'key'), 'Берём триста грамм муки');
  } finally {
    globalThis.fetch = original;
  }
});

test('frames of a video are labelled, so the cover can be one of them', async () => {
  const frame = await picture(720, 1280);
  const m = await gather([{ type: 'video', file: 1, text: 'Паста за 10 минут' }], tools({ files: { 1: Buffer.from('v') }, video: async () => ({ frames: [frame, frame, frame], transcript: 'Берём спагетти' }) }));
  assert.match(words(m)[0], /Images 1-3 are frames of one video/);
  assert.ok(words(m).some((t) => /Берём спагетти/.test(t)));
  assert.equal(m.pages, 0, 'frames are not pages, the cheap model is enough');
  assert.ok(await coverOf({ cover: { image: 3, box: [] } }, m, true));
  assert.equal(await coverOf({ cover: { image: 9, box: [] } }, m, true), null);
});

test('pickEvenly keeps first and last and spreads the rest', () => {
  assert.deepEqual(pickEvenly([1, 2, 3], 8), [1, 2, 3]);
  assert.deepEqual(pickEvenly([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4), [0, 3, 6, 9]);
});
