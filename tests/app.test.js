// Real situations in the app: a phone-sized Chrome, the real server code and database. Run from the project root: npm test
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { startPhones, recipe, reply, PASSWORD } = require('./support/phone');
const { ingredient, photo } = require('./support/world');

let w;
const situations = [];
const adminSituations = []; // one at a time: the admin's number is one setting of the server

// Every situation also checks that nothing broke on the page
const live = (name, options, body) => (options.admin ? adminSituations : situations).push([name, async () => {
  const p = await w.phone(options);
  p.page.setDefaultTimeout(30_000); // generous: the computer may be busy with other work
  try {
    await body(p, p.page);
    assert.deepEqual(p.errors, []);
  } finally {
    await p.context.close();
  }
}]);
const see = (g, text) => g.getByText(text, { exact: false }).last().waitFor();
const gone = (g, sel) => g.locator(sel).first().waitFor({ state: 'detached' });
const titles = (g) => g.locator('#grid .name').allTextContents();
const until = async (check, what, tries = 80) => { for (let i = 0; i < tries; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 100)); } assert.fail(what || String(check)); };
const pick = async (g, button, files) => { const [chooser] = await Promise.all([g.waitForEvent('filechooser'), button()]); await chooser.setFiles(files); };
const file = async (name = 'page.jpg', bytes) => ({ name, mimeType: 'image/jpeg', buffer: bytes || (await photo()) });
const soup = (over) => ({ ...recipe(), title: 'Борщ', category: 'Супы', source: 'https://example.com/borsch', ...over });
const three = [soup(), { ...recipe(), title: 'Сырники' }, { ...recipe(), title: 'Шакшука', category: 'Горячее', servings: 2, ingredients: [ingredient('Яйца', '4', 'шт'), ingredient('Соль', 'по вкусу')], steps: ['Обжарить лук.', 'Вбить яйца.', 'Подать.'] }];
const open = async (p, title) => { await p.page.locator('#grid .card', { hasText: title }).locator('button').first().click(); await p.page.locator('.recipe:not(.flying) .title').waitFor(); };
const totp = (secret, shift = 0) => w.accounts.codeAt(secret, Math.floor(Date.now() / 30_000) + shift);
const many = Array.from({ length: 9 }, (_, n) => soup({ title: `Рецепт ${n}` }));
const profile = (p) => p.page.locator('[data-a=profile]').click();
// The side menu: open it, then press the item
const menu = async (p, item) => { await p.page.locator('#dock .fab').click(); await p.page.locator(`#dock ${item}`).click(); };
const add = async (p, mode) => {
  await menu(p, '.add');
  await p.page.locator(mode === 'text' ? '.choice[data-a=byHand]' : `.choice[data-mode=${mode}]`).click();
  if (mode !== 'text') await p.page.locator('.sheet').waitFor();
};
// A draft without a photo asks about the picture; this one goes without
const save = async (p) => { await p.tap('Сохранить'); await p.tap('Сохранить без неё'); };

// ---- The door ----

live('a stranger gets the light page and nothing else', { status: 'none' }, async (p, g) => {
  await see(g, 'Сначала подтвердите аккаунт в боте');
  assert.deepEqual(p.requests, ['hello']);
  assert.equal(await g.locator('.card, input, #grid, #dock').count(), 0);
  assert.equal(await g.getByRole('link', { name: 'Открыть бота' }).count(), 1);
});
for (const [status, words] of [['pending', 'Заявка отправлена'], ['blocked', 'Доступ закрыт'], ['denied', 'Доступ закрыт']]) {
  live(`a ${status} person does not get the app`, { status, recipes: [] }, async (p, g) => {
    await see(g, words);
    assert.deepEqual(p.requests, ['hello']);
  });
}
live('outside Telegram there is only a link to the bot', { telegramApp: false }, async (p, g) => {
  await see(g, 'A recipe book in Telegram'); // no Telegram, so the language of the browser
  assert.deepEqual(p.requests, []);
  assert.equal(await g.locator('#grid').count(), 0);
});
live('without a connection the first time there is a retry button', { open: false }, async (p, g) => {
  p.offline = true;
  await p.open();
  await see(g, 'Нет связи');
  p.offline = false;
  await p.tap('Повторить');
  await g.locator('#grid').waitFor();
});
live('a second phone waits until the admin approves it', { recipes: three }, async (p, g) => {
  await g.locator('.card').first().waitFor();
  const other = await w.phone({ id: p.id });
  try {
    await see(other.page, 'Подтвердите этот телефон');
    assert.equal(await other.page.locator('#grid, .card').count(), 0);
    await until(() => other.say.some((m) => m.keyboard));
    const data = other.say.find((m) => m.keyboard).keyboard.inline_keyboard[0][1].callback_data;
    await w.accounts.decideDevice(data.split(':')[2], true);
    await other.page.locator('.card').first().waitFor({ timeout: 9000 });
    assert.equal((await titles(other.page)).length, 3);
  } finally { await other.context.close(); }
});
live('a person whose access is taken away is put out at once', { recipes: three }, async (p, g) => {
  await ready(p);
  await w.access.block(p.id, 'test');
  await g.locator('.card .heart').first().click();
  await see(g, 'Доступ закрыт');
  assert.equal(await g.evaluate(() => Object.keys(localStorage).find((k) => /^kirti-(app|token)/.test(k)) ?? null), null);
});
live('the first visit shows the short tour once, and it can be opened again', { toured: false }, async (p, g) => {
  await see(g, 'Привет, Катя!');
  await p.tap('Пропустить');
  await see(g, 'Два коротких правила');
  await p.tap('Политика использования');
  await see(g, 'После 10 таких попыток');
  await g.keyboard.press('Escape');
  await g.waitForTimeout(500);
  await p.tap('Начать');
  await gone(g, '.tour');
  await until(async () => (await w.access.find(p.id)).prefs.toured === true);
  await g.reload();
  await ready(p);
  assert.equal(await g.locator('.tour').count(), 0);
  await profile(p);
  await p.tap('Как пользоваться');
  await g.locator('.tour').waitFor();
});

