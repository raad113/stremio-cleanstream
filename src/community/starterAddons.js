/**
 * Starter add-ons
 *
 * A short list of add-ons the owner picks on the admin page. On a TV's first
 * start the Nuvio Clean app offers to add them, once, so viewers who have never
 * added an add-on still have films and shows to browse.
 *
 * The list is public (every app reads it), so it must never carry the owner's
 * keys. Many add-on addresses hold the user's settings, often with an API key or
 * a debrid token, inside the address itself (for example
 * https://host/<settings>/manifest.json). Only plain addresses are accepted: no
 * settings in the path, no query string, nothing that looks like a key. An add-on
 * that needs a key must be set up by each viewer with their own.
 */

const MAX_ADDONS = 12;
const FETCH_TIMEOUT_MS = 8000;

// Words that mark a key, token or account in an address
const SECRET_WORDS = /(api[-_]?key|apikey|token|secret|passw|debrid|premiumize|alldebrid|torbox|offcloud|auth|session|user(name)?=|email|key=)/i;

/**
 * Why an add-on address can't be a starter add-on, or null when it can.
 * Plain addresses only: https, the host, at most one short path part (some
 * add-ons live under /stremio or /addon), then manifest.json.
 */
function starterUrlProblem(input) {
  const raw = String(input || '').trim();
  if (!raw) return 'Empty address';
  let url;
  try {
    url = new URL(raw);
  } catch (e) {
    return 'Not a web address';
  }
  if (url.protocol !== 'https:') return 'Use an https:// address';
  if (url.username || url.password) return 'The address holds a login';
  if (url.search || url.hash) return 'The address carries settings (after ? or #), which may hold a key';
  const decoded = decodeURIComponent(raw);
  if (SECRET_WORDS.test(decoded)) return 'The address seems to hold a key or an account';
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[parts.length - 1] === 'manifest.json') parts.pop();
  if (parts.length > 1) return 'The address carries settings in its path, which may hold a key';
  if (parts.length === 1 && !/^[a-z][a-z0-9-]{0,19}$/i.test(parts[0])) {
    return 'The address carries settings in its path, which may hold a key';
  }
  return null;
}

/** The address an app adds: always ending in /manifest.json. */
function manifestUrl(input) {
  const url = new URL(String(input).trim());
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/manifest.json') ? path : `${path}/manifest.json`;
  return url.toString();
}

/** The add-on's own name from its manifest, or null when it can't be loaded. */
async function manifestName(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) return null;
    const manifest = await res.json();
    const name = manifest && typeof manifest.name === 'string' ? manifest.name.trim().slice(0, 60) : '';
    return name && manifest.id ? name : null;
  } catch (e) {
    return null;
  }
}

/**
 * Check a list of addresses for the admin page. Returns the accepted add-ons
 * ({ name, url }) and, for each refused one, why.
 */
async function checkStarterList(inputs, { loadName = manifestName } = {}) {
  const addons = [];
  const problems = [];
  const seen = new Set();
  for (const input of (inputs || []).map(s => String(s || '').trim()).filter(Boolean)) {
    const problem = starterUrlProblem(input);
    if (problem) { problems.push({ url: input, problem }); continue; }
    const url = manifestUrl(input);
    if (seen.has(url)) continue;
    seen.add(url);
    if (addons.length >= MAX_ADDONS) { problems.push({ url, problem: `At most ${MAX_ADDONS} starter add-ons` }); continue; }
    const name = await loadName(url);
    if (!name) { problems.push({ url, problem: "Couldn't load this add-on" }); continue; }
    addons.push({ name, url });
  }
  return { addons, problems };
}

module.exports = { starterUrlProblem, manifestUrl, checkStarterList, MAX_ADDONS };
