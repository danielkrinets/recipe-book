// Turns whatever a phone or Telegram sends into JPEG pages Claude can read, and cuts recipe covers out of them
const sharp = require('sharp');
const heicConvert = require('heic-convert');

// What Claude 4.7 and later see; anything larger is shrunk on their side anyway
const MAX_EDGE = 2576;
const MAX_PAGE_TOKENS = 4784;
const PATCH = 28;

// Phone screenshots are up to 2.4 times taller than wide; above this it is a long scrolling screenshot
const LONG = 2.7;
const SLICE = 1.9; // height of one slice, in widths
const OVERLAP = 0.15; // so a line cut by one slice is whole in the next
const MAX_SLICES = 12;

class ImageError extends Error {
  constructor(message) {
    super(message);
    this.code = 'bad_image';
  }
}

// The largest size that keeps the proportions and fits both limits; the same rule the API applies
function fitSize(width, height, maxEdge = MAX_EDGE, maxTokens = MAX_PAGE_TOKENS) {
  const cells = (n) => Math.ceil(n / PATCH);
  const fits = (w, h) => cells(w) * PATCH <= maxEdge && cells(h) * PATCH <= maxEdge && cells(w) * cells(h) <= maxTokens;
  if (fits(width, height)) return [width, height];
  if (height > width) return fitSize(height, width, maxEdge, maxTokens).reverse();
  let low = 1;
  let high = width;
  const other = (w) => Math.max(1, Math.round((w * height) / width));
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid, other(mid))) low = mid;
    else high = mid;
  }
  return [low, other(low)];
}

const isHeic = (bytes) => bytes.subarray(4, 8).toString('latin1') === 'ftyp' && /^(hei|hev|mif1|msf1)/.test(bytes.subarray(8, 12).toString('latin1'));

// An upright picture on a white background, whatever the source format
async function open(bytes) {
  try {
    // Prebuilt sharp cannot decode HEIC (patents), so iPhone files go through libheif first
    const source = isHeic(bytes) ? Buffer.from(await heicConvert({ buffer: bytes, format: 'JPEG', quality: 0.92 })) : bytes;
    const { format } = await sharp(source).metadata();
    if (!['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif'].includes(format)) throw new Error(`format ${format}`);
    const { data, info } = await sharp(source, { failOn: 'error' }).rotate().flatten({ background: '#ffffff' })
      .toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    return { image: () => sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } }), width: info.width, height: info.height };
  } catch (err) {
    throw new ImageError(`cannot read the image: ${err.message}`);
  }
}

// One page per photo; a long screenshot becomes several overlapping pages.
// Returns [{ bytes, width, height }], JPEG, already at the size Claude sees, so its coordinates match ours
async function readablePages(bytes, { tokens = MAX_PAGE_TOKENS } = {}) {
  const { image, width, height } = await open(bytes);
  const slices = [];
  if (height / width > LONG) {
    const tall = Math.round(width * SLICE);
    const step = Math.round(tall - width * OVERLAP);
    for (let top = 0; slices.length < MAX_SLICES; top += step) {
      slices.push({ left: 0, top, width, height: Math.min(tall, height - top) });
      if (top + tall >= height) break;
    }
  } else {
    slices.push({ left: 0, top: 0, width, height });
  }
  return Promise.all(slices.map(async (slice) => {
    const [w, h] = fitSize(slice.width, slice.height, MAX_EDGE, tokens);
    // Full colour resolution keeps thin letters sharp
    const jpeg = await image().extract(slice).resize(w, h, { fit: 'fill' }).jpeg({ quality: 86, chromaSubsampling: '4:4:4' }).toBuffer();
    return { bytes: jpeg, width: w, height: h };
  }));
}

// The same page with both sides within the limit
async function shrinkPage(page, edge) {
  if (Math.max(page.width, page.height) <= edge) return page;
  const { data, info } = await sharp(page.bytes).resize(edge, edge, { fit: 'inside' }).jpeg({ quality: 88, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true });
  return { bytes: data, width: info.width, height: info.height };
}

const MIN_COVER = 160; // px; smaller crops look bad on a card
const hex = (n) => Math.round(n).toString(16).padStart(2, '0');

// The colour a person would name for the dish: vivid pixels count, grey plates and shadows do not
async function mainColour(picture) {
  const { data, info } = await sharp(picture).resize(24, 24, { fit: 'fill' }).toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const sum = [0, 0, 0];
  let total = 0;
  for (let i = 0; i < data.length; i += info.channels) {
    const [max, min] = [Math.max(data[i], data[i + 1], data[i + 2]), Math.min(data[i], data[i + 1], data[i + 2])];
    const weight = ((max - min) / 255) ** 6 + 1e-6;
    for (let c = 0; c < 3; c++) sum[c] += data[i + c] * weight;
    total += weight;
  }
  return `#${sum.map((v) => hex(v / total)).join('')}`;
}

// box: [left, top, right, bottom] of the dish on the page, or empty when the whole photo is the dish.
// Returns { full, small, blur, tint } or null when the box makes no sense
async function cutCover(page, box) {
  const { image, width, height } = await open(page);
  let area = { left: 0, top: 0, width, height };
  if (box && box.length) {
    if (box.length !== 4 || !box.every(Number.isFinite)) return null;
    const [left, right] = [box[0], box[2]].map((x) => Math.round(Math.min(width, Math.max(0, x))));
    const [top, bottom] = [box[1], box[3]].map((y) => Math.round(Math.min(height, Math.max(0, y))));
    area = { left, top, width: right - left, height: bottom - top };
  }
  if (area.width < MIN_COVER || area.height < MIN_COVER) return null;
  const crop = await image().extract(area).png().toBuffer();
  const sized = (edge, quality) => sharp(crop).resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality, mozjpeg: true }).toBuffer();
  const [full, small, blur, tint] = await Promise.all([
    sized(1600, 82),
    sized(720, 74),
    sharp(crop).resize(20, 20, { fit: 'inside' }).webp({ quality: 40 }).toBuffer(),
    mainColour(crop),
  ]);
  return { full, small, blur: `data:image/webp;base64,${blur.toString('base64')}`, tint };
}

module.exports = { readablePages, shrinkPage, cutCover, fitSize, ImageError, MAX_PAGE_TOKENS };
