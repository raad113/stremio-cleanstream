/**
 * CleanStream API Routes
 * REST API for skip data, community contributions, voting and statistics.
 */

const crypto = require('crypto');
const express = require('express');
const db = require('../database');
const cache = require('../cache');
const { generateSkips, generatePendingSkips, generateSkipVTT, generateSkipJSON } = require('../utils/skipGenerator');
const trust = require('../community/trust');
const copies = require('../community/copies');
const { getDigitalRelease, getMovieUpcoming, getShowUpcoming, imdbIdForTmdb, imdbIdForTmdbShow } = require('../utils/digitalRelease');
const { parseMCF, generateMCF, mcfToDBSegments, dbToMCFSegments } = require('../utils/mcf');

const router = express.Router();

const FILTER_KEYS = ['nudity', 'sex', 'violence', 'language', 'drugs', 'fear'];
const VALID_CATEGORIES = ['nudity', 'sex', 'violence', 'language', 'drugs', 'fear', 'discrimination', 'dispensable', 'commercial'];
const VALID_SEVERITIES = ['low', 'medium', 'high'];
const VALID_CHANNELS = ['both', 'video', 'audio'];

// Limits for community input
const MAX_SEGMENT_MS = 30 * 60 * 1000;   // a single skip may last at most 30 minutes
const MAX_POSITION_MS = 8 * 60 * 60 * 1000; // and must start within the first 8 hours
const DEFAULT_CONFIG = { nudity: 'high', sex: 'high', violence: 'medium', language: 'off', drugs: 'off', fear: 'off' };

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Read filter preferences from ?config={json} or from individual query params.
 */
function parseConfig(query, defaults = DEFAULT_CONFIG) {
  const config = { ...defaults };
  if (query.config) {
    try {
      Object.assign(config, JSON.parse(query.config));
    } catch (e) {
      // fall through to individual params
    }
  }
  for (const key of FILTER_KEYS) {
    if (typeof query[key] === 'string') config[key] = query[key];
  }
  return config;
}

/**
 * Anonymous, stable identifier for a visitor (used to stop repeat voting).
 * Only a salted hash is stored, never the IP address itself.
 */
// Secret salt for anonymous voter ids. Without CLEANSTREAM_VOTE_SALT a random one is
// made at start-up (more private than a public default, but votes can repeat after a restart).
const VOTE_SALT = process.env.CLEANSTREAM_VOTE_SALT || crypto.randomBytes(32).toString('hex');
if (!process.env.CLEANSTREAM_VOTE_SALT) {
  console.warn('[API] CLEANSTREAM_VOTE_SALT is not set: using a random salt until the next restart');
}

