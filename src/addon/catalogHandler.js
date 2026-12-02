/**
 * Stremio Catalog Handler
 * "CleanStream" rows for movies and TV shows that have skip data.
 * Every poster carries a CleanStream badge (see src/utils/posterBadge.js).
 */

const db = require('../database');
const editing = require('../community/editing');

// The CleanStream rows change when an editor confirms, finishes or hides a film: TVs
// must not keep an old copy (the owner saw a film stay after "still marking")
const ROWS_CACHE_SECONDS = 0;
const { newDigitalReleases } = require('../utils/digitalRelease');
const { discover } = require('../utils/tmdbDiscover');

const BASE_URL = () => process.env.CLEANSTREAM_BASE_URL || `http://localhost:${process.env.PORT || 7000}`;
const PAGE_SIZE = 100;

/**
 * The poster address the rows give. The app draws the Nuvio Clean shield and tags
 * on posters itself, so the rows give the plain poster from metahub (a fast public
 * image service), which the TV loads directly. Drawing a badged poster on this
 * server for every card was slow: a home screen asks for hundreds at once and many
 * cards stayed blank. The badged version is still served at /poster/ for other
 * clients (set BADGED_POSTERS=1 to give it in the rows again).
 */
function posterUrl(imdbId, detail, title, { band = true } = {}) {
  if (process.env.BADGED_POSTERS === '1') {
    const params = new URLSearchParams({ d: detail });
    if (title) params.set('t', title);
    if (!band) params.set('band', '0');
    return `${BASE_URL()}/poster/${imdbId}.jpg?${params}`;
  }
  return `https://images.metahub.space/poster/medium/${imdbId}/img`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function movieMeta(title) {
  const count = title.segmentCount || 0;
  return {
    id: title.imdbId,
    type: 'movie',
    name: title.title || title.imdbId,
    poster: posterUrl(title.imdbId, plural(count, 'skip'), title.title),
    posterShape: 'poster',
    description: `CleanStream: ${plural(count, 'skip segment')} available`,
    year: title.year,
    releaseInfo: title.year ? String(title.year) : undefined,
  };
}

/**
 * Group episode entries (tt123:1:2) into one entry per show.
 */
async function listShows() {
  const episodes = await db.listTitles({ limit: 5000, type: 'episode', sortBy: 'recent' });
  const shows = new Map();
  for (const ep of episodes) {
    const showId = ep.imdbId.split(':')[0];
    const show = shows.get(showId) || { imdbId: showId, title: null, episodes: 0, skips: 0 };
    show.episodes += 1;
    show.skips += ep.segmentCount || 0;
    // Episode titles are often "Show - S1E2"; keep the part before the dash
    if (!show.title && ep.title) show.title = ep.title.split(/\s+[-–|]\s+/)[0];
    shows.set(showId, show);
  }
  return [...shows.values()];
}

function showMeta(show) {
  return {
    id: show.imdbId,
    type: 'series',
    name: show.title || show.imdbId,
    poster: posterUrl(show.imdbId, `${plural(show.episodes, 'episode')} ready`, show.title),
    posterShape: 'poster',
    description: `CleanStream: skips for ${plural(show.episodes, 'episode')} (${plural(show.skips, 'skip')})`,
  };
}

/**
 * "New digital releases": films that came out to stream or rent in the last
 * two months. Titles with CleanStream skips also get the CleanStream band.
 */
async function digitalReleaseMetas(skip) {
  const page = Math.floor(skip / 20) + 1; // TMDB pages hold 20 results
  const movies = await newDigitalReleases({ page });
  return Promise.all(movies.map(async movie => {
    const filters = await db.getFilters(movie.imdbId);
    const count = filters ? filters.segments.length : 0;
    return {
      id: movie.imdbId,
      type: 'movie',
      name: movie.title,
      poster: count
        ? posterUrl(movie.imdbId, plural(count, 'skip'), movie.title)
        : posterUrl(movie.imdbId, '', movie.title, { band: false }),
      posterShape: 'poster',
      description: count
        ? `New on digital. CleanStream: ${plural(count, 'skip segment')} available. ${movie.overview || ''}`
        : `New on digital. No CleanStream skips yet: add some with the ♥ button. ${movie.overview || ''}`,
      releaseInfo: movie.year ? String(movie.year) : undefined,
    };
  }));
}

/**
 * "CleanStream Discover" rows (TMDB based). The row is chosen with ?genre=.
 * Movie posters get the digital release tag; titles with skips get the band.
 */
async function discoverMetas(type, genre, skip) {
  if (!genre) return [];
  const page = Math.floor(skip / 20) + 1;
  const items = await discover(type, genre, page);
  return Promise.all(items.map(async item => {
    let count = 0;
    if (type === 'movie') {
      const filters = await db.getFilters(item.imdbId);
      count = filters ? filters.segments.length : 0;
    }
    return {
      id: item.imdbId,
      type,
      name: item.title,
      poster: count
        ? posterUrl(item.imdbId, plural(count, 'skip'), item.title)
        : posterUrl(item.imdbId, '', item.title, { band: false }),
      posterShape: 'poster',
      description: (count ? `CleanStream: ${plural(count, 'skip segment')} available. ` : '') + (item.overview || ''),
      releaseInfo: item.year ? String(item.year) : undefined,
    };
  }));
}

/**
 * Handle catalog requests from Stremio
 * @param {object} args - { type, id, extra }
 */
async function catalogHandler(args) {
  const result = await catalogHandlerInner(args);
  // Draw the row's posters ahead, so they are ready when the TV asks for them
  try {
    require('../utils/posterRender').warmPosters((result.metas || []).map(m => m.poster).filter(Boolean));
  } catch (e) { /* drawing ahead is only a help */ }
  return result;
}

async function catalogHandlerInner({ type, id, extra }) {
  const skip = extra?.skip ? parseInt(extra.skip, 10) || 0 : 0;
  const search = extra?.search;

  try {
    if (id === 'cleanstream-discover') {
      return { metas: await discoverMetas(type, extra?.genre, skip), cacheMaxAge: 3600 };
    }

    if (type === 'series') {
      // Shows an editor is still marking are left out until finished
      let shows = editing.withoutEditing(await listShows(), await editing.hiddenFromRows(db));
      if (search) {
        const q = search.toLowerCase();
        shows = shows.filter(s => String(s.title || s.imdbId).toLowerCase().includes(q));
      }
      return { metas: shows.slice(skip, skip + PAGE_SIZE).map(showMeta), cacheMaxAge: ROWS_CACHE_SECONDS };
    }

    if (type !== 'movie') return { metas: [] };

    // Viewers marked scenes in these films, but nobody has confirmed them yet
    if (id === 'cleanstream-marked') {
      // Films an editor is still marking are left out of every row until finished
      const titles = editing.withoutEditing(await db.listMarkedTitles({ limit: PAGE_SIZE, offset: skip, type: 'movie' }), await editing.hiddenFromRows(db));
      return {
        metas: titles.map(t => ({
          id: t.imdbId,
          type: 'movie',
          name: t.title || t.imdbId,
          // No CleanStream band: these films are not filtered yet
          poster: posterUrl(t.imdbId, '', t.title, { band: false }),
          posterShape: 'poster',
          description: `CleanStream: ${plural(t.segmentCount || 0, 'scene')} marked by viewers, not confirmed yet. ` +
            'Watch with care: they may not be skipped.',
          year: t.year,
          releaseInfo: t.year ? String(t.year) : undefined,
        })),
        cacheMaxAge: ROWS_CACHE_SECONDS,
      };
    }

    // Films none of whose scenes is confirmed yet (imported, or marked by viewers)
    if (id === 'cleanstream-unconfirmed') {
      const titles = editing.withoutEditing(await db.listUnconfirmedTitles({ limit: PAGE_SIZE, offset: skip, type: 'movie' }), await editing.hiddenFromRows(db));
      return {
        metas: titles.map(t => ({
          id: t.imdbId,
          type: 'movie',
          name: t.title || t.imdbId,
          // No CleanStream band: nothing in these films is confirmed yet
          poster: posterUrl(t.imdbId, '', t.title, { band: false }),
          posterShape: 'poster',
          description: `CleanStream: ${plural(t.segmentCount || 0, 'scene')} found, none confirmed yet. ` +
            "Children's profiles skip them anyway; adults are asked about each one.",
          year: t.year,
          releaseInfo: t.year ? String(t.year) : undefined,
        })),
        cacheMaxAge: ROWS_CACHE_SECONDS,
      };
    }

    if (id === 'cleanstream-digital') {
      return { metas: await digitalReleaseMetas(skip), cacheMaxAge: 3600 };
    }

    const sortBy = { 'cleanstream-popular': 'popular', 'cleanstream-year': 'year', 'cleanstream-all': 'title', 'cleanstream-movies': 'title' }[id] || 'recent';

    const titles = search
      ? (await db.searchTitles(search)).filter(t => !t.type || t.type === 'movie')
      : await db.listTitles({ limit: PAGE_SIZE, offset: skip, hasSegments: true, sortBy, type: 'movie' });

    // Films an editor is still marking are left out until finished
    const shown = editing.withoutEditing(titles, await editing.hiddenFromRows(db));
    return { metas: shown.map(movieMeta), cacheMaxAge: ROWS_CACHE_SECONDS };
  } catch (error) {
    console.error('[CleanStream] Catalog error:', error);
    return { metas: [] };
  }
}

module.exports = { catalogHandler, posterUrl };
