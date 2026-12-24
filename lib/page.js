// Reads web pages people send links to: only public addresses, any charset, limited size
const dns = require('node:dns/promises');
const net = require('node:net');
const { fetch: undiciFetch, Agent } = require('undici');

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TEXT = 60_000;
const MAX_REDIRECTS = 5;
const UA = 'Mozilla/5.0 (compatible; KirtiRecipeBook/1.0; +https://t.me/recipe4katyabot)';

const fail = (message, extra) => Object.assign(new Error(message), { code: 'page' }, extra);

// Two lists, because a BlockList checks IPv4 addresses against IPv6 ranges as well
const subnets = (type, ranges) => ranges.reduce((list, [address, bits]) => { list.addSubnet(address, bits, type); return list; }, new net.BlockList());
const PRIVATE_4 = subnets('ipv4', [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]);
// The public IPv6 internet is 2000::/3; everything else is local, mapped or reserved
const PUBLIC_6 = subnets('ipv6', [['2000::', 3]]);
const isPublicAddress = (ip) => (net.isIP(ip) === 6 ? PUBLIC_6.check(ip, 'ipv6') : net.isIP(ip) === 4 && !PRIVATE_4.check(ip, 'ipv4'));

async function readLimited(res) {
  const chunks = [];
  let size = 0;
  if (res.body) {
    for await (const chunk of res.body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= MAX_BYTES) break; // leaving the loop cancels the download
    }
  }
  return Buffer.concat(chunks).subarray(0, MAX_BYTES);
}

// The address is checked again at the moment of connecting, so a site cannot show a public one first and a private one later
const agent = new Agent({ connect: { lookup: (host, options, done) => {
  dns.lookup(host, { all: true }).then((list) => {
    if (!list.length || !list.every((a) => isPublicAddress(a.address))) throw fail('not a public address');
    if (options.all) done(null, list); else done(null, list[0].address, list[0].family);
  }).catch((err) => done(err));
} } });
const pinnedFetch = (url, init) => undiciFetch(url, { ...init, dispatcher: agent });

// Follows redirects by hand, so every hop is checked. Returns { url, type, bytes }
async function fetchSafe(link, { fetch: load = pinnedFetch, lookup = dns.lookup } = {}) {
  let url = link;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let target;
    try {
      target = new URL(url);
    } catch {
      throw fail('not a link');
    }
    if (!['http:', 'https:'].includes(target.protocol)) throw fail(`protocol ${target.protocol}`);
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => { throw fail(`no such site: ${host}`); });
    if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) throw fail('not a public address');
    let res;
    try {
      res = await load(target.href, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'ru,he;q=0.9,en;q=0.8' } });
    } catch (err) {
      throw fail(`no answer: ${err.cause?.code || err.name}`);
    }
    const next = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (next) {
      url = new URL(next, target).href;
      continue;
    }
    if (!res.ok) throw fail(`page ${res.status}`, { status: res.status });
    return { url: target.href, type: (res.headers.get('content-type') || '').toLowerCase(), bytes: await readLimited(res) };
  }
  throw fail('too many redirects');
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', deg: '°', frac12: '½', frac14: '¼', frac34: '¾', times: '×', laquo: '«', raquo: '»', hellip: '…', bull: '•', middot: '·', eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', ccedil: 'ç', ntilde: 'ñ', ouml: 'ö', auml: 'ä', uuml: 'ü', szlig: 'ß', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
const codePoint = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ');
const unescape = (s) => s.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|([a-z]+\d*));/gi, (all, hex, dec, name) => (hex ? codePoint(parseInt(hex, 16)) : dec ? codePoint(Number(dec)) : NAMED[name.toLowerCase()] ?? all));

function decode(bytes, type) {
  const charset = (/charset=["']?([\w-]+)/i.exec(type) || /<meta[^>]+charset=["']?([\w-]+)/i.exec(bytes.subarray(0, 4096).toString('latin1')) || [])[1];
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes); // an unknown charset name
  }
}

// Line breaks survive where the page had them, so lists stay lists
const visibleText = (html) => unescape(html
  .replace(/<!--[\s\S]*?-->|<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<(br|\/p|\/li|\/div|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
  .replace(/<[^>]*>/g, ' '))
  .replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function metaOf(html, name) {
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (!new RegExp(`(?:property|name)=["']${name}["']`, 'i').test(tag)) continue;
    const content = /content="([^"]*)"|content='([^']*)'/i.exec(tag);
    if (content) return unescape(content[1] ?? content[2]).trim();
  }
  return '';
}

// The hidden recipe card sites publish for search engines (schema.org/Recipe): exact and free of advertising
const CARD_FIELDS = ['name', 'description', 'recipeYield', 'prepTime', 'cookTime', 'totalTime', 'recipeCategory', 'recipeIngredient', 'ingredients', 'recipeInstructions', 'image'];
function findCards(node, found = []) {
  if (!node || typeof node !== 'object') return found;
  if ([node['@type']].flat().includes('Recipe')) found.push(Object.fromEntries(CARD_FIELDS.filter((f) => node[f]).map((f) => [f, node[f]])));
  else Object.values(node).forEach((child) => findCards(child, found));
  return found;
}
function recipeCards(html) {
  return [...html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].flatMap(([, json]) => {
    try {
      return findCards(JSON.parse(json));
    } catch {
      return []; // broken cards are common; the page text is still there
    }
  });
}
const cardImage = (card) => { const i = [card?.image].flat()[0]; return typeof i === 'string' ? i : i?.url || ''; };

const oembed = (url) => `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`;

// Returns { url, text, image } for a page, or { url, type, bytes } when the link leads to a file
async function readPage(link, net_ = {}) {
  const host = new URL(link).hostname.replace(/^www\./, '');
  if (/(^|\.)tiktok\.com$/.test(host)) {
    const { bytes } = await fetchSafe(oembed(link), net_);
    const post = JSON.parse(bytes.toString());
    return { url: link, text: String(post.title || ''), image: post.thumbnail_url || '' };
  }
  const post = host === 't.me' && /^\/(s\/)?(\w+\/\d+)/.exec(new URL(link).pathname);
  const { url, type, bytes } = await fetchSafe(post ? `https://t.me/${post[2]}?embed=1&mode=tme` : link, net_);
  if (/^(image\/|application\/pdf)/.test(type)) return { url, type: type.split(';')[0], bytes };

  const html = decode(bytes, type);
  const cards = recipeCards(html);
  const [title, description] = ['og:title', 'og:description'].map((name) => metaOf(html, name));
  const text = [
    cards.length ? `Recipe card of the page: ${JSON.stringify(cards).slice(0, MAX_TEXT / 2)}` : '',
    title, description, visibleText(html),
  ].filter(Boolean).join('\n\n').slice(0, MAX_TEXT);
  const image = cardImage(cards[0]) || metaOf(html, 'og:image') || (post && (/_photo_wrap[^>]+url\('([^']+)'\)/.exec(html) || [])[1]) || '';
  return { url, text, image: image && URL.canParse(image, url) ? new URL(image, url).href : '' };
}

module.exports = { readPage, fetchSafe, isPublicAddress };
