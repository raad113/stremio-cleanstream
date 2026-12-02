/**
 * Films an editor is still marking
 *
 * An editor's marks count straight away (they are skipped for everyone who plays the
 * film), but a film whose marking isn't finished yet must not be offered in the
 * Nuvio Clean rows as ready (the owner's request, December 2026). So:
 *  - an editor's first mark on a film puts it on the "still marking" list, unless the
 *    film was already finished before (adding a missed scene later keeps it listed);
 *  - the rows leave out films on that list;
 *  - the editor ends it from the poster menu ("finished marking"), or puts a film
 *    back on the list ("still marking").
 * Shows are kept by their show id, so a show appears once all its episodes are done.
 */

const EDITING_KEY = 'editingTitles';   // { tt123: { by, since } }
const FINISHED_KEY = 'finishedTitles'; // { tt123: { by, at } }
const BLOCKED_KEY = 'blockedTitles';   // { tt123: { by, at } }: never in the rows (editors' choice)

const baseId = id => String(id).split(':')[0];

async function editingIds(db) {
  return new Set(Object.keys((await db.getImportState(EDITING_KEY)) || {}));
}

/** After an editor's mark: list the film unless it was finished before. */
async function noteEditorMark(db, contentId, by) {
  const id = baseId(contentId);
  const finished = (await db.getImportState(FINISHED_KEY)) || {};
  if (finished[id]) return false;
  const editing = (await db.getImportState(EDITING_KEY)) || {};
  if (editing[id]) return false;
  editing[id] = { by, since: new Date().toISOString() };
  await db.setImportState(EDITING_KEY, editing);
  return true;
}

/** An editor says the film is finished (true) or still being marked (false). */
async function setEditing(db, contentId, stillMarking, by) {
  const id = baseId(contentId);
  const editing = (await db.getImportState(EDITING_KEY)) || {};
  const finished = (await db.getImportState(FINISHED_KEY)) || {};
  if (stillMarking) {
    editing[id] = { by, since: new Date().toISOString() };
    delete finished[id];
  } else {
    delete editing[id];
    finished[id] = { by, at: new Date().toISOString() };
  }
  await db.setImportState(EDITING_KEY, editing);
  await db.setImportState(FINISHED_KEY, finished);
}

async function blockedIds(db) {
  return new Set(Object.keys((await db.getImportState(BLOCKED_KEY)) || {}));
}

/** An editor keeps a film or show out of every CleanStream row (true), or lets it back (false). */
async function setBlocked(db, contentId, blocked, by) {
  const id = baseId(contentId);
  const map = (await db.getImportState(BLOCKED_KEY)) || {};
  if (blocked) map[id] = { by, at: new Date().toISOString() };
  else delete map[id];
  await db.setImportState(BLOCKED_KEY, map);
}

/** Films the rows leave out: still being marked, or blocked by an editor. */
async function hiddenFromRows(db) {
  const [a, b] = await Promise.all([editingIds(db), blockedIds(db)]);
  return new Set([...a, ...b]);
}

/** [items] without the films still being marked ([idOf] gives an item's id). */
function withoutEditing(items, editing, idOf = item => item.imdbId) {
  if (!editing || editing.size === 0) return items;
  return items.filter(item => !editing.has(baseId(idOf(item))));
}

module.exports = { editingIds, noteEditorMark, setEditing, withoutEditing, baseId, blockedIds, setBlocked, hiddenFromRows };
