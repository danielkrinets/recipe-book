// Run from the project root: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readPage, fetchSafe, isPublicAddress } = require('../lib/page');

const html = (body, head = '') => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const reply = (body, { status = 200, type = 'text/html; charset=utf-8', location } = {}) =>
  new Response(body, { status, headers: { 'content-type': type, ...(location ? { location } : {}) } });
const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
const read = (url, routes) => readPage(url, {
  lookup,
  fetch: async (u) => { const r = routes[String(u)]; if (!r) throw new Error(`unexpected request ${u}`); return typeof r === 'function' ? r() : r; },
});

test('takes the words out of the markup', async () => {
  const { text } = await read('https://a.example/r', {
    'https://a.example/r': reply(html('<nav>Меню</nav><h1>Блины</h1><script>var x = "junk"</script><style>p{}</style><p>Мука&nbsp;&mdash; 200&nbsp;г &frac12; ч. л. соли &#189;</p><li>Молоко</li><li>Яйца</li>')),
  });
  assert.match(text, /Блины/);
  assert.match(text, /Мука — 200 г ½ ч\. л\. соли ½/);
  assert.match(text, /Молоко\nЯйца/);
  assert.doesNotMatch(text, /junk|p\{\}/);
});

test('reads the recipe card search engines use, even when the page itself is drawn by scripts', async () => {
  const card = { '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage' }, { '@type': ['Recipe'], name: 'Shakshuka', recipeIngredient: ['4 eggs', '1 onion'], recipeInstructions: [{ '@type': 'HowToStep', text: 'Fry the onion.' }], totalTime: 'PT30M', recipeYield: '2', image: ['https://a.example/dish.jpg'], review: [{ reviewBody: 'yum' }] }] };
  const { text, image } = await read('https://a.example/s', {
    'https://a.example/s': reply(html('<div id="root"></div>', `<script type="application/ld+json">${JSON.stringify(card)}</script>`)),
  });
  assert.match(text, /Shakshuka/);
  assert.match(text, /4 eggs/);
  assert.match(text, /Fry the onion/);
  assert.doesNotMatch(text, /yum/);
  assert.equal(image, 'https://a.example/dish.jpg');
});

test('old Russian sites in windows-1251 are readable', async () => {
  const cp1251 = (s) => Buffer.from([...s].map((c) => { const n = c.charCodeAt(0); return n >= 0x410 && n <= 0x44f ? n - 0x410 + 0xc0 : n; }));
  const byHeader = await read('https://a.example/1', { 'https://a.example/1': reply(cp1251('<p>Окрошка на квасе</p>'), { type: 'text/html; charset=windows-1251' }) });
  const byMeta = await read('https://a.example/2', { 'https://a.example/2': reply(cp1251('<meta charset="windows-1251"><p>Окрошка на квасе</p>'), { type: 'text/html' }) });
  assert.match(byHeader.text, /Окрошка на квасе/);
  assert.match(byMeta.text, /Окрошка на квасе/);
});

test('the post text of a social page is taken from its description', async () => {
  const { text, image } = await read('https://a.example/p', {
    'https://a.example/p': reply(html('<div></div>', '<meta property="og:title" content="Рогалики &quot;Мамины&quot;"><meta content="Творог 180 г, мука 150 г" property="og:description"><meta property="og:image" content="/pic.jpg?a=1&amp;b=2">')),
  });
  assert.match(text, /Рогалики "Мамины"/);
  assert.match(text, /Творог 180 г, мука 150 г/);
  assert.equal(image, 'https://a.example/pic.jpg?a=1&b=2');
});

test('a public Telegram post is read through its embed page', async () => {
  const { text, image } = await read('https://t.me/recipes/42', {
    'https://t.me/recipes/42?embed=1&mode=tme': reply(html('<div class="tgme_widget_message_text">Сырники<br/>Творог 500 г</div><a class="tgme_widget_message_photo_wrap" style="width:800px;background-image:url(\'https://cdn.example/a.jpg\')"></a>')),
  });
  assert.match(text, /Сырники\nТворог 500 г/);
  assert.equal(image, 'https://cdn.example/a.jpg');
});

