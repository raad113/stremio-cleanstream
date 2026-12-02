/**
 * Title names for films and episodes the server has never seen
 *
 * The app sends only the IMDb id with a viewer's mark, so a title first
 * created by a mark has no name or year. Without them it would show up in the
 * rows as "tt1234567". This looks them up: on TMDB when TMDB_API_KEY is set
 * (the same key the posters and release tags use), otherwise on Cinemeta,
 * Stremio's free public catalogue. Only missing fields are filled in; a name
 * the admin or an import gave is never replaced.
 */

const db = require('../database');
const { tmdb } = require('./digitalRelease');

const TIMEOUT_MS = 8000;
const CINEMETA = 'https://v3-cinemeta.strem.io/meta';

/** A clean name, or null. */
function cleanName(value) {
  const name = typeof value === 'string' ? value.trim().slice(0, 200) : '';
  return name || null;
}

/** The year from "2019", "2019-05-24" or "2019–2023", or null when it isn't plausible. */
function yearOf(value) {
  const match = String(value || '').match(/^(\d{4})/);
  const year = match ? Number(match[1]) : NaN;
  return year >= 1880 && year <= 2100 ? year : null;
}

/** "Show - S1E2", the episode title format the rows already read. */
function episodeName(showName, season, episode) {
  return `${showName} - S${season}E${episode}`;
}

/**
 * Name, year and type from a TMDB /find answer. For an episode id
 * ("tt123:1:2") the show's name is used. Null when nothing was found.
 * Exported separately so it can be tested without the network.
 */
function infoFromTmdbFind(data, contentId) {
  const [, season, episode] = String(contentId).split(':');
  if (season && episode) {
    const show = data && data.tv_results && data.tv_results[0];
    const name = show && cleanName(show.name);
    return name ? { title: episodeName(name, season, episode), year: yearOf(show.first_air_date), type: 'episode' } : null;
  }
  const movie = data && data.movie_results && data.movie_results[0];
  if (movie) {
    const name = cleanName(movie.title);
    return name ? { title: name, year: yearOf(movie.release_date), type: 'movie' } : null;
  }
  return null;
}

/** Name, year and type from a Cinemeta /meta answer, or null. */
function infoFromCinemeta(data, contentId) {
  const meta = data && data.meta;
  const name = meta && cleanName(meta.name);
  if (!name) return null;
  const [, season, episode] = String(contentId).split(':');
  const year = yearOf(meta.year || meta.releaseInfo || meta.released);
  return season && episode
    ? { title: episodeName(name, season, episode), year, type: 'episode' }
    : { title: name, year, type: 'movie' };
}

async function fromCinemeta(contentId) {
  const [imdbId, season] = String(contentId).split(':');
  const type = season ? 'series' : 'movie';
  try {
    const res = await fetch(`${CINEMETA}/${type}/${imdbId}.json`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return null;
    return infoFromCinemeta(await res.json(), contentId);
  } catch (err) {
    return null;
  }
}

/** Look up a title's name, year and type. Null when no source knows it. */
async function lookupTitleInfo(contentId) {
  const imdbId = String(contentId).split(':')[0];
  if (!/^tt\d+$/.test(imdbId)) return null;
  if (process.env.TMDB_API_KEY) {
    try {
      const found = infoFromTmdbFind(await tmdb(`/find/${imdbId}`, { external_source: 'imdb_id' }), contentId);
      if (found) return found;
    } catch (err) {
      // fall back to Cinemeta
    }
  }
  return fromCinemeta(contentId);
}

/**
 * Give a title its name and year when it has none. Safe to call often:
 * titles that already have a name are left alone. Returns true when filled.
 */
async function fillTitleInfo(contentId) {
  try {
    const current = await db.getFilters(contentId);
    if (current && current.title) return false;
    const info = await lookupTitleInfo(contentId);
    if (!info) return false;
    await db.updateTitleMetadata(contentId, {
      title: info.title,
      ...(current && current.year ? {} : info.year ? { year: info.year } : {}),
      ...(current && current.type ? {} : { type: info.type }),
    });
    return true;
  } catch (err) {
    console.warn(`[Titles] Could not look up ${contentId}:`, err.message);
    return false;
  }
}

/**
 * Fill in the names of titles that have none, a few at a time (run at
 * start-up for titles viewers created before this existed). Returns how many.
 */
async function fillMissingTitleInfo({ max = 300, pauseMs = 300 } = {}) {
  const ids = await db.listUnnamedTitles({ limit: max });
  let filled = 0;
  for (const id of ids) {
    if (await fillTitleInfo(id)) filled += 1;
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
  return filled;
}

/**
 * A title as people read it: "Titanic (1997)", or for an episode
 * "The Night Of (2016) · S1E2". Names stored for episodes look like "Show - S1E2".
 */
function displayName(imdbId, title, year) {
  const ep = String(imdbId || '').match(/^tt\d+:(\d+):(\d+)$/);
  const name = title ? String(title).trim() : '';
  const withYear = (n) => (year && !/\(\d{4}\)\s*$/.test(n) ? `${n} (${year})` : n);
  if (ep) {
    const show = name.replace(/\s+[-–|·]\s+S\d+E\d+.*$/i, '').trim();
    return `${show ? withYear(show) : 'Unknown show'} · S${ep[1]}E${ep[2]}`;
  }
  return name ? withYear(name) : 'Unknown title';
}

module.exports = { displayName, lookupTitleInfo, fillTitleInfo, fillMissingTitleInfo, infoFromTmdbFind, infoFromCinemeta, yearOf };
