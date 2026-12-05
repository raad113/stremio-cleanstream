const test = require('node:test');
const assert = require('node:assert');
const copies = require('../src/community/copies');

function fakeDb() {
  const store = {};
  return { getImportState: async k => store[k], setImportState: async (k, v) => { store[k] = v; } };
}

test('a copy keeps only a plain file name and its size', () => {
  const c = copies.cleanCopy({ name: 'https://debrid.example/abc/TOKEN123/Film.2021.1080p.mkv?token=x', size: 6_200_000_000 });
  assert.strictEqual(c.name, '');
  assert.strictEqual(c.size, 6_200_000_000);
  assert.deepStrictEqual(copies.cleanCopy({ name: 'Film.2021.1080p.BluRay.x264-SPARKS.mkv\nmore' }),
    { name: 'Film.2021.1080p.BluRay.x264-SPARKS.mkv', size: null });
  assert.strictEqual(copies.cleanCopy({ name: 'ab' }), null);
  assert.strictEqual(copies.cleanCopy(null), null);
});

test('marks on the same copy are counted together, editors first', async () => {
  const db = fakeDb();
  await copies.noteCopy(db, 'tt1', { name: 'Film.WEB.mkv', size: 5_000_000_000 }, false);
  await copies.noteCopy(db, 'tt1', { name: 'Film.WEB.mkv', size: 5_001_000_000 }, false);
  await copies.noteCopy(db, 'tt1', { name: 'Film.BluRay.mkv', size: 9_000_000_000 }, true);
  const list = await copies.listCopies(db, 'tt1');
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].name, 'Film.BluRay.mkv');
  assert.strictEqual(list[0].editor, true);
  assert.strictEqual(list[1].marks, 2);
  assert.deepStrictEqual(await copies.listCopies(db, 'tt2'), []);
});
