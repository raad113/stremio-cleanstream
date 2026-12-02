const test = require('node:test');
const assert = require('node:assert');
const { decide, EROTIC } = require('../src/community/childrenFilter');

test('only erotic or unchecked strong films are hidden', () => {
  const strong = ['tt365', 'tt_titanic', 'tt_new'];
  const checked = { tt365: true, tt_titanic: false };
  assert.deepStrictEqual(decide(strong, checked, {}).sort(), ['tt365', 'tt_new']);
});

test("editors' choices win", () => {
  const strong = ['tt365', 'tt_titanic'];
  const checked = { tt365: true, tt_titanic: false };
  const overrides = { tt365: { choice: 'show' }, tt_other: { choice: 'hide' } };
  assert.deepStrictEqual(decide(strong, checked, overrides).sort(), ['tt_other']);
});

test('erotic keywords', () => {
  for (const w of ['erotic movie', 'Erotica', 'softcore', 'bdsm']) assert.ok(EROTIC.test(w), w);
  for (const w of ['romance', 'sinking ship', 'cyborg', 'racism']) assert.ok(!EROTIC.test(w), w);
});
