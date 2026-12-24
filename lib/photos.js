// Recipe photos live in Vercel Blob under random names; the store is public, the name is the protection
const crypto = require('node:crypto');
const { put, del } = require('@vercel/blob');

const YEAR = 365 * 24 * 60 * 60;

// cover: the result of cutCover(). Returns the fields a recipe keeps about its photo
async function savePhoto(userId, cover) {
  const name = `photos/${userId}/${crypto.randomUUID()}`;
  const upload = (suffix, bytes) => put(`${name}${suffix}.jpg`, bytes, { access: 'public', contentType: 'image/jpeg', cacheControlMaxAge: YEAR });
  const [full, small] = await Promise.all([upload('', cover.full), upload('-s', cover.small)]);
  return { photo: full.url, photoSmall: small.url, blur: cover.blur, tint: cover.tint };
}

const removePhotos = (urls) => (urls.length ? del(urls) : null);

module.exports = { savePhoto, removePhotos };
