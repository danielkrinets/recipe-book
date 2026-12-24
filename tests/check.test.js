// Logic of the app without a browser: the script of api/_app.html runs in a bare sandbox. Run from the project root: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'api/_app.html'), 'utf8');
const door = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/\n {2}listen\(\);\n {2}boot\(\);\n/, '\n');

function load(lang = 'ru') {
  const store = new Map([['recipe-book-ui-lang-v1', JSON.stringify(lang)]]);
  const sandbox = { window: {}, localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) }, console };
  vm.createContext(sandbox);
  vm.runInContext(`${script}
    globalThis.app = { TEXT, SEED, CATEGORIES, pickLang, findCat, ensureCat, parseForm, parseCat, fromOld, planMove, overlay, scale, fmtTime, usedIn, matches, view, minutesIn, drawingSvg, webLink, dirOf, book, errText, ApiError, esc };`, sandbox);
  return sandbox.app;
}
const plain = (x) => JSON.parse(JSON.stringify(x));
const app = load();

test('every phrase exists in all four languages', () => {
  for (const [key, list] of Object.entries(app.TEXT)) {
    assert.equal(list.length, 4, key);
    for (const v of list) assert.ok(typeof v === 'function' ? String(v(2, 3)).length : String(v).trim(), key);
    assert.equal(new Set(list.map((v) => typeof v)).size, 1, key);
  }
});
test('every phrase used in the code exists', () => {
  for (const [, key] of script.matchAll(/\bt\('(\w+)'/g)) assert.ok(app.TEXT[key], key);
});
test('Arabic phrases have Arabic letters, Hebrew ones Hebrew, English ones no Cyrillic', () => {
  for (const [key, [, en, he, ar]] of Object.entries(app.TEXT)) {
    const s = (v) => (typeof v === 'function' ? String(v(2, 3)) : String(v));
    assert.doesNotMatch(s(en), /[а-я]/i, key);
    assert.match(s(he), /[\u0590-\u05FF]/, key);
    assert.match(s(ar), /[\u0600-\u06FF]/, key);
  }
});
test('interface language: saved choice, then Telegram, unknown is English, no hint is Russian', () => {
  assert.deepEqual([['he', 'ru'], ['', 'ar'], ['', 'iw'], ['', 'en-GB'], ['', 'de'], ['', '']].map((a) => app.pickLang(...a)), ['he', 'ar', 'he', 'en', 'en', 'ru']);
});

const AMOUNTS = [
  ['500', 2, '1000'], ['1', 0.5, '½'], ['250', 1.25, '315'], ['2', 1.25, '2½'], ['1', 0.1, '0,1'], ['1.5', 2, '3'], ['1,5', 1 / 3, '½'], ['½', 2, '1'], ['1/2', 3, '1½'], ['1 1/2', 2, '3'], ['1½', 0.5, '¾'],
  ['2-3', 2, '4-6'], ['2–3', 0.5, '1–1½'], ['по вкусу', 2, 'по вкусу'], ['', 3, ''], ['100', 1 / 3, '33,3'], ['1000', 0.25, '250'], ['1/3', 1, '1/3'], ['1/4', 2, '½'], ['3', 7 / 3, '7'],
];
for (const [amount, factor, want] of AMOUNTS) test(`amount "${amount}" × ${factor.toFixed(2)} is "${want}"`, () => assert.equal(app.scale(amount, factor), want));
test('English uses a decimal point', () => assert.equal(load('en').scale('1', 0.1), '0.1'));

test('time is shown in days, hours and minutes', () => {
  assert.deepEqual([5, 60, 95, 1440, 2925].map(app.fmtTime), ['5 мин', '1 ч', '1 ч 35 мин', '1 д', '2 д 45 мин']);
});

const form = (over) => ({ title: ' Борщ ', category: 'Супы', time: '30', servings: '2', ingredients: [{ name: ' Соль ', amount: ' 1', unit: 'щепотка ' }, { name: '', amount: '3', unit: '' }], steps: ' Сварить \n\nПодать', source: '', ...over });
test('the form is cleaned', () => {
  assert.deepEqual(plain(app.parseForm(form()).recipe), { title: 'Борщ', category: 'Супы', time: 30, servings: 2, ingredients: [{ name: 'Соль', amount: '1', unit: 'щепотка', group: '' }], steps: ['Сварить', 'Подать'], source: '' });
});
test('a list of spices without steps is a recipe too', () => assert.equal(app.parseForm(form({ steps: '' })).error, undefined));
for (const [name, over, error] of [
  ['no name', { title: '  ' }, 'errName'], ['a long name', { title: 'x'.repeat(121) }, 'errNameLong'], ['time in words', { time: 'час' }, 'errTime'], ['a fraction of a minute', { time: '1.5' }, 'errTime'],
  ['no servings', { servings: '' }, 'errServings'], ['zero servings', { servings: '0' }, 'errServings'], ['500 servings', { servings: '500' }, 'errServings'],
  ['nothing to cook', { ingredients: [], steps: ' \n' }, 'errEmpty'], ['a script instead of a link', { source: 'javascript:alert(1)' }, 'errLink'],
]) test(`the form refuses ${name}`, () => assert.equal(app.parseForm(form(over)).error, error));

test('a category is found by its label in any language, a new one is created once', () => {
  const a = load();
  assert.equal(a.findCat('soups', a.CATEGORIES).name, 'Супы');
  assert.equal(a.findCat('קינוחים', a.CATEGORIES).name, 'Десерты');
  assert.equal(a.ensureCat('Завтраки', '🥞'), 'Завтраки');
  assert.equal(a.ensureCat('завтраки'), 'Завтраки');
  assert.equal(a.ensureCat(''), 'Горячее');
  assert.equal(a.book.prefs.cats.length, 1);
});
test('a category needs a new short name', () => {
  assert.deepEqual(['', 'x'.repeat(31), 'супы', 'Завтраки'].map((n) => app.parseCat(n, app.CATEGORIES).error), ['errName', 'errCatLong', 'errCatExists', undefined]);
});

const old = (id, title, over = {}) => ({ id, title, category: 'Супы', baseServings: 6, time: 10, ingredients: [{ name: 'вода', amount: '1', unit: 'л' }], steps: ['Варить'], ...over });
const srv = (id, title) => ({ ...app.fromOld(old(id, title)), id, servings: 4 });
const move = (over) => plain(app.planMove({ old: null, imported: [], server: [], started: false, seeds: app.SEED, ...over }));
test('moving: a new person starts with an empty book, nobody else\'s samples', () => assert.deepEqual(move({}), { put: [], remove: [] }));
test('moving: recipes of the old app go to the account with their servings, photo and heart', () => {
  const [{ id, recipe }] = move({ old: [old('x1', 'Мой суп', { favorite: true, photo: 'data:image/jpeg;base64,AA' })] }).put;
  assert.deepEqual([id, recipe.title, recipe.servings, recipe.favorite, recipe.photo], [null, 'Мой суп', 6, true, 'data:image/jpeg;base64,AA']);
});
test('moving: an edited recipe from the bot keeps the edit', () => {
  const res = move({ old: [old('a', 'Уха по-моему')], server: [srv('a', 'Уха')], imported: ['a'] });
  assert.deepEqual([res.put.length, res.put[0].id, res.put[0].recipe.title], [1, 'a', 'Уха по-моему']);
});
test('moving: a recipe from the bot deleted in the old app is deleted in the account', () => {
  assert.deepEqual(move({ old: [], server: [srv('a', 'Уха'), srv('b', 'Новый')], imported: ['a'] }).remove, ['a']);
});
test('moving: a second phone adds only what the account lacks and deletes nothing', () => {
  const res = move({ started: true, old: [old('1', 'Уха'), old('2', 'Плов')], server: [srv('a', 'Уха'), srv('b', 'Щи')], imported: ['b'] });
  assert.deepEqual([res.put.map((p) => p.recipe.title), res.remove], [['Плов'], []]);
});
test('changes that have not reached the server stay on the screen', () => {
  const list = app.overlay([srv('a', 'A'), srv('b', 'B')], [{ id: 'a', recipe: { title: 'A2' } }, { id: 'b', recipe: null }, { id: 'c', recipe: { title: 'C' } }]);
  assert.deepEqual(plain(list.map((r) => r.title)), ['C', 'A2']);
});

test('search ignores case, ё and word order, and looks into the ingredients', () => {
  const a = load();
  const r = a.fromOld(old('1', 'Тёплый салат', { ingredients: [{ name: 'Свёкла' }] }));
  for (const [q, want] of [['тепл', true], ['свекла салат', true], ['СУПЫ', true], ['рыба', false], ['  ', true]]) { a.view.query = q; assert.equal(a.matches(r), want, q); }
});
test('cooking shows the ingredients a step names', () => {
  const names = (step, ...list) => plain(app.usedIn(step, list.map((name) => ({ name }))).map((i) => i.name));
  assert.deepEqual(names('Взбейте яйца с сахаром и солью.', 'Яйцо', 'Сахар', 'Соль', 'Мука'), ['Яйцо', 'Сахар', 'Соль']);
  assert.deepEqual(names('Add the flour and butter', 'flour', 'butter', 'milk'), ['flour', 'butter']);
  assert.deepEqual(names('Готово', 'Рис'), []);
});
test('a timer is offered for the time a step names', () => {
  assert.deepEqual(['Варить 10 минут', 'Bake for 1 hour', 'לבשל 20 דקות', 'اطبخوا 5 دقائق', 'Тушить 20-25 мин', 'Добавить 3 минуса', 'Нагреть до 180°'].map(app.minutesIn), [10, 60, 20, 5, 20, 0, 0]);
});
test('a drawing is only shapes, whatever is in its copy on the phone', () => {
  const svg = app.drawingSvg({ shapes: [{ type: 'path', d: '"><script>x</script>', fill: '"onload="a' }, { type: 'circle', x: '1"', y: 2, width: 3, height: 3, fill: '#000000' }] });
  assert.doesNotMatch(svg, /<script|"onload=/);
});
test('only web links are opened', () => {
  assert.deepEqual(['https://a.b/c', 'javascript:alert(1)', 'https://a"b', ''].map(app.webLink), ['https://a.b/c', '', '', '']);
});
test('a Hebrew recipe is laid out from the right in any interface language', () => {
  assert.deepEqual([app.dirOf({ title: 'חלה', steps: [] }), app.dirOf({ title: 'Хала', steps: ['Месить'] })], ['rtl', 'ltr']);
});
test('every server error has words for people', () => {
  const api = fs.readFileSync(path.join(__dirname, '../api/app.js'), 'utf8');
  for (const [, code] of api.matchAll(/need\([^\n]*?, \d{3}, '(\w+)'\)/g)) assert.ok(app.errText(new app.ApiError(code)).length > 5, code);
  for (const code of ['nothing', 'busy', 'money', 'key', 'budget', 'limit', 'timeout', 'link', 'small_photo', 'bad_image', 'missing', 'expired', 'short', 'common', 'exists']) assert.notEqual(app.errText(new app.ApiError(code)), app.TEXT.e_internal[0], code);
});
test('the public page holds none of the app', () => {
  assert.ok(door.length < 15_000, String(door.length));
  for (const word of ['planMove', 'openRecipe', 'recipe-book-v1', 'adminPanel']) assert.ok(!door.includes(word), word);
});
test('the page allows no foreign code or addresses', () => {
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.ok(door.includes(csp), 'the door and the app live in one page, so one rule for both');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src data: https:\/\/recipe-book-tma\.vercel\.app;/);
  assert.equal(app.esc('<img src=x onerror="a">'), '&lt;img src=x onerror=&quot;a&quot;&gt;');
});
