/**
 * Chosen artwork
 *
 * A trusted editor can give any film or show another poster and backdrop (for
 * example when the original shows too much), picked from the other pictures TMDB
 * has for it. Every app then shows the chosen ones (GET /api/artwork).
 * Only TMDB image addresses are accepted, so nothing else can be pushed to TVs.
 */

const { tmdb } = require('../utils/digitalRelease');

const TMDB_IMAGE = /^https:\/\/image\.tmdb\.org\/t\/p\/(w\d{2,4}|original)\/[A-Za-z0-9_-]{5,64}\.(jpg|jpeg|png|webp)$/;
const MAX_OPTIONS = 40;

/** True for an address of a TMDB picture (the only kind an editor can choose). */
function isTmdbImage(url) {
  return typeof url === 'string' && TMDB_IMAGE.test(url);
}

/**
 * The pictures to choose from, from a TMDB /images answer: posters (portrait) and
 * backdrops (landscape), each with a small preview and the address to use.
 * English and text-free pictures first, then by TMDB's votes.
 */
function optionsFromTmdbImages(images) {
  const rank = list => (list || [])
    .filter(i => i && typeof i.file_path === 'string' && /^\/[A-Za-z0-9_-]{5,64}\.(jpg|jpeg|png|webp)$/.test(i.file_path))
    .sort((a, b) => {
      const lang = i => (i.iso_639_1 === 'en' ? 0 : i.iso_639_1 == null ? 1 : 2);
      return lang(a) - lang(b) || (b.vote_average || 0) - (a.vote_average || 0);
    })
    .slice(0, MAX_OPTIONS);
  return {
    posters: rank(images && images.posters).map(i => ({
      preview: `https://image.tmdb.org/t/p/w185${i.file_path}`,
      url: `https://image.tmdb.org/t/p/w500${i.file_path}`,
    })),
    backdrops: rank(images && images.backdrops).map(i => ({
      preview: `https://image.tmdb.org/t/p/w300${i.file_path}`,
      url: `https://image.tmdb.org/t/p/w1280${i.file_path}`,
    })),
  };
}

/** The pictures TMDB has for a film or show (IMDb id), or null when TMDB doesn't know it. */
async function artworkOptions(contentId) {
  const imdbId = String(contentId).split(':')[0];
  if (!/^tt\d+$/.test(imdbId)) return null;
  const found = await tmdb(`/find/${imdbId}`, { external_source: 'imdb_id' });
  const movie = found && found.movie_results && found.movie_results[0];
  const show = found && found.tv_results && found.tv_results[0];
  if (!movie && !show) return null;
  const path = movie ? `/movie/${movie.id}/images` : `/tv/${show.id}/images`;
  const images = await tmdb(path, { include_image_language: 'en,null' });
  return images ? optionsFromTmdbImages(images) : null;
}

module.exports = { isTmdbImage, optionsFromTmdbImages, artworkOptions };