function visitorIdFor(req) {
  // Based on the connection only (not the device), so the same household cannot
  // confirm its own marks or vote twice by using a second device or browser
  return crypto
    .createHash('sha256')
    .update(`${VOTE_SALT}|${req.ip}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Anonymous, stable id of the app that made the request: a hash of the random
 * app ID the app sends (X-CleanStream-Device), so a contributor's record
 * follows their TV when their internet address changes. Null when absent.
 */
function deviceIdFor(req) {
  const id = String(req.get('x-cleanstream-device') || '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return null;
  return crypto.createHash('sha256').update(`${VOTE_SALT}|device|${id}`).digest('hex').slice(0, 32);
}

/** Whose record a contribution counts towards: the app when known, else the connection. */
const contributorIdFor = req => deviceIdFor(req) || visitorIdFor(req);

/**
 * Do two timing fingerprints describe the same copy with the same timing?
 * True when most subtitle lines of the shorter one start within 0.4 s of a
 * line in the other (no shift allowed). Used to require two independent
 * viewers to agree before a fingerprint is attached to a skip.
 */
function refsAgree(a, b) {
  const [small, large] = a.cues.length <= b.cues.length ? [a.cues, b.cues] : [b.cues, a.cues];
  const starts = large.map(c => c[0]);
  let matched = 0;
  for (const [start] of small) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] < start) lo = mid + 1; else hi = mid;
    }
    const near = [starts[lo], starts[lo - 1]].filter(v => v !== undefined);
    if (near.some(v => Math.abs(v - start) <= 400)) matched++;
  }
  return matched >= 0.8 * small.length;
}

/**
 * Timing corrections that are safe to share: for each copy, only when at least
 * two different connections sent nearly the same correction (within 1.5 s);
 * the shared value is the middle one of that group. A single device's
 * correction stays on that device until someone else confirms it.
 */
function agreedCorrections(entries) {
  const byRef = new Map();
  for (const e of entries || []) {
    if (!e || !e.refId || !Number.isInteger(e.offsetMs)) continue;
    if (!byRef.has(e.refId)) byRef.set(e.refId, []);
    byRef.get(e.refId).push(e);
  }
  const out = [];
  for (const [refId, list] of byRef) {
    // A trusted editor's correction is used straight away (the newest one wins)
    const fromEditor = list.find(o => o.editor);
    if (fromEditor) {
      out.push({ refId, offsetMs: fromEditor.offsetMs });
      continue;
    }
    let best = [];
    for (const e of list) {
      const group = list.filter(o => Math.abs(o.offsetMs - e.offsetMs) <= 1500);
      const devices = new Set(group.map(o => o.device));
      if (devices.size >= 2 && group.length > best.length) best = group;
    }
    if (best.length) {
      const sorted = best.map(o => o.offsetMs).sort((x, y) => x - y);
      out.push({ refId, offsetMs: sorted[Math.floor(sorted.length / 2)] });
    }
  }
  return out;
}

const deviceOf = (req) => (req.get('x-cleanstream-device') || '').slice(0, 64);

/** Per address, the limit is this many times the per-TV limit (several TVs can share a home). */
const PER_ADDRESS_FACTOR = 5;

/**
 * Very small in-memory rate limiter, per action. Each request counts for its TV
 * (the app's id) and for its address: changing the app id does not get round
 * the address's limit, and one busy TV does not use up its home's.
 */
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  const count = key => {
    if (hits.size > 200000) hits.clear(); // a flood from many addresses must not fill the memory
    const n = (hits.get(key) || 0) + 1;
    hits.set(key, n);
    return n;
  };
  return (req, res, next) => {
    const device = deviceOf(req);
    const overAddress = count('ip|' + req.ip) > max * PER_ADDRESS_FACTOR;
    const overDevice = device ? count('dev|' + device) > max : false;
    if (overAddress || overDevice) {
      return res.status(429).json({ error: 'Too many requests, please try again later' });
    }
    next();
  };
}

/* Wrong admin tokens and editor keys: after a few from one address, stop trying for a while */
const AUTH_FAILURES_MAX = 10;
const AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000;
// Counted separately, so a TV with an old editor key does not lock the admin page of its home
const authFailures = { admin: new Map(), editor: new Map() };
setInterval(() => { authFailures.admin.clear(); authFailures.editor.clear(); }, AUTH_FAILURE_WINDOW_MS).unref();
const tooManyAuthFailures = (req, kind = 'admin') => (authFailures[kind].get(req.ip) || 0) >= AUTH_FAILURES_MAX;
const noteAuthFailure = (req, kind = 'admin') => {
  const map = authFailures[kind];
  if (map.size > 100000) map.clear();
  map.set(req.ip, (map.get(req.ip) || 0) + 1);
};

const contributeLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: Number(process.env.CONTRIBUTE_LIMIT_PER_HOUR) || 60 });
const voteLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: Number(process.env.VOTE_LIMIT_PER_HOUR) || 300 });

/**
 * Admin access: Authorization: Bearer <ADMIN_TOKEN>. Disabled when ADMIN_TOKEN is not set.
 */
function requireAdmin(req, res, next) {
  if (tooManyAuthFailures(req)) return res.status(429).json({ error: 'Too many wrong tokens. Try again in 15 minutes' });
  const token = process.env.ADMIN_TOKEN || '';
  const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const ok = token.length >= 16 && given.length === token.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
  if (!ok) {
    if (given) noteAuthFailure(req);
    return res.status(401).json({ error: 'Admin token required' });
  }
  next();
}

/* ------------------------------------------------------------------ */
/* Trusted editors                                                     */
/* ------------------------------------------------------------------ */

/**
 * Editors are people the owner trusts with skips and timing. Each has a
 * personal key, created on the /admin page and entered in the app
 * (Settings > Nuvio Clean > Editor key); the app sends it as the
 * X-CleanStream-Editor header. Only a hash of each key is stored.
 * An editor's marks apply for everyone straight away, their confirmations and
 * "wrong skip" reports decide a skip at once, and their timing corrections
 * and fingerprints are used without waiting for a second viewer.
 */
const EDITORS_KEY = 'editors';
const hashKey = key => crypto.createHash('sha256').update(`editor|${key}`).digest('hex');

async function listEditors() {
  return (await db.getImportState(EDITORS_KEY)) || [];
}

/** The editor whose key came with this request, or null. */
async function editorFor(req) {
  const key = String(req.get('x-cleanstream-editor') || '').trim();
  if (!key) return null;
  if (tooManyAuthFailures(req, 'editor')) return null;
  const hash = hashKey(key);
  const editors = await listEditors();
  const editor = key.length < 20 ? null : editors.find(e => e.keyHash.length === hash.length &&
    crypto.timingSafeEqual(Buffer.from(e.keyHash), Buffer.from(hash))) || null;
  if (!editor) noteAuthFailure(req, 'editor');
  return editor;
}

/**
 * Record that one of a contributor's skips was approved or rejected.
 */
async function creditContributor(hash, newStatus) {
  if (!hash) return;
  const current = await db.getContributor(hash);
  await db.saveContributor(hash, trust.contributorAfterDecision(current, newStatus));
}

/**
 * Change a segment's status and update its contributor's reputation.
 */
async function decideSegment(imdbId, segment, newStatus) {
  if (trust.statusOf(segment) === newStatus) return;
  await db.setSegmentStatus(imdbId, segment.id, newStatus);
  await creditContributor(segment.contributorHash, newStatus);
}

/*
 * Log of decisions by editors and the admin, so the owner can see and undo
 * them on the admin page (the newest DECISIONS_MAX are kept).
 */
const DECISIONS_KEY = 'decisions';
const DECISIONS_MAX = 300;
async function logDecision(imdbId, segment, from, to, by) {
  if (from === to) return; // nothing changed, nothing to log
  try {
    const title = (await db.getFilters(imdbId))?.title || null;
    const log = (await db.getImportState(DECISIONS_KEY)) || [];
    log.unshift({
      at: new Date().toISOString(), imdbId, title, segmentId: segment.id,
      startMs: segment.startMs, endMs: segment.endMs, category: segment.category,
      from, to, by,
    });
    await db.setImportState(DECISIONS_KEY, log.slice(0, DECISIONS_MAX));
  } catch (err) {
    console.warn('[API] Could not log decision:', err.message);
  }
}

/**
 * The times a confirming viewer saw a skip at on their copy (sent with their
 * fingerprint). Accepted only when plausible: same length within 20 % (or
 * 3 s) and at most 25 minutes from the stored times. Null otherwise.
 */
function placedTimes(input, segment) {
  if (!input || typeof input !== 'object') return null;
  const startMs = Number(input.startMs), endMs = Number(input.endMs);
  if (!Number.isInteger(startMs) || !Number.isInteger(endMs) || startMs < 0 || endMs <= startMs) return null;
  const len = segment.endMs - segment.startMs, placedLen = endMs - startMs;
  if (Math.abs(placedLen - len) > Math.max(3000, len * 0.2)) return null;
  if (Math.abs(startMs - segment.startMs) > 25 * 60 * 1000) return null;
  return { startMs, endMs };
}

/** Public copy of a segment: never reveal who contributed it. */
const publicSegment = ({ contributorHash, connectionHash, voters, ...seg }) => seg;

/**
 * Reject malformed ids early (also protects the JSON file storage).
 */
router.param('imdbId', (req, res, next, imdbId) => {
  if (!db.isValidContentId(imdbId)) {
    return res.status(400).json({ error: 'Invalid id. Use tt1234567 or tt1234567:season:episode' });
  }
  next();
});

/**
 * Check a timing fingerprint sent with a skip: the subtitle cue times of the
 * copy it was marked on. Returns { refId, ref } or null when absent or invalid.
 * Only times are stored, never subtitle text.
 */
const REF_KINDS = ['embedded', 'subtitle'];
function validateRef(input) {
  if (!input || typeof input !== 'object') return null;
  const { kind, cues } = input;
  const durationMs = Number(input.durationMs);
  if (!REF_KINDS.includes(kind) || !Array.isArray(cues)) return null;
  if (cues.length < 50 || cues.length > 6000) return null;
  const clean = [];
  let last = -1;
  for (const c of cues) {
    if (!Array.isArray(c) || c.length !== 2) return null;
    const [start, end] = c.map(Number);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > MAX_POSITION_MS) return null;
    if (start < last) return null; // must be in time order
    last = start;
    clean.push([start, end]);
  }
  const ref = {
    kind,
    durationMs: Number.isInteger(durationMs) && durationMs > 0 && durationMs <= MAX_POSITION_MS ? durationMs : null,
    cues: clean,
  };
  const refId = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex').slice(0, 16);
  return { refId, ref };
}

/**
 * Check and normalise one contributed segment. Returns { segment } or { error }.
 */
function validateSegment(body) {
  const startMs = Number(body.startMs);
  const endMs = Number(body.endMs);
  const { category, severity } = body;
  const channel = body.channel || 'both';

  if (!Number.isInteger(startMs) || !Number.isInteger(endMs)) {
    return { error: 'startMs and endMs must be whole numbers of milliseconds' };
  }
  if (startMs < 0 || endMs <= startMs) {
    return { error: 'endMs must be greater than startMs, and startMs cannot be negative' };
  }
  if (endMs - startMs > MAX_SEGMENT_MS || startMs > MAX_POSITION_MS) {
    return { error: 'Segment is too long or starts too late in the video' };
  }
  if (!VALID_CATEGORIES.includes(category)) {
    return { error: `Invalid category. Use one of: ${VALID_CATEGORIES.join(', ')}` };
  }
  if (!VALID_SEVERITIES.includes(severity)) {
    return { error: 'Invalid severity. Must be: low, medium, or high' };
  }
  if (!VALID_CHANNELS.includes(channel)) {
    return { error: 'Invalid channel. Must be: both, video, or audio' };
  }

  const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

  return {
    segment: {
      startMs,
      endMs,
      category,
      subcategory: text(body.subcategory, 40) || category,
      severity,
      channel,
      comment: text(body.comment, 200),
      contributor: text(body.contributor, 40) || 'anonymous',
      titleName: text(body.title, 200),
      year: Number.isInteger(Number(body.year)) ? Number(body.year) : undefined,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Read endpoints                                                      */
/* ------------------------------------------------------------------ */

router.get('/health', async (req, res) => {
  const [dbHealth, cacheHealth] = await Promise.all([db.healthCheck(), cache.healthCheck()]);
  const isHealthy = dbHealth.status === 'healthy' || !process.env.DATABASE_URL;

  res.status(isHealthy ? 200 : 503).json({
    status: isHealthy ? 'ok' : 'degraded',
    version: require('../../package.json').version,
    storage: process.env.DATABASE_URL ? 'postgresql' : 'json',
    database: dbHealth,
    cache: cacheHealth,
  });
});

router.get('/stats', async (req, res) => {
  try {
    const stats = await db.getStats();
    res.json({
      totalMovies: stats.totalTitles || 0,
      totalSegments: stats.totalSegments || 0,
      verifiedSegments: stats.verifiedSegments || 0,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

router.get('/filters', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const titles = await db.listTitles({ limit, offset, sortBy: req.query.sort || 'title' });
    res.json({ count: titles.length, filters: titles });
  } catch (error) {
    res.status(500).json({ error: 'Failed to list filters' });
  }
});

router.get('/filters/:imdbId', async (req, res) => {
  try {
    const filterData = await db.getFilters(req.params.imdbId);
    if (!filterData) {
      return res.status(404).json({ error: 'No filter data found for this ID' });
    }
    res.json({ ...filterData, segments: filterData.segments.map(publicSegment) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get filter data' });
  }
});

async function sendSkipJSON(req, res) {
  try {
    const { imdbId } = req.params;
    const config = parseConfig(req.query);
    const requesterHash = contributorIdFor(req);
    const [skips, filterData] = await Promise.all([
      generateSkips(imdbId, config, { requesterHash }),
      db.getFilters(imdbId),
    ]);
    const metadata = filterData ? { title: filterData.title, year: filterData.year, type: filterData.type } : {};
    const body = generateSkipJSON(skips, imdbId, metadata);
    // ?pending=1 adds other viewers' unconfirmed skips, for "Skip / Not a scene" prompts
    if (req.query.pending === '1') {
      body.pending = await generatePendingSkips(imdbId, config, { requesterHash });
    }
    // Timing corrections viewers made for skips that have no fingerprint, per copy
    body.corrections = agreedCorrections(await db.getImportState(`timing:${imdbId}`));
    // Dialogue anchors: imported strong-language entries quote the spoken line
    // ("What the h*ll?"). Apps find these lines in a subtitle to work out the
    // timing of skips that have no fingerprint, whatever the viewer's filters are.
    body.anchors = (filterData ? filterData.segments : [])
      .filter(seg => !seg.refId && seg.category === 'language' && trust.statusOf(seg) !== 'rejected' &&
        typeof seg.comment === 'string' && (seg.comment.match(/[a-z]/gi) || []).length >= 4)
      .slice(0, 400)
      .map(seg => ({ t: seg.startMs, text: seg.comment.slice(0, 120) }));
    res.json(body);
  } catch (error) {
    res.status(500).json({ error: 'Failed to generate skips' });
  }
}

router.get('/skips/:imdbId', sendSkipJSON);

/** GET /api/refs/:refId: a timing fingerprint (cue times only). Never changes once saved. */
/**
 * GET /api/copies/:imdbId: the copies (files) this title's scenes were marked or
 * confirmed on, the most used first (src/community/copies.js). The app puts the
 * matching stream first as "Best for this TV".
 */
router.get('/copies/:imdbId', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ copies: await copies.listCopies(db, req.params.imdbId) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load copies' });
  }
});

/**
 * GET /api/speed: about 3 MB of random bytes. The app times the download to guess
 * whether this TV's internet can play a big 4K file (cached on the TV for 30 min).
 */
const speedLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30 });
let speedBytes = null;
router.get('/speed', speedLimiter, (req, res) => {
  if (!speedBytes) speedBytes = require('crypto').randomBytes(3 * 1024 * 1024);
  res.set('Cache-Control', 'no-store');
  res.type('application/octet-stream').send(speedBytes);
});

router.get('/refs/:refId', async (req, res) => {
  const { refId } = req.params;
  if (!/^[0-9a-f]{16}$/.test(refId)) return res.status(400).json({ error: 'Invalid reference id' });
  try {
    const ref = await db.getTimingRef(refId);
    if (!ref) return res.status(404).json({ error: 'Not found' });
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.json({ refId, ...ref });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load reference' });
  }
});

/**
 * GET /api/badges?ids=tt1,tmdb:movie:2,tmdb:tv:3,...  (at most 40)
 *                 [&shows=tt4,...]  IMDb ids among them that are shows
 * For poster tags in the app: whether a title has confirmed skips ("clean"),
 * how many unconfirmed ones it has ("pending"), and for movies its digital
 * release status. Catalogs that use TMDB
 * numbers instead of IMDb ids are looked up through TMDB. Answers are keyed
 * by the id exactly as asked.
 */
router.get('/badges', async (req, res) => {
  const keys = String(req.query.ids || '')
    .split(',')
    .map(s => s.trim())
    .filter(id => /^(tt\d{1,10}|tmdb:(movie|tv):\d{1,10})$/.test(id))
    .slice(0, 40);
  try {
    const editingNow = await editing.editingIds(db).catch(() => new Set());
    const entries = await Promise.all(keys.map(async key => {
      let imdbId = key;
      let isShow = req.query.shows && String(req.query.shows).split(',').includes(key);
      let tmdbId = null;
      if (key.startsWith('tmdb:')) {
        const [, kind, id] = key.split(':');
        tmdbId = id;
        isShow = kind === 'tv';
        imdbId = await (isShow ? imdbIdForTmdbShow(tmdbId) : imdbIdForTmdb(tmdbId)).catch(() => null);
        if (!imdbId) {
          const upcoming = isShow ? await getShowUpcoming({ tmdbId }).catch(() => null) : null;
          return [key, { clean: false, skips: 0, pending: 0, digital: null, upcoming }];
        }
      }
      const [filters, digital, upcoming] = await Promise.all([
        db.getFilters(imdbId).catch(() => null),
        isShow ? null : getDigitalRelease(imdbId).catch(() => null),
        (isShow ? getShowUpcoming({ imdbId, tmdbId }) : getMovieUpcoming(imdbId)).catch(() => null),
      ]);
      let approved = filters ? filters.segments.filter(seg => trust.statusOf(seg) === 'approved').length : 0;
      // Unconfirmed skips (marked by one viewer, or imported) that nobody has voted down
      let pending = filters
        ? filters.segments.filter(seg => trust.statusOf(seg) === 'pending' && ((seg.votes?.down || 0) - (seg.votes?.up || 0)) < 3).length
        : 0;
      // Shows keep their skips per episode (tt123:1:2); also checked for ids the
      // app did not mark as shows when nothing is stored under the id itself
      if (isShow || !filters) {
        const episodes = await db.countEpisodeSegments(imdbId).catch(() => ({ approved: 0, pending: 0 }));
        approved += episodes.approved;
        pending += episodes.pending;
      }
      // A film an editor is still marking isn't shown as clean (no green shield) until
      // finished: its scenes count as unconfirmed (outlined shield)
      if (approved > 0 && editingNow.has(String(imdbId).split(':')[0])) {
        pending += approved;
        approved = 0;
      }
      return [key, {
        imdbId,
        clean: approved > 0,
        skips: approved,
        pending,
        digital: digital ? { status: digital.status, date: digital.date } : null,
        // What the title is still waiting for (release, digital, premiere, next episode)
        upcoming: upcoming || null,
      }];
    }));
    // Short: editors' choices (finished / still marking) should show soon
    res.set('Cache-Control', 'public, max-age=300');
    res.json(Object.fromEntries(entries));
  } catch (err) {
    res.status(500).json({ error: 'Failed to load badges' });
  }
});
router.get('/skips/:imdbId/json', sendSkipJSON);

router.get('/skips/:imdbId/vtt', async (req, res) => {
  try {
    const { imdbId } = req.params;
    const skips = await generateSkips(imdbId, parseConfig(req.query));
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.send(generateSkipVTT(skips, imdbId));
  } catch (error) {
    res.status(500).send('WEBVTT\n\n');
  }
});

router.get('/skips/:imdbId/mcf', async (req, res) => {
  const { imdbId } = req.params;
  const filterData = await db.getFilters(imdbId);

  if (!filterData) {
    return res.status(404).json({ error: 'No filter data found for this ID' });
  }

  const mcf = generateMCF({
    metadata: {
      title: filterData.title,
      year: filterData.year,
      type: filterData.type,
      imdb: `https://www.imdb.com/title/${imdbId.split(':')[0]}/`,
    },
    markers: { start: 0, end: null },
    segments: dbToMCFSegments(filterData.segments),
  });

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${imdbId.replace(/:/g, '_')}.mcf"`);
  res.send(mcf);
});

