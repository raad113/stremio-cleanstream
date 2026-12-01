/**
 * Digital release information from TMDB
 *
 * Tells whether a movie can already be streamed or rented at home ("digital"),
 * and if not, when its digital release is expected. Used for the poster tag
 * and the "New digital releases" catalog.
 *
 * TMDB release types: 1 premiere, 2 limited theatrical, 3 theatrical,
 * 4 digital, 5 physical (DVD/Blu-ray), 6 TV.
 */

// Your own free TMDB key (themoviedb.org > Settings > API). Each developer must use their own key.
const TMDB_API_KEY = process.env.TMDB_API_KEY || '';
const REGION = (process.env.DIGITAL_RELEASE_REGION || 'US').toUpperCase();
const TIMEOUT_MS = 8000;
const CACHE_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Older films rarely have a digital date on TMDB but are available at home.
const ASSUME_DIGITAL_AFTER_DAYS = 180;

const cache = new Map(); // key -> { at, value }

function cached(key, compute) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = compute().catch(() => null);
  cache.set(key, { at: Date.now(), value });
  // A failed or empty lookup is retried after an hour instead of twelve
  value.then(v => { if (v == null) { const e = cache.get(key); if (e && e.value === value) e.at = Date.now() - CACHE_MS + 60 * 60 * 1000; } });
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
  return value;
}

