const test = require('node:test');
const assert = require('node:assert');
const { mergeHintEntries, takeHint } = require('../src/community/hints');

test('AI hints are kept beside subtitle hints of the same copy', () => {
  const merged = mergeHintEntries([{ refId: 'r1', source: 'subtitle', hints: [{ startMs: 1 }] }], { refId: 'r1', source: 'ai', hints: [{ startMs: 2 }] }, 6);
  assert.deepStrictEqual(merged.map(e => e.source), ['ai', 'subtitle']);
});

test('a newer list from the same copy and source replaces the older one', () => {
  const merged = mergeHintEntries([{ refId: 'r1', source: 'ai', hints: [{ startMs: 1 }] }], { refId: 'r1', source: 'ai', hints: [{ startMs: 2 }] }, 6);
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].hints[0].startMs, 2);
});

test('older entries without a source count as subtitle hints', () => {
  const merged = mergeHintEntries([{ refId: 'r1', hints: [{ startMs: 1 }] }], { refId: 'r1', source: 'subtitle', hints: [{ startMs: 2 }] }, 6);
  assert.strictEqual(merged.length, 1);
});

test('a hint is found in whichever list of the copy holds it', () => {
  const stored = [{ refId: 'r1', source: 'ai', hints: [{ startMs: 5 }] }, { refId: 'r1', source: 'subtitle', hints: [{ startMs: 9 }] }];
  const hint = takeHint(stored, 'r1', 9);
  assert.strictEqual(hint.startMs, 9);
  assert.strictEqual(stored[1].hints.length, 0);
  assert.strictEqual(stored[0].hints.length, 1);
});
