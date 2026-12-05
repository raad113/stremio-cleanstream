# CleanStream (skip server for Nuvio Clean)

The server behind the Nuvio Clean Android TV app (repository
`raad113/nuviotv-clean`, see its CLAUDE.md for the app side). It stores which
scenes of each film to skip or mute, the viewers' votes and marks, timing
fingerprints, shared timing corrections, editor hints and crash/sync reports.
It also serves a Stremio add-on and the Nuvio Clean collection rows. The owner
works from a TV remote and a phone (Termux): explain things step by step.

## Working rules

- **Never** put the admin token, editor keys, `.env` values, the server's IP or
  passwords in chat, commits or docs. They live only in the server's `.env`.
  Don't commit `.env` or backups.
- Give times in Pacific time.
- Tests: `npm test` (Node's test runner, `test/*.test.js`). Run them before
  pushing. The admin page script lives in a template literal: after editing
  `src/admin/adminPage.js`, check it parses
  (`node -e "const {ADMIN_PAGE}=require('./src/admin/adminPage.js');new Function(ADMIN_PAGE.match(/<script>([\s\S]*)<\/script>/)[1])"`).
  Avoid `\n` and `\'` inside it.
- Branch `ccr-ec2cc868-lz49fa` is what the server runs.

## Deploying an update

On the server (log in with `ssh` first; the prompt must show `root@...`, not
Termux's `~ $`):

```
cd /opt/cleanstream && git pull && cd deploy && docker compose up -d --build
```

The build output should show `COPY . .` running (not CACHED) and the
`cleanstream-cleanstream-1` container "Recreated". Containers:
`cleanstream-cleanstream-1`, `cleanstream-postgres-1`, `cleanstream-redis-1`.
Logs: `cd /opt/cleanstream/deploy && docker compose logs cleanstream --tail 100`.

Automatic upkeep: `deploy/auto-maintain.sh` is installed as
`/usr/local/sbin/cleanstream-maintain` (cron, Sunday 04:17): database backup to
`/root/cleanstream-backups` (keeps 8), apt upgrade, container refresh for the
folders in `/etc/cleanstream-maintain.conf`, prune, reboot if needed.

## Code map

- `src/index.js`: Express app, startup jobs (one-time fixes recorded in
  ImportState, e.g. `fix.nudityCategory.v1`).
- `src/api/routes.js`: the API. Main parts:
  - `GET /api/skips/:imdbId?pending=1`: skips, unconfirmed scenes, timing
    corrections and dialogue anchors for the app.
  - `POST /api/contribute/:imdbId`, `POST /api/vote/:imdbId/:segmentId`
    (with `ref` fingerprint and `placed` times), `POST /api/timing/:imdbId`.
  - `POST /api/hints/:imdbId`: editor hints from hearing-impaired subtitles
    (`source: "subtitle"`) or the app's AI picture check (`source: "ai"`,
    kinds nudity/sex/kissing); kept per copy AND source (`src/community/hints.js`).
  - `POST /api/reports`: crash/error/sync reports (sync reports have their own
    allowance; limits are counted per TV via `X-CleanStream-Device`).
  - `/api/editor/...` (editor key in `X-CleanStream-Editor`) and
    `/api/admin/...` (`Authorization: Bearer <ADMIN_TOKEN>`): decisions log
    with undo, title view, reset to source, corrections, hints, reports,
    editors.
- Rows (add-on catalogs, `src/addon/catalogHandler.js`; the collection in
  `src/collection/buildCollection.js`): "Clean and Ready" (`cleanstream-popular`, was "Most Skips"; folder was "CleanStream Ready") / "Recently Added
  Skips" / TV shows list only titles with at least one confirmed scene (a title
  with only unconfirmed ones would play unfiltered). "Marked, not confirmed
  yet" (`cleanstream-marked`) lists films with viewers' unconfirmed marks (not
  imported data), newest change first, without the CleanStream band. "Imported, not
  checked yet" (`cleanstream-unconfirmed`) lists films none of whose scenes is
  confirmed and with no viewer's mark waiting (those are only in the Marked row,
  now named "Marked by viewers, waiting for a check"), newest change first, also
  without the band. Renamed folders keep their old ids (`folder(..., idTitle)`). Folders get TMDB pictures when `/collection.json` is served (`pictured(folder, photo)` / `withPhotos`: directors' photos, franchise and family film posters, streaming logos); the app copies a picture once into folders a profile already has.
- Row posters are plain metahub addresses (the app draws its own shield and
  tags); the badged `/poster/` images are only given with `BADGED_POSTERS=1`
  (drawing hundreds of them per home screen made cards stay blank).
- `src/utils/titleInfo.js`: a title first created by a viewer's mark (the app
  sends only the IMDb id) gets its name and year looked up, on TMDB when
  `TMDB_API_KEY` is set, else on Cinemeta. Episodes are named "Show - S1E2".
  Titles still without a name are retried at each start (up to 300). Names
  given by the admin or an import are never replaced.
