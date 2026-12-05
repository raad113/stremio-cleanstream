/**
 * Copies the scenes were marked on
 *
 * The app's "Best for this TV" tag (December 2026, the owner's request) puts first the
 * stream that is the same copy (file) the scenes were marked or confirmed on, because
 * the skips land exactly right on it. With each mark and each confirmation the app
 * sends that copy's file name and size; they are kept here per film or episode.
 *
 * Only a plain file name is kept: web addresses, anything after "?" and other
 * characters are removed, so no link or personal token is ever stored.
 */

const KEY = id => `copies:${id}`;
const MAX_COPIES = 10;
const MAX_NAME = 200;

/** A copy as sent by the app, cleaned; null when there is nothing usable. */
function cleanCopy(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let name = typeof raw.name === 'string' ? raw.name : '';
  name = name
    .replace(/https?:\/\/\S+/gi, ' ')
    .split(/[?\r\n]/)[0]
    .replace(/[^\p{L}\p{N} ._\-()[\]+&',]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME);
  const size = Number(raw.size);
  const sizeBytes = Number.isFinite(size) && size > 1_000_000 && size < 1e12 ? Math.round(size) : null;
  if (name.length < 4 && !sizeBytes) return null;
  return { name, size: sizeBytes };
}

const sameCopy = (a, b) =>
  (a.size && b.size && Math.abs(a.size - b.size) <= a.size / 500) ||
  (a.name && b.name && a.name.toLowerCase() === b.name.toLowerCase());

/** A mark or confirmation was made on [raw] (by an editor when [byEditor]). */
async function noteCopy(db, contentId, raw, byEditor) {
  const copy = cleanCopy(raw);
  if (!copy) return null;
  const list = (await db.getImportState(KEY(contentId))) || [];
  let entry = list.find(c => sameCopy(c, copy));
  if (!entry) {
    entry = { name: copy.name, size: copy.size, marks: 0, editorMarks: 0 };
    list.push(entry);
  }
  if (!entry.name && copy.name) entry.name = copy.name;
  if (!entry.size && copy.size) entry.size = copy.size;
  entry.marks += 1;
  if (byEditor) entry.editorMarks += 1;
  entry.lastAt = new Date().toISOString();
  list.sort((a, b) => (b.editorMarks - a.editorMarks) || (b.marks - a.marks));
  await db.setImportState(KEY(contentId), list.slice(0, MAX_COPIES));
  return entry;
}

/** The copies for the app, the most used first. */
async function listCopies(db, contentId) {
  const list = (await db.getImportState(KEY(contentId))) || [];
  return list.map(c => ({ name: c.name, size: c.size || null, marks: c.marks, editor: c.editorMarks > 0 }));
}

module.exports = { cleanCopy, noteCopy, listCopies };
