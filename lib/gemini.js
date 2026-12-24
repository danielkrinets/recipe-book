// Gemini can open YouTube links itself (Google fetches the video), which our servers cannot.
// It only watches and writes down what it saw; the recipe is put together by Claude like any other material.

// The main model is often overloaded (503); the lighter one usually still answers
const MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
const apiUrl = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const TIMEOUT_MS = 90_000;
const BUSY = new Set([429, 500, 503]);

const PROMPT = `Write down everything about the cooking in this video, in the language of the video: the name of the dish, every ingredient with the amount that is said, shown or written on screen, and the whole method in order with temperatures, times and sizes. If there are several dishes, describe each one separately. If amounts are never given, say so. If the video is not about food, say in one sentence what it shows.`;

async function ask(model, url, apiKey, fetchImpl) {
  const res = await fetchImpl(apiUrl(model), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ contents: [{ parts: [{ file_data: { file_uri: url } }, { text: PROMPT }] }] }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw Object.assign(new Error(`gemini ${model} ${res.status}: ${(await res.text()).slice(0, 300)}`), { status: res.status });
  const parts = (await res.json()).candidates?.[0]?.content?.parts || [];
  const text = parts.map((part) => part.text || '').join('').trim();
  if (!text) throw new Error('gemini reply has no text');
  return text;
}

async function watchYoutube(url, apiKey, fetchImpl = fetch) {
  let last;
  for (const model of MODELS) {
    try {
      return await ask(model, url, apiKey, fetchImpl);
    } catch (err) {
      last = err;
      if (!BUSY.has(err.status)) throw err;
    }
  }
  throw last;
}

module.exports = { watchYoutube };