- `src/community/starterAddons.js` + `GET /api/starter-addons`: the add-ons the
  app offers once on a TV's first start (admin page "Starter add-ons"). Only
  plain addresses are accepted (no settings or keys in the path, no query), and
  they are checked again when served, so the owner's keys are never shared.
- `src/community/artwork.js` + `/api/artwork`: posters and backdrops editors
  chose for everyone (`GET /api/artwork`; editors: `GET /api/editor/artwork/:id/options`
  lists TMDB's pictures, `PUT /api/editor/artwork/:id { poster, background }`,
  null = original). Only TMDB picture addresses are accepted; each choice is in
  the decisions log. (The owner chose this over covering artwork automatically.)
- `src/community/childrenFilter.js` + `GET /api/not-for-children`: ids children's
  profiles leave out of the Nuvio Clean rows. Films with strong sexual content or
  nudity in the skip data (`listSensitiveArtworkIds`) are checked once on TMDB
  (`childrenCheck.v1`) and hidden only when TMDB's keywords say erotic (365 Days
  yes, Titanic/Terminator/Get Out no; the owner's choice, December 2026). Not yet
  checked = hidden. Editors decide any film with `PUT /api/editor/children/:id
  { choice: hide|show|null }` (`childrenOverrides`, logged).
- `src/community/editing.js`: films an editor is still marking (`editingTitles`).
  An editor's first mark on a film lists it (unless finished before,
  `finishedTitles`); the rows leave listed films out (their marks still apply
  when played). Editors end it from the poster menu: `PUT /api/editor/editing/:id
  { editing }`, list `GET /api/editor/editing` (also returns `blocked`). Shows by show id.
  Editors can also keep any title out of every row for good, even when clean
  (`blockedTitles`, `PUT /api/editor/blocked/:id { blocked }`, logged; its scenes
  still play skipped). Rows use `hiddenFromRows` (still marking + blocked).
- `src/community/copies.js` + `GET /api/copies/:id`: the copies (file name and size, no
  links) scenes were marked or confirmed on, sent by the app with marks and votes; the
  app's "Best for this TV" puts the matching stream first. `GET /api/speed`: 3 MB of
  random bytes the app times to judge its internet speed (30 an hour per connection).
- `public/avatars/` + `GET /api/avatars`: Nuvio Clean's own profile pictures (60
  Fluent Emoji 3D webp files, MIT, see NOTICE.md; animals, cinema, fun, characters),
  served at `/avatars/<id>.webp`. The app adds them to Nuvio's avatar catalog.
- `src/admin/adminPage.js`: the admin page (`/admin`): unconfirmed skips,
  editors, Recent decisions (Undo), Possible scenes to check (hints), Find a
  film (confirm/unconfirm/reject, category, remove fingerprint, timing
  corrections, hints, Reset to source), crash reports.
- `src/database/repository.js` (Postgres via Prisma), `jsonStorage.js` (file
  fallback), `index.js` (chooses). Key/value data (decisions log, reports,
  hints, timing corrections) is in the ImportState table.
- `src/community/trust.js`: trust rules for marks and votes.
- `src/importers/videoskip.js`, `src/database/seedSource.js`: imported
  VideoSkip data. `src/utils/categoryRules.js` fixes nudity filed as "sex".
- `src/utils/digitalRelease.js`: release tags on posters, region-first
  (`DIGITAL_RELEASE_REGION`, default US), festival premieres ignored.
- `prisma/migrations`: `0006_all_unconfirmed` reset every scene to unconfirmed
  (default status `pending`).

## Trust model (agreed with the owner)

- All imported scenes start unconfirmed. Children's profiles in the app skip
  unconfirmed scenes too; adults see a card.
- Votes never remove a scene. Three more "Not a scene" votes than
  confirmations make it "disputed": it is listed first on the admin page,
  adults are no longer asked about it, and children's profiles keep skipping
  it until the admin or an editor decides (December 2026; `fix.voteRejections.v1`
  restored scenes that votes alone had rejected before).
- Children's profiles skip imported unconfirmed scenes straight away, but a
  viewer's own unconfirmed mark only once a second viewer agrees or an editor
  confirms it (`forChildren` in the unconfirmed list; `trust.countsForChildren`).
- Two independent viewers agreeing confirm a scene. An editor's decision
  applies straight away, and every decision is logged and can be undone.
- Confirming a scene saves the confirming copy's fingerprint with the times it
  played at (`placed`), so other copies can align to it.
- Timing corrections for scenes without a fingerprint are shared once two
  connections agree (an editor counts at once).
- Editor hints never skip anything: an editor turns them into confirmed scenes
  (Kissing = category `sex`, severity `low`) or dismisses them.

## Plans for later

Phone, Windows, LG and Samsung apps (see the app's CLAUDE.md) will use this
same server and API.
