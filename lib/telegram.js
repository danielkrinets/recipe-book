// Telegram Bot API with retries. The token sits in the URL path, so errors name only the method and the answer
const API = 'https://api.telegram.org';
const TIMEOUT_MS = 30_000;
const PAUSES = [500, 2000];
const MAX_PAUSE_MS = 20_000;

class TelegramError extends Error {
  constructor(method, status, description = '') {
    super(`telegram ${method} ${status} ${description}`.trim());
    this.code = 'telegram';
    this.status = status;
  }
}

function createTelegram({ token = process.env.TELEGRAM_BOT_TOKEN, fetch: load = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  // Network failures, 429 and 5xx pass by themselves; anything else is final
  async function request(name, path, init) {
    for (let attempt = 0; ; attempt++) {
      let res;
      let answer = {};
      try {
        res = await load(`${API}${path}`, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.ok) return res;
        answer = await res.json().catch(() => ({}));
      } catch (err) {
        if (attempt >= PAUSES.length) throw new TelegramError(name, 0, err.name);
        await sleep(PAUSES[attempt]);
        continue;
      }
      if (attempt >= PAUSES.length || (res.status !== 429 && res.status < 500)) throw new TelegramError(name, res.status, answer.description);
      await sleep(Math.min(MAX_PAUSE_MS, (answer.parameters?.retry_after || 0) * 1000) || PAUSES[attempt]);
    }
  }

  const call = async (method, params = {}) => (await (await request(method, `/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })).json()).result;

  async function file(fileId) {
    const { file_path: path } = await call('getFile', { file_id: fileId });
    return Buffer.from(await (await request('file', `/file/bot${token}/${path}`)).arrayBuffer());
  }

  return { call, file };
}

module.exports = { createTelegram, TelegramError };
