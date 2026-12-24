// Run from the project root: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAi, HAIKU, SONNET } = require('../lib/ai');
const { fakeClaude } = require('./support/claude');

const OK = { answer: 'ok' };
const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false };
const ask = (claude, over = {}) => createAi({ fetch: claude.fetch, apiKey: 'sk-test' })
  .ask({ models: [HAIKU, SONNET], system: 'rules', content: [{ type: 'text', text: 'hi' }], schema: SCHEMA, ...over });
const codeOf = (promise) => promise.then(() => 'no error', (err) => err.code);

test('returns the parsed JSON and what it cost', async () => {
  const claude = fakeClaude(OK);
  const res = await ask(claude);
  assert.deepEqual(res.data, OK);
  assert.equal(res.model, HAIKU);
  assert.equal(res.micros, 350); // 1000 in at $0.10 and 500 out at $0.50 per million tokens
  const { body, headers, url } = claude.calls[0];
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(body.model, HAIKU);
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.equal(body.system, 'rules');
  assert.equal(body.tool_choice, undefined); // Sonnet 5.5 rejects it
  assert.equal(body.temperature, undefined);
  assert.match(`${headers.authorization || ''}${headers['x-api-key'] || ''}`, /sk-test/);
});

test('never picks up credentials or an address from the shell', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { ANTHROPIC_BASE_URL: 'https://evil.test', ANTHROPIC_AUTH_TOKEN: 'someone-elses', ANTHROPIC_MODEL: 'x' });
  try {
    const claude = fakeClaude(OK);
    await ask(claude);
    assert.equal(claude.calls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.doesNotMatch(JSON.stringify(claude.calls[0].headers), /someone-elses/);
  } finally {
    process.env = saved;
  }
});

test('a short overload is retried without anyone noticing', async () => {
  const claude = fakeClaude({ status: 529, type: 'overloaded_error' }, { status: 500, type: 'api_error' }, OK);
  assert.deepEqual((await ask(claude)).data, OK);
  assert.equal(claude.calls.length, 3);
});

test('when the first model stays down, the second one answers', async () => {
  const claude = fakeClaude((body) => (body.model === HAIKU ? { status: 529, type: 'overloaded_error' } : OK));
  const res = await ask(claude);
  assert.equal(res.model, SONNET);
});

test('an error in the middle of the stream goes to the second model', async () => {
  const claude = fakeClaude({ midStream: true }, OK);
  assert.equal((await ask(claude)).model, SONNET);
});

test('a refusal, a cut-off reply and broken JSON go to the second model', async () => {
  for (const bad of [{ stop: 'refusal' }, { stop: 'max_tokens', text: '{"answer": "cut' }, { raw: '{"answer": "stray " quote"}' }, { stop: 'schema_enforcement_failed' }]) {
    const claude = fakeClaude(bad, OK);
    const res = await ask(claude);
    assert.deepEqual(res.data, OK);
    assert.equal(res.model, SONNET);
    assert.equal(res.micros, 350 + 7000, 'the useless reply was paid for too');
  }
});

test('an empty balance is reported as money, and the second model is not bothered', async () => {
  for (const reply of [
    { status: 402, type: 'billing_error' },
    { status: 400, type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' },
    { status: 429, type: 'rate_limit_error', code: 'enforced_spend_limit_reached' },
  ]) {
    const claude = fakeClaude(reply);
    assert.equal(await codeOf(ask(claude)), 'money');
    assert.ok(claude.calls.every((c) => c.body.model === HAIKU), 'the second model runs on the same balance');
  }
});

test('a revoked key is reported as key', async () => {
  for (const status of [401, 403]) {
    assert.equal(await codeOf(ask(fakeClaude({ status, type: status === 401 ? 'authentication_error' : 'permission_error' }))), 'key');
  }
});

test('no key at all is reported as key, not as a crash', async () => {
  const claude = fakeClaude(OK);
  const ai = createAi({ fetch: claude.fetch, apiKey: undefined });
  assert.equal(await codeOf(ai.ask({ models: [HAIKU], content: [{ type: 'text', text: 'hi' }] })), 'key');
  assert.equal(claude.calls.length, 0);
});

test('when everything stays overloaded, the reason is busy', async () => {
  const claude = fakeClaude({ status: 529, type: 'overloaded_error' });
  assert.equal(await codeOf(ask(claude)), 'busy');
  assert.ok(claude.calls.some((c) => c.body.model === SONNET));
});

test('a dead connection ends by itself', async () => {
  const claude = fakeClaude('hang');
  assert.equal(await codeOf(createAi({ fetch: claude.fetch, apiKey: 'k', timeout: 60, retries: 1 })
    .ask({ models: [HAIKU], content: [{ type: 'text', text: 'hi' }] })), 'busy');
});

test('a reply that stalls halfway ends by itself', async () => {
  const stalled = async (url, init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n'));
        init.signal.addEventListener('abort', () => controller.error(init.signal.reason));
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const ai = createAi({ fetch: stalled, apiKey: 'k', limit: 80 });
  assert.equal(await codeOf(ai.ask({ models: [HAIKU], content: [{ type: 'text', text: 'hi' }] })), 'busy');
});

test('our own malformed request is reported as bug, with the API explanation for the log', async () => {
  const err = await ask(fakeClaude({ status: 400, type: 'invalid_request_error', message: 'image exceeds the maximum size' })).catch((e) => e);
  assert.equal(err.code, 'bug');
  assert.match(err.message, /image exceeds the maximum size/);
});

test('the prompt over 100K tokens is priced by the higher Haiku rate', async () => {
  const claude = fakeClaude({ ...OK, usage: { input_tokens: 200_000, output_tokens: 1000 } });
  const res = await ask(claude);
  assert.equal(res.micros, 102_500);
});

test('a reply cut off by the clock is still counted as paid', async () => {
  const stalled = async (url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: HAIKU, content: [], stop_reason: null, usage: { input_tokens: 50_000, output_tokens: 1 } } })}\n\n`));
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason));
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const err = await createAi({ fetch: stalled, apiKey: 'k', limit: 80 }).ask({ models: [HAIKU], content: [{ type: 'text', text: 'hi' }] }).catch((e) => e);
  assert.equal(err.code, 'busy');
  assert.ok(err.micros >= 5000, String(err.micros));
});

test('a reading that runs out of time stops Claude, counts the cost and the try', async () => {
  const { createReader } = require('../lib/reader');
  const counted = {};
  let stopped = false;
  const stalled = async (url, init) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: HAIKU, content: [], stop_reason: null, usage: { input_tokens: 50_000, output_tokens: 1 } } })}\n\n`));
      init.signal.addEventListener('abort', () => { stopped = true; controller.error(init.signal.reason); });
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const store = { takeSlot: async () => 59, spending: async () => ({ today: 0 }), addUsage: async (id, kind, n) => { counted[kind] = (counted[kind] || 0) + n; }, logProblem: async () => {} };
  const reader = createReader({ ai: createAi({ fetch: stalled, apiKey: 'k' }), store, photos: {}, tools: {}, deadline: 200 });
  const err = await reader.read({ id: 1, prefs: {} }, [{ type: 'text', text: 'суп из тыквы '.repeat(20) }]).catch((e) => e);
  assert.equal(err.code, 'timeout');
  assert.equal(stopped, true);
  assert.ok(counted.micros >= 5000, JSON.stringify(counted));
  assert.equal(counted.read, undefined, 'a paid try is not given back');
});
