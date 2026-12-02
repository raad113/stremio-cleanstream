/**
 * Not for children
 *
 * Children's profiles leave some films out of the Nuvio Clean rows: skipping scenes
 * doesn't make an erotic film like 365 Days suitable for children. The skip data
 * alone can't tell such a film from Titanic (Titanic has more minutes of flagged
 * scenes), so the owner chose (December 2026):
 *  - films with strong sexual content or nudity in the skip data are checked once on
 *    TMDB, and hidden only when TMDB tags them as erotic (keywords such as
 *    "erotic movie", "softcore", "bdsm");
 *  - an editor can decide for any film: "hide" (not for children) or "show" (fine
 *    for children), which always wins.
 * A film not checked yet counts as hidden, so nothing slips through while TMDB is
 * asked. Without a TMDB key every strong film stays hidden, as before.
 */

const { tmdb } = require('../utils/digitalRelease');

const CHECKED_KEY = 'childrenCheck.v1';     // { tt123: true (erotic) | false }
const OVERRIDES_KEY = 'childrenOverrides';   // { tt123: { choice: 'hide'|'show', by, at } }
const EROTIC = /erotic|erotica|softcore|soft-core|sexploitation|bdsm|sadomasochism/i;
const CHECKS_PER_RUN = 60;

/** True when TMDB's keywords for a film or show say it is erotic; null when unknown. */
async function isEroticOnTmdb(imdbId) {
  const found = await tmdb(`/find/${imdbId}`, { external_source: 'imdb_id' });
  if (!found) return null;
  const movie = found.movie_results && found.movie_results[0];
  const show = found.tv_results && found.tv_results[0];
  if (!movie && !show) return false;
  const data = await tmdb(movie ? `/movie/${movie.id}/keywords` : `/tv/${show.id}/keywords`);
  if (!data) return null;
  const words = (data.keywords || data.results || []).map(k => k && k.name).filter(Boolean);
  return words.some(w => EROTIC.test(w));
}

/** The final list from the strong films, the TMDB checks and the editors' choices. */
function decide(strongIds, checked, overrides) {
  const ids = new Set();
  for (const id of strongIds) {
    if (checked[id] !== false) ids.add(id); // erotic, or not checked yet
  }
  for (const [id, o] of Object.entries(overrides || {})) {
    if (o && o.choice === 'hide') ids.add(id);
    if (o && o.choice === 'show') ids.delete(id);
  }
  return [...ids];
}

/** IMDb ids children's profiles leave out (GET /api/not-for-children). */
async function notForChildren(db) {
  const strong = await db.listSensitiveArtworkIds();
  const checked = (await db.getImportState(CHECKED_KEY)) || {};
  const overrides = (await db.getImportState(OVERRIDES_KEY)) || {};
  return decide(strong, checked, overrides);
}

let running = false;

/** Check strong films not yet looked up on TMDB (a few at a time). */
async function checkNewTitles(db) {
  if (running || !process.env.TMDB_API_KEY) return 0;
  running = true;
  try {
    const strong = await db.listSensitiveArtworkIds();
    const checked = (await db.getImportState(CHECKED_KEY)) || {};
    const todo = strong.filter(id => !(id in checked)).slice(0, CHECKS_PER_RUN);
    let done = 0;
    for (const id of todo) {
      const erotic = await isEroticOnTmdb(id).catch(() => null);
      if (erotic === null) continue; // try again next time
      checked[id] = erotic;
      done++;
    }
    if (done) await db.setImportState(CHECKED_KEY, checked);
    return done;
  } finally {
    running = false;
  }
}

/** An editor's choice for a film: 'hide', 'show' or null (back to automatic). */
async function setChoice(db, imdbId, choice, by) {
  const overrides = (await db.getImportState(OVERRIDES_KEY)) || {};
  if (choice === 'hide' || choice === 'show') overrides[imdbId] = { choice, by, at: new Date().toISOString() };
  else delete overrides[imdbId];
  await db.setImportState(OVERRIDES_KEY, overrides);
  return overrides[imdbId] || null;
}

module.exports = { decide, notForChildren, checkNewTitles, setChoice, isEroticOnTmdb, EROTIC };