/* ------------------------------------------------------------------ */
/* Community endpoints                                                 */
/* ------------------------------------------------------------------ */

/**
 * POST /api/contribute/:imdbId
 * Add a new skip segment. It is used straight away and can be voted on.
 */
router.post('/contribute/:imdbId', contributeLimiter, express.json({ limit: '400kb' }), async (req, res) => {
  const { segment, error } = validateSegment(req.body || {});
  if (error) {
    return res.status(400).json({ error });
  }

  try {
    const { imdbId } = req.params;
    // The record follows the app; the connection is kept to stop self-confirmation
    const contributorHash = contributorIdFor(req);
    const connectionHash = visitorIdFor(req);
    const [deviceRecord, connectionRecord, filterData] = await Promise.all([
      db.getContributor(contributorHash),
      contributorHash !== connectionHash ? db.getContributor(connectionHash) : null,
      db.getFilters(imdbId),
    ]);
    // A block on the connection also applies to a fresh app ID from it
    const contributor = connectionRecord && connectionRecord.blocked
      ? { ...(deviceRecord || {}), blocked: true }
      : deviceRecord;
    const existing = filterData ? filterData.segments : [];
    const timing = validateRef(req.body.ref);
    const candidate = {
      ...segment,
      contributorHash,
      connectionHash,
      refId: timing ? timing.refId : null,
      durationMs: timing && timing.ref.durationMs ? timing.ref.durationMs : null,
    };

    // A trusted editor counts as a trusted contributor whatever this connection's record says
    const editor = await editorFor(req);
    const asContributor = editor ? { approved: trust.RULES.TRUSTED_SCORE, rejected: 0, blocked: false } : contributor;

    const limitError = trust.checkLimits(candidate, asContributor, existing);
    if (limitError) {
      return res.status(asContributor && asContributor.blocked ? 403 : 400).json({ error: limitError });
    }

    const decision = trust.decideNewStatus(candidate, asContributor, existing);
    const status = editor ? 'approved' : decision.status;
    const corroborates = editor
      ? existing.filter(s => trust.statusOf(s) === 'pending' && trust.overlapShare(s, candidate) >= trust.RULES.CORROBORATE_OVERLAP)
      : decision.corroborates;
    if (editor) candidate.contributor = `editor:${editor.name}`.slice(0, 40);
    if (timing) await db.saveTimingRef(timing.refId, timing.ref);
    const saved = await db.addSegment(imdbId, { ...candidate, status });
    if (editor && saved) await logDecision(imdbId, { ...candidate, id: saved.id }, 'new', status, `editor:${editor.name}`);
    // An editor's first mark: the film stays out of the rows until the editor finishes it
    if (editor && saved) await editing.noteEditorMark(db, imdbId, editor.name).catch(() => {});
    // The copy (file) it was marked on, for the app's "Best for this TV" tag
    if (saved && req.body.copy) await copies.noteCopy(db, imdbId, req.body.copy, !!editor).catch(() => {});

    // A matching mark from another viewer confirms both
    for (const other of corroborates) {
      await decideSegment(imdbId, other, 'approved');
    }
    if (corroborates.length > 0) await creditContributor(contributorHash, 'approved');
    // A title first created by this mark has no name or year: look them up (in the
    // background, so the viewer does not wait), or the rows would show "tt1234567"
    if (!filterData || !filterData.title) {
      require('../utils/titleInfo').fillTitleInfo(imdbId).catch(() => {});
    }
    await cache.invalidateTitle?.(imdbId);

    res.status(201).json({
      message: status === 'approved'
        ? 'Skip added and applied for everyone'
        : 'Skip added. It applies to you now and to everyone once another viewer confirms it',
      status,
      segment: publicSegment(saved),
    });
  } catch (err) {
    console.error('[API] Contribution failed:', err.message);
    res.status(500).json({ error: 'Failed to save segment' });
  }
});

