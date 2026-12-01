/**
 * Drawing the badged posters the Nuvio Clean rows show (/poster/:imdbId.jpg).
 *
 * A TV gives up on a picture after about 5 seconds. Looking up a film's digital
 * release date can take longer the first time, so the poster is drawn without
 * waiting for it (the tag appears on a later visit, once the date is known).
 * When a row is served, its posters are also drawn ahead in the background, so
 * they are ready by the time the TV asks for them.
 */

const { getBadgedPoster, isPosterCached } = require('./posterBadge');
const { getDigitalRelease, digitalTagText } = require('./digitalRelease');

// Badge texts the catalogs produce; anything else gets the default text, so random
// query strings cannot make the server draw endless new posters
const POSTER_DETAIL = /^(\d{1,5} (skip|skips|episode ready|episodes ready)|Family-friendly skips)$/;

/** The poster options a request (or a poster address) asks for. */
function posterOptions(query) {
  const wanted = String(query.d || '');
  return {
    detail: POSTER_DETAIL.test(wanted) ? wanted : 'Family-friendly skips',
    title: query.t ? String(query.t).slice(0, 80) : undefined,
    band: query.band !== '0',
    withDigital: query.digital !== '0',
  };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * The digital release tag, waiting at most [waitMs] for the lookup. `known` is false
 * when the lookup didn't answer in time; it carries on in the background.
 */
async function digitalTag(imdbId, waitMs) {
  const lookup = getDigitalRelease(imdbId);
  const info = await Promise.race([lookup, sleep(waitMs).then(() => undefined)]);
  if (info === undefined) return { tag: null, known: false };
  return { tag: digitalTagText(info), known: true };
}

/** Draw (or take from the cache) a poster; waits at most [waitMs] for the digital tag. */
async function renderPoster(imdbId, options, { waitMs = 400 } = {}) {
  const { tag, known } = options.withDigital ? await digitalTag(imdbId, waitMs) : { tag: null, known: true };
  const drawOptions = { detail: options.detail, title: options.title, digitalTag: tag, band: options.band };
  const cached = isPosterCached(imdbId, drawOptions);
  const jpeg = await getBadgedPoster(imdbId, drawOptions);
  return { jpeg, complete: known, cached };
}

let warming = Promise.resolve();
const WARM_LIMIT = 100;

/**
 * Draw the posters of a row ahead, a few at a time, waiting for each digital tag
 * so the drawn poster is the final one. [posterUrls] are this server's poster
 * addresses as the row gives them.
 */
function warmPosters(posterUrls) {
  const jobs = (posterUrls || []).slice(0, WARM_LIMIT).map(url => {
    try {
      const parsed = new URL(url);
      const match = parsed.pathname.match(/\/poster\/(tt\d{1,10})\.jpg$/);
      if (!match) return null;
      return { imdbId: match[1], options: posterOptions(Object.fromEntries(parsed.searchParams)) };
    } catch (e) {
      return null;
    }
  }).filter(Boolean);
  if (jobs.length === 0) return;
  // One row at a time, four posters at once, so warming never crowds out real requests
  warming = warming.then(async () => {
    for (let i = 0; i < jobs.length; i += 4) {
      await Promise.all(jobs.slice(i, i + 4).map(job =>
        renderPoster(job.imdbId, job.options, { waitMs: 8000 }).catch(() => null)));
    }
  }).catch(() => {});
}

module.exports = { posterOptions, renderPoster, warmPosters, POSTER_DETAIL };