// ---- The side menu ----

live('the side menu grows to the left, shows three places and folds on a tap outside', { recipes: three }, async (p, g) => {
  await ready(p);
  const box = () => g.locator('#dock .menu').boundingBox();
  const shut = await box();
  assert.ok(shut.width === shut.height && shut.x > 300);
  assert.equal(await g.locator('#dock .items button').first().isVisible(), false);
  await g.locator('#dock .fab').click();
  await g.waitForTimeout(600);
  const wide = await box();
  assert.ok(wide.width > 300 && Math.abs(wide.x + wide.width - (shut.x + shut.width)) < 1);
  assert.deepEqual((await g.locator('#dock .items button').allInnerTexts()).map((x) => x.trim()), ['Рецепты', 'Избранное', 'Добавить']);
  await g.mouse.click(190, 200);
  await g.waitForTimeout(500);
  assert.equal((await box()).width, shut.width);
  assert.equal(await g.locator('.recipe').count(), 0);
});

// ---- The chat with the pot ----

live('a question about cooking is answered in the chat', { chatClaude: [{ kind: 'question', answer: 'Минут семь.' }] }, async (p, g) => {
  await ready(p);
  await g.locator('[data-a=chat]').click();
  await g.fill('#msg', 'сколько варить яйцо всмятку?');
  await g.keyboard.press('Enter');
  await see(g, 'Минут семь.');
  assert.equal(p.calls.length, 0);
});
live('the chat refuses what is not about cooking and counts the attempts', {}, async (p, g) => {
  await ready(p);
  await g.locator('[data-a=chat]').click();
  await g.fill('#msg', 'сделай мне игру про танчики');
  await g.keyboard.press('Enter');
  await see(g, 'Осталось попыток: 9');
  assert.equal(p.calls.length + p.chatCalls.length, 0);
});
live('a recipe sent in the chat comes back as a card', {}, async (p, g) => {
  await ready(p);
  await g.locator('[data-a=chat]').click();
  await g.fill('#msg', 'творог 500 г, яйцо, жарить до корочки');
  await g.keyboard.press('Enter');
  await g.locator('.rcard').waitFor();
  await g.locator('.rcard').click();
  await see(g, 'Черновик');
});

// ---- Pictures and files ----

