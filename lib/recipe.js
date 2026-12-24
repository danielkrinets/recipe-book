// Checks a recipe the app sends for storage: known fields only, sane sizes, safe addresses
const { normalizeRecipe, cut } = require('./extract');
const { cleanDrawing } = require('./drawing');

const MAX_JSON = 100_000;
const webLink = (v) => (typeof v === 'string' && /^https?:\/\/[^\s"'<>]{1,1900}$/i.test(v) ? v : '');
const line = (v, max) => (typeof v === 'string' ? cut(v.trim(), max) : '');

// Only our own pictures: files in the person's folder of the Blob store, and the sample photos of the app
function ownPhoto(url, userId) {
  if (typeof url !== 'string') return '';
  if (/^img\/[a-z]+\.jpg$/.test(url)) return url;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.endsWith('.public.blob.vercel-storage.com') && new RegExp(`^/[a-z-]+/${userId}/`).test(u.pathname) ? url : '';
  } catch {
    return '';
  }
}

const BLUR = /^data:image\/(jpeg|webp|png);base64,[\w+/=]{1,4000}$/;
const TINT = /^#[0-9a-f]{6}$/i;

function cleanFrames(raw, userId) {
  return (Array.isArray(raw) ? raw : []).slice(0, 6).flatMap((f) => {
    const photo = ownPhoto(f?.photo, userId);
    return photo ? [{ photo, photoSmall: ownPhoto(f.photoSmall, userId), blur: BLUR.test(f.blur || '') ? f.blur : '', tint: TINT.test(f.tint || '') ? f.tint : '' }] : [];
  });
}

// Returns { recipe, photo } or null when there is nothing to store
function cleanForStore(raw, userId) {
  if (!raw || typeof raw !== 'object' || JSON.stringify(raw).length > MAX_JSON) return null;
  const base = normalizeRecipe(raw);
  if (!base || !line(raw.title, 120)) return null;
  const { cover, ...recipe } = base;
  return {
    recipe: {
      ...recipe,
      source: webLink(raw.source), ai: Boolean(raw.ai), favorite: Boolean(raw.favorite),
      photoSmall: ownPhoto(raw.photoSmall, userId),
      blur: BLUR.test(raw.blur || '') ? raw.blur : '',
      tint: TINT.test(raw.tint || '') ? raw.tint : '',
      drawing: cleanDrawing(raw.drawing) || undefined,
      frames: cleanFrames(raw.frames, userId),
      created: Number.isFinite(raw.created) ? raw.created : undefined,
    },
    photo: ownPhoto(raw.photo, userId),
  };
}

function cleanPrefs(raw) {
  const cats = (Array.isArray(raw?.cats) ? raw.cats : []).slice(0, 60)
    .map((c) => ({ name: line(c?.name, 30), icon: line(c?.icon, 16) || '🍽️', color: /^#[0-9a-f]{6}$/i.test(c?.color || '') ? c.color : '#E3E8F6' }))
    .filter((c) => c.name);
  return { cats, started: Boolean(raw?.started), toured: Boolean(raw?.toured) };
}

module.exports = { cleanForStore, cleanPrefs };