test('TikTok gives the caption through its official endpoint', async () => {
  const { text, image } = await read('https://www.tiktok.com/@cook/video/123', {
    'https://www.tiktok.com/oembed?url=https%3A%2F%2Fwww.tiktok.com%2F%40cook%2Fvideo%2F123': reply(JSON.stringify({ title: 'Pasta: 200 g flour, 2 eggs', thumbnail_url: 'https://cdn.example/t.jpg' }), { type: 'application/json' }),
  });
  assert.match(text, /200 g flour/);
  assert.equal(image, 'https://cdn.example/t.jpg');
});

test('redirects are followed, a page that is gone is reported', async () => {
  const { text, url } = await read('http://a.example/old', {
    'http://a.example/old': reply('', { status: 301, location: '/new' }),
    'http://a.example/new': reply(html('<p>Плов: рис, морковь, баранина, зира</p>')),
  });
  assert.match(text, /Плов/);
  assert.equal(url, 'http://a.example/new');
  await assert.rejects(read('https://a.example/404', { 'https://a.example/404': reply('gone', { status: 404 }) }), (e) => e.code === 'page' && e.status === 404);
  await assert.rejects(read('https://a.example/loop', { 'https://a.example/loop': () => reply('', { status: 302, location: '/loop' }) }), (e) => e.code === 'page');
});

test('addresses inside our own network are out of reach, also after a redirect or through DNS', async () => {
  for (const url of ['http://localhost/x', 'http://127.0.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'file:///etc/passwd', 'ftp://a.example/']) {
    await assert.rejects(fetchSafe(url, { fetch: async () => reply('secret'), lookup: async (h) => [{ address: h.replace(/^\[|\]$/g, ''), family: 4 }] }), (e) => e.code === 'page', url);
  }
  await assert.rejects(fetchSafe('https://evil.example/', { fetch: async () => reply('secret'), lookup: async () => [{ address: '10.0.0.5', family: 4 }] }), (e) => e.code === 'page');
  await assert.rejects(fetchSafe('https://a.example/', { fetch: async () => reply('', { status: 302, location: 'http://127.0.0.1/admin' }), lookup }), (e) => e.code === 'page');
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700::1111'), true);
  for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '172.20.0.1', '192.168.1.1', '169.254.1.1', '224.0.0.1', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:192.168.0.1']) assert.equal(isPublicAddress(ip), false, ip);
});

test('an endless page is cut off instead of filling the memory', async () => {
  let sent = 0;
  const endless = () => new Response(new ReadableStream({ pull(c) { sent += 65536; c.enqueue(new Uint8Array(65536).fill(97)); } }), { headers: { 'content-type': 'text/html' } });
  const { text } = await read('https://a.example/big', { 'https://a.example/big': endless });
  assert.ok(text.length <= 60_000);
  assert.ok(sent < 10 * 1024 * 1024);
});

test('a link to a picture or a PDF says what it is', async () => {
  const png = await readPage('https://a.example/p.png', { lookup, fetch: async () => reply(Buffer.from('png'), { type: 'image/png' }) });
  assert.deepEqual([png.type, png.bytes.toString()], ['image/png', 'png']);
});

test('a site that shows a public address and then a private one is not read', async () => {
  const server = require('node:http').createServer((req, res) => res.end('secret')).listen(0);
  await new Promise((r) => server.once('listening', r));
  await assert.rejects(fetchSafe(`http://localhost:${server.address().port}/`, { lookup }), (e) => e.code === 'page');
  server.close();
});

test('a broken picture address does not spoil the page', async () => {
  for (const image of ['https://', 'http://[bad']) {
    const page = await readPage('https://a.example/r', { lookup, fetch: async () => reply(`<meta property="og:image" content="${image}"><p>Рецепт</p>`) });
    assert.match(page.text, /Рецепт/);
    assert.equal(page.image, '');
  }
});