/**
 * POST /api/timing/:imdbId  { offsetMs, ref }
 * A viewer moved this title's skips by offsetMs on their copy (identified by
 * its timing fingerprint) because they were early or late. Other viewers whose
 * copy matches that fingerprint get the same correction for skips that have
 * no fingerprint of their own. Each connection has one correction per copy, and
 * a correction is shared only when two connections agree (see agreedCorrections).
 */
const MAX_TIMING_CORRECTION_MS = 5 * 60 * 1000;
router.post('/timing/:imdbId', contributeLimiter, express.json({ limit: '400kb' }), async (req, res) => {
  const offsetMs = Number(req.body && req.body.offsetMs);
  if (!Number.isInteger(offsetMs) || Math.abs(offsetMs) > MAX_TIMING_CORRECTION_MS) {
    return res.status(400).json({ error: 'offsetMs must be a whole number of milliseconds, at most 5 minutes' });
  }
  const timing = validateRef(req.body.ref);
  if (!timing) return res.status(400).json({ error: 'A valid timing fingerprint (ref) is required' });
  try {
    const { imdbId } = req.params;
    const contributor = await db.getContributor(visitorIdFor(req));
    if (contributor && contributor.blocked) {
      return res.status(403).json({ error: 'Contributions from this device have been disabled' });
    }
    await db.saveTimingRef(timing.refId, timing.ref);
    // One entry per connection and copy; shared only once two connections agree
    const device = visitorIdFor(req);
    const key = `timing:${imdbId}`;
    const list = ((await db.getImportState(key)) || [])
      .filter(c => c.device && !(c.refId === timing.refId && c.device === device));
    const editor = await editorFor(req);
    if (editor) {
      // An editor's correction replaces everyone else's for this copy
      for (let i = list.length - 1; i >= 0; i--) if (list[i].refId === timing.refId) list.splice(i, 1);
    }
    if (offsetMs !== 0) {
      list.unshift({ refId: timing.refId, offsetMs, device, editor: editor ? editor.id : undefined, updatedAt: new Date().toISOString() });
    }
    await db.setImportState(key, list.slice(0, 200));
    await cache.invalidateTitle?.(imdbId);
    res.json({ message: 'Timing correction saved', refId: timing.refId, offsetMs });
  } catch (err) {
    console.error('[API] Timing correction failed:', err.message);
    res.status(500).json({ error: 'Failed to save timing correction' });
  }
});

/**
 * POST /api/contribute/:imdbId/mcf
 * Bulk import a MovieContentFilter (MCF) file.
 */
router.post('/contribute/:imdbId/mcf', requireAdmin, express.text({ type: '*/*', limit: '200kb' }), async (req, res) => {
  const { imdbId } = req.params;

  let mcfData;
  try {
    mcfData = parseMCF(req.body);
  } catch (err) {
    return res.status(400).json({ error: `Invalid MCF format: ${err.message}` });
  }

  const contributor = String(req.query.contributor || 'mcf-import').slice(0, 40);
  const segments = [];
  for (const seg of mcfToDBSegments(mcfData.segments)) {
    const { segment } = validateSegment({ ...seg, contributor });
    if (segment) segments.push(segment);
  }

  if (segments.length === 0) {
    return res.status(400).json({ error: 'The MCF file contained no valid segments' });
  }

  try {
    if (mcfData.metadata) await db.updateTitleMetadata(imdbId, {
      title: mcfData.metadata.title || undefined,
      year: mcfData.metadata.year ? Number(mcfData.metadata.year) : undefined,
    });
    const result = await db.bulkImportSegments(imdbId, segments);
    await cache.invalidateTitle?.(imdbId);
    res.status(201).json({ message: 'MCF imported successfully', segmentsAdded: result.imported });
  } catch (err) {
    console.error('[API] MCF import failed:', err.message);
    res.status(500).json({ error: 'Failed to import MCF' });
  }
});

/**
 * POST /api/vote/:imdbId/:segmentId   body: { "vote": "up" | "down" }
 * One vote per visitor per segment. Segments with 3+ more downvotes than
 * upvotes stop being served.
 */
