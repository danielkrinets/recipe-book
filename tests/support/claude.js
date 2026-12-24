// Stands in for api.anthropic.com below the SDK: real SDK code, scripted answers.
// Each reply is an object (sent as the model's JSON), { status, type, code } for an API error,
// { stop } for an unusual stop reason, 'hang' for a dead connection, or a function of the request.
function sse(events) {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

function stream(text, { model, stop = 'end_turn', usage = { input_tokens: 1000, output_tokens: 500 } }) {
  const half = Math.ceil(text.length / 2);
  return sse([
    { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(0, half) } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: text.slice(half) } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } },
    { type: 'message_stop' },
  ]);
}

function fakeClaude(...replies) {
  const queue = [...replies];
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers)), body });
    // the last scripted reply repeats, so "always down" is one entry
    let reply = queue.length > 1 ? queue.shift() : queue[0];
    if (typeof reply === 'function') reply = await reply(body);
    if (reply === 'hang') {
      return new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
    }
    if (reply === undefined) throw new Error('no scripted reply');
    if (reply.status) {
      const error = { type: reply.type, message: reply.message || 'scripted error', ...(reply.code ? { details: { error_code: reply.code } } : {}) };
      return new Response(JSON.stringify({ type: 'error', error, request_id: 'req_test' }), { status: reply.status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
    }
    if (reply.midStream) {
      const broken = `${sse([{ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }])}event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })}\n\n`;
      return new Response(broken, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const text = reply.stop ? (reply.text ?? '') : reply.raw ?? JSON.stringify(reply);
    return new Response(stream(text, { model: body.model, stop: reply.stop, usage: reply.usage }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return { fetch, calls, add: (...more) => queue.push(...more) };
}

module.exports = { fakeClaude };
