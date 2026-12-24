// Run from the project root: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');
const { readablePages, cutCover, fitSize } = require('../lib/images');

const blank = (width, height, extra = {}) => sharp({ create: { width, height, channels: 3, background: '#ffffff', ...extra } });
const sizeOf = async (bytes) => { const m = await sharp(bytes).metadata(); return [m.width, m.height, m.format]; };

test('sizes follow the published rule, so Claude never resizes what we send', () => {
  // examples from the vision guide
  assert.deepEqual(fitSize(1920, 1080, 1568, 1568), [1456, 819]);
  assert.deepEqual(fitSize(2000, 1500, 1568, 1568), [1269, 952]);
  assert.deepEqual(fitSize(3840, 2160, 2576, 4784), [2576, 1449]);
  assert.deepEqual(fitSize(1920, 1080, 2576, 4784), [1920, 1080]);
});

test('a small photo is not enlarged', async () => {
  const [page] = await readablePages(await blank(640, 480).png().toBuffer());
  assert.deepEqual([page.width, page.height], [640, 480]);
  assert.deepEqual(await sizeOf(page.bytes), [640, 480, 'jpeg']);
});

test('a 48-megapixel photo is brought down to what the model can see', async () => {
  const [page] = await readablePages(await blank(8064, 6048).jpeg().toBuffer());
  assert.ok(Math.ceil(page.width / 28) * Math.ceil(page.height / 28) <= 4784);
  assert.ok(page.width > 2000);
});

test('with a tighter budget pages get smaller, for long albums', async () => {
  const [page] = await readablePages(await blank(3000, 4000).jpeg().toBuffer(), { tokens: 2000 });
  assert.ok(Math.ceil(page.width / 28) * Math.ceil(page.height / 28) <= 2000);
});

test('a photo taken sideways is turned upright', async () => {
  const sideways = await blank(800, 600).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const [page] = await readablePages(sideways);
  assert.deepEqual([page.width, page.height], [600, 800]);
});

test('PNG with transparency gets a white background, not a black one', async () => {
  const clear = await sharp({ create: { width: 50, height: 50, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  const [page] = await readablePages(clear);
  const { data } = await sharp(page.bytes).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0] > 250 && data[1] > 250 && data[2] > 250);
});

test('WebP, GIF, TIFF and AVIF are read', async () => {
  for (const format of ['webp', 'gif', 'tiff', 'avif']) {
    const [page] = await readablePages(await blank(300, 200).toFormat(format).toBuffer());
    assert.deepEqual(await sizeOf(page.bytes), [300, 200, 'jpeg'], format);
  }
});

test('an iPhone HEIC photo is read', async () => {
  const [page] = await readablePages(fs.readFileSync(path.join(__dirname, 'fixtures', 'photo.heic')));
  assert.equal((await sizeOf(page.bytes))[2], 'jpeg');
  assert.ok(Math.max(page.width, page.height) === 480);
  const { channels } = await sharp(page.bytes).stats();
  assert.ok(channels[0].stdev > 10, 'there is a real picture inside');
});

test('a long scrolling screenshot is cut into overlapping pages instead of being squeezed', async () => {
  const pages = await readablePages(await blank(1080, 9000).png().toBuffer());
  assert.ok(pages.length >= 4 && pages.length <= 6, `${pages.length} pages`);
  assert.ok(pages.every((p) => p.width >= 1000), 'the text keeps its size');
  assert.ok(pages.reduce((sum, p) => sum + p.height, 0) > 9000, 'pages overlap, so no line is lost at a cut');
});

test('an ordinary phone screenshot stays in one piece', async () => {
  assert.equal((await readablePages(await blank(1179, 2556).png().toBuffer())).length, 1);
  assert.equal((await readablePages(await blank(1080, 2400).png().toBuffer())).length, 1);
});

test('a broken file is reported as such', async () => {
  for (const bytes of [Buffer.from('not an image'), Buffer.alloc(0), (await blank(100, 100).jpeg().toBuffer()).subarray(0, 60)]) {
    await assert.rejects(readablePages(bytes), (err) => err.code === 'bad_image');
  }
});

test('SVG is refused: it can pull in outside files', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  await assert.rejects(readablePages(svg), (err) => err.code === 'bad_image');
});

// A white page with a red square standing in for the dish photo
async function pageWithDish() {
  const dish = await sharp({ create: { width: 600, height: 400, channels: 3, background: '#c0392b' } }).png().toBuffer();
  const [page] = await readablePages(await blank(1000, 1600).composite([{ input: dish, left: 200, top: 100 }]).png().toBuffer());
  return page;
}

test('the dish is cut out of a screenshot by the box the model gives', async () => {
  const cover = await cutCover((await pageWithDish()).bytes, [200, 100, 800, 500]);
  const [w, h, format] = await sizeOf(cover.full);
  assert.equal(format, 'jpeg');
  assert.ok(Math.abs(w / h - 1.5) < 0.05);
  const { dominant } = await sharp(cover.full).stats();
  assert.ok(dominant.r > 150 && dominant.g < 90, 'the red dish, not the white page');
  assert.match(cover.tint, /^#[0-9a-f]{6}$/);
  assert.match(cover.blur, /^data:image\/webp;base64,/);
  assert.ok(cover.blur.length < 600, `${cover.blur.length} characters`);
  assert.ok(Math.max(...(await sizeOf(cover.small)).slice(0, 2)) <= 720);
});

test('a box that slips over the edge is trimmed, a nonsense box means no cover', async () => {
  const { bytes } = await pageWithDish();
  assert.ok(await cutCover(bytes, [-20, 80, 1040, 700]));
  for (const box of [[500, 500, 400, 400], [10, 10, 40, 40], [2000, 2000, 3000, 3000], ['a', 1, 2, 3]]) {
    assert.equal(await cutCover(bytes, box), null, JSON.stringify(box));
  }
});

test('no box means the whole photo is the dish', async () => {
  const cover = await cutCover(fs.readFileSync(path.join(__dirname, '..', 'img', 'blini.jpg')), []);
  assert.ok(cover.full.length > cover.small.length);
});

test('the tint is the colour of the dish, not of the white plate around it', async () => {
  const beet = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#b01040' } }).png().toBuffer();
  const plate = await sharp({ create: { width: 900, height: 900, channels: 3, background: '#e8e8e8' } }).composite([{ input: beet, left: 300, top: 300 }]).jpeg().toBuffer();
  const [r, g, b] = (await cutCover(plate, [])).tint.match(/\w\w/g).map((x) => parseInt(x, 16));
  assert.ok(r > 150 && g < 70 && b < 100, `${r} ${g} ${b}`);
});
