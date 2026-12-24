// Every Claude call goes through here: retries, a time limit, a second model when the first one cannot answer,
// and errors sorted by what a person can do about them.
const Anthropic = require('@anthropic-ai/sdk');

// The only place that names the models and how hard they think. A new version is a change of one line
const HAIKU = 'claude-haiku-5-5'; // the main one, fast and cheap: text, links, single photos, chat, drawings
const SONNET = 'claude-sonnet-5-6'; // a stronger reader: several pages in random order, "read more carefully"
const EFFORT = { [HAIKU]: 'medium', [SONNET]: 'low' };
const CALL_TIMEOUT_MS = 60_000; // until the reply starts
const MODEL_TIMEOUT_MS = 110_000; // one model with all its retries; two models fit into Vercel's 300 seconds
const MAX_TOKENS = 32_000; // ten long recipes fit; thinking counts too

// Dollars per million tokens equal millionths of a dollar per token. Haiku costs more once the prompt passes 100K tokens
const PRICES = {
  [HAIKU]: (input) => (input > 100_000 ? [0.5, 2.5] : [0.1, 0.5]),
  [SONNET]: () => [2, 10],
};
function costOf(model, usage) {
  const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
  const [inPrice, outPrice] = (PRICES[model] || PRICES[SONNET])(input);
  return Math.round(input * inPrice + (usage.output_tokens || 0) * outPrice);
}

// code: busy (try later), money (top up the balance), key (the key does not work),
// unusable (the model gave no usable answer), bug (our request is wrong)
class AiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.micros = 0;
  }
}

const MONEY_CODES = new Set(['enforced_spend_limit_reached', 'contract_spend_limit_reached', 'linked_organization_spend_limit_reached',
  'linked_billing_required', 'linked_organization_billing_unavailable', 'organization_on_hold']);

function sortError(err) {
  if (err instanceof AiError) return err;
  const note = [err.status, err.type, err.errorCode, err.apiMessage || err.message, err.requestID].filter(Boolean).join(' | ').slice(0, 300);
  // An empty balance may come as a plain 400 whose only sign is the wording, so that one phrase is matched too
  if (err.status === 402 || err.type === 'billing_error' || MONEY_CODES.has(err.errorCode) || /credit balance/i.test(err.apiMessage || '')) return new AiError('money', note);
  if (err.status === 401 || err.status === 403 || err instanceof Anthropic.CredentialsError) return new AiError('key', note);
  if (err.status >= 400 && err.status < 500 && ![408, 409, 429, 499].includes(err.status)) return new AiError('bug', note);
  return new AiError('busy', note);
}

// The model may think first, so the answer is the last text block, not the first block
function readJson(message) {
  if (message.stop_reason !== 'end_turn') throw new AiError('unusable', `stopped with ${message.stop_reason}`);
  const block = message.content.findLast((part) => part.type === 'text');
  try {
    return JSON.parse(block.text);
  } catch (err) {
    throw new AiError('unusable', `bad JSON: ${err.message}`);
  }
}

function createAi({ fetch, apiKey = process.env.ANTHROPIC_API_KEY, timeout = CALL_TIMEOUT_MS, limit = MODEL_TIMEOUT_MS, retries = 2 } = {}) {
  let client;
  const connect = () => {
    if (!apiKey) throw new AiError('key', 'ANTHROPIC_API_KEY is not set');
    // Address and token are explicit on purpose: a developer's shell may carry somebody else's
    client ||= new Anthropic({ apiKey, authToken: null, baseURL: 'https://api.anthropic.com', timeout, maxRetries: retries, ...(fetch ? { fetch } : {}) });
    return client;
  };

  async function once(model, { system, content, schema, signal, maxTokens = MAX_TOKENS }) {
    const stream = connect().messages.stream({
      model,
      max_tokens: maxTokens,
      ...(system ? { system } : {}),
      output_config: { effort: EFFORT[model] || 'medium', ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
      messages: [{ role: 'user', content }],
    }, { signal: AbortSignal.any([AbortSignal.timeout(limit), ...(signal ? [signal] : [])]) }); // the SDK's own timer stops once the stream has started
    let seen = null;
    stream.on('streamEvent', (event, snapshot) => { seen = snapshot; });
    const message = await stream.finalMessage().catch((err) => {
      if (!seen) throw err;
      // Cut off halfway: what was read and written so far is still on the bill
      const written = Math.ceil(seen.content.reduce((n, part) => n + (part.text || part.thinking || '').length, 0) / 3);
      throw Object.assign(sortError(err), { micros: costOf(model, { ...seen.usage, output_tokens: Math.max(seen.usage.output_tokens || 0, written) }) });
    });
    const micros = costOf(model, message.usage);
    try {
      return { data: readJson(message), model, micros };
    } catch (err) {
      throw Object.assign(err, { micros }); // a useless reply is paid for as well
    }
  }

  // Tries the models in order. Resolves to { data, model, micros } or throws an AiError
  async function ask({ models, ...request }) {
    let last;
    let spent = 0;
    for (const model of models) {
      try {
        const answer = await once(model, request);
        return { ...answer, micros: answer.micros + spent };
      } catch (err) {
        last = sortError(err);
        spent += last.micros || 0;
        console.error('claude failed', model, last.code, last.message);
        if (last.code === 'money' || last.code === 'key' || request.signal?.aborted) break; // the next model runs on the same account
      }
    }
    throw Object.assign(last, { micros: spent });
  }

  // Free of charge; tells how big a request is before paying for it
  const countTokens = async (model, content) => {
    try {
      return (await connect().messages.countTokens({ model, messages: [{ role: 'user', content }] })).input_tokens;
    } catch (err) {
      throw sortError(err);
    }
  };

  return { ask, countTokens };
}

module.exports = { createAi, AiError, sortError, costOf, HAIKU, SONNET, EFFORT };