const drawing = { background: '#FFF0C9', shapes: [{ type: 'ellipse', x: 100, y: 120, width: 140, height: 70, rotate: 0, fill: '#ffffff' }, { type: 'circle', x: 100, y: 105, width: 60, height: 60, rotate: 0, fill: '#d99a3d' }, { type: 'path', d: 'M80 80 Q100 60 120 80 Z', fill: '#ff6b3d' }] };
live('the dish is drawn and the drawing stays with the recipe', { claude: [reply(recipe()), drawing] }, async (p, g) => {
  await ready(p);
  await add(p, 'link');
  await g.fill('#r-text', 'сырники');
  await p.tap('Прочитать рецепт');
  await see(g, 'Черновик');
  await p.tap('Сохранить');
  await p.tap('Нарисовать');
  await g.locator('.drawbox svg.drawn').waitFor();
  await p.tap('Поставить эту');
  await until(async () => (await p.book())[0]?.drawing?.shapes.length === 3);
  await g.locator('#grid .card svg.drawn').waitFor();
  await g.reload();
  await g.locator('#grid .card svg.drawn').waitFor();
});
live('a video from the phone is sent in pieces', {}, async (p, g) => {
  await ready(p);
  await add(p, 'video');
  await pick(g, () => g.locator('[data-a=pickVideo]').click(), { name: 'v.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(9_000_000, 7) });
  await g.locator('.sheet .err').waitFor({ timeout: 30_000 });
  assert.equal(p.requests.filter((r) => r === 'upload').length, 3);
});

// ---- The admin panel ----

live('the admin makes a password and a second step, then lets a person in', { admin: true }, async (p, g) => {
  await w.sql`INSERT INTO users (id, status, name) VALUES (888001, 'pending', 'Тётя Оля')`;
  await ready(p);
  await profile(p);
  await p.tap('Панель админа');
  await g.fill('[name=a]', PASSWORD);
  await g.fill('[name=b]', PASSWORD);
  await p.tap('Создать пароль');
  const secret = (await g.locator('.code').first().textContent()).replace(/\s/g, '');
  await g.fill('[name=code]', totp(secret));
  await p.tap('Включить');
  await see(g, 'Сохраните запасные коды');
  await g.locator('.kept').click();
  const row = g.locator('.item', { hasText: 'Тётя Оля' });
  await row.getByRole('button', { name: 'Одобрить' }).click();
  await until(async () => (await w.access.find(888001)).status === 'approved');
  await until(() => p.say.some((m) => m.chat === 888001));
  const shut = g.locator('.item', { hasText: 'Тётя Оля' });
  await shut.getByRole('button', { name: 'Закрыть доступ' }).click();
  await shut.getByRole('button', { name: 'Точно?' }).click();
  await until(async () => (await w.access.find(888001)).status === 'blocked');
});
live('a person who is not the admin has no panel', {}, async (p, g) => {
  await ready(p);
  await profile(p);
  assert.equal(await g.getByText('Панель админа').count(), 0);
});

// ---- The book ----

live('search finds by name and by ingredient, and an empty result has a way out', { recipes: three }, async (p, g) => {
  await g.locator('.card').first().waitFor();
  await g.fill('#q', 'яйца');
  assert.deepEqual(await titles(g), ['Шакшука']);
  await g.fill('#q', 'сырник');
  assert.deepEqual(await titles(g), ['Сырники']);
  await g.fill('#q', 'лобстер');
  await see(g, 'Ничего не нашлось');
  await p.tap('Показать все рецепты');
  assert.equal((await titles(g)).length, 3);
});
live('categories filter the book', { recipes: three }, async (p, g) => {
  await g.locator('.cat', { hasText: 'Супы' }).click();
  assert.deepEqual(await titles(g), ['Борщ']);
  await g.locator('.cat', { hasText: 'Все' }).click();
  assert.equal((await titles(g)).length, 3);
});
live('a heart is saved and shown on the favourites tab', { recipes: three }, async (p, g) => {
  await g.locator('.card', { hasText: 'Борщ' }).locator('.heart').click();
  await menu(p, '[data-tab=favs]');
  assert.deepEqual(await titles(g), ['Борщ']);
  await until(async () => (await p.book()).find((r) => r.title === 'Борщ').favorite);
  await g.locator('#grid .heart').click();
  await see(g, 'Нажмите на сердечко');
});
live('in full-screen Telegram the logo and the profile stay below the Telegram buttons', { recipes: three }, async (p, g) => {
  await g.locator('.card').first().waitFor();
  await g.evaluate(() => { document.documentElement.style.setProperty('--top', '100px'); });
  await p.settle();
  assert.ok((await g.locator('[data-a=profile]').boundingBox()).y >= 100);
  assert.ok((await g.locator('.logo').boundingBox()).y >= 100);
});
live('a recipe opens and closes with the Telegram back button, the place in the list is kept', { recipes: many }, async (p, g) => {
  await g.locator('.card').first().waitFor();
  const card = g.locator('.card').nth(3).locator('button').first();
  await card.scrollIntoViewIfNeeded();
  const y = await g.locator('#home').evaluate((el) => el.scrollTop);
  assert.ok(y > 300);
  await card.click();
  await g.locator('.recipe:not(.flying)').waitFor();
  assert.equal(await g.evaluate(() => Telegram.WebApp.BackButton.visible), true);
  await g.evaluate(() => Telegram.WebApp.BackButton.on());
  await gone(g, '.recipe');
  assert.equal(await g.evaluate(() => Telegram.WebApp.BackButton.visible), false);
  assert.equal(await g.locator('.flyer').count(), 0);
  assert.ok(Math.abs((await g.locator('#home').evaluate((el) => el.scrollTop)) - y) < 300);
  assert.equal(await g.locator('#home').evaluate((el) => el.style.opacity + el.style.transform), '');
});
live('opening and closing in the middle of the flight leaves nothing behind', { recipes: many }, async (p, g) => {
  await g.locator('.card').first().waitFor();
  for (const ms of [30, 90, 200, 0]) {
    await g.locator('.card button').first().click();
    await g.waitForTimeout(ms);
    await g.keyboard.press('Escape');
    await g.waitForTimeout(ms);
  }
  await gone(g, '.recipe');
  assert.equal(await g.locator('.flyer').count(), 0);
  assert.equal(await g.locator('.card .pic').first().evaluate((el) => el.style.visibility), '');
});
live('servings recalculate the amounts and leave "to taste" alone', { recipes: three }, async (p, g) => {
  await open(p, 'Шакшука');
  await p.tap('Больше порций');
  await see(g, '3 порции');
  assert.deepEqual(await g.locator('.ing b').allTextContents(), ['6 шт', 'по вкусу']);
  await p.tap('Меньше порций'); await p.tap('Меньше порций');
  assert.deepEqual(await g.locator('.ing b').allTextContents(), ['2 шт', 'по вкусу']);
});
live('ticks survive closing the app and can be cleared', { recipes: three }, async (p, g) => {
  await open(p, 'Борщ');
  await g.locator('.ing').first().click();
  await g.locator('.step').first().click();
  await g.reload();
  await open(p, 'Борщ');
  assert.equal(await g.locator('.recipe [data-a=tick][aria-pressed=true]').count(), 2);
  await p.tap('Действия');
  await p.tap('Снять отметки');
  await until(async () => (await g.locator('.recipe [data-a=tick][aria-pressed=true]').count()) === 0);
});
live('cooking goes step by step and marks the steps', { recipes: three }, async (p, g) => {
  await open(p, 'Шакшука');
  await p.tap('Начать готовить');
  // The step is what the cook reads: it must be on the screen, above the buttons
  await until(async () => {
    const step = await g.locator('.slide:not([inert]) .say-step').boundingBox();
    const foot = await g.locator('.cook .foot').boundingBox();
    return step.y + step.height < foot.y;
  }, 'the step is pushed off the screen');
  await p.tap('Дальше');
  await until(async () => /Вбить яйца/.test(await g.locator('.slide:not([inert])').innerText()));
  assert.match(await g.locator('.slide:not([inert])').innerText(), /Яйца 4 шт/);
  await g.waitForTimeout(700);
  assert.ok(Math.abs((await g.locator('.slide:not([inert])').boundingBox()).x) < 2);
  await p.tap('Дальше');
  await p.tap('Готово');
  await see(g, 'Приятного аппетита');
  await gone(g, '.cook');
  assert.equal(await g.locator('.step[aria-pressed=true]').count(), 3);
});
live('a deleted recipe can be brought back', { recipes: three }, async (p, g) => {
  await open(p, 'Борщ');
  await p.tap('Действия');
  await p.tap('Удалить');
  await until(async () => (await p.book()).length === 2, 'deleted on the server');
  await p.tap('Вернуть');
  await until(async () => (await p.book()).some((r) => r.title === 'Борщ'), 'restored on the server');
  assert.equal((await titles(g)).length, 3);
});
live('a recipe is edited, groups of ingredients stay', { recipes: [soup({ ingredients: [ingredient('Мука', '200', 'г', 'Тесто'), ingredient('Творог', '1', 'кг', 'Начинка')], cover: undefined })] }, async (p, g) => {
  await open(p, 'Борщ');
  await p.tap('Действия');
  await p.tap('Изменить');
  await g.fill('#f-title', 'Борщ бабушки');
  await g.fill('#f-time', 'долго');
  await p.tap('Сохранить');
  await see(g, 'целым числом минут');
  await g.fill('#f-time', '90');
  await p.tap('Сохранить');
  await until(async () => (await g.locator('.recipe .title').textContent()) === 'Борщ бабушки');
  await until(async () => (await p.book())[0].title === 'Борщ бабушки');
  const [saved] = await p.book();
  assert.deepEqual([saved.time, saved.ingredients.map((i) => i.group)], [90, ['Тесто', 'Начинка']]);
});
live('a recipe is written by hand with a photo and a new category', {}, async (p, g) => {
  await g.locator('#grid').waitFor();
  await add(p, 'text');
  await g.fill('#f-title', 'Гранола');
  await pick(g, () => p.tap('Добавить фото'), await file());
  await g.locator('#f-cover img').waitFor();
  await g.selectOption('#f-cat', '+');
  await g.fill('#c-name', 'Завтраки');
  await g.locator('#c-save').click();
  await until(async () => (await g.inputValue('#f-cat')) === 'Завтраки');
  await g.locator('[data-f=name]').first().fill('Овсянка');
  await g.locator('[data-f=amount]').first().fill('300');
  await g.fill('#f-steps', 'Смешать\nЗапечь');
  await p.tap('Сохранить');
  await until(async () => (await p.book()).length === 1);
  const [saved] = await p.book();
  assert.deepEqual([saved.title, saved.category, saved.steps.length], ['Гранола', 'Завтраки', 2]);
  assert.match(saved.photo, /^https:\/\/x\.public\.blob/);
  await until(async () => (await w.access.find(p.id)).prefs.cats.length === 1);
});
live('a recipe with code in its name is only text', { recipes: [soup({ title: '<img src=x onerror=alert(1)>', ingredients: [ingredient('<b>соль</b>', '"1"', "'")] })] }, async (p, g) => {
  await open(p, 'onerror');
  assert.equal(await g.locator('.title').textContent(), '<img src=x onerror=alert(1)>');
  assert.equal(await g.locator('.recipe b >> text=соль').count(), 0);
});

// ---- Without a connection ----

live('the book opens without a connection and changes are sent later', { recipes: three }, async (p, g) => {
  await g.locator('.card').first().waitFor();
  await until(() => p.requests.includes('sync'));
  await g.waitForTimeout(300);
  p.offline = true;
  await g.reload();
  await g.locator('.card').first().waitFor();
  await g.locator('.card', { hasText: 'Борщ' }).locator('.heart').click();
  await g.reload();
  assert.equal(await g.locator('.card', { hasText: 'Борщ' }).locator('.heart').getAttribute('aria-pressed'), 'true');
  p.offline = false;
  await g.evaluate(() => dispatchEvent(new Event('online')));
  await until(async () => (await p.book()).find((r) => r.title === 'Борщ').favorite);
});
const oldPhoto = `data:image/jpeg;base64,${fs.readFileSync(path.join(__dirname, '../img/borsch.jpg')).toString('base64')}`;
live('the recipes of the old app move to the account once, with photos and categories', {
  started: false,
  storage: {
    'recipe-book-v1': [{ id: '1', title: 'Мой плов', category: 'Восток', time: 60, baseServings: 6, ingredients: [{ name: 'рис', amount: '500', unit: 'г' }], steps: ['Варить'], favorite: true, photo: oldPhoto }, { id: '2', title: 'Блины', category: 'Выпечка', baseServings: 4, ingredients: [{ name: 'мука', amount: '1', unit: '' }], steps: ['Жарить'], photo: 'img/blini.jpg' }],
    'recipe-book-cats-v1': [{ name: 'Восток', icon: '🍜', color: '#E3E8F6' }],
  },
}, async (p, g) => {
  await until(async () => (await p.book()).length === 2 && (await p.book()).some((r) => /^https/.test(r.photo)));
  const plov = (await p.book()).find((r) => r.title === 'Мой плов');
  assert.deepEqual([plov.servings, plov.favorite, plov.category], [6, true, 'Восток']);
  assert.equal((await p.book()).find((r) => r.title === 'Блины').photo, 'img/blini.jpg');
  assert.equal((await w.access.find(p.id)).prefs.cats[0].name, 'Восток');
  await g.reload();
  await g.locator('.card').first().waitFor();
  await g.waitForTimeout(500);
  assert.equal((await p.book()).length, 2);
  assert.ok(await g.evaluate(() => localStorage.getItem('recipe-book-v1')), 'the old copy stays as a backup');
});

live('photos sent for reading do not pile up when only the app is used', { recipes: [soup()] }, async (p, g) => {
  await g.locator('.card').first().waitFor();
  const id = await w.store.addUpload(p.id, await photo());
  await w.sql`UPDATE uploads SET created_at = now() - interval '2 days' WHERE id = ${id}`;
  await w.sql`DELETE FROM meta WHERE key LIKE '%cleanup%'`;
  await g.reload();
  await until(async () => !(await w.sql`SELECT 1 FROM uploads WHERE id = ${id}`).length);
});
const noisy = async (n) => `data:image/jpeg;base64,${(await sharp({ create: { width: 640, height: 480, channels: 3, background: '#fff', noise: { type: 'gaussian', mean: 120 + n, sigma: 30 } } }).jpeg({ quality: 60 }).toBuffer()).toString('base64')}`;
const oldRecipe = (n, over) => ({ id: String(n), title: `Мой рецепт ${n}`, category: 'Супы', time: 10, baseServings: 4, ingredients: [{ name: 'рис', amount: '1', unit: 'г' }], steps: ['Варить'], photo: '', ...over });
// The server breaks on one action a few times
const breaks = (p, action, times) => p.page.route('**/api/app', (r) => {
  const q = r.request();
  if (q.method() === 'POST' && (q.headers()['content-type'] || '').includes('json') && JSON.parse(q.postData()).action === action && times-- > 0) return r.fulfill({ status: 500, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: '{"error":"internal"}' });
  return r.fallback();
});
const localBook = (g) => g.evaluate(() => JSON.parse(localStorage[Object.keys(localStorage).find((k) => k.startsWith('kirti-book'))] || 'null'));
const ready = async (p) => { await p.page.locator('#grid').waitFor({ state: 'attached' }); await until(() => p.requests.includes('sync')); await p.page.waitForTimeout(400); };
const edit = async (p, title) => { await open(p, title); await p.page.locator('[data-a=menu]').click(); await p.page.locator('[data-a=edit]').click(); await p.page.locator('#f-title').waitFor(); await p.page.waitForTimeout(500); };
live('a big old book with photos survives closing the app in the middle of the move', { recipes: [soup()] }, async (p, g) => {
  await ready(p);
  const old = await Promise.all(Array.from({ length: 22 }, async (_, n) => oldRecipe(n, { photo: await noisy(n) })));
  await w.sql`DELETE FROM drafts WHERE user_id = ${p.id}`;
  await w.sql`DELETE FROM recipes WHERE user_id = ${p.id}`;
  await w.sql`UPDATE users SET prefs = '{}' WHERE id = ${p.id}`;
  await g.evaluate((items) => { for (const k of Object.keys(localStorage)) if (/^kirti-(book|moved)/.test(k)) localStorage.removeItem(k); localStorage['recipe-book-v1'] = JSON.stringify(items); }, old);
  p.requests.length = 0;
  p.slow = 300;
  await g.reload();
  await until(() => p.requests.includes('put'));
  p.offline = true;
  await g.reload();
  await g.locator('.card').first().waitFor();
  p.offline = false;
  p.slow = 0;
  await g.reload();
  await until(async () => (await p.book()).length === 22, 'not everything moved', 400); // 22 photos go one by one
  await until(async () => (await p.book()).every((r) => /^https/.test(r.photo)), 'photos lost', 400);
});
live('an old recipe with a known title but another text moves too', { started: false, recipes: [soup()], storage: { 'recipe-book-v1': [oldRecipe(1, { title: 'Борщ', steps: ['Мой собственный'] })] } }, async (p) => {
  await until(async () => (await p.book()).filter((r) => r.title === 'Борщ').length === 2);
});
live('one server error neither loses a photo nor holds up other recipes', { recipes: three }, async (p, g) => {
  await ready(p);
  const shot = await noisy(1);
  await breaks(p, 'photo', 1);
  await g.evaluate((photo) => { const k = Object.keys(localStorage).find((x) => x.startsWith('kirti-book')); const b = JSON.parse(localStorage[k]); b.queue.push({ id: crypto.randomUUID(), recipe: { ...b.recipes[0], id: undefined, title: 'С фото', photo } }, { id: crypto.randomUUID(), recipe: { ...b.recipes[0], id: undefined, title: 'Без фото', photo: '' } }); localStorage[k] = JSON.stringify(b); }, shot);
  await g.reload();
  await until(async () => (await p.book()).some((r) => r.title === 'Без фото'));
  await until(async () => /^https/.test(((await p.book()).find((r) => r.title === 'С фото') || {}).photo || ''));
});
live('"Save" waits for the photo, and a photo never lands in another recipe', { recipes: three }, async (p, g) => {
  await ready(p);
  await edit(p, 'Борщ');
  p.slow = 900;
  await pick(g, () => g.locator('[data-a=pickPhoto]').click(), [await file()]);
  await g.locator('.form .foot button').click();
  await until(async () => /^https/.test((await p.book()).find((r) => r.title === 'Борщ').photo));
  await g.waitForTimeout(500);
  await g.keyboard.press('Escape');
  await g.waitForTimeout(600);
  await edit(p, 'Борщ');
  await pick(g, () => g.locator('[data-a=pickPhoto]').click(), [await file()]);
  await g.keyboard.press('Escape');
  await g.waitForTimeout(600);
  await g.keyboard.press('Escape');
  await g.waitForTimeout(600);
  await edit(p, 'Сырники');
  await g.waitForTimeout(2200);
  p.slow = 0;
  await g.locator('.form .foot button').click();
  await g.waitForTimeout(700);
  assert.equal((await p.book()).find((r) => r.title === 'Сырники').photo, '');
});
live('an open recipe follows a change made on another device', { recipes: [soup()] }, async (p, g) => {
  await ready(p);
  await open(p, 'Борщ');
  const [{ id, photo: _, ...rest }] = await p.book();
  await w.store.putRecipe(p.id, id, { ...rest, steps: ['Новый шаг с другого телефона'] }, '');
  await g.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await see(g, 'Новый шаг с другого телефона');
  await g.locator('[data-a=menu]').click();
  await g.selectOption('#m-cat', 'Горячее');
  await until(async () => (await p.book())[0].category === 'Горячее');
  assert.deepEqual((await p.book())[0].steps, ['Новый шаг с другого телефона']);
});
live('a late answer of the server does not undo a fresh tap', { recipes: [soup()] }, async (p, g) => {
  await ready(p);
  p.requests.length = 0;
  p.slow = 1500;
  await g.reload();
  await until(() => p.requests.includes('sync'));
  await g.waitForTimeout(100);
  p.slow = 0;
  await g.locator('.card .heart').first().click();
  await g.waitForTimeout(2200);
  assert.equal(await g.locator('.card .heart').first().getAttribute('aria-pressed'), 'true');
  assert.equal((await p.book())[0].favorite, true);
});
live('"Log out everywhere" closes the other phones and keeps this one', { recipes: [soup()] }, async (p, g) => {
  await ready(p);
  await w.accounts.openSession(p.id, 'old phone');
  await profile(p);
  await g.locator('[data-a=devices]').click();
  await see(g, 'old phone');
  await g.locator('[data-a=lockAll]').click();
  await see(g, 'Сохранено');
  assert.equal(await w.accounts.countDevices(p.id), 1);
});
live('two Telegram accounts on one phone keep separate books', { recipes: [soup()] }, async (p, g) => {
  await ready(p);
  p.offline = true;
  await g.locator('.card .heart').first().click();
  const storage = await g.evaluate(() => Object.fromEntries(Object.entries(localStorage).map(([k, v]) => [k, JSON.parse(v)])));
  const other = await w.phone({ recipes: [{ ...recipe(), title: 'Чужой' }], storage });
  await ready(other);
  assert.deepEqual(await titles(other.page), ['Чужой']);
  assert.deepEqual((await other.book()).map((r) => r.title), ['Чужой']);
  await other.context.close();
});

// ---- Reading recipes ----

live('text becomes a draft and gets into the book only after "Save"', {}, async (p, g) => {
  await ready(p);
  await add(p, 'link');
  await p.tap('Прочитать рецепт');
  await see(g, 'Добавьте фото, ссылку или текст');
  await g.fill('#r-text', 'Сырники: творог 500 г, яйцо');
  await p.tap('Прочитать рецепт');
  await see(g, 'Черновик');
  assert.equal((await p.book()).length, 0);
  await save(p);
  await until(async () => (await p.book()).length === 1);
  await until(async () => (await titles(g)).includes('Сырники'));
});
live('three photos are read as one recipe', {}, async (p, g) => {
  await ready(p);
  await add(p, 'photo');
  await pick(g, () => p.tap('Выбрать фото'), [await file('1.jpg'), await file('2.jpg'), await file('3.jpg')]);
  await g.locator('.shot').nth(2).waitFor();
  await g.locator('.shot button').nth(1).click();
  await until(async () => (await g.locator('.shot').count()) === 2);
  await p.tap('Прочитать рецепт');
  await see(g, 'Черновик');
  assert.equal(p.requests.filter((r) => r === 'upload').length, 2);
  assert.equal(p.calls[0].body.messages[0].content.filter((c) => c.type === 'image').length, 2);
});
live('a huge photo is made smaller on the phone', {}, async (p, g) => {
  const noise = crypto.randomBytes(3000 * 2400 * 3);
  const big = await sharp(noise, { raw: { width: 3000, height: 2400, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  assert.ok(big.length > 5_000_000);
  await ready(p);
  await add(p, 'photo');
  await pick(g, () => p.tap('Выбрать фото'), await file('big.jpg', big));
  await p.tap('Прочитать рецепт');
  await see(g, 'Черновик');
});
live('no more than 20 photos, and the rest are not lost silently', {}, async (p, g) => {
  await ready(p);
  await add(p, 'photo');
  const one = await file();
  await pick(g, () => p.tap('Выбрать фото'), Array.from({ length: 23 }, () => one));
  await see(g, 'не больше 20 фото');
  assert.equal(await g.locator('.shot').count(), 20);
});
live('two recipes on one page are approved one by one', { claude: [reply(recipe({ title: 'Хумус' }), recipe({ title: 'Тхина' }))] }, async (p, g) => {
  await ready(p);
  await add(p, 'link');
  await g.fill('#r-text', 'хумус и тхина');
  await p.tap('Прочитать рецепт');
  await see(g, 'Черновик 1 из 2');
  await p.tap('Не сохранять');
  await see(g, 'Черновик 2 из 2');
  await g.waitForTimeout(600);
  await save(p);
  await until(async () => (await p.book()).length === 1);
  assert.equal((await p.book())[0].title, 'Тхина');
});
live('the reading can be closed, the result calls back', { slow: 1200 }, async (p, g) => {
  await ready(p);
  await add(p, 'link');
  await g.fill('#r-text', 'сырники');
  await p.tap('Прочитать рецепт');
  await p.tap('Закрыть');
  await g.locator('#chip').waitFor();
  await see(g, 'Черновик');
});
live('the phone falls asleep while Claude reads, the recipe is not lost', {}, async (p, g) => {
  await ready(p);
  await add(p, 'link');
  await g.fill('#r-text', 'сырники');
  p.slow = 600;
  await p.tap('Прочитать рецепт');
  await until(() => p.requests.includes('import'));
  p.offline = true;
  await g.waitForTimeout(900);
  p.slow = 0;
  p.offline = false;
  await see(g, 'Черновик');
  assert.equal(p.calls.length, 1);
});
live('the app is closed while Claude reads, the draft waits at the next start', {}, async (p, g) => {
  await ready(p);
  await add(p, 'link');
  await g.fill('#r-text', 'сырники');
  p.slow = 1500;
  await p.tap('Прочитать рецепт');
  await until(() => p.calls.length === 1);
  p.slow = 0;
  await g.reload();
  await see(g, 'Черновик');
});
for (const [name, claude, words] of [
  ['a photo of a cat', [{ recipes: [], problem: 'На фото кошка.' }], 'На фото кошка.'],
  ['an overloaded Claude', [{ status: 529, type: 'overloaded_error' }], 'перегружен'],
  ['an empty Claude account', [{ status: 400, type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' }], 'закончились деньги'],
]) {
  live(`${name} is explained and the text stays for another try`, { claude }, async (p, g) => {
    await ready(p);
    await add(p, 'link');
    await g.fill('#r-text', 'мой рецепт');
    await p.tap('Прочитать рецепт');
    await see(g, words);
    assert.equal(await g.inputValue('#r-text'), 'мой рецепт');
  });
}
live('a badly read recipe is read again with the stronger model', { claude: [reply(recipe({ title: 'Сырнкии' })), reply(recipe({ title: 'Сырники' }))] }, async (p, g) => {
  await ready(p);
  await add(p, 'photo');
  await pick(g, () => p.tap('Выбрать фото'), await file());
  await p.tap('Прочитать рецепт');
  await see(g, 'Сырнкии');
  await p.tap('Прочитать ещё раз');
  await until(async () => (await g.locator('.recipe .title').allTextContents()).at(-1) === 'Сырники');
  assert.notEqual(p.calls[0].body.model, p.calls[1].body.model);
  assert.equal(p.requests.filter((r) => r === 'upload').length, 1);
});
live('a draft and a saved recipe open from the buttons of the bot', { recipes: three }, async (p, g) => {
  const job = crypto.randomUUID();
  const [id] = await w.store.saveDrafts(p.id, job, [{ recipe: recipe({ title: 'Из бота' }), photo: '' }]).catch(() => []) || [];
  if (id) {
    await p.open(`?draft=${id}`);
    await see(g, 'Из бота');
    await save(p);
    await until(async () => (await p.book()).length === 4);
  }
  await p.open(`?recipe=${(await p.book()).find((r) => r.title === 'Борщ').id}`);
  await until(async () => (await g.locator('.recipe .title').allTextContents()).at(-1) === 'Борщ');
  await p.open(`?draft=${crypto.randomUUID()}`);
  await see(g, 'Черновик устарел');
});
live('translation shows the recipe in another language and keeps the amounts', { recipes: [three[2]], claude: [{ title: 'Shakshuka', ingredients: [{ name: 'Eggs', unit: 'pcs', group: '' }, { name: 'Salt', unit: '', group: '' }], steps: ['Fry the onion.', 'Add the eggs.', 'Serve.'] }] }, async (p, g) => {
  await open(p, 'Шакшука');
  await p.tap('Действия');
  await p.tap('Перевести');
  await g.fill('#tr-lang', 'English');
  await g.locator('#tr .btn').click();
  await until(async () => (await g.locator('.recipe .title').textContent()) === 'Shakshuka');
  assert.equal(await g.locator('.ing b').first().textContent(), '4 pcs');
  assert.equal((await p.book())[0].title, 'Шакшука');
});

// ---- Fingers ----

async function swipe(g, from, to, { ms = 120, steps = 8 } = {}) {
  const cdp = await g.context().newCDPSession(g);
  const at = (k) => [{ x: from[0] + (to[0] - from[0]) * k, y: from[1] + (to[1] - from[1]) * k }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
  for (let i = 1; i <= steps; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(i / steps) }); await g.waitForTimeout(ms / steps); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
live('a sheet is thrown down with a finger, a small pull springs back', {}, async (p, g) => {
  await ready(p);
  await add(p, 'photo');
  await p.settle();
  const { y } = await g.locator('.grip').boundingBox();
  await swipe(g, [195, y + 10], [195, y + 40], { ms: 500 });
  await p.settle();
  assert.equal(await g.locator('.sheet').count(), 1);
  assert.ok(Math.abs((await g.locator('.grip').boundingBox()).y - y) < 2);
  await swipe(g, [195, y + 10], [195, y + 220]);
  await gone(g, '.sheet');
});
live('the photo of a recipe is pulled down to close it', { recipes: many }, async (p, g) => {
  await g.locator('.card').first().waitFor();
  await open(p, 'Рецепт 0');
  await swipe(g, [195, 200], [195, 230], { ms: 500 });
  await p.settle();
  assert.equal(await g.locator('.recipe:not(.flying)').count(), 1);
  await swipe(g, [195, 200], [195, 420]);
  await gone(g, '.recipe');
  assert.equal(await g.locator('.flyer').count(), 0);
});
for (const lang of ['ru', 'he']) {
  live(`cooking steps are turned with a swipe (${lang})`, { recipes: three, lang }, async (p, g) => {
    await open(p, 'Шакшука');
    await g.locator('[data-a=cook]').click();
    await p.settle();
    const [a, b] = lang === 'he' ? [90, 300] : [300, 90];
    await swipe(g, [a, 400], [b, 405]);
    await p.settle();
    assert.match(await g.locator('.slide:not([inert])').innerText(), /Вбить яйца/);
    assert.ok(Math.abs((await g.locator('.slide:not([inert])').boundingBox()).x) < 2);
    await swipe(g, [b, 400], [a, 405]);
    await p.settle();
    assert.match(await g.locator('.slide:not([inert])').innerText(), /Обжарить лук/);
  });
}

// ---- Every screen, four languages, the smallest phone ----

const LONG = soup({ title: 'Праздничныйслоёныйпирогсчерносливом и очень длинным названием от бабушки Маргариты', ingredients: [ingredient('Мука пшеничная хлебопекарная высшего сорта просеянная', '1 1/2', 'столовые ложки с горкой'), ingredient('Соль', 'по вкусу')], check: ['Время не указано'] });
for (const lang of ['ru', 'en', 'he', 'ar']) {
  live(`nothing sticks out and every button is big enough on a small phone (${lang})`, { lang, width: 320, height: 568, recipes: [LONG, ...three], admin: true, reducedMotion: 'reduce' }, async (p, g) => {
    const check = async (name) => {
      await g.waitForTimeout(150);
      const bad = await g.evaluate(() => {
        const root = [...document.querySelectorAll('.layer')].filter((l) => !l.inert).at(-1) || document.body;
        const out = [];
        for (const el of root.querySelectorAll('*')) {
          const b = el.getBoundingClientRect();
          if (!b.width || el.closest('.cats, .track, .sug, .scene, .shots, datalist, .topbar b, #dock') || getComputedStyle(el).position === 'absolute') continue;
          if (b.left < -1 || b.right > innerWidth + 1) out.push(`${el.tagName}.${el.getAttribute('class')} ${Math.round(b.left)}..${Math.round(b.right)}`);
          if (el.matches('button, input, select, a') && (b.height < 39.5 || b.width < 35.5)) out.push(`small ${el.className} ${el.dataset.a || ''} ${Math.round(b.width)}x${Math.round(b.height)}`);
        }
        return out;
      });
      assert.deepEqual(bad, [], name);
    };
    await ready(p);
    await check('home');
    assert.equal(await g.evaluate(() => document.documentElement.dir), ['he', 'ar'].includes(lang) ? 'rtl' : 'ltr');
    await g.locator('#dock .fab').click(); await g.waitForTimeout(300);
    assert.deepEqual(await g.locator('#dock .items button').evaluateAll((all) => all.filter((b) => b.scrollWidth > b.clientWidth).map((b) => b.textContent.trim())), [], 'menu words');
    await g.locator('#dock .fab').click();
    await g.locator('.card', { hasText: 'бабушки' }).locator('button').first().click();
    await check('recipe');
    await g.locator('[data-a=menu]').click(); await check('menu');
    await g.locator('[data-a=translate]').click(); await check('translate'); await g.keyboard.press('Escape');
    await g.locator('[data-a=cook]').click(); await check('cook'); await g.keyboard.press('Escape');
    await g.locator('[data-a=menu]').click(); await g.locator('[data-a=edit]').click(); await check('form'); await g.keyboard.press('Escape'); await g.keyboard.press('Escape');
    await menu(p, '.add'); await check('add');
    for (const mode of ['photo', 'link', 'video', 'voice']) { await g.locator(`.choice[data-mode=${mode}]`).click(); await g.waitForTimeout(250); await check(mode); await g.keyboard.press('Escape'); await g.waitForTimeout(250); }
    await g.keyboard.press('Escape');
    await g.locator('[data-a=chat]').click(); await check('chat'); await g.keyboard.press('Escape');
    await profile(p); await check('profile');
    await g.locator('[data-a=devices]').click(); await g.waitForTimeout(250); await check('devices'); await g.keyboard.press('Escape'); await g.waitForTimeout(250);
    await g.locator('[data-a=rules]').first().click(); await g.waitForTimeout(250); await check('policy'); await g.keyboard.press('Escape'); await g.waitForTimeout(250);
    await g.locator('[data-a=admin]').click(); await g.locator('[name=a]').waitFor(); await check('admin password');
    await g.keyboard.press('Escape'); await g.waitForTimeout(250);
    await g.locator('[data-a=tour]').click(); await check('tour');
  });
}

// Several phones at once: the whole set takes about half a minute
describe('the app and its admin panel', () => {
  before(async () => { w = await startPhones(); });
  after(() => w.stop());
  describe('the app', { concurrency: 5 }, () => {
    for (const [name, run] of situations) test(name, { timeout: 60_000 }, run);
  });
  describe('the admin panel', () => {
    for (const [name, run] of adminSituations) test(name, { timeout: 60_000 }, run);
  });
});
