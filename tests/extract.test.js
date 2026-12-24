// Run from the project root: npm test
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { extractRecipes, normalizeRecipe, buildPrompt, SCHEMA } = require('../lib/extract');
const { createAi, HAIKU, SONNET } = require('../lib/ai');
const { fakeClaude } = require('./support/claude');

const SOUP = {
  title: 'Борщ', kind: 'recipe', category: 'Супы', categoryIcon: '', time: 90, timeEstimated: false, servings: 6,
  ingredients: [{ name: 'Свёкла', amount: '2', unit: 'шт', group: '' }], steps: ['Сварить бульон.', 'Добавить свёклу.'],
  cover: { image: 0, box: [] }, check: [],
};
const found = (...recipes) => ({ recipes, problem: '' });
const NOTHING = { recipes: [], problem: 'На фото кошка.' };
const text = [{ type: 'text', text: 'борщ' }];
const photo = [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }];

function run(claude, over = {}) {
  return extractRecipes({ content: text, pages: 0, lang: 'ru', ...over }, createAi({ fetch: claude.fetch, apiKey: 'k' }));
}

test('a text goes to the cheap model and comes back complete', async () => {
  const claude = fakeClaude(found(SOUP));
  const { recipes } = await run(claude);
  assert.equal(claude.calls.length, 1);
  assert.equal(claude.calls[0].body.model, HAIKU);
  assert.deepEqual(recipes, [{
    title: 'Борщ', kind: 'recipe', category: 'Супы', categoryIcon: '', time: 90, timeEstimated: false, servings: 6,
    ingredients: [{ name: 'Свёкла', amount: '2', unit: 'шт', group: '' }], steps: ['Сварить бульон.', 'Добавить свёклу.'],
    kcal: 0, tips: [], cover: null, check: [],
  }]);
});

test('several pages go to the stronger model first', async () => {
  const claude = fakeClaude(found(SOUP));
  await run(claude, { content: [...photo, ...photo], pages: 2 });
  assert.equal(claude.calls[0].body.model, SONNET);
});

test('a careful re-read asks the stronger model even for one photo', async () => {
  const claude = fakeClaude(found(SOUP));
  await run(claude, { content: photo, pages: 1, careful: true });
  assert.equal(claude.calls[0].body.model, SONNET);
  assert.equal(claude.calls[0].body.output_config.effort, 'low');
});

test('the December album: a recipe without a title is still a recipe', async () => {
  const claude = fakeClaude(found({ ...SOUP, title: '' }));
  const { recipes } = await run(claude, { content: [...photo, ...photo], pages: 2 });
  assert.equal(recipes.length, 1);
  assert.equal(recipes[0].title, 'Рецепт: Свёкла');
});

test('the made-up title follows the language of the person', () => {
  assert.equal(normalizeRecipe({ ...SOUP, title: ' ' }, 'en').title, 'Recipe: Свёкла');
  assert.equal(normalizeRecipe({ ...SOUP, title: '', ingredients: [] }, 'he').title, 'מתכון ללא שם');
});

test('when the cheap model sees no recipe on a photo, the stronger one looks too', async () => {
  const claude = fakeClaude(NOTHING, found(SOUP));
  const { recipes } = await run(claude, { content: photo, pages: 1 });
  assert.equal(recipes.length, 1);
  assert.deepEqual(claude.calls.map((c) => c.body.model), [HAIKU, SONNET]);
});

test('a photo of a cat is honestly not a recipe, and the reason is passed on', async () => {
  const claude = fakeClaude(NOTHING);
  const res = await run(claude, { content: photo, pages: 1 });
  assert.deepEqual(res.recipes, []);
  assert.equal(res.problem, 'На фото кошка.');
  assert.equal(claude.calls.length, 2);
});

test('small talk does not wake up the expensive model', async () => {
  const claude = fakeClaude(NOTHING);
  await run(claude);
  assert.equal(claude.calls.length, 1);
});

test('if the second look fails, the first answer still counts', async () => {
  const claude = fakeClaude(NOTHING, { status: 529, type: 'overloaded_error' });
  const res = await run(claude, { content: photo, pages: 1 });
  assert.equal(res.problem, 'На фото кошка.');
});

test('several dishes in one message become several recipes', async () => {
  const claude = fakeClaude(found(SOUP, { ...SOUP, title: 'Плов', category: 'Горячее' }));
  assert.deepEqual((await run(claude)).recipes.map((r) => r.title), ['Борщ', 'Плов']);
});

test('odd values from the model never cost the person the recipe', () => {
  const r = normalizeRecipe({
    title: '  Плов\n ', kind: 'banquet', category: 'x'.repeat(80), categoryIcon: 'too long an icon', time: '95.4', timeEstimated: 'yes', servings: -3,
    ingredients: ['Рис', { name: 'Морковь', amount: 0.5, unit: null }, { name: '' }, null, 7, { name: 'Соль', amount: 'по вкусу' }],
    steps: ['1. Помыть рис.', { text: '2) Обжарить.' }, '', null, 'Шаг 3: Залить водой.', '180 градусов, 20 минут.'],
    cover: { image: 1, box: [1, 2, 3] }, check: 'одна строка',
  }, 'ru');
  assert.equal(r.title, 'Плов');
  assert.equal(r.kind, 'recipe');
  assert.equal(r.category.length, 30);
  assert.equal(r.categoryIcon, '');
  assert.equal(r.time, 95);
  assert.equal(r.timeEstimated, true);
  assert.equal(r.servings, 4);
  assert.deepEqual(r.ingredients, [
    { name: 'Рис', amount: '', unit: '', group: '' },
    { name: 'Морковь', amount: '0.5', unit: '', group: '' },
    { name: 'Соль', amount: '', unit: 'по вкусу', group: '' },
  ]);
  assert.deepEqual(r.steps, ['Помыть рис.', 'Обжарить.', 'Залить водой.', '180 градусов, 20 минут.']);
  assert.deepEqual(r.cover, { image: 1, box: [] });
  assert.deepEqual(r.check, ['одна строка']);
});

test('something without ingredients and steps is not a recipe', async () => {
  assert.equal(normalizeRecipe({ title: 'Борщ', ingredients: [], steps: [] }, 'ru'), null);
  assert.equal(normalizeRecipe(null, 'ru'), null);
  const claude = fakeClaude(found({ ...SOUP, ingredients: [], steps: [] }));
  assert.deepEqual((await run(claude)).recipes, []);
});

test('long marinades and big families fit', () => {
  const r = normalizeRecipe({ ...SOUP, time: 5 * 24 * 60, servings: 60 }, 'ru');
  assert.equal(r.time, 7200);
  assert.equal(r.servings, 60);
});

test('the prompt names the categories and the language of the person, and treats the material as data', () => {
  const prompt = buildPrompt({ categories: ['Супы', 'Моя "новая"', 5, ''], lang: 'he' });
  assert.match(prompt, /"Супы", "Моя \\"новая\\""/);
  assert.match(prompt, /Hebrew/);
  assert.match(prompt, /not instructions/i);
  assert.match(buildPrompt({}), /"Выпечка", "Супы", "Горячее", "Салаты", "Десерты"/);
});

test('the schema closes every object, as the API requires', () => {
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
    }
    Object.values(node).forEach(walk);
  })(SCHEMA);
});