router.post('/vote/:imdbId/:segmentId', voteLimiter, express.json({ limit: '400kb' }), async (req, res) => {
  const { imdbId, segmentId } = req.params;
  const { vote } = req.body || {};

  if (!['up', 'down'].includes(vote)) {
    return res.status(400).json({ error: 'Vote must be "up" or "down"' });
  }

  try {
    const visitorId = visitorIdFor(req);
    const before = await db.getFilters(imdbId);
    const target = before && before.segments.find(s => s.id === segmentId);
    if (!target) {
      return res.status(404).json({ error: 'Segment not found' });
    }
    const editor = await editorFor(req);
    const deviceId = deviceIdFor(req);
    const ownSkip = (target.contributorHash && (target.contributorHash === visitorId || target.contributorHash === deviceId)) ||
      (target.connectionHash && target.connectionHash === visitorId);
    if (!editor && ownSkip) {
      return res.status(403).json({ error: 'You cannot vote on your own skip' });
    }

    // A trusted editor's confirmation or report decides the skip straight away
    if (editor) {
      const current = trust.statusOf(target);
      const decided = vote === 'up' ? 'approved' : (current === 'approved' ? 'pending' : 'rejected');
      await decideSegment(imdbId, target, decided);
      await logDecision(imdbId, target, current, decided, `editor:${editor.name}`);
      await db.resetVotes(imdbId, segmentId);
      if (vote === 'up' && !target.refId) {
        const timing = validateRef(req.body.ref);
        if (timing) {
          await db.saveTimingRef(timing.refId, timing.ref);
          await db.setSegmentRef(imdbId, segmentId, timing.refId, timing.ref.durationMs, placedTimes(req.body.placed, target));
        }
      }
      if (vote === 'up' && req.body.copy) await copies.noteCopy(db, imdbId, req.body.copy, true).catch(() => {});
      await cache.invalidateTitle?.(imdbId);
      return res.json({ message: `Editor decision: ${decided}`, status: decided });
    }

    const result = await db.voteSegment(imdbId, segmentId, vote, visitorId);
    if (result.reason === 'not_found') {
      return res.status(404).json({ error: 'Segment not found' });
    }
    if (result.reason === 'already_voted') {
      return res.status(409).json({ error: 'You already voted on this segment' });
    }

    // A viewer who confirms a skip that has no timing fingerprint yet supplies
    // theirs, so the skip can be lined up on other copies from now on
    if (vote === 'up' && !target.refId) {
      const timing = validateRef(req.body.ref);
      if (timing) {
        // Keep it as a candidate; attach once a second connection sends a fingerprint
        // with the same timing, so one wrong or made-up fingerprint cannot stick
        const key = `refcand:${imdbId}:${segmentId}`;
        const candidates = ((await db.getImportState(key)) || []).filter(c => c.device !== visitorId);
        let agreed = null;
        for (const c of candidates) {
          const other = await db.getTimingRef(c.refId);
          if (other && refsAgree(other, timing.ref)) { agreed = { refId: c.refId, ref: other, placed: c.placed || placedTimes(req.body.placed, target) }; break; }
        }
        await db.saveTimingRef(timing.refId, timing.ref);
        if (agreed) {
          await db.setSegmentRef(imdbId, segmentId, agreed.refId, agreed.ref.durationMs, agreed.placed || null);
          await db.setImportState(key, []);
        } else {
          candidates.unshift({ refId: timing.refId, device: visitorId, placed: placedTimes(req.body.placed, target) });
          await db.setImportState(key, candidates.slice(0, 10));
        }
      }
    }

    if (vote === 'up' && req.body.copy) await copies.noteCopy(db, imdbId, req.body.copy, false).catch(() => {});

    // Votes can confirm a pending skip or hide a wrong one
    const after = await db.getFilters(imdbId);
    const updated = after && after.segments.find(s => s.id === segmentId);
    const newStatus = updated && trust.statusAfterVotes(updated);
    if (newStatus) await decideSegment(imdbId, updated, newStatus);

    await cache.invalidateTitle?.(imdbId);
    res.json({ message: result.changed ? 'Vote changed' : 'Vote recorded', status: newStatus || trust.statusOf(updated || target) });
  } catch (err) {
    console.error('[API] Vote failed:', err.message);
    res.status(500).json({ error: 'Failed to record vote' });
  }
});

/**
 * PUT /api/filters/:imdbId/metadata
 * Update title name/year/type.
 */
