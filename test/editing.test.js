const test = require('node:test');
const assert = require('node:assert');
const editing = require('../src/community/editing');

function fakeDb() {
  const store = {};
  return { getImportState: async k => store[k], setImportState: async (k, v) => { store[k] = v; } };
}

test("an editor's first mark keeps the film out of the rows until finished", async () => {
  const db = fakeDb();
  await editing.noteEditorMark(db, 'tt1', 'Raad');
  let ids = await editing.editingIds(db);
  assert.deepStrictEqual(editing.withoutEditing([{ imdbId: 'tt1' }, { imdbId: 'tt2' }], ids), [{ imdbId: 'tt2' }]);
  await editing.setEditing(db, 'tt1', false, 'Raad');
  ids = await editing.editingIds(db);
  assert.strictEqual(editing.withoutEditing([{ imdbId: 'tt1' }], ids).length, 1);
  // A missed scene added later doesn't hide a finished film again
  await editing.noteEditorMark(db, 'tt1', 'Raad');
  assert.strictEqual((await editing.editingIds(db)).size, 0);
});

test('episodes count for their show', async () => {
  const db = fakeDb();
  await editing.noteEditorMark(db, 'tt9:1:2', 'Raad');
  const ids = await editing.editingIds(db);
  assert.deepStrictEqual(editing.withoutEditing([{ imdbId: 'tt9' }, { imdbId: 'tt8' }], ids), [{ imdbId: 'tt8' }]);
});

test('a blocked film is out of the rows even when finished', async () => {
  const db = fakeDb();
  await editing.setBlocked(db, 'tt5', true, 'Raad');
  assert.ok((await editing.hiddenFromRows(db)).has('tt5'));
  assert.ok((await editing.blockedIds(db)).has('tt5'));
  await editing.setBlocked(db, 'tt5', false, 'Raad');
  assert.ok(!(await editing.hiddenFromRows(db)).has('tt5'));
});

test('rows leave out both still-marking and blocked films', async () => {
  const db = fakeDb();
  await editing.noteEditorMark(db, 'tt1', 'Raad');
  await editing.setBlocked(db, 'tt2', true, 'Raad');
  const hidden = await editing.hiddenFromRows(db);
  assert.deepStrictEqual(editing.withoutEditing([{ imdbId: 'tt1' }, { imdbId: 'tt2' }, { imdbId: 'tt3' }], hidden), [{ imdbId: 'tt3' }]);
});