async function tmdb(path, params = {}) {
  if (!TMDB_API_KEY) return null;
  const query = new URLSearchParams({ api_key: TMDB_API_KEY, ...params });
  const res = await fetch(`https://api.themoviedb.org/3${path}?${query}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return null;
  return res.json();
}

/** TMDB movie id for an IMDb id, or null (TV shows return null). */
function tmdbMovieId(imdbId) {
  return cached(`find:${imdbId}`, async () => {
    const data = await tmdb(`/find/${imdbId}`, { external_source: 'imdb_id' });
    const movie = data && data.movie_results && data.movie_results[0];
    return movie ? movie.id : null;
  });
}

/** IMDb id for a TMDB movie id, or null. */
function imdbIdForTmdb(tmdbId) {
  return cached(`imdb:${tmdbId}`, async () => {
    const data = await tmdb(`/movie/${tmdbId}/external_ids`);
    return data && data.imdb_id ? data.imdb_id : null;
  });
}

/** IMDb id of a TV show by its TMDB id. */
function imdbIdForTmdbShow(tmdbId) {
  return cached(`imdbtv:${tmdbId}`, async () => {
    const data = await tmdb(`/tv/${tmdbId}/external_ids`);
    return data && data.imdb_id ? data.imdb_id : null;
  });
}

/**
 * Work out the digital status from TMDB release_dates results.
 * Exported separately so it can be tested without the network.
 * @returns {{status: 'digital'|'upcoming'|'cinema'|'unknown', date: string|null}}
 */
function digitalStatusFromReleases(results, now = new Date(), region = REGION) {
  const all = [];
  for (const country of results || []) {
    for (const r of country.release_dates || []) {
      const date = new Date(r.release_date);
      if (!isNaN(date)) all.push({ region: country.iso_3166_1, type: r.type, date });
    }
  }
  if (all.length === 0) return { status: 'unknown', date: null };
  const day = d => d.toISOString().slice(0, 10);
  // The viewer's region decides when it has dates there; other countries only
  // when it has none (a film can be digital abroad while still in cinemas here)
  const regional = all.filter(r => r.region === region);
  const base = regional.length ? regional : all;
  const digital = base.filter(r => r.type === 4);
  const past = digital.filter(r => r.date <= now).sort((a, b) => a.date - b.date);
  if (past.length) return { status: 'digital', date: day(past[0].date) };
  const future = digital.filter(r => r.date > now).sort((a, b) => a.date - b.date);
  if (future.length) return { status: 'upcoming', date: day(future[0].date) };
  // No digital date: judge by the cinema and physical releases (festival premieres do not count)
  const releases = base.filter(r => r.type !== 1 && r.date <= now).sort((a, b) => a.date - b.date);
  if (releases.length === 0) return { status: 'unknown', date: null };
  if (base.some(r => r.type === 5 && r.date <= now)) return { status: 'digital', date: null };
  if (now - releases[0].date > ASSUME_DIGITAL_AFTER_DAYS * DAY_MS) return { status: 'digital', date: null };
  return { status: 'cinema', date: null };
}

/**
 * Digital release status for a movie by IMDb id.
 * @returns {Promise<{status: string, date: string|null}|null>} null for TV shows or on errors
 */
function getDigitalRelease(imdbId) {
  return cached(`digital:${imdbId}`, async () => {
    const id = await tmdbMovieId(imdbId);
    if (!id) return null;
    const data = await tmdb(`/movie/${id}/release_dates`);
    return data ? digitalStatusFromReleases(data.results) : null;
  });
}

/**
 * Newest digital release first. Films without a known digital date go after
 * the dated ones, in the order given (TMDB popularity). Exported for tests.
 */
function sortByDigitalDate(movies) {
  return movies
    .map((movie, index) => ({ movie, index }))
    .sort((a, b) => {
      const da = a.movie.digitalDate || '';
      const db = b.movie.digitalDate || '';
      if (da !== db) return db.localeCompare(da);
      return a.index - b.index;
    })
    .map(({ movie }) => movie);
}

const DIGITAL_PAGE_SIZE = 20;
const DIGITAL_CANDIDATE_PAGES = 5; // the 100 most watched films out on digital lately

/**
 * The films that came out on digital in the last `days` days, newest first, worked
 * out once a day. TMDB's own list can only be sorted by popularity, so a film out
 * for a month came before one out three days ago: here each film's digital date in
 * the region is looked up and the list is sorted by it.
 */
function digitalReleaseList(days) {
  const today = new Date();
  const from = new Date(today - days * DAY_MS);
  const key = `newlist:${days}:${today.toISOString().slice(0, 10)}`;
  return cached(key, async () => {
    const pages = await Promise.all(Array.from({ length: DIGITAL_CANDIDATE_PAGES }, (_, i) => tmdb('/discover/movie', {
      with_release_type: '4',
      region: REGION,
      'release_date.gte': from.toISOString().slice(0, 10),
      'release_date.lte': today.toISOString().slice(0, 10),
      sort_by: 'popularity.desc',
      include_adult: 'false',
      'vote_count.gte': '20',
      page: String(i + 1),
    })));
    const seen = new Set();
    const candidates = pages.flatMap(data => (data && data.results) || []).filter(m => !seen.has(m.id) && seen.add(m.id));
    const movies = [];
    // A few at a time, to stay well inside TMDB's request limits
    for (let i = 0; i < candidates.length; i += 10) {
      const batch = await Promise.all(candidates.slice(i, i + 10).map(async m => {
        const imdbId = await imdbIdForTmdb(m.id);
        if (!imdbId) return null;
        const info = await getDigitalRelease(imdbId);
        return {
          imdbId,
          title: m.title,
          year: m.release_date ? Number(m.release_date.slice(0, 4)) : undefined,
          overview: m.overview,
          digitalDate: info && info.status === 'digital' ? info.date : null,
        };
      }));
      movies.push(...batch.filter(Boolean));
    }
    return sortByDigitalDate(movies);
  }).then(list => list || []);
}

/**
 * One page (20 films) of the films that came out on digital in the last `days`
 * days, newest digital release first.
 * @returns {Promise<Array<{imdbId, title, year, overview, digitalDate}>>}
 */
async function newDigitalReleases({ page = 1, days = 60 } = {}) {
  const list = await digitalReleaseList(days);
  return list.slice((page - 1) * DIGITAL_PAGE_SIZE, page * DIGITAL_PAGE_SIZE);
}

/**
 * What a movie is still waiting for, from TMDB release_dates results:
 *   { kind: 'release', date }  not out anywhere yet (first release date)
 *   { kind: 'digital', date }  in cinemas, digital release date known
 *   { kind: 'cinema', date: null }  in cinemas, no digital date yet
 * or null when it can already be watched at home (or nothing is known).
 * Exported separately so it can be tested without the network.
 */
function movieUpcomingFromReleases(results, now = new Date(), region = REGION) {
  const all = [];
  for (const country of results || []) {
    for (const r of country.release_dates || []) {
      const date = new Date(r.release_date);
      if (!isNaN(date)) all.push({ region: country.iso_3166_1, type: r.type, date });
    }
  }
  if (all.length === 0) return null;
  const day = d => d.toISOString().slice(0, 10);
  // Out means a public release in the viewer's region (cinema, digital, physical or TV);
  // festival premieres and releases abroad do not count when the region has its own dates
  const publicReleases = list => list.filter(r => r.type !== 1);
  const regional = publicReleases(all.filter(r => r.region === region));
  const base = regional.length ? regional : (publicReleases(all).length ? publicReleases(all) : all);
  if (!base.some(r => r.date <= now)) {
    const next = base.filter(r => r.date > now).sort((a, b) => a.date - b.date)[0];
    return next ? { kind: 'release', date: day(next.date) } : null;
  }
  const status = digitalStatusFromReleases(results, now, region);
  if (status.status === 'upcoming' && status.date) return { kind: 'digital', date: status.date };
  if (status.status === 'cinema') return { kind: 'cinema', date: null };
  return null;
}

/** What a movie is still waiting for (see movieUpcomingFromReleases), by IMDb id. */
function getMovieUpcoming(imdbId) {
  return cached(`upmovie:${imdbId}`, async () => {
    const id = await tmdbMovieId(imdbId);
    if (!id) return null;
    const data = await tmdb(`/movie/${id}/release_dates`);
    return data ? movieUpcomingFromReleases(data.results) : null;
  });
}

/**
 * What a show is still waiting for:
 *   { kind: 'premiere', date }  first episode not aired yet
 *   { kind: 'episode', date, label: 'S2E5' }  next episode, when TMDB knows it
 * or null. Pass the TMDB id when known, otherwise the IMDb id.
 */
function getShowUpcoming({ imdbId, tmdbId }) {
  return cached(`upshow:${tmdbId || imdbId}`, async () => {
    let id = tmdbId;
    if (!id && imdbId) {
      const found = await tmdb(`/find/${imdbId}`, { external_source: 'imdb_id' });
      id = found && found.tv_results && found.tv_results[0] && found.tv_results[0].id;
    }
    if (!id) return null;
    const show = await tmdb(`/tv/${id}`);
    if (!show) return null;
    const today = new Date().toISOString().slice(0, 10);
    if (show.first_air_date && show.first_air_date > today) {
      return { kind: 'premiere', date: show.first_air_date };
    }
    const next = show.next_episode_to_air;
    if (next && next.air_date && next.air_date >= today) {
      return { kind: 'episode', date: next.air_date, label: `S${next.season_number}E${next.episode_number}` };
    }
    return null;
  });
}

/**
 * Short text for the poster tag, e.g. "DIGITAL", "DIGITAL 12 DEC", "IN CINEMAS".
 */
function digitalTagText(info, now = new Date()) {
  if (!info) return null;
  if (info.status === 'digital') return 'DIGITAL';
  if (info.status === 'cinema') return 'IN CINEMAS';
  if (info.status === 'upcoming' && info.date) {
    const d = new Date(info.date + 'T00:00:00Z');
    const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
    const sameYear = d.getUTCFullYear() === now.getUTCFullYear();
    return `DIGITAL ${d.getUTCDate()} ${months[d.getUTCMonth()]}${sameYear ? '' : ' ' + d.getUTCFullYear()}`;
  }
  return null;
}

module.exports = { sortByDigitalDate, imdbIdForTmdbShow, getMovieUpcoming, getShowUpcoming, movieUpcomingFromReleases, getDigitalRelease, newDigitalReleases, digitalStatusFromReleases, digitalTagText, tmdb, cached, imdbIdForTmdb };
