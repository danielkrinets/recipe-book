const crypto = require('node:crypto');
const { waitUntil } = require('@vercel/functions');
const { createBot } = require('../lib/bot');

function sameSecret(header, secret) {
  if (!secret || typeof header !== 'string') return false;
  const [a, b] = [Buffer.from(header), Buffer.from(secret)];
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Telegram repeats any update that does not get 200, so the work runs after the reply
function createHandler({ bot, defer = waitUntil } = {}) {
  return async (req, res) => {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
    if (!sameSecret(req.headers['x-telegram-bot-api-secret-token'], process.env.TELEGRAM_WEBHOOK_SECRET)) {
      return res.status(401).json({ error: 'bad secret' });
    }
    bot ||= createBot();
    defer(Promise.resolve(bot.handle(req.body || {})).catch((err) => console.error('webhook failed', err.message)));
    return res.status(200).json({ ok: true });
  };
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
