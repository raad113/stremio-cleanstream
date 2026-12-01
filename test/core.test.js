/**
 * Core tests: filter levels, community voting rules, input validation and
 * JSON storage. Run with: npm test
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Use a throwaway data folder so tests never touch the bundled data
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanstream-test-'));
process.env.CLEANSTREAM_DATA_DIR = tmp;
delete process.env.DATABASE_URL;

const { meetsFilterLevel, isDisputed, generateSkips } = require('../src/utils/skipGenerator');
const { validateSegment, parseConfig } = require('../src/api/routes');
const jsonDb = require('../src/database/jsonStorage');

test('"high" is the strictest filter level', () => {
  assert.strictEqual(meetsFilterLevel('low', 'high'), true);
  assert.strictEqual(meetsFilterLevel('medium', 'high'), true);
  assert.strictEqual(meetsFilterLevel('low', 'medium'), false);
  assert.strictEqual(meetsFilterLevel('medium', 'medium'), true);
  assert.strictEqual(meetsFilterLevel('medium', 'low'), false);
  assert.strictEqual(meetsFilterLevel('high', 'low'), true);
  assert.strictEqual(meetsFilterLevel('high', 'off'), false);
});

test('segments with 3+ net downvotes are disputed', () => {
  assert.strictEqual(isDisputed({ votes: { up: 1, down: 3 } }), false);
  assert.strictEqual(isDisputed({ votes: { up: 1, down: 4 } }), true);
  assert.strictEqual(isDisputed({}), false);
});

test('content ids are validated (no path traversal)', () => {
  assert.ok(jsonDb.isValidContentId('tt0120338'));
  assert.ok(jsonDb.isValidContentId('tt0944947:1:2'));
  assert.ok(!jsonDb.isValidContentId('../../etc/passwd'));
  assert.ok(!jsonDb.isValidContentId('tt123/../x'));
  assert.strictEqual(jsonDb.getFilters('../secret'), null);
});

test('contributed segments are validated', () => {
  const ok = validateSegment({ startMs: 0, endMs: 5000, category: 'violence', severity: 'high' });
  assert.ok(ok.segment, 'a segment starting at 0 ms is valid');
  assert.ok(validateSegment({ startMs: 5000, endMs: 1000, category: 'violence', severity: 'high' }).error);
  assert.ok(validateSegment({ startMs: 0, endMs: 5000, category: 'bogus', severity: 'high' }).error);
  assert.ok(validateSegment({ startMs: 0, endMs: 3 * 60 * 60 * 1000, category: 'sex', severity: 'low' }).error);
  assert.strictEqual(validateSegment({ startMs: 0, endMs: 1, category: 'sex', severity: 'low', comment: 'x'.repeat(500) }).segment.comment.length, 200);
});

test('config can come from JSON or single query params', () => {
  assert.strictEqual(parseConfig({ config: '{"fear":"high"}' }).fear, 'high');
  assert.strictEqual(parseConfig({ language: 'medium' }).language, 'medium');
  assert.strictEqual(parseConfig({}).violence, 'medium');
});

test('JSON storage: add, vote once, change vote, and hide disputed', async () => {
  const id = 'tt0944947:1:2';
  // Unconfirmed by default; this test is about votes on a confirmed segment
  const seg = jsonDb.addSegment(id, { startMs: 1000, endMs: 4000, category: 'violence', severity: 'high', channel: 'both', status: 'approved' });
  assert.ok(fs.existsSync(path.join(tmp, 'tt0944947_1_2.json')), 'episode file name is OS-safe');

  assert.deepStrictEqual(jsonDb.voteSegment(id, seg.id, 'down', 'v1'), { success: true, changed: false });
  assert.strictEqual(jsonDb.voteSegment(id, seg.id, 'down', 'v1').reason, 'already_voted');
  assert.strictEqual(jsonDb.voteSegment(id, seg.id, 'up', 'v1').changed, true);

  let skips = await generateSkips(id, { violence: 'high' });
  assert.strictEqual(skips.length, 1);
  assert.deepStrictEqual(skips[0].sourceIds, [seg.id]);

  for (const v of ['a', 'b', 'c', 'd']) jsonDb.voteSegment(id, seg.id, 'down', v);
  skips = await generateSkips(id, { violence: 'high' });
  assert.strictEqual(skips.length, 0, 'disputed segment is no longer served');
});

test('segments without a status are unconfirmed, and imported data does not confirm a mark', () => {
  const trust = require('../src/community/trust');
  assert.strictEqual(trust.statusOf({}), 'pending');
  const imported = { startMs: 1000, endMs: 5000, category: 'sex', status: 'pending' };
  const mark = { startMs: 1100, endMs: 5100, category: 'sex', contributorHash: 'a', connectionHash: 'x' };
  assert.strictEqual(trust.decideNewStatus(mark, null, [imported]).status, 'pending');
  const other = { ...imported, contributorHash: 'b', connectionHash: 'y' };
  assert.strictEqual(trust.decideNewStatus(mark, null, [other]).status, 'approved');
});

test('bundled data is present', () => {
  const dir = path.join(__dirname, '../data/filters');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  assert.ok(files.length >= 370, `expected the imported titles, found ${files.length}`);
});

test('MCF timestamps accept every WebVTT form', () => {
  const { parseTimestamp } = require('../src/utils/mcf');
  assert.strictEqual(parseTimestamp('00:00:10.000'), 10000);
  assert.strictEqual(parseTimestamp('0:00:10.000'), 10000);
  assert.strictEqual(parseTimestamp('01:10.500'), 70500);
  assert.strictEqual(parseTimestamp('1:02:03.004'), 3723004);
});

test('poster badge renders onto an image', async () => {
  const sharp = require('sharp');
  const { badgeSvg } = require('../src/utils/posterBadge');
  const out = await sharp({ create: { width: 500, height: 750, channels: 3, background: '#123456' } })
    .composite([{ input: badgeSvg('12 skips'), top: 0, left: 0 }])
    .jpeg()
    .toBuffer();
  const meta = await sharp(out).metadata();
  assert.strictEqual(meta.width, 500);
  assert.strictEqual(meta.height, 750);
  // The badge band (bottom) is green, the top is the original colour
  const { data } = await sharp(out).extract({ left: 250, top: 700, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[1] > data[0] && data[1] > 90, 'bottom band should be green');
});

test('digital release status from TMDB release dates', () => {
  const { digitalStatusFromReleases, digitalTagText } = require('../src/utils/digitalRelease');
  const now = new Date('2026-11-23T00:00:00Z');
  const rel = (region, type, date) => ({ iso_3166_1: region, release_dates: [{ type, release_date: date }] });

  const out = digitalStatusFromReleases([rel('US', 3, '2026-08-01'), rel('US', 4, '2026-10-10')], now, 'US');
  assert.deepStrictEqual(out, { status: 'digital', date: '2026-10-10' });
  assert.strictEqual(digitalTagText(out, now), 'DIGITAL');

  const soon = digitalStatusFromReleases([rel('US', 3, '2026-11-01'), rel('US', 4, '2026-12-12')], now, 'US');
  assert.deepStrictEqual(soon, { status: 'upcoming', date: '2026-12-12' });
  assert.strictEqual(digitalTagText(soon, now), 'DIGITAL 12 DEC');

  const cinema = digitalStatusFromReleases([rel('US', 3, '2026-11-10')], now, 'US');
  assert.strictEqual(digitalTagText(cinema, now), 'IN CINEMAS');

  const old = digitalStatusFromReleases([rel('US', 3, '1997-12-19')], now, 'US');
  assert.strictEqual(old.status, 'digital');
});

test('ready-made collection passes the same checks as Nuvio import', () => {
  const { buildCollection, ADDON_ID } = require('../src/collection/buildCollection');
  const { manifest } = require('../src/addon/manifest');
  const { presetNames } = require('../src/utils/tmdbDiscover');
  const collections = buildCollection();
  assert.ok(Array.isArray(collections) && collections.length > 0);

  const folderIds = new Set();
  const catalogIds = new Set(manifest.catalogs.map(c => `${c.type}:${c.id}`));
  for (const c of collections) {
    assert.ok(c.id && c.title && Array.isArray(c.folders), `collection ${c.title}`);
    for (const f of c.folders) {
      assert.ok(f.id && f.title && Array.isArray(f.sources) && f.sources.length, `folder ${f.title}`);
      assert.ok(['POSTER', 'LANDSCAPE', 'SQUARE'].includes(f.tileShape));
      assert.ok(!folderIds.has(f.id), `duplicate folder id ${f.id}`);
      folderIds.add(f.id);
      for (const s of f.sources) {
        if (s.provider === 'addon') {
          assert.strictEqual(s.addonId, ADDON_ID);
          assert.ok(catalogIds.has(`${s.type}:${s.catalogId}`), `unknown catalog ${s.type}:${s.catalogId}`);
          if (s.catalogId === 'cleanstream-discover') assert.ok(presetNames(s.type).includes(s.genre), `unknown row ${s.genre}`);
        } else {
          assert.strictEqual(s.provider, 'trakt');
          assert.ok(Number.isInteger(s.traktListId));
          assert.ok(['MOVIE', 'TV'].includes(s.mediaType));
        }
      }
    }
  }
  const json = JSON.stringify(collections);
  assert.ok(!/erotic/i.test(json), 'adult list must not be included');
});

test('trust rules: new skips are pending until another viewer confirms', () => {
  const trust = require('../src/community/trust');
  const mine = { startMs: 60000, endMs: 90000, category: 'sex', contributorHash: 'A' };

  // A first-time contributor's skip waits for confirmation
  assert.strictEqual(trust.decideNewStatus(mine, null, []).status, 'pending');

  // A matching mark by someone else confirms both
  const theirs = { id: 's1', startMs: 62000, endMs: 91000, category: 'sex', contributorHash: 'B', status: 'pending' };
  const d = trust.decideNewStatus(mine, null, [theirs]);
  assert.strictEqual(d.status, 'approved');
  assert.deepStrictEqual(d.corroborates.map(s => s.id), ['s1']);

  // The same person marking twice does not confirm their own skip
  assert.strictEqual(trust.decideNewStatus(mine, null, [{ ...theirs, contributorHash: 'A' }]).status, 'pending');

  // Stretching a short real scene into a long cut does not count as a match
  const stretched = { startMs: 0, endMs: 240000, category: 'sex', contributorHash: 'C' };
  assert.strictEqual(trust.decideNewStatus(stretched, null, [theirs]).status, 'pending');

  // Trusted contributors apply straight away; blocked ones are refused
  assert.strictEqual(trust.decideNewStatus(mine, { approved: 5, rejected: 0 }, []).status, 'approved');
  assert.ok(trust.checkLimits(mine, { blocked: true }, []));

  // Limits: new contributors max 4 minutes per skip
  assert.ok(trust.checkLimits({ ...mine, endMs: 60000 + 5 * 60000 }, null, []));
  assert.strictEqual(trust.checkLimits(mine, null, []), null);
});

test('trust rules: votes confirm or reject, and repeat offenders are blocked', () => {
  const trust = require('../src/community/trust');
  assert.strictEqual(trust.statusAfterVotes({ status: 'pending', votes: { up: 2, down: 0 } }), 'approved');
  // A confirmed skip reported wrong goes back to unconfirmed; an unconfirmed one is rejected
  assert.strictEqual(trust.statusAfterVotes({ status: 'approved', votes: { up: 0, down: 3 } }), 'pending');
  // Votes alone never reject: a disputed skip stays unconfirmed for the admin to decide
  assert.strictEqual(trust.statusAfterVotes({ status: 'pending', votes: { up: 0, down: 3 } }), null);
  assert.strictEqual(trust.statusAfterVotes({ status: 'pending', votes: { up: 0, down: 9 } }), null);
  assert.strictEqual(trust.statusAfterVotes({ status: 'pending', votes: { up: 1, down: 1 } }), null);

  let c = null;
  for (let i = 0; i < 5; i++) c = trust.contributorAfterDecision(c, 'rejected');
  assert.strictEqual(c.blocked, true);
});

test('VideoSkip .skp files are converted to CleanStream skips', () => {
  const { parseSkp } = require('../src/importers/videoskip');
  const sample = `-1:59:59.95
nudity video 3 (naked breasts)0:36:21.23

0:35:30.95 --> 0:35:55.71
nudity video 3 (naked breasts)0:36:21.23

0:40:05.09 --> 0:40:21.62
sex 2 (passionate kissing)

0:50:00.00 --> 0:50:01.50
profane word 2 (f-word)

1:01:02.04
Bill Murray's hand comes onto the screen from the right side.

1:10:00.00 --> 1:10:05.00
logo wave (screenshot note)
`;
  const segs = parseSkp(sample);
  assert.strictEqual(segs.length, 3);
  assert.deepStrictEqual(segs[0], {
    startMs: 2130950, endMs: 2155710, category: 'nudity', subcategory: 'nudity',
    severity: 'high', channel: 'both', comment: 'naked breasts',
  });
  assert.strictEqual(segs[1].category, 'sex');
  assert.strictEqual(segs[1].severity, 'medium');
  assert.strictEqual(segs[2].category, 'language');
  assert.strictEqual(segs[2].channel, 'audio');
});

test('VideoSkip parser reads every bundled .skp file without errors', () => {
  const fs = require('fs');
  const path = require('path');
  const { parseSkp } = require('../src/importers/videoskip');
  const dir = path.join(__dirname, '../data/videoskip-imports');
  let total = 0;
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.skp'))) {
    total += parseSkp(fs.readFileSync(path.join(dir, f), 'utf8')).length;
  }
  assert.ok(total > 1000, `expected many skips from bundled files, got ${total}`);
});

test('daily import runs at the configured hour', () => {
  const { msUntilNextRun } = require('../src/community/dailyImport');
  const now = new Date('2026-11-24T02:00:00Z');
  assert.strictEqual(msUntilNextRun(3, now), 77 * 60 * 1000);
  assert.strictEqual(msUntilNextRun(1, now), (23 * 60 + 17) * 60 * 1000);
});

test('upcoming release: only titles that are not out yet get a date', () => {
  const { movieUpcomingFromReleases } = require('../src/utils/digitalRelease');
  const now = new Date('2026-11-24');
  const R = (type, date, country = 'US') => ({ iso_3166_1: country, release_dates: [{ type, release_date: date }] });
  assert.deepStrictEqual(movieUpcomingFromReleases([R(3, '2026-12-19')], now), { kind: 'release', date: '2026-12-19' });
  assert.deepStrictEqual(movieUpcomingFromReleases([R(3, '2026-11-01'), R(4, '2026-12-10')], now), { kind: 'digital', date: '2026-12-10' });
  assert.deepStrictEqual(movieUpcomingFromReleases([R(3, '2026-11-01')], now), { kind: 'cinema', date: null });
  assert.strictEqual(movieUpcomingFromReleases([R(3, '2020-01-01'), R(4, '2020-03-01')], now), null);
});

test('timing corrections are shared only when two connections agree', () => {
  const { agreedCorrections } = require('../src/api/routes');
  assert.deepStrictEqual(agreedCorrections([{ refId: 'a', offsetMs: -6000, device: 'x' }]), []);
  assert.deepStrictEqual(agreedCorrections([
    { refId: 'a', offsetMs: -6000, device: 'x' },
    { refId: 'a', offsetMs: -5500, device: 'y' },
    { refId: 'a', offsetMs: 290000, device: 'z' },
  ]), [{ refId: 'a', offsetMs: -5500 }]);
  // The same connection twice does not count as agreement
  assert.deepStrictEqual(agreedCorrections([
    { refId: 'a', offsetMs: 5000, device: 'x' },
    { refId: 'a', offsetMs: 5000, device: 'x' },
  ]), []);
});

test('fingerprints agree only for the same timing', () => {
  const { refsAgree } = require('../src/api/routes');
  const cues = Array.from({ length: 100 }, (_, i) => [i * 7000 + (i % 3) * 900, i * 7000 + 2000]);
  const jittered = { cues: cues.map(([s, e], i) => [s + (i % 2 ? 150 : -150), e]) };
  const shifted = { cues: cues.map(([s, e]) => [s + 3000, e + 3000]) };
  assert.strictEqual(refsAgree({ cues }, jittered), true);
  assert.strictEqual(refsAgree({ cues }, shifted), false);
});

test('release tags follow the viewer region and ignore festival premieres', () => {
  const { movieUpcomingFromReleases } = require('../src/utils/digitalRelease');
  const now = new Date('2026-11-29T12:00:00Z');
  const rel = (iso, list) => ({ iso_3166_1: iso, release_dates: list.map(([type, date]) => ({ type, release_date: date })) });
  // Festival premiere in France and a release in Germany already, US cinemas next month
  const notOutHere = [rel('FR', [[1, '2026-09-01']]), rel('DE', [[3, '2026-11-01']]), rel('US', [[3, '2026-12-19']])];
  assert.deepStrictEqual(movieUpcomingFromReleases(notOutHere, now, 'US'), { kind: 'release', date: '2026-12-19' });
  // In US cinemas, digital only abroad so far: still "in cinemas" here
  const inCinemas = [rel('US', [[3, '2026-11-10']]), rel('GB', [[4, '2026-11-20']])];
  assert.deepStrictEqual(movieUpcomingFromReleases(inCinemas, now, 'US'), { kind: 'cinema', date: null });
  // US digital date ahead
  const digitalSoon = [rel('US', [[3, '2026-10-01'], [4, '2026-12-05']])];
  assert.deepStrictEqual(movieUpcomingFromReleases(digitalSoon, now, 'US'), { kind: 'digital', date: '2026-12-05' });
  // Only a festival premiere so far, no other dates: not out, date unknown
  assert.strictEqual(movieUpcomingFromReleases([rel('CA', [[1, '2026-09-10']])], now, 'US'), null);
  // Out on digital in the US: nothing to show
  assert.strictEqual(movieUpcomingFromReleases([rel('US', [[3, '2026-06-01'], [4, '2026-08-01']])], now, 'US'), null);
});

test('imported nudity filed as sex is recognised, sexual or unclear scenes are not', () => {
  const { looksLikeNudity, fixImportedCategory } = require('../src/utils/categoryRules');
  for (const c of ['male rear nudity', 'topless females', 'frontal male nudity', 'glimpse of breast']) assert.ok(looksLikeNudity(c), c);
  for (const c of ['Sex scene between a man and woman with nudity.', 'implied nudity', 'A boy makes a comment about nude beaches', '"butt"', 'he presses her breast', 'no clear nudity']) assert.ok(!looksLikeNudity(c), c);
  assert.strictEqual(fixImportedCategory('sex', 'male rear nudity'), 'nudity');
  assert.strictEqual(fixImportedCategory('violence', 'male rear nudity'), 'violence');
});

test('JSON storage: a title can be reset to new skips (Reset to source)', () => {
  const id = 'tt0000777';
  jsonDb.addSegment(id, { startMs: 1000, endMs: 4000, category: 'sex', severity: 'low', channel: 'both', comment: 'my mark', status: 'approved', refId: 'abcdabcdabcdabcd' });
  const added = jsonDb.resetTitleSegments(id, [
    { startMs: 2000, endMs: 3000, category: 'nudity', severity: 'medium', channel: 'both', comment: 'male rear nudity', status: 'pending' },
  ]);
  assert.strictEqual(added, 1);
  const segs = jsonDb.getFilters(id).segments;
  assert.strictEqual(segs.length, 1);
  assert.strictEqual(segs[0].comment, 'male rear nudity');
  assert.strictEqual(segs[0].status, 'pending');
  assert.ok(!segs[0].refId);
});

test('disputed skips and which unconfirmed skips children skip', () => {
  const trust = require('../src/community/trust');
  assert.strictEqual(trust.isDisputed({ votes: { up: 0, down: 3 } }), true);
  assert.strictEqual(trust.isDisputed({ votes: { up: 1, down: 3 } }), false);
  assert.strictEqual(trust.isDisputed({}), false);
  // Imported scenes count for children; a viewer's own mark waits for a second viewer or an editor
  assert.strictEqual(trust.countsForChildren({ contributor: 'videoskip' }), true);
  assert.strictEqual(trust.countsForChildren({ contributorHash: 'abc123' }), false);
});

test('"Marked, not confirmed yet" lists films with viewers\' unconfirmed marks only', () => {
  const marked = 'tt7700001';
  const imported = 'tt7700002';
  const confirmed = 'tt7700003';
  jsonDb.addSegment(marked, { startMs: 1000, endMs: 4000, category: 'sex', severity: 'low', channel: 'both', status: 'pending', contributorHash: 'viewer1' });
  jsonDb.addSegment(imported, { startMs: 1000, endMs: 4000, category: 'sex', severity: 'low', channel: 'both', status: 'pending' });
  jsonDb.addSegment(confirmed, { startMs: 1000, endMs: 4000, category: 'sex', severity: 'low', channel: 'both', status: 'approved', contributorHash: 'viewer2' });
  const ids = jsonDb.listMarkedTitles({}).map(t => t.imdbId);
  assert.ok(ids.includes(marked));
  assert.ok(!ids.includes(imported)); // imported data waits too, but nobody marked it
  assert.ok(!ids.includes(confirmed));
  assert.strictEqual(jsonDb.listMarkedTitles({}).find(t => t.imdbId === marked).segmentCount, 1);
});

test('title names and years for films and episodes viewers marked first', () => {
  const { infoFromTmdbFind, infoFromCinemeta, yearOf } = require('../src/utils/titleInfo');
  assert.deepStrictEqual(
    infoFromTmdbFind({ movie_results: [{ title: ' Paddington 2 ', release_date: '2017-11-10' }] }, 'tt4468740'),
    { title: 'Paddington 2', year: 2017, type: 'movie' });
  // Episodes get the show's name in the "Show - S1E2" form the TV row reads
  assert.deepStrictEqual(
    infoFromTmdbFind({ tv_results: [{ name: 'Bluey', first_air_date: '2018-10-01' }] }, 'tt7678620:2:5'),
    { title: 'Bluey - S2E5', year: 2018, type: 'episode' });
  assert.strictEqual(infoFromTmdbFind({ movie_results: [] }, 'tt0000001'), null);
  assert.strictEqual(infoFromTmdbFind(null, 'tt0000001'), null);
  assert.deepStrictEqual(
    infoFromCinemeta({ meta: { name: 'Up', releaseInfo: '2009' } }, 'tt1049413'),
    { title: 'Up', year: 2009, type: 'movie' });
  assert.strictEqual(infoFromCinemeta({ meta: { name: '' } }, 'tt1049413'), null);
  assert.strictEqual(yearOf('2019–2023'), 2019);
  assert.strictEqual(yearOf('soon'), null);
  assert.strictEqual(yearOf('0001'), null);
});

test('titles without a name are found for the lookup', () => {
  jsonDb.addSegment('tt7700010', { startMs: 1000, endMs: 4000, category: 'sex', severity: 'low', channel: 'both', status: 'pending', contributorHash: 'viewer1' });
  assert.ok(jsonDb.listUnnamedTitles({}).includes('tt7700010'));
});

test('starter add-ons: only plain addresses, never one that carries settings or a key', async () => {
  const { starterUrlProblem, manifestUrl, checkStarterList } = require('../src/community/starterAddons');
  // Plain addresses are fine
  assert.strictEqual(starterUrlProblem('https://v3-cinemeta.strem.io/manifest.json'), null);
  assert.strictEqual(starterUrlProblem('https://opensubtitles-v3.strem.io/manifest.json'), null);
  assert.strictEqual(starterUrlProblem('https://example.org/stremio/manifest.json'), null);
  // Settings or keys in the address are refused
  assert.ok(starterUrlProblem('https://torrentio.strem.fun/realdebrid=ABC123|qualityfilter=4k/manifest.json'));
  assert.ok(starterUrlProblem('https://aiometadata.example/stremio/6f1c2a9e-4b7d-4c1a-9f3e-2d8b7a6c5e4f/manifest.json'));
  assert.ok(starterUrlProblem('https://addon.example/eyJ0bWRiS2V5IjoiYWJjIn0/manifest.json'));
  assert.ok(starterUrlProblem('https://addon.example/manifest.json?apikey=abc'));
  assert.ok(starterUrlProblem('https://addon.example/%7B%22key%22%3A%22abc%22%7D/manifest.json'));
  assert.ok(starterUrlProblem('https://user:pass@addon.example/manifest.json'));
  assert.ok(starterUrlProblem('http://addon.example/manifest.json'));
  assert.ok(starterUrlProblem('not an address'));
  assert.strictEqual(manifestUrl('https://addon.example/'), 'https://addon.example/manifest.json');
  // The list keeps only add-ons that load, without duplicates
  const result = await checkStarterList([
    'https://v3-cinemeta.strem.io/manifest.json',
    'https://v3-cinemeta.strem.io',
    'https://down.example/manifest.json',
    'https://torrentio.strem.fun/realdebrid=ABC/manifest.json',
  ], { loadName: async url => (url.includes('cinemeta') ? 'Cinemeta' : null) });
  assert.deepStrictEqual(result.addons, [{ name: 'Cinemeta', url: 'https://v3-cinemeta.strem.io/manifest.json' }]);
  assert.strictEqual(result.problems.length, 2);
});

test('"Not confirmed yet" lists films with no confirmed scene, imported ones too', () => {
  const imported = 'tt7700021';
  const mixed = 'tt7700022';
  jsonDb.addSegment(imported, { startMs: 1000, endMs: 4000, category: 'nudity', severity: 'high', channel: 'both', status: 'pending' });
  jsonDb.addSegment(mixed, { startMs: 1000, endMs: 4000, category: 'nudity', severity: 'high', channel: 'both', status: 'pending' });
  jsonDb.addSegment(mixed, { startMs: 9000, endMs: 12000, category: 'sex', severity: 'high', channel: 'both', status: 'approved' });
  const ids = jsonDb.listUnconfirmedTitles({}).map(t => t.imdbId);
  assert.ok(ids.includes(imported));
  assert.ok(!ids.includes(mixed)); // has a confirmed scene: in the other rows already
});

test('new digital releases: newest digital release first, undated ones after', () => {
  const { sortByDigitalDate } = require('../src/utils/digitalRelease');
  const sorted = sortByDigitalDate([
    { imdbId: 'popularOld', digitalDate: '2026-11-01' },
    { imdbId: 'undated', digitalDate: null },
    { imdbId: 'brandNew', digitalDate: '2026-11-28' },
    { imdbId: 'middle', digitalDate: '2026-11-15' },
  ]);
  assert.deepStrictEqual(sorted.map(m => m.imdbId), ['brandNew', 'middle', 'popularOld', 'undated']);
});

test('sensitive artwork: films with strong sexual content or nudity, shows by their id', () => {
  jsonDb.addSegment('tt7700031', { startMs: 1000, endMs: 4000, category: 'sex', severity: 'high', channel: 'both', status: 'pending' });
  jsonDb.addSegment('tt7700032', { startMs: 1000, endMs: 4000, category: 'sex', severity: 'low', channel: 'both', status: 'pending' });
  jsonDb.addSegment('tt7700033:1:2', { startMs: 1000, endMs: 4000, category: 'nudity', severity: 'medium', channel: 'both', status: 'approved' });
  jsonDb.addSegment('tt7700034', { startMs: 1000, endMs: 4000, category: 'nudity', severity: 'high', channel: 'both', status: 'rejected' });
  const ids = jsonDb.listSensitiveArtworkIds();
  assert.ok(ids.includes('tt7700031'));
  assert.ok(!ids.includes('tt7700032')); // kissing only
  assert.ok(ids.includes('tt7700033')); // the show, from its episode
  assert.ok(!ids.includes('tt7700034')); // rejected
});

test('chosen artwork: only TMDB pictures, English and text-free first', () => {
  const { isTmdbImage, optionsFromTmdbImages } = require('../src/community/artwork');
  assert.ok(isTmdbImage('https://image.tmdb.org/t/p/w500/abcDEF123.jpg'));
  assert.ok(!isTmdbImage('https://evil.example/abcDEF123.jpg'));
  assert.ok(!isTmdbImage('https://image.tmdb.org/t/p/w500/../x.jpg'));
  assert.ok(!isTmdbImage(null));
  const options = optionsFromTmdbImages({
    posters: [
      { file_path: '/french111.jpg', iso_639_1: 'fr', vote_average: 9 },
      { file_path: '/english22.jpg', iso_639_1: 'en', vote_average: 5 },
      { file_path: '/textless3.jpg', iso_639_1: null, vote_average: 7 },
      { file_path: 'bad', iso_639_1: 'en' },
    ],
    backdrops: [{ file_path: '/backdrop44.jpg', iso_639_1: null }],
  });
  assert.deepStrictEqual(options.posters.map(p => p.url), [
    'https://image.tmdb.org/t/p/w500/english22.jpg',
    'https://image.tmdb.org/t/p/w500/textless3.jpg',
    'https://image.tmdb.org/t/p/w500/french111.jpg',
  ]);
  assert.strictEqual(options.backdrops[0].url, 'https://image.tmdb.org/t/p/w1280/backdrop44.jpg');
  assert.strictEqual(options.posters[0].preview, 'https://image.tmdb.org/t/p/w185/english22.jpg');
});

test('poster options: known badge texts only, band and digital switches', () => {
  const { posterOptions } = require('../src/utils/posterRender');
  assert.deepStrictEqual(posterOptions({ d: '4 skips', t: 'Up', band: '0' }), { detail: '4 skips', title: 'Up', band: false, withDigital: true });
  assert.strictEqual(posterOptions({ d: 'anything else' }).detail, 'Family-friendly skips');
  assert.strictEqual(posterOptions({ digital: '0' }).withDigital, false);
});