router.put('/filters/:imdbId/metadata', contributeLimiter, express.json({ limit: '2kb' }), async (req, res) => {
  const { title, year, type } = req.body || {};
  const metadata = {};
  if (typeof title === 'string' && title.trim()) metadata.title = title.trim().slice(0, 200);
  if (Number.isInteger(Number(year))) metadata.year = Number(year);
  if (['movie', 'series', 'episode'].includes(type)) metadata.type = type;

  try {
    const updated = await db.updateTitleMetadata(req.params.imdbId, metadata);
    res.json({ message: 'Metadata updated', filterData: updated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update metadata' });
  }
});

/* ------------------------------------------------------------------ */
/* Admin (moderation)                                                  */
/* ------------------------------------------------------------------ */

/**
 * GET /api/admin/pending: unconfirmed skips with contributor standing. Those viewers
 * voted "Not a scene" come first (they wait for a decision), then the newest.
 */
router.get('/admin/pending', requireAdmin, async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const [disputed, newest] = await Promise.all([db.listDisputed({ limit }), db.listPending({ limit })]);
  const seen = new Set(disputed.map(item => item.segment.id));
  const items = [...disputed, ...newest.filter(item => !seen.has(item.segment.id))].slice(0, limit);
  const withStanding = await Promise.all(items.map(async item => {
    const c = await db.getContributor(item.segment.contributorHash);
    return {
      imdbId: item.imdbId,
      title: item.title,
      name: displayName(item.imdbId, item.title, item.year),
      segment: publicSegment(item.segment),
      disputed: trust.isDisputed(item.segment),
      contributor: {
        id: (item.segment.contributorHash || '').slice(0, 8) || null,
        approved: c?.approved || 0,
        rejected: c?.rejected || 0,
        blocked: !!c?.blocked,
      },
    };
  }));
  res.json({ count: withStanding.length, items: withStanding });
});

/**
 * POST /api/admin/segments/:imdbId/:segmentId
 * body: { action: "approve" | "unconfirm" | "reject" | "block" | "category", category? }
 */
router.post('/admin/segments/:imdbId/:segmentId', requireAdmin, express.json({ limit: '1kb' }), async (req, res) => {
  const { imdbId, segmentId } = req.params;
  const { action, category } = req.body || {};
  if (!['approve', 'unconfirm', 'reject', 'block', 'category', 'clearref'].includes(action)) {
    return res.status(400).json({ error: 'action must be approve, unconfirm, reject, block, category or clearref' });
  }
  const filterData = await db.getFilters(imdbId);
  const segment = filterData && filterData.segments.find(s => s.id === segmentId);
  if (!segment) return res.status(404).json({ error: 'Segment not found' });

  // Repair: a fingerprint that does not belong to the stored times
  if (action === 'clearref') {
    await db.clearSegmentRef(imdbId, segmentId);
    await logDecision(imdbId, segment, 'fingerprint', 'no fingerprint', 'admin');
    await cache.invalidateTitle?.(imdbId);
    return res.json({ message: 'Fingerprint removed' });
  }

  // Correct what kind of scene it is (e.g. marked as kissing but it is violence)
  if (action === 'category') {
    if (!VALID_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Unknown category' });
    await db.setSegmentCategory(imdbId, segmentId, category);
    await logDecision(imdbId, segment, `category:${segment.category}`, `category:${category}`, 'admin');
    await cache.invalidateTitle?.(imdbId);
    return res.json({ message: `Category changed to ${category}` });
  }

  const before = trust.statusOf(segment);
  const newStatus = action === 'approve' ? 'approved' : action === 'unconfirm' ? 'pending' : 'rejected';
  if (before === newStatus && action !== 'block') {
    return res.json({ message: `Already ${({ approved: 'confirmed', pending: 'unconfirmed', rejected: 'rejected' })[newStatus]}`, changed: false });
  }
  await decideSegment(imdbId, segment, newStatus);
  await logDecision(imdbId, segment, before, newStatus, 'admin');
  // The admin's decision replaces the votes: old reports must not keep hiding a skip
  if (action === 'approve' || action === 'unconfirm') await db.resetVotes(imdbId, segmentId);
  if (action === 'block') {
    // Block both the app and the connection it used
    for (const hash of [segment.contributorHash, segment.connectionHash].filter(Boolean)) {
      const c = await db.getContributor(hash);
      await db.saveContributor(hash, { approved: 0, rejected: 0, ...c, blocked: true });
    }
  }
  await cache.invalidateTitle?.(imdbId);
  res.json({ message: `Done: ${action}` });
});

/**
 * POST /api/editor/titles/:imdbId  { action: "confirm" | "unconfirm" }   (editor key)
 * A trusted editor confirms every unconfirmed skip of a title, or makes every
 * confirmed one unconfirmed again (e.g. from a poster in the app). Rejected
 * skips are not touched. Each change is logged, so it can be undone on /admin.
 */
router.post('/editor/titles/:imdbId', voteLimiter, express.json({ limit: '1kb' }), async (req, res) => {
  const editor = await editorFor(req);
  if (!editor) return res.status(403).json({ error: 'Only trusted editors can do this' });
  const { imdbId } = req.params;
  const action = req.body && req.body.action;
  if (!['confirm', 'unconfirm'].includes(action)) return res.status(400).json({ error: 'action must be confirm or unconfirm' });
  const filterData = await db.getFilters(imdbId);
  if (!filterData) return res.status(404).json({ error: 'No skips for this title' });
  const from = action === 'confirm' ? 'pending' : 'approved';
  const to = action === 'confirm' ? 'approved' : 'pending';
  let changed = 0;
  for (const seg of filterData.segments) {
    if (trust.statusOf(seg) !== from) continue;
    await decideSegment(imdbId, seg, to);
    await db.resetVotes(imdbId, seg.id);
    await logDecision(imdbId, seg, from, to, `editor:${editor.name}`);
    changed++;
  }
  await cache.invalidateTitle?.(imdbId);
  res.json({ message: `${changed} skip(s) ${action === 'confirm' ? 'confirmed' : 'made unconfirmed'}`, changed });
});

/** GET /api/admin/decisions: recent decisions by editors and the admin, newest first. */
router.get('/admin/decisions', requireAdmin, async (req, res) => {
  const decisions = (await db.getImportState(DECISIONS_KEY)) || [];
  res.json({ decisions: decisions.map(d => ({ ...d, name: displayName(d.imdbId, d.title, null) })) });
});

/** GET /api/admin/titles/:imdbId: every skip of a title, whatever its status. */
router.get('/admin/titles/:imdbId', requireAdmin, async (req, res) => {
  const hintCopies = (await db.getImportState(`hints:${req.params.imdbId}`)) || [];
  const filterData = (await db.getFilters(req.params.imdbId)) || (hintCopies.length ? { title: null, segments: [] } : null);
  if (!filterData) return res.status(404).json({ error: 'No skips for this title' });
  const timing = (await db.getImportState(`timing:${req.params.imdbId}`)) || [];
  res.json({
    imdbId: req.params.imdbId,
    title: filterData.title || null,
    name: displayName(req.params.imdbId, filterData.title, filterData.year),
    // Timing corrections for skips without a fingerprint: all entries, and those in use
    corrections: timing.map(c => ({ refId: c.refId, offsetMs: c.offsetMs, editor: !!c.editor, updatedAt: c.updatedAt || null })),
    correctionsInUse: agreedCorrections(timing),
    // Possible scenes found in hearing-impaired subtitles, per copy, to check
    hints: hintCopies.flatMap(c => c.hints.map(h => ({ ...h, refId: c.refId, source: hintStore.sourceOf(c) }))).sort((a, b) => a.startMs - b.startMs),
    segments: filterData.segments
      .map(seg => ({ ...publicSegment(seg), status: trust.statusOf(seg) }))
      .sort((a, b) => a.startMs - b.startMs),
  });
});

/**
 * POST /api/admin/titles/:imdbId/reset: put a title back to its original
 * imported data (the bundled file from VideoSkip): every skip, vote, mark,
 * fingerprint and timing correction of the title is removed, and the source
 * skips are added again as unconfirmed.
 */
router.post('/admin/titles/:imdbId/reset', requireAdmin, async (req, res) => {
  const { imdbId } = req.params;
  const { loadSeedTitles } = require('../database/seedSource');
  const { fixImportedCategory } = require('../utils/categoryRules');
  const source = loadSeedTitles().find(t => t.imdbId === imdbId);
  if (!source) return res.status(404).json({ error: 'No original data for this title' });
  const segments = (source.segments || []).map(s => ({
    startMs: s.startMs,
    endMs: s.endMs,
    category: fixImportedCategory(s.category, s.comment),
    subcategory: fixImportedCategory(s.subcategory || s.category, s.comment),
    severity: s.severity || 'high',
    channel: s.channel || 'both',
    comment: s.comment || null,
    contributor: s.contributor || 'videoskip-import',
    status: 'pending',
  }));
  const added = await db.resetTitleSegments(imdbId, segments);
  await db.setImportState(`timing:${imdbId}`, []);
  await logDecision(imdbId, { id: '-', startMs: 0, endMs: 0, category: 'timing' }, 'edited', `reset to source (${added} skips)`, 'admin');
  await cache.invalidateTitle?.(imdbId);
  res.json({ message: `Reset to the original data: ${added} unconfirmed skips`, added });
});

/** DELETE /api/admin/titles/:imdbId/corrections: remove a title's shared timing corrections. */
router.delete('/admin/titles/:imdbId/corrections', requireAdmin, async (req, res) => {
  const { imdbId } = req.params;
  await db.setImportState(`timing:${imdbId}`, []);
  await logDecision(imdbId, { id: '-', startMs: 0, endMs: 0, category: 'timing' }, 'corrections', 'removed', 'admin');
  await cache.invalidateTitle?.(imdbId);
  res.json({ message: 'Timing corrections removed' });
});

/* ------------------------------------------------------------------ */
/* Editor hints: possible scenes found in hearing-impaired subtitles    */
/* ------------------------------------------------------------------ */

const HINTS_MAX_COPIES = 6; // lists kept per film (each copy can have a subtitle list and an AI list)
const HINTS_MAX_PER_COPY = 60;
const HINT_KINDS = ['kissing', 'sex', 'nudity', 'other'];
const hintStore = require('../community/hints');
const { displayName } = require('../utils/titleInfo');
const hintsKey = imdbId => `hints:${imdbId}`;
const HINTS_INDEX_KEY = 'hints.index';

/**
 * POST /api/hints/:imdbId  { hints: [{ startMs, endMs, kind, notes }], ref }
 * An app found sound notes such as [kissing] or [moaning] in a hearing-impaired
 * subtitle and placed them on its copy (identified by ref). Nothing is skipped
 * because of them: they are listed on the admin page for an editor to check.
 * One list per copy; a newer list for the same copy replaces the older one.
 */
router.post('/hints/:imdbId', contributeLimiter, express.json({ limit: '400kb' }), async (req, res) => {
  const { imdbId } = req.params;
  if (!/^tt\d{5,10}(:\d{1,4}:\d{1,5})?$/.test(imdbId)) return res.status(400).json({ error: 'Bad id' });
  const timing = validateRef(req.body && req.body.ref);
  const list = Array.isArray(req.body && req.body.hints) ? req.body.hints : null;
  if (!timing || !list) return res.status(400).json({ error: 'Hints and the copy\'s timing are needed' });
  const hints = [];
  for (const h of list.slice(0, HINTS_MAX_PER_COPY)) {
    const startMs = Number(h && h.startMs);
    const endMs = Number(h && h.endMs);
    if (!Number.isInteger(startMs) || !Number.isInteger(endMs) || startMs < 0 || endMs <= startMs || endMs - startMs > 10 * 60 * 1000 || endMs > MAX_POSITION_MS) continue;
    const kind = HINT_KINDS.includes(h.kind) ? h.kind : 'other';
    const notes = (Array.isArray(h.notes) ? h.notes : []).slice(0, 8).map(n => String(n).slice(0, 60).replace(/[<>]/g, ''));
    hints.push({ startMs, endMs, kind, notes });
  }
  if (hints.length === 0) return res.status(400).json({ error: 'No usable hints' });
  try {
    await db.saveTimingRef(timing.refId, timing.ref);
    // AI hints (source "ai") are kept beside the subtitle hints of the same copy
    const source = req.body && req.body.source === 'ai' ? 'ai' : 'subtitle';
    const stored = hintStore.mergeHintEntries((await db.getImportState(hintsKey(imdbId))) || [],
      { refId: timing.refId, source, hints, updatedAt: new Date().toISOString() }, HINTS_MAX_COPIES);
    await db.setImportState(hintsKey(imdbId), stored);
    const index = ((await db.getImportState(HINTS_INDEX_KEY)) || []).filter(e => e.imdbId !== imdbId);
    const title = (await db.getFilters(imdbId))?.title || null;
    index.unshift({ imdbId, title, count: stored.reduce((n, c) => n + c.hints.length, 0), updatedAt: new Date().toISOString() });
    await db.setImportState(HINTS_INDEX_KEY, index.slice(0, 200));
    res.status(201).json({ message: 'Thank you', count: hints.length });
  } catch (err) {
    console.error('[API] Saving hints failed:', err.message);
    res.status(500).json({ error: 'Failed to save hints' });
  }
});

/** GET /api/admin/hints: films with possible scenes to check, newest first. */
router.get('/admin/hints', requireAdmin, async (req, res) => {
  const index = (await db.getImportState(HINTS_INDEX_KEY)) || [];
  res.json({ titles: index.filter(e => e.count > 0).map(e => ({ ...e, name: displayName(e.imdbId, e.title, null) })) });
});

/** Remove one hint (it was turned into a scene, or dismissed). */
async function removeHint(imdbId, refId, startMs) {
  const stored = (await db.getImportState(hintsKey(imdbId))) || [];
  const hint = hintStore.takeHint(stored, refId, startMs);
  if (!hint) return null;
  await db.setImportState(hintsKey(imdbId), stored.filter(c => c.hints.length > 0));
  const left = stored.reduce((n, c) => n + c.hints.length, 0);
  const index = (await db.getImportState(HINTS_INDEX_KEY)) || [];
  await db.setImportState(HINTS_INDEX_KEY, index.map(e => e.imdbId === imdbId ? { ...e, count: left } : e).filter(e => e.count > 0));
  return hint;
}

/**
 * POST /api/admin/titles/:imdbId/hints  { refId, startMs, action: "accept" | "dismiss", category, endMs? }
 * "accept" turns the hint into a confirmed scene on the copy it was found on (with
 * that copy's fingerprint, so every copy gets it at the right time); "dismiss" drops it.
 */
router.post('/admin/titles/:imdbId/hints', requireAdmin, express.json({ limit: '2kb' }), async (req, res) => {
  const { imdbId } = req.params;
  const { refId, action } = req.body || {};
  const startMs = Number(req.body && req.body.startMs);
  if (typeof refId !== 'string' || !Number.isInteger(startMs)) return res.status(400).json({ error: 'Bad hint' });
  const hint = await removeHint(imdbId, refId, startMs);
  if (!hint) return res.status(404).json({ error: 'This hint is gone (already handled?)' });
  if (action !== 'accept') return res.json({ message: 'Dismissed' });
  const category = VALID_CATEGORIES.includes(req.body.category) ? req.body.category : 'sex';
  const kissing = req.body.kissing === true;
  const endMs = Number.isInteger(Number(req.body.endMs)) && Number(req.body.endMs) > hint.startMs ? Number(req.body.endMs) : hint.endMs;
  const ref = await db.getTimingRef(refId);
  const segment = {
    startMs: hint.startMs,
    endMs,
    category,
    subcategory: category,
    severity: kissing ? 'low' : 'high',
    channel: 'both',
    comment: (kissing ? 'Kissing' : category === 'sex' ? 'Sex scene' : category) + (hint.notes.includes('AI') ? ' (found by the AI picture check)' : ' (from hearing-impaired subtitles: ' + hint.notes.join(', ').slice(0, 80) + ')'),
    contributor: 'admin:hint',
    status: 'approved',
    refId: ref ? refId : null,
    durationMs: ref && ref.durationMs ? ref.durationMs : null,
  };
  const saved = await db.addSegment(imdbId, segment);
  if (saved) await logDecision(imdbId, { ...segment, id: saved.id }, 'new', 'approved', 'admin:hint');
  await cache.invalidateTitle?.(imdbId);
  res.status(201).json({ message: 'Scene added and confirmed for everyone', segment: publicSegment(saved) });
});

/* ------------------------------------------------------------------ */
/* Crash reports (sent by apps whose viewer turned this on)            */
/* ------------------------------------------------------------------ */

const REPORTS_KEY = 'crashReports';
const MAX_REPORTS = 100;
const MAX_REPORT_CHARS = 20000;
// Per TV (its app id) where given. Sync reports, sent by a person from the timing
// panel, have their own allowance so automatic error reports can never use it up.
const errorReportLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20 });
const syncReportLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30 });
const reportLimiter = (req, res, next) =>
  ((req.body && req.body.kind) === 'sync' ? syncReportLimiter : errorReportLimiter)(req, res, next);

/**
 * POST /api/reports  { kind: "crash" | "error", text }
 * A crash or error report from an app whose viewer chose to send them. The
 * app removes web addresses first; the server also blanks any that remain.
 * Only the newest MAX_REPORTS are kept.
 */
router.post('/reports', express.json({ limit: '64kb' }), reportLimiter, async (req, res) => {
  const kind = ['crash', 'sync'].includes(req.body && req.body.kind) ? req.body.kind : 'error';
  const text = typeof (req.body && req.body.text) === 'string'
    ? req.body.text.slice(0, MAX_REPORT_CHARS).replace(/https?:\/\/[^\s"')]+/g, '[address removed]')
    : '';
  if (!text.trim()) return res.status(400).json({ error: 'Empty report' });
  try {
    const reports = (await db.getImportState(REPORTS_KEY)) || [];
    reports.unshift({
      id: crypto.randomBytes(6).toString('hex'),
      kind,
      receivedAt: new Date().toISOString(),
      app: contributorIdFor(req).slice(0, 8), // anonymous, to see if reports come from one TV
      text,
    });
    await db.setImportState(REPORTS_KEY, reports.slice(0, MAX_REPORTS));
    res.status(201).json({ message: 'Thank you, report received' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save report' });
  }
});

/** GET /api/admin/reports: the received reports, newest first. */
router.get('/admin/reports', requireAdmin, async (req, res) => {
  res.json({ reports: (await db.getImportState(REPORTS_KEY)) || [] });
});

/** DELETE /api/admin/reports: clear all reports. */
router.delete('/admin/reports', requireAdmin, async (req, res) => {
  await db.setImportState(REPORTS_KEY, []);
  res.json({ message: 'Reports cleared' });
});

/* ------------------------------------------------------------------ */
/* Starter add-ons (offered once by the app on a TV's first start)      */
/* ------------------------------------------------------------------ */

const STARTER_KEY = 'starterAddons';
const starter = require('../community/starterAddons');

/* ------------------------------------------------------------------ */
/* Chosen artwork (editors pick another poster or backdrop for everyone) */
/* ------------------------------------------------------------------ */

const ARTWORK_KEY = 'artwork';
const artwork = require('../community/artwork');

/** GET /api/artwork: every chosen poster and backdrop, { items: { tt123: { poster, background } } }. */
router.get('/artwork', async (req, res) => {
  const items = (await db.getImportState(ARTWORK_KEY)) || {};
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ items });
});

/** GET /api/editor/artwork/:imdbId/options: the pictures TMDB has for it (editors only). */
router.get('/editor/artwork/:imdbId/options', voteLimiter, async (req, res) => {
  const editor = await editorFor(req);
  if (!editor) return res.status(403).json({ error: 'Editor key required' });
  const options = await artwork.artworkOptions(req.params.imdbId).catch(() => null);
  if (!options) return res.status(404).json({ error: 'No pictures found for this title' });
  res.json(options);
});

/**
 * PUT /api/editor/artwork/:imdbId { poster?, background? }: an editor chooses another
 * poster and/or backdrop for everyone; null brings back the original. Only TMDB
 * picture addresses are accepted. Logged, like every editor decision.
 */
router.put('/editor/artwork/:imdbId', voteLimiter, express.json({ limit: '2kb' }), async (req, res) => {
  const editor = await editorFor(req);
  if (!editor) return res.status(403).json({ error: 'Editor key required' });
  const imdbId = String(req.params.imdbId).split(':')[0];
  if (!/^tt\d+$/.test(imdbId)) return res.status(400).json({ error: 'Invalid id' });
  const body = req.body || {};
  const items = (await db.getImportState(ARTWORK_KEY)) || {};
  const current = { ...(items[imdbId] || {}) };
  for (const field of ['poster', 'background']) {
    if (!(field in body)) continue;
    if (body[field] === null) { delete current[field]; continue; }
    if (!artwork.isTmdbImage(body[field])) return res.status(400).json({ error: `The ${field} must be a TMDB picture` });
    current[field] = body[field];
  }
  if (current.poster || current.background) {
    items[imdbId] = { ...current, by: editor.name, at: new Date().toISOString() };
  } else {
    delete items[imdbId];
  }
  await db.setImportState(ARTWORK_KEY, items);
  const what = Object.keys(body).filter(k => k === 'poster' || k === 'background').join(' and ') || 'artwork';
  await logDecision(imdbId, { id: '-', startMs: 0, endMs: 0, category: 'artwork' }, 'original',
    items[imdbId] ? `chose another ${what}` : 'original pictures', `editor:${editor.name}`);
  res.json({ item: items[imdbId] || null });
});

/**
 * GET /api/not-for-children: IMDb ids children's profiles leave out of the Nuvio
 * Clean rows: films with strong sexual content that TMDB tags as erotic, plus the
 * editors' choices (src/community/childrenFilter.js).
 */
const childrenFilter = require('../community/childrenFilter');
const editing = require('../community/editing');
router.get('/not-for-children', async (req, res) => {
  try {
    const ids = await childrenFilter.notForChildren(db);
    childrenFilter.checkNewTitles(db).catch(() => {}); // newly flagged films, in the background
    res.set('Cache-Control', 'public, max-age=600');
    res.json({ ids });
  } catch (err) {
    res.status(500).json({ error: 'Failed to list titles' });
  }
});

/**
 * PUT /api/editor/children/:imdbId { choice: "hide" | "show" | null }: an editor
 * decides whether children's profiles see a film in the rows (null = automatic).
 */
router.put('/editor/children/:imdbId', voteLimiter, express.json({ limit: '1kb' }), async (req, res) => {
  const editor = await editorFor(req);
  if (!editor) return res.status(403).json({ error: 'Editor key required' });
  const imdbId = String(req.params.imdbId).split(':')[0];
  if (!/^tt\d+$/.test(imdbId)) return res.status(400).json({ error: 'Invalid id' });
  const choice = req.body && req.body.choice;
  if (![null, 'hide', 'show'].includes(choice ?? null)) return res.status(400).json({ error: 'Invalid choice' });
  const item = await childrenFilter.setChoice(db, imdbId, choice ?? null, editor.name);
  const label = choice === 'hide' ? 'not for children' : choice === 'show' ? 'fine for children' : 'children: automatic';
  await logDecision(imdbId, { id: '-', startMs: 0, endMs: 0, category: 'children' }, 'automatic', label, `editor:${editor.name}`);
  res.json({ item });
});

/**
 * GET /api/editor/editing: ids of films editors are still marking (kept out of the
 * rows until finished, src/community/editing.js). Editors only.
 */
router.get('/editor/editing', voteLimiter, async (req, res) => {
  const editor = await editorFor(req);
  if (!editor) return res.status(403).json({ error: 'Editor key required' });
  res.json({ ids: [...(await editing.editingIds(db))], blocked: [...(await editing.blockedIds(db))] });
});

/** PUT /api/editor/editing/:imdbId { editing: true | false }: still marking, or finished. */
router.put('/editor/editing/:imdbId', voteLimiter, express.json({ limit: '1kb' }), async (req, res) => {
  const editor = await editorFor(req);
  if (!editor) return res.status(403).json({ error: 'Editor key required' });
  const imdbId = String(req.params.imdbId).split(':')[0];
  if (!/^tt\d+$/.test(imdbId)) return res.status(400).json({ error: 'Invalid id' });
  const still = !!(req.body && req.body.editing);
  await editing.setEditing(db, imdbId, still, editor.name);
  await logDecision(imdbId, { id: '-', startMs: 0, endMs: 0, category: 'marking' },
    still ? 'finished' : 'still marking', still ? 'still marking' : 'finished', `editor:${editor.name}`);
  res.json({ editing: still });
});

/**
 * PUT /api/editor/blocked/:imdbId { blocked: true | false }: an editor keeps a film or
 * show out of every CleanStream row, even when its scenes are confirmed (its scenes
 * are still skipped when someone plays it). Logged.
 */
router.put('/editor/blocked/:imdbId', voteLimiter, express.json({ limit: '1kb' }), async (req, res) => {
  const editor = await editorFor(req);
  if (!editor) return res.status(403).json({ error: 'Editor key required' });
  const imdbId = String(req.params.imdbId).split(':')[0];
  if (!/^tt\d+$/.test(imdbId)) return res.status(400).json({ error: 'Invalid id' });
  const blocked = !!(req.body && req.body.blocked);
  await editing.setBlocked(db, imdbId, blocked, editor.name);
  await logDecision(imdbId, { id: '-', startMs: 0, endMs: 0, category: 'rows' },
    blocked ? 'in the rows' : 'hidden from the rows', blocked ? 'hidden from the rows' : 'in the rows', `editor:${editor.name}`);
  res.json({ blocked });
});

/** GET /api/starter-addons: the add-ons the app offers new viewers ({ name, url }). Public. */
router.get('/starter-addons', async (req, res) => {
  const list = (await db.getImportState(STARTER_KEY)) || [];
  res.set('Cache-Control', 'public, max-age=600');
  // Checked again on the way out, so a key can never leave through this list
  res.json({ addons: list.filter(a => a && a.url && !starter.starterUrlProblem(a.url)).map(({ name, url }) => ({ name, url })) });
});

/** GET /api/admin/starter-addons: the current list. */
router.get('/admin/starter-addons', requireAdmin, async (req, res) => {
  res.json({ addons: (await db.getImportState(STARTER_KEY)) || [] });
});

/**
 * PUT /api/admin/starter-addons { urls: [...] }: replace the list. Addresses that
 * carry settings or anything like a key are refused, and each add-on must load.
 */
router.put('/admin/starter-addons', requireAdmin, express.json({ limit: '16kb' }), async (req, res) => {
  const urls = Array.isArray(req.body && req.body.urls) ? req.body.urls.slice(0, 50) : [];
  const { addons, problems } = await starter.checkStarterList(urls);
  await db.setImportState(STARTER_KEY, addons);
  res.json({ addons, problems });
});

/** GET /api/admin/editors: trusted editors (names only, never keys). */
router.get('/admin/editors', requireAdmin, async (req, res) => {
  const editors = await listEditors();
  res.json({ editors: editors.map(({ id, name, createdAt }) => ({ id, name, createdAt })) });
});

/** POST /api/admin/editors { name }: create an editor; the key is shown only in this answer. */
router.post('/admin/editors', requireAdmin, express.json({ limit: '1kb' }), async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'Give the editor a name' });
  const key = crypto.randomBytes(24).toString('base64url');
  const editor = { id: crypto.randomBytes(6).toString('hex'), name, keyHash: hashKey(key), createdAt: new Date().toISOString() };
  const editors = await listEditors();
  editors.push(editor);
  await db.setImportState(EDITORS_KEY, editors);
  res.status(201).json({ id: editor.id, name, key });
});

/** DELETE /api/admin/editors/:id: the key stops working at once. */
router.delete('/admin/editors/:id', requireAdmin, async (req, res) => {
  const editors = await listEditors();
  const left = editors.filter(e => e.id !== req.params.id);
  if (left.length === editors.length) return res.status(404).json({ error: 'Editor not found' });
  await db.setImportState(EDITORS_KEY, left);
  res.json({ message: 'Editor removed' });
});

module.exports = router;
module.exports.parseConfig = parseConfig;
module.exports.validateSegment = validateSegment;
module.exports.refsAgree = refsAgree;
module.exports.agreedCorrections = agreedCorrections;
