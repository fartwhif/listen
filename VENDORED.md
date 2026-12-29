# Vendored trees

`stack/` and `vendor/` hold the six services' source, copied in from the
standalone repos at the SHAs below. The hub builds ONE image from them, so these
trees are what runs. Upstream stays the place fixes land: edit the source repo,
then re-copy the tracked files here and re-apply the patch table below.

**Every patch is env-gated.** Each one is either a default-preserving
`os.environ.get(...)`/`process.env.X || <today's value>` or a behaviour keyed on
something only the hub sets (`HUB_SLUG`, `HUB_URL_PREFIX`,
`X-Partition-Slug`, `TUNESTER_COOKIES`, `TUNESTER_BLOBS`). With the new
variables unset a tree behaves exactly as its standalone container does today —
that is the invariant to preserve when re-vendoring, and the thing to test.

## Pin

| Tree | Upstream | SHA | Patched files |
|---|---|---|---|
| `stack/drivepod/` | `fartwhif/DrivePod` | `6a3244034c7ce6552edc4d7d144938df67f89346` (2026-12-29) | 2 |
| `stack/grabbytube/` | `fartwhif/GrabbyTube` | `0e6c178b69561946fc89ff6a52d3517d2ca00c54` (2026-12-01) | 8 |
| `stack/tunester/` | `fartwhif/tunester` | `3b53dcab808065d75c55ed9de703dfb10d225e8b` (2026-12-01) | 3 |
| `stack/frogrock/` | `fartwhif/FrogRock` | `7585c5479ad23d234065c379761a78de2c266591` | 2 |
| `stack/vault/` | `fartwhif/ytcookies` | `5583968434b77e0ef1e22768a7dd66891fa1ae29` (2026-11-24) | 1 |
| `stack/streamfix/` | `FrogRock/dnas/stream-fix` (same SHA) | `7585c5479ad23d234065c379761a78de2c266591` | 0 |
| `vendor/bgutil/server/` | `Brainicism/bgutil-ytdlp-pot-provider` tag `2.0.2` | tag 2.0.2 | 0 |

## What is NOT vendored

Each upstream's own deployment scaffolding — `Dockerfile`,
`docker-compose.yml`, `entrypoint.sh`, `wireguard/`, `.env`, `.env.example`,
`.github/` (dependabot config lives at the hub repo root, not per-tree), `data/`
— plus DrivePod's `screenshots/` and `frontend/.vscode/`, FrogRock's `dnas/` (except
`dnas/stream-fix/`, which becomes `stack/streamfix/`) and its `frogrock.log`.
The hub replaces all of it: one Dockerfile, one compose file, one entrypoint,
one WireGuard tunnel, one `.env`.

`stack/grabbytube/grabbytube/`, `grabbytube.db`, `grabby-tracks.json` and
`stack/tunester/downloads/` are runtime state the standalone containers wrote
beside their code. `.dockerignore` keeps them out of the image; `migrate.py`
moves the real state to `/data`, where the hub keeps it.

---

## `stack/drivepod/` — DrivePod @ 6a32440

> **2026-12-29 (`347c5b6` → `6a32440`): full-width dark background.** Upstream commit
> `6a3244034c7ce6552edc4d7d144938df67f89346` changes only `frontend/src/styles.css`: the root
> `html` and `body` now use `#09090b`, matching the app's dark content background. The vendored
> stylesheet is a byte copy of that commit; the two hub-patched files are untouched. Rebuild the
> hub image to deploy it.
>
> **2026-12-29 re-vendor (`e43c0d1` → `347c5b6`): the open dependency PRs are merged upstream.**
> The range changes exactly four files: `backend/package.json`, `backend/package-lock.json`,
> `frontend/package.json`, and `frontend/package-lock.json`. Each installs byte-identically to the
> upstream pin; the two hub-patched files (`backend/src/server.ts` and
> `frontend/src/app/app.component.ts`) have identical upstream blobs at both pins, so the existing
> hub patches remain unchanged. The dependency updates are `dotenv` 18, `@types/node-cron` 4.6,
> `express-rate-limit` 8.7.6, the backend drift group, Angular 22.3.3 / CLI 22.3.1,
> PostCSS 8.5.35, Prettier 3.10.3, and `domutils` 4.1.2. Rebuild both the backend and frontend
> halves of the hub image; the upstream production builds and the isolated backend/frontend
> installs passed before the standalone deployment.
>
> The hub test helper also creates the slot directory before probing `flock`: a missing directory
> returns exit 66, which is not evidence of a held token. The platform suite passes 464 tests with
> that startup race removed.
>
> **2026-12-09 re-vendor (`1a4d4a2` → `e43c0d1`): the stuck-journal self-heal + WAL.** Upstream
> `e43c0d1` adds, before the first Prisma connection exists: `repairSqliteJournal()` (probe the
> database with one short-busy-timeout connection; replay a journal SQLite can, remove a sidecar
> that survives with NO live writer — the restart-cleanup in-process — and leave a sidecar behind a
> live writer's lock alone) and `enableWalMode()` (the database switches to WAL, so readers never
> block writers again). Motivated by the 2026-12-09 incident: a wedged write transaction left a
> DELETE-mode `-journal` whose lock outlived the writer, and every DrivePod route answered 500 for
> hours while the process looked healthy. T2 section 27 drives both failure shapes and the
> live-writer shape against the real exports; `tests/run-scratch.sh` moves to `node:22-bookworm`
> (where `node:sqlite` exists — node:20 does not have it).
>
> **Merge shape:** `server.ts` merged with `git merge-file` against the `1a4d4a2` pin, **0
> conflicts**; the hub patch set is proven unchanged in content — the vendored-vs-pin added/removed
> line-SETS (sorted) are identical at both pins: 121 hub lines over 11 upstream lines, 11 hunks at
> default context either way. `tests/pure-logic.test.mjs` and `tests/run-scratch.sh` are byte
> copies of the pin. **Rebuild owed for the BACKEND only** (`COPY stack/drivepod/backend/` bakes
> `dist/` and `src/`); the frontend is untouched.
>
> **Prior pin (`1a4d4a2`, 2026-12-02):** the six dependabot PRs and the two build changes they
> need — see the record below.

> **2026-12-02 re-vendor (`8930c31a3e` → `1a4d4a2779`): the six dependabot PRs, and the two
> build changes they need.** Upstream landed PRs #9/#14/#10/#13/#12/#11 (express 5.3.0 +
> @types/express 5.0.6, body-parser 2.4.0, multer 2.5.0, compression 1.8.2, qs 6.16.2,
> proxy-addr 2.0.8, @types/node 26.6.11, **typescript 7.0.2**, **tailwindcss 4.3.5**), each as its
> own merge commit, plus two adaptation commits the merges cannot carry themselves: `fbc709f`
> (`moduleResolution: "node"` was REMOVED in TS 7, and `ts-node` 10.9.2 cannot run on TS 7 at
> all → `tsx`) and `1a4d4a2` (Tailwind 4 moved its PostCSS plugin out of `tailwindcss`, so the
> config became `postcss.config.json` + `@import 'tailwindcss'` and `tailwind.config.js` died).
> Each PR merge was committed alone first, so the merge commits stay dependabot's own and the
> fixes are separately attributable; the pair `e2f4be4` + `1a4d4a2` is the tailwind change (the
> bump alone fails the build — both halves are recorded with their measurements in those bodies).
>
> **Nothing needed merging.** The range moves 10 paths, and EVERY one is a file the hub vendors as
> a byte copy: `README.md` `b4e9ca28…`, `backend/package.json` `8dd688b1…`,
> `backend/package-lock.json` `a74a59e6…`, `backend/tsconfig.json` `efec917d…`,
> `frontend/package.json` `b854db96…`, `frontend/package-lock.json` `a1e2b972…`,
> `frontend/src/styles.css` `d17879c8…`, the new `frontend/postcss.config.json` `6e4364ec…`, and
> the two deletions (`frontend/postcss.config.js`, `frontend/tailwind.config.js`). Install = eight
> `git show <pin>:<path>` writes + two `git rm` + one new file; `git hash-object` equals
> `git rev-parse <pin>:<path>` for all eight. The two hub-PATCHED files have **identical upstream
> blobs at both pins** — `backend/src/server.ts` `1da98ef1…`, `frontend/src/app/app.component.ts`
> `d8e1919f…` — so the vendored-vs-pin diff input is identical on both sides and the patch set is
> unchanged by construction (`server.ts` 116 hub lines `22cee86a…` over 11 upstream `08b00b15…`,
> `app.component.ts` 23 `b9722d3b…` over 9 `fbb0c9c8…`); `AGENTS.md`, `ARCHITECTURE.md`,
> `INTELLIGENCE.md`, `SECURITY.md` and `tests/pure-logic.test.mjs` are unchanged upstream too.
>
> **Rebuild owed for BOTH halves**: `COPY stack/drivepod/frontend/package*.json` + `COPY
> stack/drivepod/frontend/` feed `frontend-builder` (new tailwind dependency, new config file,
> rewritten global stylesheet), and `COPY stack/drivepod/backend/package*.json` + `COPY
> stack/drivepod/backend/` feed `drivepod-build` (new deps + the TS 7 compiler reading the new
> tsconfig). The backend's emitted `dist/server.js` is **byte-identical** under TS 5.9.3 and TS
> 7.0.2 (`203 199 B`, sha256 `09172569…`) — verified in `node:20-bookworm-slim` and
> `node:22-bookworm-slim` from the committed lock — so the compiler bump moves no shipped bytes.
>
> **Tailwind 4 verified by coverage, not by version.** Both trees built exactly as
> `frontend-builder` does (`node:22-bookworm-slim`, `npm ci` + `npm run build
> --configuration=production`), then compared the emitted stylesheet's CLASS SET: tailwind 3.4.19
> → `styles-FRY6MBTS.css` 15 167 B / 166 distinct class selectors; 4.3.5 → `styles-QBAXQTJF.css`
> 20 900 B / **166 selectors, the sorted lists byte-identical** (`cmp` clean, 0 missing, 0 added),
> and `main-K2QBZI3I.js` identical in both. The 5.7 kB growth is v4's own modern output, not
> extra rules: counting both bundles, `@property` 0 → 34 (registered theme custom properties),
> `@layer` 0 → 6 (the cascade layers v4 emits around its own output), `@supports` 0 → 8,
> `var(--)` references 72 → 189, while the total declaration count goes 159 → 155 and
> `@keyframes` stays 2. Same utilities, more machinery around them.

> **`test_generated_nginx_has_no_doubled_braces` needed adapting and this re-vendor is why.** It
> asserted `{{`/`}}` absent from every rendered artifact, SPA shells included — but `spa_shells`
> COPIES the built `index.html.dist`, and the v4 build inlines 6 744 B of critical CSS carrying
> three `}}` (`@layer theme{:root{…}}`, `@layer base{html{…}}`, and a trailing `…}}}` where an
> `@supports (color:…){…}` block closes INSIDE `@layer properties{…}`; v3's inlined block was
> 1 635 B with none, and the built index goes 2 363 B → 7 472 B). The rule guards text gen-conf
> AUTHORS, so the assertion became per-shell EQUALITY with that file's own `{{`/`}}` counts plus an
> equal `{`-minus-`}` delta (the three rewrites stay brace-neutral whatever the CSS holds), with a
> no-build branch. Proven it still fires: a stray `}}` injected into `dock_block` reads shell 4 vs
> source 3 and fails `introduced }}`; removing it passes — the test docstring carries the measurements.
>
> **Verified after `docker compose build` + `up -d --force-recreate`.** In-image: the baked
> `styles-QBAXQTJF.css` (20 900 B, sha256 `17887baa…`) is **byte-identical to a stylesheet built
> independently** in `node:22-bookworm-slim` from the same manifest + config, and the gateway serves
> it plus `main-XGJ4EHE3.js` (389 263 B, `370d28bd…`, `APP_VERSION 1.21.0` unchanged) ROOT-anchored;
> the baked `dist/server.js` (210 020 B, `eb373b3e…`) equals a fresh `tsc` of the merged vendored
> tree under BOTH TS 7.0.2 and TS 5.9.3, so the compiler bump ships no changed bytes; baked backend
> deps read typescript 7.0.2 / tsx 4.23.15 / ts-node ABSENT / express 5.3.0 / express-rate-limit
> 8.7.5 / node-cron 4.6.0 / @prisma/client 6.19.3, and neither v3 config file exists in the image.
> Platform suite 428 pass / 0 skip in-image with `LISTEN_TEST_NGINX=1`; every supervisor program
> RUNNING except demand-driven `vault-owner`; harvest round clean; WG handshake fresh; public shapes
> unchanged (`listen`/`frogrock` 200, the three library hosts 301 to their mounts).
>
> **2026-12-02 re-vendor (`f4110bace1` → `8930c31a3e`): the /api limiter, two bounded
> regexes, folded format strings.** One upstream commit (`fix(security): cap the /api
> surface…`) closed the last 9 Code Scanning warnings: `app.use('/api', rateLimit(…))`
> (400/min per caller, 60 s, key = the gate's `X-Partition-Slug` + `X-User`, else the peer
> address through `ipKeyGenerator`), `[^\n]{0,200}` / `[^\n]{0,512}` replacing two open
> classes, and 14 `console.log(\`…\`, err.message)` calls folded into the template. The
> range is 6 files (`AGENTS.md`, `ARCHITECTURE.md`, `backend/package.json`,
> `backend/package-lock.json`, `backend/src/server.ts`, `tests/pure-logic.test.mjs`); the
> four docs/manifests install as **byte copies of the pin** (`1d4f28a1…`, `a4ef8526…`,
> `39d5faaa…`, `fb665d8d…`, plus the test file `d58b14cd…`), and the patched `server.ts`
> merged with `git merge-file -p --diff3` (base = the `f4110bace1` pin, current = the
> vendored copy AS OF `de58e57`): **one conflict**, in the `updateIndexFile` catch, because
> the hub's "return null so nothing is mirrored per member" line sits between the two lines
> upstream folded — resolved by folding upstream's spelling and KEEPING the hub's extra
> return. Patch set **unchanged in content**: `server.ts` 116 hub lines (adds md5
> `22cee86a…`) over 11 upstream (`08b00b15…`), 10 hunks at default context and 15 at `-U0`,
> at **both** pins, and the vendored merged file is a new blob `626e1108…`; `comm` over the
> sorted line-sets shows NO hub line departing and none added, and the merged file keeps the
> `URL_PREFIX` strip (line 132) BEFORE the limiter mount (line 516) — the order that makes
> the cap apply to `/l/<slug>/api/…` at all.
>
> **New hub contract test: `platform/tests/test_rate_limit_contract.py` (11 tests).** The key
> is only correct if BOTH sides keep their strings, and the producer is this repo: every
> gated API location must write `X-Partition-Slug: <slug>` AND `X-User $gate_user` (never
> `$http_x_user`, which IS the client's header), the vendored backend must read exactly
> those two names, mount after the parsers and before the first `/api` route, keep the mount
> strip ahead of the mount, never set `trust proxy`, and the vault exporter's UA push must
> carry the slug header so it lands in its partition's machine bucket and never in a
> member's. A rename on either side fails here rather than in production, where the only
> symptom would be "everyone shares one bucket".
>
> **Rebuild owed for the BACKEND only.** `COPY stack/drivepod/backend/package*.json` feeds
> `drivepod-build`'s `npm ci` and `COPY stack/drivepod/backend/` its `dist`, so the limiter
> and its dependency must bake; the range touches no frontend path, so `frontend-builder`
> is untouched and the served bundle is still `main-XGJ4EHE3.js` (389 263 B, sha256
> `370d28bd…`, `APP_VERSION "1.21.0"`) — verified byte-identical in the rebuilt image.
> Verified inside `listen-hub:latest` (`a4887823bd20`): `express-rate-limit` 8.7.5 in
> `/srv/stack/drivepod/backend/node_modules`, `rateLimit` present in `dist/server.js`.
> Platform suite in-image with `LISTEN_TEST_NGINX=1`: **428 passed / 0 skipped**.
>
> **Live proof, in the recreated container.** A fresh member key took 400 × 200 and the 401st
> answered `429` with `RateLimit-Policy: 400;w=60`, `RateLimit-Remaining: 0`,
> `Retry-After: 58`; a DIFFERENT member of the same partition answered 200 immediately after
> (no sibling freeze — the reason the key is not the peer address); a slug with no gate
> identity got its own bucket (`RateLimit-Remaining: 398` right after that flood). Through
> the GATEWAY with a member cookie, `GET /l/owner/api/harvest-status` carries
> `RateLimit-Limit: 400` — which is the proof the strip precedes the mount, since a
> `/l/owner/`-prefixed `req.url` would not match `app.use('/api', …)`. Harvest ran clean
> afterwards (`Round: 336/336 channels, 4700 videos seen, 0 inserted in 35s`, 0 `at the cap`,
> 0 `killed after`), WG handshake fresh, and the public shapes are the expected
> `listen`/`frogrock` 200 + `drivepod`/`grabbytube`/`tunester` 301 to their mounts.
>
> **Test gotcha worth recording:** the first draft of that test built its mount pattern as
> `LIMITER_MARK + r"\{(.*?)\}\)\);"` where `LIMITER_MARK` is the CODE string
> `app.use('/api', rateLimit(` — its live parens become extra capturing groups and
> `re.search` dies with `missing ), unterminated subpattern`, which reads as "the mount is
> missing" (the opposite conclusion). `re.escape` the code-text half; the two regex-window
> patterns had the same bug in their escaping of the shipped JS regexes (`\\.` vs `\.`).

> **2026-12-02 re-vendor (`5c86a2551f` → `f4110bace1`).** Dependabot cleanup, landed as three
> upstream commits: `b18e4e0b30` (backend `overrides`: effect 3.21.0 → 3.22.6, deepmerge-ts
> 7.1.5 → 8.0.2 — both are EXACT pins of `@prisma/config` 6.19.3, so a range edit cannot reach a
> patched release), `a1b0682662` (**Angular 21 → 22**: the whole framework family to 22.3.2,
> build/cli 22.3.0, TypeScript ~6.0.3, plus the migration's semantic annotations), and
> `f4110bace1` (DrivePod's own `.github/dependabot.yml`, not vendored — see "What is NOT
> vendored"; the hub has npm manifests only as vendored copies plus `vendor/bgutil/server/`, and no
> dependabot of its own — those trees move by re-vendoring an upstream pin, never by an auto-PR).
> Those 21 open advisories were 19 frontend dev-tree (16 tar, 1 glob, 2 minimatch) + 2 backend
> runtime (`effect`, `deepmerge-ts`), and the 19 close by **ceasing to exist**: Angular 22 drops the
> npm-install subtree that carried them — `pacote`/`cacache`/`node-gyp`/`tar`/`glob`/`minimatch` are
> ABSENT from the installed 22 tree (verified in-image after the rebuild) and from its lockfile — where
> an in-tree override of tar 8 would have broken pacote's `stream.pipe(tar.x())` and node-gyp's
> `pipeline(res.body, tar.extract())`: `tar.x({cwd})` returns a Promise with no `.on`/`.pipe` in 8.x.
>
> The frontend range touches `package.json`, `package-lock.json`, `app.config.ts`,
> `root.component.ts`, `tsconfig.app.json` (all **byte copies of the pin**: `ebc2246f…`,
> `3075c493…`, `431f0d92…`, `f1c7e656…`, `38469762…`) and the patched `app.component.ts`, which
> merged **clean (0 conflicts)** with `git merge-file -p --diff3` against the `5c86a2551f` pin as
> base; upstream's change is its file header (the `ChangeDetectionStrategy` import), its
> `@Component` metadata and `APP_VERSION` 1.20.0 → 1.21.0, the hub patch is the
> `API`-derivation header — disjoint regions. Patch set **unchanged in content**:
> `app.component.ts` 23 hub lines (adds md5 `b9722d3b…`) over 9 upstream (`fbb0c9c8…`), 9 hunks
> at default context and 10 at `-U0`, at **both** pins, with the vendored merged file a new blob
> `a35813ac…`. `server.ts` did not move at all this range (blob `b2211fb6…` at both pins — identical
> upstream files, so the vendored-vs-pin diff input is identical on both sides), so its patch set is
> the `723bec9` one by construction — 116 hub lines (`22cee86a…`) over 11 upstream
> (`08b00b15…`), 10 hunks at default context / 15 at `-U0`.
>
> **Hub-side facts, all measured.** `frontend-builder` was ALREADY `node:22-bookworm-slim` here (as
> are `drivepod-build`, `frogrock-build`, `bgutil-build` and `runtime`), so the migration needs NO
> hub Dockerfile change; the stage that had to move was upstream's own stage 1 (`node:20` → `22` in
> `a1b0682662`). What node 20 actually does with the 22 lock, so the engines claim is not folklore:
> `npm ci` installs it (317 packages, EBADENGINE warnings only) but `ng build` exits 3 — "The Angular
> CLI requires a minimum Node.js version of v22.22.3 or v24.15.0 or v26.0.0". On 22 the vendored lock
> installs and builds rc 0 (core 22.3.2, cli 22.3.0, typescript 6.0.3), and `tar`/`glob`/`minimatch`/
> `pacote`/`cacache`/`node-gyp`/`istanbul-lib-instrument` are absent from the 457-entry **lockfile
> itself**, not merely from the installed tree — the advisories close by the packages ceasing to be
> dependencies of anything. `drivepod-build`'s npm ci is unaffected by the backend overrides beyond
> installing them: the baked image reports effect 3.22.6, deepmerge-ts 8.0.2, `@prisma/config` still
> 6.19.3. **Rebuild owed for BOTH halves**: `COPY stack/drivepod/frontend/` feeds `frontend-builder`,
> whose build here is `main-XGJ4EHE3.js` (389 263 B, sha256 `370d28bd…`, `APP_VERSION "1.21.0"`,
> `22.3.2` present, `changeDetection:1` on both components) — NOT upstream's host-built
> `main-K2QBZI3I.js` (389 054 B), because this tree carries the hub's patched `app.component.ts` — and
> `COPY stack/drivepod/backend/package*.json` feeds `drivepod-build`. Platform suite **417 passed / 0
> skipped** on this image. `AGENTS.md`/`ARCHITECTURE.md`/`INTELLIGENCE.md`/`tests/` are not `COPY`'d
> (`ARCHITECTURE.md` re-installs as byte copy `8e7cf56c…`).
>
> **All 21 alerts CLOSED — GitHub did it, automatically, ~40 min after the fix landed.** Every one
> reads `state: fixed` with `fixed_at` 2026-12-02T12:59:20–23Z and the repo now reports **0 open**
> (newest page: 100 alerts, all `fixed`). Closing is a SCANNER act, not a push act: Dependabot
> re-evaluated `main` at 12:59Z — after the `f4110bace1` push at 06:46Z — and closed all 21 in one
> pass, so alerts that still read `open` right after a dependency fix are scan lag, not pending work.
> Nothing here needed a dismiss, and the dismiss verb is not reachable in this API version anyway:
> `PUT` on an alert answers 404, `PATCH {"dismissal_reason": …}` 422s ("not a permitted key"),
> `PATCH {"state":"dismissed"}` 409s `Fixed alerts cannot be dismissed or reopened`, and GraphQL has
> no `dismissDependabotAlert` field. Corroborating truth while they were still open:
> `.../dependency-graph/sbom` for `main` already listed 596 packages with `tar`/`glob`/`minimatch`/
> `pacote`/`cacache`/`node-gyp` ABSENT, `effect` 3.22.6, `deepmerge-ts` 8.0.2, `@prisma/config` 6.19.3
> and `@angular/core` 22.3.2; `reachability.verdict` was `"disabled"` (analysis off for this repo).
> Confirm a cleanup against the SBOM and the lockfiles; treat the alert list as eventual-consistent.
>
> **2026-12-02 re-vendor (`661236da43` → `5c86a2551f`), one doc line.** DrivePod fixed a stale
> current-state claim in its own `ARCHITECTURE.md` (the stated `APP_VERSION` constant, 1.19.0 →
> 1.20.0 — the bump its frontend change in `661236da43` made). `git rev-parse` proves every OTHER
> vendored path is the same blob at both SHAs (`server.ts` `b2211fb6…`, `app.component.ts`
> `01d8cfb3…`, `AGENTS.md` `c7fc4635…`, `INTELLIGENCE.md` `3247ba88…`,
> `tests/pure-logic.test.mjs` `a22d788b…`), so the patch set is untouched by construction and
> `ARCHITECTURE.md` re-installs as a byte copy of the new pin (`7a4b1a3c…` = `git hash-object` of
> the vendored copy). **No rebuild owed**: `COPY` takes only `stack/drivepod/backend/` and
> `stack/drivepod/frontend/`, and the served bundle is the `661236da43` one described below.

> **2026-12-01 re-vendor (`0ba9e2b` → `661236da43`).** The upstream half of the Code Scanning
> cleanup: every command now spawns **argv** (`runInOwnGroup`/`safeExec`/
> `safeExecWithStallWatchdog` take `(exe, args)`; `getBaseYtDlpCommand(): string` became
> `ytDlpBaseArgs(): string[]` with no executable and no quoting), file sinks are guarded by a
> containment join `under(dir, …)` plus `tame()` for stored paths, and the nine id-taking routes
> test `isIdSegment()` at their head (see DrivePod `AGENTS.md`). `git merge-file` gave **one
> conflict**, in `ytDlpBaseArgs`, and resolving it *drove the hub patch count down*: the two
> env-knob lines that patch used to add (`const cmd = \`${process.env.DRIVEPOD_YTDLP || 'yt-dlp'}
> --no-progress \`` and the `youtubepot-bgutilhttp:base_url=${process.env.DRIVEPOD_BGUTIL_URL || …}`
> word) are now **written by upstream itself**, so they leave the diff and the function is a byte
> copy of the pin. The pin's range is 7 files, 6 of them inside the vendored tree
> (`.env.example` is not vendored); `AGENTS.md`, `ARCHITECTURE.md`, `INTELLIGENCE.md` and
> `tests/pure-logic.test.mjs` install as **byte copies of the pin**; `server.ts` merged into
> the hub patch set with that one hunk hand-resolved, and
> `app.component.ts` merged **clean (0 conflicts)**. Patch set after the merge, under the recipe at
> the end of `stack/grabbytube/`: `server.ts` **116 hub lines (adds md5 `22cee86a…`) over 11
> upstream lines (`08b00b15…`)** — at `-U0` **and** at default context the counts and md5s are the
> same, 15 hunks at `-U0` and 10 at default; `app.component.ts` **unchanged in content** at
> `23 b9722d3b…` over `9 fbb0c9c8…` (10 hunks at `-U0`, 9 at default). The only two lines that
> left the `server.ts` patch set are the dissolved knob lines above, and the added-side line-set
> gained nothing: `comm` over the sorted hub-line sets shows the removed-only pair and no
> new-only hub line, i.e. no hub decision was lost — both keys (`DRIVEPOD_YTDLP`,
> `DRIVEPOD_BGUTIL_URL`) are emitted by `gen-conf.py` exactly as before, they are now read by
> upstream text instead of by patched text, and DrivePod documents both in `.env.example`.
> **Rebuild owed for BOTH halves**: `COPY stack/drivepod/backend/ ./` bakes the rewritten
> `server.ts` and `COPY stack/drivepod/frontend/ ./` feeds `frontend-builder`, whose upstream
> `app.component.ts` change (surfacing the server's reject reason on the channel routes) bumps
> `APP_VERSION` to 1.20.0, so this is a served-bundle re-vendor. The vendored `tests/` and the
> three docs are not `COPY`'d into the image.

> **2026-12-01 re-vendor (`d2c2de2` → `0ba9e2b`).** Merged PR #8 (dependabot) — only its
> **backend half**, installed as a linear fast-forward on main. The range moves exactly two
> files, both **byte-copies of the pin** that carry no hub patch: `backend/package.json`
> (`cdc465bb…`) and `backend/package-lock.json` (`92eec9e9…`). Dependabot's resolved set:
> body-parser 1.20.9 (CVE-2026-111181), express 4.22.3, compression 1.8.2, multer 2.5.0,
> qs 6.16.2, proxy-addr 2.0.8, and node-cron 3 → 4.6.0 (uuid 8 leaves the tree; node-cron now
> ships its own types). `git merge-file` was not needed — the patched `server.ts` (blob
> `c1ed5674…`) and `app.component.ts` (`bc58f4ae…`) have **identical upstream blobs at both
> pins**, so the patch set is unchanged: the same `server.ts` 118 hub lines (adds md5
> `3882d061…`) over 13 upstream (`bde575bf…`) and `app.component.ts` 23 (`b9722d3b…`) over 9
> (`fbb0c9c8…`), 11 and 9 hunks at default context at both pins. **Rebuild owed for the backend
> only**: `COPY stack/drivepod/backend/package*.json` feeds `drivepod-build`'s `npm ci`, which
> now installs the bumped deps and recompiles the (unchanged) `server.ts`; `frontend-builder` is
> untouched, so the served SPA stays `main-XFY34THK.js` (`APP_VERSION 1.19.0`). Verified the
> dependabot set: `npm ci` + `prisma generate` + `tsc --noEmit` all rc 0 on **both** node:20
> (npm 10.8.2) and node:22 (npm 10.9.9), node-cron 4 keeps the `schedule(expr, fn, opts?)`
> default-export shape `server.ts` uses (smoke-tested against the real package), and T2 passes
> 257/257 against it. PR #8's **frontend half was dropped, not vendored**: it bumped only
> `@angular/cli` → `^22.3.0`, which re-derives the exact unsatisfiable Angular peer skew
> `7689974` just repaired (`npm ci` ERESOLVEs: `peer @angular/compiler@"21.2.8"` vs the locked
> 21.2.20) and needs node ≥ 22.22.3 + TypeScript 6.x on node:20 — the vendored
> `frontend/package*.json` is therefore byte-identical to main and unchanged here. The merge also
> rewrote main's own tip `d2c2de2` (a web-UI edit authored with the account's real email) to a
> metadata-identical `02cd316`; `7689974` and `73c4c87` below stay citable (unchanged ancestors),
> `d2c2de2` is now dead upstream.

> **2026-12-01 re-vendor (`76899743f3` → `d2c2de2`).** One upstream commit —
> *"Revise security policy and supported versions"* — a new `SECURITY.md` and nothing
> else: no code, no manifest. `SECURITY.md` was copied in as a byte copy of the pin
> (`cmp` quiet) so the parity check below reports no stray upstream file; it is not
> `COPY`'d into the image (the Dockerfile takes `stack/drivepod/backend/` and
> `stack/drivepod/frontend/` only), so **no image rebuild is owed** and the served
> bundle is unchanged from the `76899743f3` deploy. Patch set **unchanged in content**,
> measured under the recipe at the end of `stack/grabbytube/`: `server.ts` 118 hub lines
> md5 `dab04ce5…` added over 13 upstream lines md5 `bde575bf…`, and `app.component.ts`
> 23 `b9722d3b…` over 9 `fbb0c9c8…` — the same add/rem counts, md5s and hunk numbers
> (`server.ts` 17 at `-U0`, 11 at default context; `app.component.ts` 10, 9) at **both**
> pins, every hunk at the same offset, which is what a doc-only range proves.

> **2026-11-30 re-vendor (73c4c8724c → 76899743f3).** Two upstream commits, dependency manifests
> only: PR #7 (dependabot, merge `6d7eb1df5a`) bumped 25 packages in `frontend/package.json` +
> `package-lock.json`, and upstream `76899743f3` then **repaired that lock, because the merged one
> was unsatisfiable**: it moved `@angular/{common,compiler,core}` to 21.2.20, `router` to 21.2.25
> and `cli` to 21.2.31 but left `@angular/compiler-cli` at 21.2.8 and `forms`/
> `platform-browser` at 21.2.8 — and Angular's own peer pins are EXACT-version, so `npm ci`
> ERESOLVE'd (`peer @angular/compiler@"21.2.8" from @angular/compiler-cli@21.2.8` against the
> locked 21.2.20; `router@21.2.25` peers `core@21.2.25` against 21.2.20). The hub's
> `frontend-builder` stage was the first to notice, by failing: `npm ci --no-audit --no-fund`
> exit 1. The fix is regenerating the lock from the untouched `package.json` with the builder
> image's own npm, which resolves the whole family to **21.2.26** (latest 21.x, self-consistent):
> `npm ci --dry-run` passes on node:20 (npm 10.8.2, DrivePod's own builder) and node:22
> (npm 10.9.9, the hub's). Re-running `npm install` over the dependabot lock ERESOLVEs the same
> way on host npm 11.19, so the conflict is in the lock, not in a resolver version. 572 packages,
> 137 version moves vs the dependabot set (babel 7.29.7, rollup 4.69.1, vite 7.3.8, esbuild 0.28.1,
> tslib 2.9.1), 6 dropped, 1 added.
> `git merge-file` was not needed: the range touches ONLY the two manifests, and both are
> **byte-copies of the pin** (`cmp`-identical; `package.json 340d0d76…`, `package-lock.json`
> `00067f50…`) — the hub patches them in, they were never patched. Patch set **unchanged in
> content**: the two patched files are themselves unchanged across the range (`cmp`), and the
> vendored-vs-pin sorted non-blank added/removed line-SETS are identical at both pins —
> `server.ts`: the 118 hub lines md5 `dab04ce5…` added over 13 upstream lines md5 `bde575bf…`
> removed, 11 hunks at DEFAULT context either way (17 at `-U0`); `app.component.ts`: the 23 hub
> lines md5 `b9722d3b…` added over 9 upstream lines md5 `fbb0c9c8…` removed, 9 hunks at DEFAULT
> context either way (10 at `-U0`).
> **The pin needs an image rebuild, and only for the frontend**: `COPY stack/drivepod/frontend/`
> `package*.json` feeds the `npm ci` step of `frontend-builder`, which is exactly what was
> broken. `COPY stack/drivepod/backend/ ./` bakes an unchanged `server.ts`, so the backend and
> the served `APP_VERSION` are untouched — but the SPA bundle is rebuilt against Angular 21.2.26
> (`npm ci` + `npm run build --configuration=production` on the standalone tree with this lock →
> `main-3ORUATXX.js`, 364.60 kB raw / 92.60 kB transfer, `APP_VERSION="1.19.0"` unchanged; the
> bundle carries the string `21.2.26` and not `21.2.8` — the served file name moves because the
> vendored tree is compiled in its own stage and differs from that standalone build by the
> mount-prefix patch, not by the dependency set.)

> **2026-11-30 re-vendor (aa8db2fe → 73c4c8724c).** One upstream commit: the owner's live
> profile became the SHIPPED default profile. Backend `CONFIG_DEFAULTS` (exported) is now
> the only table of defaults and `getConfig(key)` takes no second argument, so a call site
> writing its own default or a new key missing the table is a `tsc` error; the frontend
> gained `src/app/settings-defaults.ts` (`SETTINGS_DEFAULTS`, `interface Config`,
> `BITRATE_OPTIONS`, `withSettingsDefaults`) and `APP_VERSION` 1.18.0 → 1.19.0. Channels
> deliberately stay out of the table — they are per-deployment data.
> **`git merge-file` produced BOTH files CLEAN — 0 conflicts** (upstream rewrote the config
> defaults, the signal initializers and the config-load fallbacks; the hub patches are the
> mount-prefix derivation and the cookie/URL/env gates elsewhere). Patch set **unchanged in
> content**: vendored-vs-pin sorted non-blank added/removed line-SETS identical at both
> pins — `server.ts`: the 118 hub lines md5 `dab04ce5…` added over 13 upstream lines md5
> `bde575bf…` removed, 11 hunks at DEFAULT context either way; `app.component.ts`: the 23
> hub lines md5 `b9722d3b…` added over 9 upstream lines md5 `fbb0c9c8…` removed, 9 hunks
> either way. `app.component.html`, `AGENTS.md` (`0c6fedd3…`), `ARCHITECTURE.md`
> (`00a40fcc…`), `README.md` (`c7274825…`), `tests/pure-logic.test.mjs` (`88e5dcd9…`) and
> the new `frontend/src/app/settings-defaults.ts` (`4ffee8da…`) are byte-copies of the pin
> (`cmp`-identical); the merged `server.ts` is `a34935d8…` and the merged
> `app.component.ts` `93d71e39…`. **The pin needs an image rebuild for BOTH halves**:
> `COPY stack/drivepod/backend/ ./` + `COPY stack/drivepod/backend/src` bake `server.ts`,
> and `COPY stack/drivepod/frontend/ ./` feeds `frontend-builder`, so this is the first
> drivepod re-vendor since 11-23 that changes the served SPA bundle
> (`/var/www/drivepod/main-HOYFYEUH.js`, `APP_VERSION 1.19.0`). The vendored
> `AGENTS.md`/`ARCHITECTURE.md`/`README.md`/`tests/` do not reach the image.
> Verified after deploy: the baked `backend/dist/server.js` answers `/api/config` with the
> shipped profile from a **row-less** DB — a brand-new `hub partition add zzdef` booted with
> 0 Config rows, reported 3-day window / 64 kbps mono / limits ON 2-per-6 h / duration
> 15-720 ON / shorts OFF / mix OFF (ratio 1, cap 4), and seeded exactly 20 rows on that one
> read (`family`, created before this change, keeps its own tuned rows untouched: 7 days,
> 128 kbps stereo, mix ON ratio 3 cap 0). Vendored T2 §24 runs in-image (staging `tests/` +
> `frontend/src`, which the image does not bake): **257 assertions, exit 0**. Platform suite
> with `LISTEN_TEST_NGINX=1`: **356 pass**.

> **2026-11-30 re-vendor (fd127526 → aa8db2febd).** One upstream commit, a follow-up to
> the one below: `scrapeTab`'s new failure accounting counted yt-dlp's
> `expected=True` "This channel does not have a streams tab" (still exit 1, and
> `--ignore-errors` cannot absorb it because it is raised for the tab itself) as a
> degraded scan, and **75 of this deployment's 337 channels have no streams tab** — every
> round summary would have carried `⚠️ 75 scrape(s) FAILED` forever, i.e. a warning nobody
> reads, which is how the 1 231 real timeouts stayed invisible. Exported
> `scrapeFailureIsAbsentTab(err)` (true only for a non-killed failure whose stderr matches
> `/does not have a[^\n]*\btab\b/i`) logs `ℹ️  [Discovery] <channel> has no <tab> tab` and
> leaves `harvestStatus.scrapeFailures` alone; it lives in the caller because
> `--break-on-reject` would otherwise stop an ignore sweep mid-playlist on the first
> missing tab.
> **`git merge-file` produced `server.ts` CLEAN — 0 conflicts** (upstream touched only
> `scrapeTab`'s catch and added one helper above it; the hub patches are elsewhere). Patch
> set **unchanged in content**: vendored-vs-pin sorted non-blank added/removed line-SETS
> are identical at both pins — the 118 hub lines md5 `dab04ce5…` added over 13 upstream
> lines md5 `bde575bf…` removed, 11 hunks at DEFAULT context either way (17 at `-U0`); only
> offsets move. `AGENTS.md` (`5e6f35b4…`) and `tests/pure-logic.test.mjs` (`368335c7…`) are
> byte-copies of the pin (`cmp`-identical); the merged `server.ts` is `69600f7e…`. **The pin
> needs an image rebuild**: `COPY stack/drivepod/backend/ ./` bakes `server.ts`; the vendored
> `AGENTS.md`/`tests/` do not reach the image, and no frontend file changed in the range.
> Verified live after deploy: `📊 Round: 337/337 channels, 4700 videos seen, 1 inserted in
> 333s` (the round before the fix took 4 h 53 m and inserted 0), zero gate/download processes
> with `ppid=1`, both slots free, and the absent-tab channels now log the `ℹ️` line instead of
> an `🚨`.

> **2026-11-30 re-vendor (351c45bc → fd12752666).** One upstream commit: the hub's
> harvest starved itself for 5.5 h (`grep -c "at the cap"
> /var/log/sup/drivepod-owner.err.log` = 49 797 in one 49 MB rotation, 1 244
> `killed after 120s` of which 1 231 were `scrapeTab` across 673 channels, one round
> 4 h 53 m with 0 inserted) because a killed command could not release the gate token
> it was queued behind. `safeExec`/the stall watchdog now spawn `detached: true` and
> kill `-pid`, so the group dies and the wrapper's inherited fd closes; the stall
> watchdog also condemns a child that produced NO `.part` after a 30 min allowance
> measured per invocation; failed scrapes are counted and logged, and every round ends
> with a `📊 Round:` line. Side fix: `/api/config`'s `hasCookies` now also credits the
> file `effectiveCookiesFile()` resolves to — the hub's jar is the vault's export
> (`COOKIES_FILE`), not the `cookies` Config row, so the Settings tab had been saying
> "No cookies loaded" while every scrape ran signed.
> **`git merge-file` produced `server.ts` CLEAN — 0 conflicts** (upstream touched
> `safeExec`, `runInOwnGroup`, the watchdog body, the scrape catch, the round `finally`
> and the `/api/config` badge; the hub patches — `URL_PREFIX`/`MEDIA_PREFIX`,
> `COOKIES_EXTERNALLY_OWNED`, `writeTempCookiesFile`'s early return,
> `DRIVEPOD_YTDLP`, the header strip — are elsewhere). The upstream commit even
> re-applied the badge line by itself, because the vendored copy carried upstream's
> text verbatim there (no hub patch on that line). Patch set **unchanged in content**:
> vendored-vs-pin sorted non-blank added/removed line-SETS are identical at both pins
> (118 hub lines md5 `dab04ce5…` added over 13 upstream lines md5 `bde575bf…` removed,
> at DEFAULT context on either side, 11 hunks either way — only offsets move).
> `AGENTS.md` (`97a9171d…`) and `tests/pure-logic.test.mjs` (`20141508…`) are
> byte-copies of the pin; the merged `server.ts` is `3a223606…`. **The pin needs an
> image rebuild**: `COPY stack/drivepod/backend/ ./` bakes `server.ts`. No frontend
> file changed in the range, so the SPA the `frontend-builder` stage compiles is the
> same tree the 11-23 pin built; the vendored `AGENTS.md`/`tests/` do not reach the
> image.
> The hub's own half of the incident — the gate queue (`platform/ytdlgate.sh`:
> `exit 143` on signal or on reparenting, `YTDGATE_MAX_WAIT_SECS` 1800 s ceiling →
> exit 124) — is a hub-side change, not a vendored one, and is tested by
> `platform/tests/test_ytdl_gate.py`.

> **2026-11-23 re-vendor (ca9a6f7 → 351c45bc).** One upstream commit, the three
> latches a connection that answers NOTHING leaves behind — dead Wi-Fi
> association, a NAT-dropped flow, a phone out of coverage produce neither a
> response nor an error for minutes, and every one of the three turned that
> silence into permanent state:
> (1) `_doConnectivityProbe` fetched `HEAD /api/config` with no deadline and no
> in-flight guard, so a silent socket never settled its promise while the 3 s
> connectivity interval and the 5 s always-on probe kept stacking requests —
> measured against a black-hole port, 6 HEADs outstanding (Chromium's per-origin
> cap) with ZERO ever settling, and `_runStallCheck()` runs on that promise's
> continuations, so **the playback watchdog got no tick at all** for the whole
> stall: the exact failure mode `stall-guard.ts` exists for became "no watchdog"
> instead of "reload the stream". Upstream added `AbortController` +
> `PROBE_TIMEOUT_MS` 4.5 s (a timeout IS unreachability, so it feeds the same
> failure path), one shared `_probeInFlight` flag both probes use (their
> continuations would otherwise all land at once and each move the failure
> count), and a `_destroyed` gate so a late abort cannot settle onto a
> torn-down element. (2) `shufflebag.json` was `JSON.parse(readFileSync(...))`
> inside EVERY consumer and `writeFileSync`-truncated in place, so a torn file —
> a kill mid-write, or this cache mount's documented post-publication
> corruption — 500'd `PATCH /video/:id/watched` *after* the row was marked (the
> outbox then retried into the same 500 forever), aborted harvest distribution,
> and threw inside `pullFromShuffleBag` before its exhaustion re-init. Worst
> case a torn `grabby-index.json` made `initShuffleBag` answer `[]` and write it
> — rotation and every `used` mark gone — and `syncBagForWatched`'s un-watch
> re-add pruned the bag down to one entry. Upstream made the reads tri-state
> (`missing` | `unreadable` | `ok`: `unreadable` may not change anything on
> disk) and `writeShuffleBag` sibling-temp + rename + skip-if-identical.
> (3) `flushOutbox()` took the head op with no claim and three clocks reach it
> (the head op's own backoff timer, the 3 s booster probe, the 5 s always-on
> probe), so every tick that found the backend reachable queued **another** POST
> for the same owed mark: measured on the app's own clocks, one reset then 100 s
> of silence = 57 unanswered requests, 48 outstanding at once against the six
> connections an origin gets — which stalls the `index.json` poll and the media
> stream too — and 19 client-deadline deaths each reported a verdict, so the op
> climbed to 20 attempts (2 earned) on requests the server never saw. Upstream
> added `Outbox.beginAttempt()` (hands out the head op only while nothing is
> outstanding; the flight settles from its own answer and the caller re-arms the
> clock) and `clear()` releases the claim, because teardown drops the
> subscription and neither callback would ever run.
> **`git merge-file` produced BOTH patched files clean — 0 conflicts.** Upstream
> worked in the harvest `finally`, the probe methods, the outbox flush and the
> JSON read/write helpers; this tree's patches are the URL prefix, the cookie
> ownership gate and the delete-route header strip, and after 11-20 the regions
> are disjoint. The patch set is **unchanged in content** at the new pin — the
> sorted non-blank added/removed line-SETS (vendored-vs-pin) are byte-identical
> across the two pins, no gate added or removed (`server.ts`: the 13 upstream
> lines md5 `bde575bf…` replaced by the 118 hub lines md5 `dab04ce5…`, 11 hunks
> either way; `app.component.ts`: 9 upstream lines `fbb0c9c8…` replaced by 23 hub
> lines `b9722d3b…`, 9 hunks either way). Only offsets move: `server.ts`
> new-side starts 274→275, 2149→1881, 2202→2267, 2233→2320, 2254→2351,
> 3497→2372…3615, 3631→3749, 3695→3807 (224–132 lines earlier, because
> upstream's new JSON helpers replaced bulk inline `JSON.parse` blocks higher in
> the file); `app.component.ts` 575→600, 1235→1311, 1621→1697, 1650→1726,
> 1694→1770, 1704→1780, 1771→1847. The 11-20 row's `11 and 9 hunks` was the
> `-U0` count for `server.ts` only; both files are 11 and 9 at the DEFAULT
> context on either side, which is what the numbers above are.
> Load-bearing ordering re-checked in the MERGED file, not assumed:
> `COOKIES_EXTERNALLY_OWNED` is still the first statement of
> `deleteTempCookiesFile()` (line 349, ahead of upstream's `try`, so a hub
> partition's vault jar is never unlinked) and that call still precedes
> `isHarvesting = false` in the harvest `finally`; `URL_PREFIX`/`MEDIA_PREFIX`
> (43, 47) and the `X-Partition-Slug` strip (3860) all present.
> `retry-policy.ts`, `stall-guard.ts`, `autoplay-order.ts`,
> `app.component.html`, `AGENTS.md`, `ARCHITECTURE.md` and all four test files
> are byte-copies of the new pin (`retry-policy.ts` grew `beginAttempt`/
> `settleAttempt` there, `fc497d0c…`); the merged `server.ts` is `04646ea4…` and
> the merged `app.component.ts` `4f5c5909…`. **This pin needs an image rebuild
> for BOTH halves** — `COPY stack/drivepod/backend/ ./` (the `drivepod-build`
> stage) bakes the backend and `COPY stack/drivepod/frontend/ ./` feeds
> `frontend-builder`, whose output lands at `/var/www/drivepod` — unlike the
> 11-19 pin, which touched no frontend file. The vendored `AGENTS.md` /
> `ARCHITECTURE.md` / `tests/` do NOT reach the image (the runtime stage takes
> only `drivepod/backend/{src,dist,node_modules,prisma,package.json}` plus the
> built SPA), so those files ride along for the `-v $PWD:/src` test recipe, not
> as baked content.

> **2026-11-20 re-vendor (54620bee → ca9a6f7).** One upstream commit, three
> transient-network latches that never released themselves — the owner's report was
> "a flaky link leaves state stuck even after the link comes back", and all three
> stuck states were real and each needed a different release:
> (1) `deleteTempCookiesFile()` ran as the FIRST statement of the harvest `finally`,
> an unguarded `fs.unlinkSync`, so a throw from it skipped the
> `isHarvesting = false` lines below it in the same block. node-cron swallows the
> rejection (`task-failed`, nobody listens), so the process stayed up, the flag
> stayed true, and every later 5-min round logged "Harvest already running —
> skipping" for the life of the container: an import route that refused for the
> same reason, i.e. a permanently frozen queue behind a one-second disk hiccup.
> Upstream made the cleanup best-effort (try/catch, `export`ed so T2 §20 can drive
> it), moved `isHarvesting = true` INSIDE the `try` so the releasing `finally` is
> armed from the instant the lock exists, and added the exported `harvestLockHeld`
> read seam. (2) The frontend's watched/progress outbox had ONE `retryAttempts`
> counter for the whole queue with a 10-attempt ceiling, so a 40 s blip charged
> every queued op and an op that was simply waiting its turn was dropped unheard —
> the server never persisted `watched=true`, and the next index poll put a finished
> track back in the queue, forever. Upstream extracted the pure `retry-policy.ts`
> (per-op budgets, 2 s × 2ⁿ capped at 60 s, transport failure = no verdict, 4xx =
> drop, FIFO so an older op is never starved, and a just-unwatched mark CANCELS its
> queued watched mark) and T7 drives it. (3) `MEDIA_ERR_NETWORK` was counted as a
> defect of the FILE, and at `MAX_TRACK_PLAY_FAILURES` the app POSTed
> `watched=true`: two 20 s blips mid-episode permanently finished a track nobody
> heard. `mediaErrorIsTransportError` (code 2 is the one code a file on disk cannot
> cause) keeps those errors out of the file's budget while still recovering them
> through the watchdog's own 3-reload budget.
> **The install had exactly ONE conflict**, in `deleteTempCookiesFile()`: upstream
> rewrote the whole function body (doc comment + `try`/`catch` + `export`) and this
> tree owns the `COOKIES_EXTERNALLY_OWNED` early return inside it — resolved by
> keeping BOTH, upstream's `export` and try/catch with the hub's gate as the first
> statement. That ordering is load-bearing: on the hub `COOKIES_FILE` is ALWAYS set
> (`gen-conf`'s tenant env), so the delete returns before any syscall and the
> stranding unlink never happens here at all; the upstream half is what protects the
> standalone shape and the case where the jar IS ours. `platform/tests/
> test_cookies_ownership.py` (6 tests) locks that contract from both sides — the jar
> `gen-conf` names IS the jar the backend calls `TEMP_COOKIES_FILE`, the gate is the
> token `COOKIES_FILE` (renaming either side alone must fail), the guard precedes
> every `fs` call in both helpers and stays ABOVE the `isHarvesting = false` release,
> `COOKIES_FILE` unset ⇒ both helpers byte-identical to upstream (a member partition
> with no vault still cleans up its own jar), and the harvest still takes the lock
> inside the `try` with the cleanup ordered before the release.
> `git merge-file` produced the rest clean: 0 conflicts in `app.component.ts`, and
> the patch set is **unchanged in content** at both pins — the sorted non-blank
> added/removed line-SETS are identical across the old vendored tree and the new one
> (`server.ts`: the 118 hub lines md5 `dab04ce5…` added over 13 upstream lines
> `bde575bf…`; `app.component.ts`: 23 added `b9722d3b…` over 9 removed `fbb0c9c8…`;
> 11 and 9 hunks either way, no gate added or removed). Only offsets move: `server.ts` new-side starts
> 339→345, 1798→1814, 2184→2200, 2252→2268, 2291→2307, 2315→2331, 3565→3596,
> 3703→3734, 3774→3805; `app.component.ts` 99→101, 124→126, 589→590, 1230→1250,
> 1616→1636, 1645→1665, 1689→1709, 1699→1719, 1758→1786.
> `retry-policy.ts` is a new upstream file, imported by `app.component.ts`, and it
> touches NO URL (grep for `http`/`apiUrl`/`MOUNT`/`URL` is empty), so — like
> `autoplay-order.ts` — it carries no mount patch and needs none.
> `stall-guard.ts`, `retry-policy.ts`, `app.component.html`, `autoplay-order.ts`,
> `AGENTS.md`, `ARCHITECTURE.md` and all four test files are byte-copies of the new
> pin (`6400be42…` is the merged `server.ts`, `06d99204…` the merged
> `app.component.ts`). **This pin needs an image rebuild for BOTH halves** —
> `COPY stack/drivepod/backend/ ./` + `COPY stack/drivepod/backend/src` bake the
> backend and `COPY stack/drivepod/frontend/ ./` feeds the `frontend-builder` stage —
> unlike the 11-19 pin, which changed no frontend file. Deployed: `main-KVNTVSIQ.js`,
> `APP_VERSION 1.17.0`, the served bundle carrying the outbox policy and the baked
> `dist/server.js` carrying `harvestLockHeld`; rounds log
> `Using partition vault jar at …/users/owner/cookies.txt` and
> `GET /api/harvest-status` (as the owner tenant on `PORT=3000`) answers
> `"isRunning":false` with `"session":{"state":"up","fresh":true}`. The pre-recreate
> container's log held exactly ONE `Harvest already running — skipping` line, at
> `11:55:00.409Z` while the `11:50:00.287Z` round was still transferring — one round
> overlapping the next tick, which completed 3 s later and released the lock, not a
> strand. `/var/log/sup/*.log` is container-local, not a volume, so recreating on the
> rebuilt image restarts it: the current log holds one START/FINISHED pair, zero skips.

> **2026-11-19 re-vendor (00f68c4 → 54620bee).** One upstream commit, the fix for
> the harvest tab's `session status unknown` badge — and for the reason it was
> worth fixing here rather than upstream-only: `gen-conf`'s tenant env has named
> each partition's state file (`…/users/<slug>/session-state.json`) since the hub
> existed (5f49433), but the vendored backend still opened a hardcoded
> `/shared-cookies/session-state.json`, which the hub never creates. ENOENT in
> BOTH readers (the harvest gate and the status route had separate reads), so the
> badge reported "unknown" for the whole container lifetime while the vault's own
> file said `up`, and the gate blocked nothing: 96 admitted harvest rounds, zero
> `Cookie session dead` log lines. A missing file is indistinguishable from a
> gate that was never wired, so the silent half — a genuine `down` verdict being
> ignored — was the actual hazard.
> Upstream put the path behind `COOKIE_SESSION_STATE`, the name `gen-conf` and the
> vendored exporter already used, and made `readSessionState()` the single reader
> for the gate and the badge. **No hub patch was required** — the env key was
> already emitted, the consumer just had to be taught to read it — which is
> precisely the failure mode a rename on either side re-opens, so
> `platform/tests/test_session_gate.py` now locks the producer↔consumer contract:
> the key gen-conf writes is the key the vendored source reads, it points beside
> that tenant's `COOKIES_FILE`, the host's fan-out list and the member's own env
> name the same file, the backend has exactly ONE reader (no second
> `fs.readFileSync` of a literal mount), a missing/torn/stale file is still NOT a
> verdict, and the unset fallback is still the standalone mount.
> `git merge-file` merged CLEAN (0 conflicts): upstream worked inside
> `sessionGateOpen()` and the status route, the eleven mount patches are elsewhere,
> so the patch set is **unchanged in content** — 11 hunks, the same 118 `>` and
> 13 `<` content lines at both pins, sorted content line-set md5 `73a6c867…` on
> both sides. Only the last three hunks' new-side offsets move by the +21 lines the
> upstream commit adds (3544→3565, 3682→3703, 3753→3774); the table below is
> otherwise exactly as recorded at `00f68c4`. `AGENTS.md`, `ARCHITECTURE.md` and
> `tests/pure-logic.test.mjs` are byte-copies of the new pin (`a53f2962…`,
> `abf2ec0a…`, `65fa2fc7…`); `backend/src/server.ts` is the merged tree
> (`a6ff76eb…` upstream-side, this tree carries the 11 hunks). Upstream's
> `.env.example` gained the documented knob but that file is not vendored (the hub
> supplies the value through supervisor's tenant env, never an `env_file`). No
> frontend file changed, so the built bundle stays `main-FET5B5YG.js`
> (`APP_VERSION 1.16.0` unchanged at both pins). The image rebuild is owed for
> exactly one file: `COPY stack/drivepod/backend/src ./drivepod/backend/src` bakes
> `server.ts`; the vendored docs and `tests/` are not COPYed anywhere.

> **2026-11-17 re-vendor (ca04586 → 00f68c4).** One upstream commit, the follow-up
> round on the owner's report: `onerror` decided a media error's owner from
> `audio.src`, which a new assignment had already retargeted, so an aborted load
> charged the healthy track a press had just selected — two such charges hit
> `MAX_TRACK_PLAY_FAILURES` and marked watched a file nobody had heard. Upstream
> added `mediaEventTrackId` / `mediaErrorIsTrackDefect` /
> `playRejectIsTrackDefect` to `stall-guard.ts` (byte-identical copy here) and
> routed `onerror`, `onwaiting`, `onstalled` and `saveProgress` through that
> ownership gate. The mount patch set is again **byte-unchanged** (9 hunks, same
> 24 `>` and 9 `<` lines): the re-copy is a `git merge-file` with exactly ONE
> conflict, in the play-reject final-probe block, where upstream added two lines
> directly above the sixth `${this.apiUrl}/stream/…` HEAD probe — resolved by
> keeping upstream's `playRejectIsTrackDefect(er?.name)` guard and this tree's
> `apiUrl` URL. `app.component.html`, `autoplay-order.ts` and both new test files
> are unaffected; `AGENTS.md` / `ARCHITECTURE.md` are byte-copies of upstream.
> Only the hunk offsets move (new-side starts 96→99, 109→124, 571→589,
> 1182→1230, 1514→1616, 1543→1645, 1578→1689, 1587→1699, 1632→1758) and no env
> gate was added. Deployed bundle: `main-FET5B5YG.js` (`APP_VERSION 1.16.0`,
> built by the `frontend-builder` stage from THIS tree; the bare upstream tree
> builds `main-BYLUDOPH.js`).
> The pin moved with a same-day DrivePod history rewrite: a real deployment
> hostname had been added as a fixture literal in
> `tests/stall-guard.test.mjs` (it survived the 2026-11-16 sweep because that
> file was new that day), and the rewrite replaced it with `example.com` per the
> placeholder convention. The pre-scrub tip `b896cc6` is dead upstream, `00f68c4`
> is its rewrite. Patch content and both built bundles are unchanged by it — the
> rewrite touched only that one test-file blob, which no Dockerfile `COPY`
> reaches.

> **2026-11-17 re-vendor (bf1bf3a → ca04586).** One upstream commit: the owner
> asked for the ⏮️ button back. `skipPrevious()` (button + `previoustrack`
> handler) is restored as `stopAndAdvance(left, manualPrevMode(autoplayMode()))`
> — a new pure `manualPrevMode` in `autoplay-order.ts` flips the chosen mode to
> its opposite direction ('newer'/'newest' → 'older', 'older'/'oldest'/'off' →
> 'newer'), always relative, so a Next then Previous returns the origin track —
> and both halves are gated on `skipMarksWatched`: with that setting on, ⏭️
> MARKS the left track finished (out of the queue and the bag), so a back step has
> nothing to undo, hence the button is not rendered and the handler no-ops (it
> stays registered, or the OS key becomes a rewind). `app.component.html` gains
> the `@if (!skipMarksWatched())` around the button and `app.component.ts` the
> import, the `APP_VERSION 1.15.0` bump and the method; T6 grew 43 → 49
> assertions. My edit touched only regions the mount patches do not (the import
> line 15 and the handler block beside `skipNext`), so the re-copy is again a
> clean `git merge-file`, 0 conflicts, and the patch set below is **byte-unchanged
> in content** — only the `diff` line offsets of the last five `app.component.ts`
> hunks move (+54: 1514→1568, 1543→1597, 1578→1632, 1587→1641, 1632→1686), and no
> env gate was added or changed.
> `autoplay-order.ts`, `app.component.html`, `tests/autoplay-order.test.mjs`,
> `AGENTS.md` and `ARCHITECTURE.md` stay byte-identical copies of upstream.
> Deployed bundle: `main-CZLG6CYG.js` (`APP_VERSION 1.15.0`, one `skipPrevious`
> reference), built by the `frontend-builder` stage from THIS tree — the vendored
> `app.component.ts` carries the mount patches, so its hash differs from a build
> of the bare upstream tree (`main-72LZIXZ7.js`).

> **2026-11-17 re-vendor (0642f8a → bf1bf3a).** Three upstream commits, on
> history that was rewritten the same day (the hub-hostname scrub), so every
> DrivePod SHA quoted here is post-rewrite — the `23b03a9` / `1db5b42` /
> `1deb2bb` names this doc used before are gone upstream. `c610d0d` is the
> owner's three reported symptoms: `folderCorruptionReason()`
> judges a cache folder by EXACT file names (FrogRock's `<id>.mp3.tr64k.mp3`
> radio transcode and GrabbyTube's `<id>.mp3.bak` are no longer "Multiple .mp3
> files" that get a healthy grabby row — and its watched/progress state —
> deleted), `DELETE /api/video/:id/grabby` decides library-track-ness from the
> sidecar `createdAt` marker instead of the DB row (a row already gone is a
> landing consume, not a 404 the Delete key alerts on), and
> `frontend/src/app/autoplay-order.ts`'s pure `pickNextTrack(queue, mode,
> finished?)` is now the one pick behind EVERY advance — page-load autoplay,
> defunct skip, unplayable give-up, post-refresh fallback, the manual ⏭️
> (`manualNextMode`: `off` → `older`) and `consumedGrabbyTrack()` — with the ⏮️
> button and the `previoustrack` handler removed. `e1c7c6a` + `bf1bf3a` are the
> `AGENTS.md`/`ARCHITECTURE.md`. Upstream's new lines and the hub patches again
> touched **disjoint** regions, so this re-copy is a clean 3-way merge
> (`git merge-file`, 0 conflicts): the patch set below is byte-unchanged and no
> env gate was introduced or changed. The frontend gains a file
> (`autoplay-order.ts`, imported by `app.component.ts`, never touches a URL so
> there is no mount concern) and T6 (`tests/autoplay-order.test.mjs`), both
> carried byte-identical; `tests/run-scratch.sh` gained
> `--add-host grabbytube:127.0.0.1` because T2 §18 drives the consume route
> against a stubbed grabbytube on that hostname. Deployed bundle:
> `main-J5K7G6VO.js` (`APP_VERSION 1.14.0`).

> **2026-11-16 re-vendor (c3a2b15 → 0642f8a).** Upstream changed the grabby
> shufflebag (played tracks now leave the bag: `initShuffleBag` set-asides
> watched rows, `reconcileShuffleBag` gained a third `pruneIds` argument,
> `distributeGrabbyItems` skips played pulls, and the watched/unwatched routes
> call a new `syncBagForWatched`) and the frontend's `newest` autoplay (a new
> `_playFreshest` that re-fetches `index.json` before picking — it reuses the
> existing `fetchIndexWithProgress()` helper, so it inherits this tree's
> `${MOUNT}/cache/…` patch for free). Upstream's new lines and the eleven hub
> patches touched **disjoint** regions of both patched files, so that re-copy
> was a clean 3-way merge too.

`backend/src/server.ts` (11 hunks)

| Anchor | Patch | Gate |
|---|---|---|
| `const port` / `app.listen` | `PORT` and `HOST` are read from the environment (`3000`/`0.0.0.0` defaults); the hub supervises one backend per partition on its own loopback port | unset ⇒ today |
| top of `app` setup | `URL_PREFIX = HUB_URL_PREFIX` registers ONE middleware that peels the mount off `req.url` (routes stay declared bare; `req.originalUrl` keeps what the client asked for). `MEDIA_PREFIX` = `/cache` or `<prefix>/cache`. `GRABBY_API_URL` replaces the hardcoded `http://grabbytube:8101` | `HUB_URL_PREFIX` unset ⇒ no middleware, plain `/cache` |
| `updateIndexFile()` | returns the `ProgressEntry[]` it just wrote (`null` on failure) so a caller can mirror it; `audioPath`/`thumbnailPath` in **index.json only** get `MEDIA_PREFIX` (DB rows and per-item JSON keep bare filesystem paths, and the guard accepts both forms so nothing is mounted twice). Upstream's `revertForeignGrabbyRows()` also calls it — the revert needs no change, and its rewrite of index.json comes out prefixed exactly like every other writer's | `MEDIA_PREFIX` = `/cache` ⇒ byte-identical output |
| `MEMBER_USER_RE` + `writeMemberProgress()` | mirrors the progress list into `progress-<X-User>.json`, the file the gateway's `cache/progress.json` alias serves, so two members of one partition (or one user's phone and car) never overwrite each other's resume point. Name must match `hubdb`'s shape or the mirror is skipped | no `X-User` header ⇒ no extra file |
| `POST …/watched` | passes the freshly derived list to `writeMemberProgress(req.headers['x-user'], …)`; a failed regeneration leaves both files alone | |
| remote delete (`resolveGrabbyAudioPath` owner) | `DELETE` goes to `GRABBY_API_URL` and carries `X-Partition-Slug` (only when `HUB_SLUG` is set — an empty header value is a different request than none) plus `X-User` when the gate named one | unset ⇒ today's URL, today's headers |
| harvest `cmd` | yt-dlp executable from `DRIVEPOD_YTDLP`; PO-token sidecar from `DRIVEPOD_BGUTIL_URL` | both default to today's values |
| `writeTempCookiesFile()` / `deleteTempCookiesFile()` | `COOKIES_FILE` set ⇒ this partition's vault OWNS that path, so a harvest neither unlinks it at start/finish (that threw away the vault's export in the first round and left every later yt-dlp run cookieless, which is what the bot check then punished) nor overwrites it from an uploaded cookie file. `ca9a6f7`'s best-effort `try`/`catch` lands upstream-side; the hub's ownership refusal is this early return ABOVE that `try`, so on a hub tenant the delete returns before any syscall | `COOKIES_FILE` unset ⇒ both helpers byte-identical to upstream |


Carried along byte-identical from upstream (no listen patch):
`frontend/src/app/autoplay-order.ts` (the pure advance pick) and
`frontend/src/app/retry-policy.ts` (the pure outbox policy), both imported by
`app.component.ts` and neither naming a URL, so neither needs a mount patch and the
patched-file set stays exactly two files;
`frontend/src/app/stall-guard.ts` (exports `streamTrackId`,
`mediaEventTrackId`, `mediaErrorIsTrackDefect` / `mediaErrorIsTransportError`,
`playRejectIsTrackDefect`), `frontend/src/app/app.component.html`,
`tests/autoplay-order.test.mjs` (T6, 49 assertions),
`tests/stall-guard.test.mjs` (T4, 68 assertions),
`tests/retry-policy.test.mjs` (T7, 53 assertions),
`tests/pure-logic.test.mjs` (T2 §16-§20: the authorship marker, the
`folderCorruptionReason` verdict, the consume route, the session gate's file, and
the stranded-harvest-lock dead end via the exported `harvestLockHeld` seam),
`tests/content-audit.mjs`
(A14/A14b key orphan and grabby-label checks on the `createdAt` marker),
`AGENTS.md`, `ARCHITECTURE.md`.

**Upstream c3a2b15 is the authorship-marker fix, and it changes what the hub's
`/data` looks like on first start.** Ownership of a `cache/<id>/` folder is now
GrabbyTube's sidecar `createdAt` (`isGrabbyAuthored` /
`sidecarIsGrabbyAuthored`), never "a sidecar has a `videoId`" (DrivePod's own
writers emit that key too) and never "the index lists it". Consequences:
`loadGrabbyIndex()` drops unmarked entries and logs the count; the cleanup
orphan/corrupt rules protect a folder only when the marker agrees with the DB
label; `initShuffleBag` (now exported) seeds from the filtered index;
`distributeGrabbyItems` refuses to convert an `isGrabby:false` row twice (the
planner spends no slot on it, and a row inserted between filter and placement
is refused again); and `revertForeignGrabbyRows()` runs FIRST at startup —
before the bag seed, the artist backfill and the first harvest — restoring
`publishedAt`/`channelId` from the sidecar and recreating a deleted channel
INACTIVE. For a migrated hub that means: rows the old bare sweep flipped to
`isGrabby` come back to the normal queue on the first start (watched,
progress, ignored and protected untouched; no sidecar ⇒ stays grabby), while
`grabby-index.json` itself keeps its foreign entries until some GrabbyTube
event rebuilds it (download, delete, meta edit or a tunester run) — harmless,
because every DrivePod reader filters on the marker, and the entry simply
stops being offered to the bag until then. Nothing outside this tree has to
change for that.

`frontend/src/app/app.component.ts` (9 hunks)

`mountBase(baseURI)` derives the mount from `<base href>` (empty at `/`), so ONE
hashed bundle serves the portal root and every `/l/<slug>/` shell. `apiUrl` and
the `/api/stream/…` sites (play, HEAD probes, retries) are built from it.
`index.json`/`progress.json` are fetched as `${MOUNT}/cache/…`. No build-time
prefix: the gateway writes the per-partition shell (`platform/gen-conf.py`).

c3a2b15 moved the "is this the same track?" decision into
`stall-guard.streamTrackId(audio.src)` (`/\/api\/stream\/([A-Za-z0-9_-]+)/`) —
the one place a mount prefix could have broken track identity, and it does not:
the src this file assigns is `${MOUNT}/api/stream/<id>`, and the regex reads the
`/api/stream/<id>` tail, so it matches at the portal root (`/api/stream/x`) and
under a mount (`/l/family/api/stream/x`) alike. That holds only while the
gateway leaves the tail intact, which it does — `location /l/<slug>/api/`
proxies with no rewrite (only the tuner's `/l/<slug>/api/` rewrites, and that is
tunester, never the stream) and the front partition's bare aliases forward
`/api/stream/…` unchanged. T4's `streamTrackId` cases prove both shapes
(`node tests/stall-guard.test.mjs`, now 64 assertions). mediaSession artwork
still uses `video.thumbnailPath` exactly as index.json carries it — prefixed by
the backend, so nothing here needed a change.

## `stack/grabbytube/` — GrabbyTube @ 0e6c178

> **2026-12-01 re-vendor (`fc508fd` → `0e6c178`).** One upstream commit —
> *"sources: release the panel's lock before asking it to re-read"* — found by
> pressing the feature in a real browser instead of reading it. A landed pick left
> the panel frozen on the press's own state for the rest of the session: the applied
> row's button stayed `Applying...`, every other `Use this` stayed disabled, and the
> library line still described the OLD file, although the library file had already
> changed under it. Cause: `sourcesBusy` is the panel's one-request-at-a-time lock and
> `loadSources` opens with `if (sourcesBusy) return;`, and the apply handler called
> `await loadSources(...)` while still holding that lock — so the refresh returned at
> once and the `innerHTML` that re-enables the buttons was never written. The `finally`
> released the flag, which is why nothing else in the app was affected and why the
> panel still opened fine on the next track: only the re-read the press itself asked
> for was swallowed. Upstream's fix clears the claim before the call; `loadSources`
> re-takes it for its own request and clears it in its own `finally`, so the
> one-at-a-time rule the lock exists for is unchanged. Frontend only: `app.js` + the
> `?v=29` → `?v=30` cache-bust.
>
> Install: `git merge-file` (current = the vendored copy at `fc508fd`, base =
> `fc508fd`, other = `0e6c178`, `-p --diff3`) gave **0 conflicts** in
> `static/js/app.js` and its merge output IS the installed file (`cmp`-identical);
> `static/index.html` gave its usual **1** (the `?v=` bump on the line the hub makes
> relative — resolved by hand to relative + `?v=30`). Everything else in the tree is
> byte-identical between the two pins (`api/routes.py` `ab133f6f…`, `processor.py`
> `34bca42e…`, `tunester.py` `5b73ddcf…`, `config.py` `0ba7e3f1…`, `db.py`
> `44487ebf…`, `main.py` `5b37e18f…`, `static/css/style.css` `73140316…` by blob md5),
> so those vendored copies did not move. Patch set **unchanged in content**: `app.js`
> 13/1 (`3fe63b8e` hub lines added over `40ae8c9e` upstream lines), 1 hunk at `-U0` and
> 1 at default context, identical at both pins — the hub's patch is only the mount
> header, which upstream's fix does not touch. `static/index.html` stays 7/2 at both
> widths, its SETS differing only in the one line upstream moved at both ends
> (`c6826245`/`4117455a` at `de7efeb` → `04205d50`/`c01f4382` at `fc508fd` →
> `1d854498`/`2ac19089` at `0e6c178`).
>
> `platform/tests/test_grabby_sources_routes.py` grew 22 → 23 tests: the new one reads
> the apply handler's own region and asserts the ORDER (`sourcesBusy = false;` must
> appear BEFORE `await loadSources(` in it, with the failure path's release and its
> `b.disabled = false;` still present) plus the premise the ordering depends on
> (`loadSources` still refuses while the lock is held) — presence-of-statements checks
> would have passed on the broken code. Platform suite in-image with
> `LISTEN_TEST_NGINX=1`: **417 passed / 0 skipped** (416 at `fc508fd`). Live proof after
> the recreate, as the owner member in headless Chromium over the gateway: pressing
> `Use this` on a refused row re-read the panel — the header, the library line and the
> `src-current` marker all followed the new file, and the buttons came back enabled.
> `COPY stack/grabbytube ./grabbytube` bakes `static/`, so this pin owes a rebuild +
> recreate.

> **2026-12-01 re-vendor (`de7efeb` → `fc508fd`).** One upstream commit —
> *"sources: mark the pick, name it, and date it correctly"* — the round that made
> the override legible after using it. A manual pick was written nowhere the panel
> could read: the ledger describes the RUN, so the row a person chose still said
> REJECTED and nothing on the track said which row had become its audio. Upstream
> therefore grew `mark_tuned(vid, source_key=None)`, storing the picked blob as
> `tunedSource` in the catalog row and the per-item JSON (and the index entry that
> copies it), `processor.py`'s reset job writing `"tunedSource": None` beside the
> `tuned: False` it already wrote, and `GET /tracks/{vid}/sources` handing the value
> back as `library.tuned_source` — the key the panel's `currentKey` reads FIRST, so a
> chosen-but-refused row paints `src-current`. Also three bugs found by using the
> panel: `bit_rate` was read from `now.get("bit_rate")` while `_get_audio_metadata`
> spells ffprobe's stream value `bitrate` (so the library line never showed the
> bitrate it had); `posted` is an NZB `pubDate` in EPOCH SECONDS, not a YouTube
> `uploadDate` YYYYMMDD, so the old slicer printed `posted 1596-29-42` (its helper is
> gone, replaced by `fmtWhen`); and a landed pick collapsed the panel header to the
> bare artist, because the name was rebuilt from `artist + year` instead of taken from
> the apply reply. `static/index.html`'s cache-bust moved 28 → 29.
>
> Install: upstream's range is exactly six files (`api/routes.py processor.py
> tunester.py static/js/app.js static/index.html static/css/style.css`), four of them
> hub-patched. `git merge-file` (current = the vendored copy at `de7efeb`, base =
> `de7efeb`, other = `fc508fd`, `-p --diff3`) gave **0 conflicts** in `api/routes.py`,
> `processor.py`, `tunester.py` and `static/js/app.js`, and for all four the merge
> output IS the installed file (`cmp`-identical) — which is the proof the patch set
> did not move. `static/index.html` gave its usual **1** conflict (the `?v=` bump
> sitting on the line the hub makes relative; resolved by hand to relative + `?v=29`),
> and `static/css/style.css` merged clean and is a **byte copy of the pin** (`cmp`
> quiet, 0/0 line-SETS): the new `.src-current .src-size::after` rule needs no hub
> patch because it is pure CSS with no URL in it. `config.py`, `db.py` and `main.py`
> are byte-identical between the pins (blob md5 `0ba7e3f1…`, `44487ebf…`, `5b37e18f…`),
> so their vendored copies did not move and were not re-merged.
>
> Patch set **unchanged in content** for every patched file, measured under the recipe
> at the end of this section (ADDED/REMOVED CONTENT line-SETS, vendored-vs-pin,
> identical at both pins): `api/routes.py` 31/2 (`9c646ff6` hub lines added over
> `0444512d` upstream lines), `main.py` 22/0 (`56ae0c1f`, nothing removed), `config.py`
> 41/0 (`1e4424cb`), `db.py` 39/4 (`d8bc145a` over `9481bef3`), `processor.py` 80/30
> (`9de8f66e` over `9c97049e`), `tunester.py` 59/16 (`d3fe28ed` over `293fac77`),
> `static/js/app.js` 13/1 (`3fe63b8e` over `40ae8c9e`). Hunk counts (the separate
> `grep -c '^@@'` measurement) are `-U0`/default `api/routes.py` 3/3, `main.py` 2/2,
> `config.py` 5/4, `db.py` 4/3, `processor.py` 14/8, `tunester.py` 10/6, `app.js` 1/1,
> `static/index.html` 2/2, `static/css/style.css` 0/0 — the same numbers at both pins,
> with only offsets moving: `api/routes.py` -1024→-1030 (the hub's ledger-route insert
> shifted by the 6 upstream lines added above it), `processor.py` -668→-673,
> -702→-707, -704→-709 (the `tunedSource` line upstream added inside the reset job),
> `tunester.py` -495→-502, -632→-639, -643→-650 (upstream's `mark_tuned` docstring
> grew 7 lines above the hub's `_slug_header`/`_hardlink_delivery` inserts). Only
> `static/index.html`'s SETS differ, and only in the two lines upstream itself moved
> at both ends: `?v=28` → `?v=29` on the hub's relative script line, and the pin's own
> root-absolute copy of that line on the REMOVED side (`c6826245`/`4117455a` →
> `04205d50`/`c01f4382`), both 7/2 at both widths.
>
> Nothing hub-specific was needed this round: the pick's marker is data in files both
> deployments already own, and the new `tuned_source` key is one more field on a route
> the gateway already mounts. Verification: `test_grabby_sources_routes.py` grew 19 →
> 22 tests — a pick run through the REAL catalog/sidecar/index writers (only ffprobe
> stood in for) proves `tunedSource` lands in all three, keeps the sidecar's
> DrivePod-owned keys and `createdAt`, and comes back as `library.tuned_source`; a
> retune's `mark_tuned(vid)` with no key CLEARS a stale one in catalog and sidecar
> together; and a wiring test locks the two ends of the contract together (`app.js`
> reads `lib.tuned_source`, `currentKey` prefers it over the delivered row, the CSS has
> the `src-current` marker, `posted` goes through `fmtWhen`). `test_reset_source.py`'s
> fixture now carries `tunedSource` the way a pick leaves it, and its three reset
> assertions demand it is null in sidecar, index and catalog — "back to source" must
> not leave a dead pick pointing at a file it no longer has. Platform suite in-image
> with `LISTEN_TEST_NGINX=1`: **416 passed / 0 skipped** (was 413 at `de7efeb`; +3 in
> the sources file). `COPY stack/grabbytube ./grabbytube` bakes `static/` and the
> `.py`, so this pin owes `docker compose build` + `up -d --force-recreate`.
>
> **2026-12-01 re-vendor (9df8376 → de7efeb).** One upstream commit —
> *"sources: show what tunester tried, and let a person overrule it"* — the
> library's window onto the tuner's evidence: `GET /tracks/{vid}/sources` answers
> with tunester's attempt ledger for the track's own query plus a `library` block
> naming the file the owner has now, `GET
> `/tracks/{vid}/sources/blob/{store}/{key}` relays one cached blob (tunester's
> 206 + `Content-Range` pass straight through, so a 60 MB album pluck is
> auditionable from anywhere in it without downloading it first), and the
> token-guarded `POST /tracks/{vid}/sources` makes one refused candidate the
> track's audio. `main.py`'s guard list grew `_PROTECTED_POST_TRACK_SOURCES`
> beside the meta route — the GET on that same path stays unguarded, like every
> other read, because auditioning is a read. `static/css/style.css` carries the
> panel's CSS and is a byte copy of the pin (no hub patch).
>
> Install: upstream's range touches exactly six hub-patched files
> (`api/routes.py main.py static/css/style.css static/index.html static/js/app.js
> tunester.py`); `git merge-file` (current = the vendored copy, base = `9df8376`,
> other = `de7efeb`) gave **0 conflicts** in `api/routes.py`, `main.py`,
> `static/js/app.js` and `static/css/style.css`, **1** in `static/index.html` (the
> `?v=` cache-bust on the line the hub makes relative — resolved by hand to
> relative + `?v=28`), and **2 spots in `tunester.py`** where the merge came out
> clean but WRONG: upstream grew `_submit`/`_job`'s `session.get(...)` and
> `_replace_file`'s download without the hub's `headers=_slug_header()`, so the
> apply call and its job poll needed that argument added by hand. `config.py`,
> `db.py` and `processor.py` are byte-identical between the pins (their blobs are
> `12b66d5a…`, `789314f0…`, `73a1a93c…` by sha256), so their vendored copies did
> not move and were not re-merged. Patch set **unchanged in content** — the
> vendored-vs-pin ADDED/REMOVED CONTENT line-SETS under the recipe at the end of
> this section are identical at both pins for `api/routes.py` 31/2 (`9c646ff6`
> over `0444512d`), `main.py` 22/0 (`56ae0c1f`, nothing removed), `config.py`
> 41/0 (`1e4424cb`), `db.py` 39/4 (`d8bc145a` over `9481bef3`), `processor.py`
> 80/30 (`9de8f66e` over `9c97049e`) and `static/js/app.js` 13/1 (`3fe63b8e` over
> `40ae8c9e`); only offsets move (`api/routes.py` -566→-592, -909→-1024; `main.py`
> -86→-92). Hunk counts are a SEPARATE measurement of the same diff: `api/routes.py`
> 3/3 (old/new pin) at both context widths, `main.py` 2/2, `config.py` 5 at `-U0`
> and 4 at default, `db.py` 4/3, `processor.py` 14/8, `app.js` 1/1,
> `static/index.html` 2/2. `tunester.py` is the one file whose ADDED set GREW,
> 57/16 (`a01d32db` over `293fac77`) → 59/16 (`d3fe28ed` over `293fac77`), and the
> growth is exactly the two `headers=_slug_header(),` argument lines upstream's new
> calls need (`POST /api/apply` and its `GET /api/job/<id>` poll) — the REMOVED set
> is byte-identical and the diff is 8→10 hunks at `-U0` (4→6 at default context)
> for the same two insertions. That is the same gate extended to two more requests,
> not a new one: the ledger and blob reads deliberately carry NO slug, because
> nothing about `/api/attempts` or `/api/<store>/<key>` is partition-specific, while
> an `apply` job DOES take it, because the slug is what lands the picked delivery in
> the shared blob store for the partition to hardlink (see `platform/poolimport.py`).
> `static/index.html` is 7/2 at both pins and its two SETS differ ONLY in the one
> line upstream itself moved at both ends of the pair — the `?v=` cache-bust
> (27 → 28) sitting on the hub's relative-ref line (`276fb142`/`56e3b5cc` →
> `c6826245`/`4117455a`).
>
> Verification that the hub contract survived: `platform/tests/
> test_grabby_sources_routes.py` (19 tests, passes in-image) drives the vendored
> modules with an `aiohttp` recorder — the ledger is asked for with `_run_one`'s
> own query (`ledger_name` == `Artist - Title`, the string the tuner was given), a
> tuner with no record for that name and a tuner that is down both answer
> `found: false` + the query instead of throwing, EVERY tunester answer is
> relayed rather than re-synthesised (the 206 with its `Content-Range`,
> `Content-Length` not duplicated onto a partial body, tunester's own 404 "not
> cached" body so a stale panel says that and not "dead player"), only a transport
> failure raises and it reaches the panel as a 502 naming the reason, the store
> and the 40-hex key are validated before anything is fetched, the token guard
> fires on the POST and not on the GET of the same path, and a landed pick
> hardlinks the pool blob, keeps `createdAt` in the merged sidecar, deletes the
> stale FrogRock transcode, leaves no scratch, and never claims a DrivePod-owned
> folder — while a pick that never landed leaves the track's MP3 bytes exactly as
> they were.
>
> **2026-11-30 re-vendor (b1c2708 → 9df8376).** One upstream commit — *"tracks:
> put a tuned track's original YouTube audio back"* — the feature the library
> never had: a tuned track could only move forward (tunester replaces the MP3
> with a verified studio rip and nothing undid it; clearing the tuned flag fixed
> the bookkeeping while the studio file stayed). Three pieces upstream: a job
> `kind` (`enqueue_job(kind=, force=)`, `force` drops ONLY the
> "already downloaded" skip and keeps the queued check), `process_reset_job`
> (restore from `<vid>.mp3.bak` when `convert_library.py` kept a master, else
> re-download the same id; the new audio stages as `<vid>.reset.mp3` and takes
> the track's name via `os.replace` only after it PROBES playable, so a reset
> that dies halfway leaves the tuned delivery byte-identical, and the scratch is
> namespaced so a folder's own files can never be mistaken for download
> products; the sidecar JSON is MERGED, because its `createdAt` is the ownership
> marker DrivePod reads), and the routes — `POST /tracks/reset-source` (now in
> `PROTECTED_POST_PATHS`), `GET /tracks/reset-source` reading its rows back
> through the `list_jobs` kind filter, and `POST /tracks/clear-tuned` taking an
> optional `video_ids` so a selection clears its own flags instead of the whole
> library. The engine that turns a YouTube upload into a library MP3 moved out of
> `process_job` into `fetch_source_audio(...)` so harvest and reset share ONE
> implementation.
>
> Install: upstream's range touches exactly the 7 hub-patched files
> (`api/routes.py db.py main.py processor.py static/index.html static/js/app.js
> tunester.py`), merged with `git merge-file` against the vendored copies.
> Patch set **unchanged in content** — vendored-vs-pin added/removed CONTENT
> line-SETS (blank lines dropped, trimmed, sorted, unique) identical at both
> pins: `routes.py` 30 add / 2 rm, `db.py` 29 / 4, `main.py` 22 / 0,
> `static/js/app.js` 11 / 1, `tunester.py` 31 / 4, and `static/index.html`
> 7 / 2 differing ONLY in the one line upstream itself moved at both ends of
> the pair (the `?v=` cache-bust, 26 → 27, on the hub's relative-ref line).
> The eighth patched file, `config.py`, is byte-identical between the pins, so
> the vendored copy (the hub's `db_path`/`catalog_path`/`ytdlp`/`bgutil_url`/
> `cookies_file` knobs) was left untouched.
>
> **Metric caveat worth keeping:** a byte-exact (indentation-sensitive)
> line-set comparison reports `processor.py` drifting 79→78 add / 27→25 rm. The
> three drifting lines are upstream's OWN text, not hub patches lost in the
> merge — `import shutil` moved from a vendored-only position to the top of the
> file (upstream added it there for its new engine), and `# Build yt-dlp download
> command` plus one `finally:` moved into `fetch_source_audio`, i.e. the hub's
> patched lines survive at a different indent. Every one of them is a line the
> upstream range itself wrote (`git diff b1c2708..9df8376 -- processor.py`), so
> the honest claim is indentation-INSENSITIVE identity plus attribution, which is
> what the numbers above quote; the byte-exact counts are quoted here so a later
> harness that greps raw diff lines knows why they differ.
>
> Verification that the hub contract survived: `platform/tests/
> test_reset_source.py` (17 tests, passes in-image) drives the vendored modules
> with a stub yt-dlp that records its own `argv[0]`, so the hub's gate wrapper is
> proven to head BOTH yt-dlp calls in the NEW download path (a gate regressing to
> a plain `yt-dlp` literal is the silent failure mode here), that a reset obeys
> the DrivePod ownership contract (`createdAt` survives the merged sidecar), that
> the stale FrogRock transcode is invalidated and only `<vid>.reset.*` scratch is
> ever cleaned, and that scoped `clear-tuned` passes a selection through while an
> empty body stays today's library-wide press. `config.py` is identical between
> the pins, so the vendored copy (the hub's `db_path`/`catalog_path`/`ytdlp`/
> `bgutil_url`/`cookies_file` knobs) was deliberately left untouched.

> **2026-11-18 re-vendor (02f75aa → b1c2708).** One upstream commit, the owner's
> "the retune list is empty whenever I come back, even though I left it running"
> follow-up on the frontend side: the queue panel's reads are driven by one 1s
> tick plus a **deadline** (`setTunesterNextPoll`) the last answer chose — 2 s
> while a batch is live (a row moves at most every 5 s), 10 s idle (so a batch
> started in another window or resumed by a restart still locks the button here),
> 30 s when GrabbyTube is not answering — instead of a self-rearming
> `setTimeout` chain. A chain dies with one browser timer, and a backgrounded tab
> gets its timers clamped (1/s, then ~1/min), so the chain armed while visible
> never rearms and the panel freezes for the rest of the batch; a missed tick only
> delays a deadline, so the next tick reads at once. Poll repaints are suppressed
> unless the row HTML actually changed (`tunesterRowsHtml`), because innerHTML
> wipes scroll position and text selection and polls are continuous now; a poll
> failure logs and backs off instead of alerting, and a taken-BEFORE-request
> `panelGen` counter is what keeps a clear's answer from being painted over by a
> read that started before it. `index.html`'s `?v=` moved 25 → 26. Both hub-
> patched files touched: `app.js` merged clean with `git merge-file` (0 conflicts
> — upstream's work is all in the tunester block plus the bottom poll list, the
> hub patch is the `API` derivation in the header); `index.html` conflicted on the
> script tag exactly as last round (hub: relative ref; upstream: the bump) and
> that one hunk resolved by hand to relative + `?v=26`. Patch set proven
> **unchanged in content**: `app.js`'s vendored-vs-pin `>`/`<` CONTENT line-sets
> are identical at both pins (14 lines each); `index.html`'s are identical except
> the two lines upstream itself moved (the `?v=` tag and the comment naming it).
> The other six patched grabby files stay at `bcf7832` blob-for-blob.

> **2026-11-18 re-vendor (bcf7832 → 02f75aa).** One upstream commit, the owner's
> "add a button to the library items that opens the original YouTube video": the
> track cards gained a `YT` link (`btn btn-secondary btn-yt-track`,
> `target="_blank" rel="noopener"`) beside Play/DL/Edit/Del, and `index.html`'s
> `?v=` cache-bust moved 24 → 25. No backend change: the catalog has keyed on the
> YouTube id since its first commit (`videoId`, and jobs store the watch URL that id
> was extracted from), so the link is built in the template from data the card
> already has. It needs **no hub patch of its own** — `youtube.com/watch?v=…` is an
> absolute cross-origin URL, so it resolves identically standalone and mounted
> (unlike the `API`/ref patches below, which exist only because those paths are
> relative to the mount). `static/index.html` conflicts on the script tag because
> both sides patch the same line (hub: relative ref; upstream: the bump), so that
> one hunk resolved by hand to relative + `?v=25`; `app.js` merged clean with
> `git merge-file` (0 conflicts — upstream's insertion is at the card action list,
> the hub patch is at the top of the file). Patch set proven **unchanged in
> content**: the vendored-vs-pin vs vendored-vs-new-pin `>`/`<` CONTENT line-sets
> for `app.js` are identical (14 lines both sides), and `index.html`'s differ only
> in the two lines upstream itself moved (the `?v=` tag and the comment that
> referenced it) — no hub gate added or removed, and the other six patched files
> stay at `bcf7832` blob-for-blob.

> **2026-11-18 re-vendor (6964c03 → bcf7832).** One upstream commit, from the
> owner's "use this for the GrabbyTube API URL and access information" instruction
> (`https://…/v1` + an `sk-…` bearer key): `find_duplicates` — GrabbyTube's ONLY
> LLM call, behind `GET /tracks/duplicates` — hardcoded `"model": "qwen3.6-27b"`,
> so re-pointing `GRABBY_LLM_BASE_URL`/`_API_KEY` at a server serving a different
> model left the request naming an id the server honoured only by ALIASING (this
> box's llama.cpp serves exactly one model and answers any id, naming the model it
> actually ran — so the feature looked fine while lying about what judged the
> library). Upstream added `settings.llm_model` (`GRABBY_LLM_MODEL`, default
> `qwen3.6-27b` ⇒ the standalone container's request body is unchanged); the hub
> ships the new trio base URL / key / model, and
> `platform/tests/test_grabby_dedup_llm.py` (8 tests, `aiohttp` replaced by a
> recorder) locks the request's URL + bearer header + model id, the
> unset-name default, the cleaned numbered prompt, the `content`-OR-
> `reasoning_content` parse fallback, and that the credential gate and a
> <2-track library send NO request at all. Byte-level cutover of the two files
> upstream changed; patch set proven **unchanged in content** — the vendored-vs-
> pin `>`/`<` line-sets for `config.py` (46 lines) and `db.py` (47) are identical
> at both pins, so no hub gate moved — and the untouched vendored files stay at
> `6964c03` blob-for-blob.

> **2026-11-17 re-vendor (f0f0aae → 6964c03).** One upstream commit, the owner's
> "the retune queue is empty when I come back" report: the tunester list lived
> only in `_progress`, so `GET /tracks/tunester` was empty after any container
> start and a mid-flight batch was never resumed. Upstream persists the batch to
> the `config` table (row `tunester_run`) on status changes and resumes it from
> the lifespan; `platform/tests/test_tunester_run_state.py` (18 tests) locks that
> behaviour against THIS tree. Upstream's additions and the hub patches touched
> **disjoint** regions (`_slug_header()`/`_hardlink_delivery()` sit outside
> `restore()`/`_persist()`/`clear_run()`, and the new `from db import …
> get_config, … set_config` line extends the import line the patch table already
> relies on), so the re-copy is a byte-level cutover of the four files upstream
> changed, not a merge: the patch set below is **unchanged in content** — the same
> 23 `>`/`<` lines in `main.py`, 79 in `tunester.py`, 14 in `app.js`, 9 in
> `index.html` — and no env gate was added or removed. Only `main.py`'s and
> `tunester.py`'s hunk offsets move (`main.py` -28→-29, -76→-83; `tunester.py`
> -31→-33, -154→-322, -163→-331, -323→-493) because upstream grew the file above
> them; `config.py`, `db.py`, `api/routes.py`, `processor.py` and every byte-equal
> file are untouched by the upstream commit (blob hashes identical at both pins).
> `6d636e0` is dead upstream — the 2026-11-17 GrabbyTube history rewrite moved the
> old pin to `f0f0aae` (tree blob-for-blob identical) to scrub one Windows
> media-mount path out of an early commit body; the pin moved with it.


| File | Patch | Gate |
|---|---|---|
| `config.py` | new settings, each defaulting to today's value: `ytdlp`, `bgutil_url`, `cookies_file`, `db_path`, `catalog_path`, `partition_slug`. `model_post_init` prefers unprefixed `HUB_SLUG` for `partition_slug` and picks up `COOKIES_FILE` when `GRABBY_COOKIES_FILE` is unset (pydantic's `env_prefix` cannot map names it does not own) | unset ⇒ today |
| `db.py` | `DB_PATH`/`CATALOG_PATH` from those settings. Required under the hub: one vendored directory hosts every tenant's process, so the defaults would put all partitions in one sqlite file and one catalog. `get_pending_jobs` → `get_claimable_jobs`, plus `claim_job` (`UPDATE … WHERE id=? AND status='queued'`, won = `rowcount==1`) and `reclaim_stale_jobs`: the claim is what lets the worker keep N harvests in flight without double-taking one job; the reclaim re-queues rows a crashed process left 'running'/'downloading'/'transcoding', safe because it runs once at worker start when nothing of ours can be in flight | empty ⇒ today's files beside the code |
| `main.py` | startup restores `yt_dlp_path`/`bgutil_url` from the persisted settings store **only when** `GRABBY_YTDLP`/`GRABBY_BGUTIL_URL` are absent (the hub's env outranks what an earlier operator typed into the UI). Comment records that mount stripping is the gateway's job | |
| `api/routes.py` | `GET/POST /settings/yt-dlp` read/write `settings.ytdlp` and `settings.bgutil_url` instead of hardcoded text, persisted through the existing `set_config` store | |
| `processor.py` | `_COOKIES_FILE` is the env-named partition file (upload/delete write a real partition path); `effective_cookies_file()` offers `[settings.cookies_file] + (shared, local)` with the same exists-and-non-empty skip, so a fresh partition with no export still passes no `--cookies`; bgutil `base_url` and both `["yt-dlp"]` argv heads come from settings; **`_write_mp3_tags` copy-on-write** — when a partition slug is set and the file has `st_nlink > 1`, copy + `os.replace` gives this copy a private inode before mutagen saves, because mutagen writes through the fd and retitling a blob link would rewrite the shared `/data/pool/blobs/<sha256>.mp3` and leave its hash-name describing the wrong bytes | slug unset ⇒ no `stat()`, in-place save as today |
| `processor.py` (worker) | real concurrency cap: upstream `await`ed one job before taking the next, so `settings.max_concurrent` could never exceed 1 and `quota.concurrentDownloads` was decorative. The hub loop claims jobs into `asyncio.create_task` up to `max_concurrent`, reaps with `asyncio.wait(FIRST_COMPLETED)`, and calls `reclaim_stale_jobs()` at start. Proven per partition: the quota-1 test partition's second job stayed `queued` until the first harvest ended, while a quota-2 partition ran two 6 s harvests in exact overlap | standalone: `max_concurrent`'s default 2 now genuinely means 2 |
| `processor.py` (index) | `audioPath`/`thumbnailPath` stay **relative and unprefixed**: DrivePod resolves them against its own `CACHE_DIR` (`resolveGrabbyAudioPath`), and this app's UI sits under its own mount where a relative path already lands right. f0f0aae rewrote this same file's `update_index_file()` so the index lists **only what this app authored** — an item JSON with a non-empty `createdAt` AND a catalog record (via `load_catalog()`, imported here already) — counting foreign folders and WARNing on `createdAt`-without-catalog, so an index entry is now an ownership statement, which is what DrivePod's `isGrabbyAuthored` filter reads. Output dir (`GRABBY_OUTPUT_DIR`) and catalog (`GRABBY_CATALOG_PATH`) still come from `config.py` settings, so a sweep sees only this tenant's cache | — |
| `tunester.py` | `_slug_header()` sends `X-Partition-Slug` on `POST /api/tune`, `GET /api/job/<id>`, `GET /api/dl/<jid>`, `POST /api/clear`, and — since `de7efeb` — on the manual pick's `POST /api/apply` plus that job's `GET /api/job/<id>` poll, so the chosen delivery lands in the shared blob store this partition can hardlink; the ledger and blob reads carry NO slug, because nothing about `/api/attempts` or `/api/<store>/<key>` is partition-specific. `_hardlink_delivery()` uses `os.link` + `os.replace` when the download response carries `X-Pool-Path` (see `platform/poolimport.py`), else today's streamed write — the path a pick takes too, since `/api/dl` answers both kinds of job the same way | header absent ⇒ no header; no `X-Pool-Path` ⇒ streamed bytes |
| `static/index.html`, `static/js/app.js` | `API` derived from `document.baseURI` (empty standalone, `/l/<slug>/grabby` under the gateway); shell refs made relative | |

**The recipe every patch-set number in this file's 2026-12-01 rows comes from.**
Quote it with the numbers, because three different metrics have been called "the
line-SET" here and they disagree on both counts and hashes:

```
git diff --no-index -U0 <file-at-the-pin> <vendored file>   # default whitespace flags
  | grep '^+' | grep -v '^+++' | cut -c2-    # ADDED side (the HUB lines); the REMOVED
                                            # side is grep '^-' | grep -v '^---'
  | grep -v '^[[:space:]]*$'                # drop blank/whitespace-only lines
  | sort                                    # NOT sort -u: a patch that repeats a line
                                            # twice has two lines of content
  | md5sum | cut -c1-8
```

No trimming: leading indent is content, and these patch bodies are
indentation-sensitive. Direction is part of the claim, not a detail — the ADDED set
is what the vendored copy has and the pin does not (hub lines), the REMOVED set is
what the pin has and the copy does not (upstream lines the patch rewrites); a
vendored-vs-pin diff and a pin-vs-vendored diff invert each other. Hunk counts are a
SEPARATE measurement of the same diff (`grep -c '^@@'`), and `-U0` disagrees with
default context for most files, so each hunk number names its context width. Measured
this way at the pins (old → new; `add/rem` md5s, then `-U0`/default hunk counts):
tunester `pipeline.py` 46/2 `bfd66dc4`/`64b8d377` (3, 3) and `sources.py` 20/4
`1dff1d35`/`ab2f2d42` (3, 2) unchanged across `a310334` → `3b53dca`, `web.py` 193/16
`15421dad`/`9036a1f7` → 234/28 `34cca574`/`4260048c` (19→21, 9→11); grabbytube, whose
last three pins are `de7efeb` → `fc508fd` → `0e6c178`: `api/routes.py` 31/2
`9c646ff6`/`0444512d` (3, 3), `processor.py` 80/30 `9de8f66e`/`9c97049e` (14, 8) and
`static/js/app.js` 13/1 `3fe63b8e`/`40ae8c9e` (1, 1) **identical at all three**,
`main.py` 22/0 `56ae0c1f`/empty (2, 2), `tunester.py` 57/16 `a01d32db`/`293fac77` →
59/16 `d3fe28ed` (8→10, 4→6) → identical at `fc508fd` and `0e6c178`, `config.py` 41/0
`1e4424cb` (5, 4), `db.py` 39/4 `d8bc145a`/`9481bef3` (4, 3), `static/index.html` 7/2
`276fb142`/`56e3b5cc` → `c6826245`/`4117455a` → `04205d50`/`c01f4382` → `1d854498`/
`2ac19089` (2, 2 at every pin: the moved lines are upstream's own `?v=` cache-bust,
27→28→29→30, on both sides of the diff). `static/css/style.css` is NOT in the patched
set at all: 0/0 at `de7efeb`, `fc508fd` and `0e6c178`, the vendored copy a byte copy of
the pin at each. The drivepod pair at `76899743f3` — and unchanged at its `d2c2de2`
successor, offsets included — is `server.ts` 118/13
`dab04ce5`/`bde575bf` (17, 11) and `app.component.ts` 23/9 `b9722d3b`/`fbb0c9c8`
(10, 9) — the numbers its 2026-11-30 row quotes, which is why this recipe is the one
used here.

Two other metrics are in older rows, and the difference is content, not sloppiness:
inserting the `sed` trim and changing `sort` to `sort -u` turns the same grabby pairs
into 31/2, 22/0, 45/15, 41/0, 34/4, 80/30, 13/1, 7/2 (the counts an earlier draft of
this row carried). And the 2026-11-17/11-18/11-30 grabby rows are not diff-derived at
all: they count WHOLE-FILE unique line-sets (every non-blank line the vendored copy
has and the pin lacks, and vice versa), which reproduces their `routes.py` 30/2,
`db.py` 29/4, `main.py` 22/0, `app.js` 11/1, `static/index.html` 7/2, `config.py`
41/0 and `tunester.py` 31/4. Two of their numbers I could not reproduce under any
recipe: the 2026-11-18 rows' "`app.js` … 14 lines each" (measured 10/1 and 11/1
whole-file, 13/1 diff-derived — the only 14 near it is that pair's two sides summed),
and the 2026-11-30 row's byte-exact-vs-trimmed labels for `processor.py` (the drift
it calls byte-exact, 79→78 add / 27→25 rm, is what the TRIMMED whole-file sets give;
the indentation-sensitive pair is 80/28 → 79/29). A claim is only comparable to a
claim that names its pipeline.

## `stack/tunester/` — tunester @ 3b53dca

| File | Patch | Gate |
|---|---|---|
| `pipeline.py` | `cookie_candidates()`: when `TUNESTER_COOKIES` lists every partition's jar, offer only readable non-empty files sorted **newest-mtime-first** — the vault exports while its session is live, so the newest jar is the one a browser refreshed last, and a dead jar on YouTube looks like "all sources exhausted". `find_cookies()` keeps an explicit `--cookies` outranking them. The download passes the chosen jar to `browser_user_agent(cookies)` | `TUNESTER_COOKIES` unset ⇒ `COOKIES_CANDIDATES`, unchanged |
| `sources.py` | `browser_user_agent(cookies)` reads the state file **next to the jar it is describing** (`session-state.json` is written beside each export): the hub's newest-jar-wins choice otherwise pairs one partition's session with another's UA, and a mismatched UA on a live session is a kill signal. Lookup keyed on `TUNESTER_COOKIES` being set; the search call site passes the jar too | unset ⇒ today's single state file |
| `web.py` | single-flight: `_PENDING` keyed on `sources._norm(name)` (the shape the delivery cache hashes), consulted only for requests carrying `X-Partition-Slug`; a request for a song already being found ATTACHES (`attached: true`, waiter recorded) instead of fetching again, and the key is released in a `finally` with an identity check so a later request keeps its own claim. Since `3b53dca` the record builder is `_job_record(name, outdir, slug, kind="tune", key="", source="")` (upstream renamed it `_new_job` and gained the same `kind`/`key`/`source`), and **a `kind == "apply"` job deliberately does NOT take `_PENDING`** — single-flight is about SEARCHES, so a manual pick must not become the song's in-flight download and hand the next automatic tune a human's file instead of a search; it still gets the slug, because that is what lands its delivery in the shared blob store and puts its log lines under the partition that asked. Blob serving: on success `platform/poolimport.blob_for()` puts the rip in the content-addressed store, `/api/dl` serves the BLOB and names it in `X-Pool-Path`; a blob-store failure is logged in the job and the output-dir copy is served, so it never looks like a failed tune — the apply arm shares both, and `_apply_one()` gives a pick the same `SystemExit` → `RuntimeError` conversion `_tune_one()` gives a search (`apply_cached` `sys.exit()`s when a blob left the cache). `_job_view`/`_job_public` add `slug`/`waiters` only for hub jobs (and `kind` for both, matching upstream). `_load_poolimport()` resolves `platform/` via `STACK_DIR` or one/two parents up, `None` standalone | header unset ⇒ today's responses key for key; `TUNESTER_BLOBS` unset ⇒ job keeps its own file |

> **2026-12-01 re-vendor (`a310334` → `3b53dca`).** One upstream commit —
> *"ledger: record what a tune tried, so a human can overrule it"* — the tuner's
> evidence made readable: every tune writes a per-song **attempt ledger** under
> `attempts/<song key>` (the delivery store's own key) naming each release it
> fetched, the file the QC gate judged, the cached blob key + size, and the verdict
> `result/gate/why` plus the facts behind it; `lookups` reads now return
> `(payload, INFO)` and `record_scope(sink)` collects them, nested per candidate,
> so a verdict carries where ITS answer came from; `apply_cached(key, source,
> outdir)` delivers one ledgered copy on a human's say-so without writing the
> delivery store; and `web.py` serves `/api/attempts`, `/api/source/<40-hex>` +
> `/api/delivery/<40-hex>` (original bytes, one `Range` → 206 + `Content-Range`)
> and `POST /api/apply`.
>
> Install: `git merge-file` (current = the vendored copy, base = `a310334`, other
> = `3b53dca`) gave **0 conflicts** in `pipeline.py`, `sources.py`, `llm.py` and
> `lookups.py` — and for the first two the merge output IS the installed file
> (`cmp`-identical), which is the proof the patch set did not move. `web.py` gave
> **4 conflicts**, all of them the job record, and each resolved to upstream's
> shape with the hub's slug bookkeeping re-applied INSIDE it (see the next
> paragraph). `llm.py`, `lookups.py`, `AGENTS.md` and `README.md` are byte-copies
> of the pin's blobs (md5 `9020983d…`, `b0f712fc…`, `e78c1629…`, `ac073d9a…`;
> sha256 `f2741b07…`, `ade29810…`, `aaa764e6…`, `68530498…`); upstream's range
> also touches its own `.env.example`, which is not vendored. `sources.py`,
> `app.py` and `LICENSE` are byte-identical between the pins (blob md5
> `1aaaa304…`, `31032fac…`, `2e8b7785…`), so their vendored copies did not move
> and were not re-merged. Patch set **unchanged in content** for the two patched
> files upstream left alone — ADDED/REMOVED CONTENT line-SETS under the recipe at
> the end of `stack/grabbytube/`, identical at both pins: `pipeline.py` 46/2
> (`bfd66dc4` over `64b8d377`, 3 hunks at both context widths either way, only
> offsets move: -89→-101, -187→-199, -1829→-2174) and `sources.py` 20/4
> (`1dff1d35` over `ab2f2d42`, 3 hunks at `-U0` and 2 at default context, offsets
> identical: -58, -61, -211).
>
> `web.py` is the one file whose hub line-SET GREW, and it grew for a reason worth
> naming rather than hiding: upstream rewrote the machinery the hub's single-flight
> patch lives ON. `_new_job(name, outdir)` became
> `_new_job(name, outdir, kind="tune", key="", source="")` with a second execution
> arm in `_run`, and the `/api/jobs` projection gained `"kind"`. The hub's
> `_job_record(name, outdir, slug)` therefore had to grow the same parameters
> (`kind`/`key`/`source`), gain `_apply_one()` (the same `SystemExit` →
> `RuntimeError` conversion `_tune_one()` gives a search, which `apply_cached`
> needs too: it `sys.exit()`s on a blob that left the cache), and route the apply
> arm through it. **The one hub decision in there is that a pick must NOT register
> in `_PENDING`:** single-flight makes a partition's request for a song the pool is
> already finding ATTACH to that download, so a manual pick that claimed the slot
> would hand the next automatic tune a human's file instead of a search — the
> override leaking into the pipeline sideways, which the whole feature forbids.
> `platform/tests/test_tunester_ledger.py::test_a_pick_does_not_claim_the_songs_search_slot`
> locks exactly that (`"ckey" not in apply_job`, `_PENDING` still free for the
> tune, and the tune still single-flights normally after it). Line-SETS: 193/16
> (`15421dad` over `9036a1f7`) at `a310334` → 234/28 (`34cca574` over `4260048c`)
> at `3b53dca`; hunks 9→11 default context, 19→21 at `-U0`. What left the hub's
> ADDED set is 9 lines (the old `_job_record` docstring/projection lines upstream
> rewrote), what entered it is 50 — the `kind`/`key`/`source` plumbing, the
> `_apply_one` wrapper and the apply route's slug block — and the REMOVED side grew
> by the same 12 lines of upstream text the patch now rewrites. **No gate NAME was
> added or removed:** the env vocabulary the hub behaviour is keyed on is identical
> before and after (`STACK_DIR` and `TUNESTER_BLOBS` are hub-only in both, the
> strings appear 3 and 4 times in both), `X-Partition-Slug` is still the only
> request header the hub reads, and the only NEW `headers.get(...)` anywhere in the
> file is `Range` — which a BROWSER sends, not a deployment gate: a header-less GET
> returns 200 with the whole file, exactly as a header-less request did before.
> `X-Partition-Slug` does gain a second READ site (the apply route re-uses the same
> header and the same `SLUG_RE` validation the tune route has). The same check on
> `pipeline.py` shows the one new env name upstream added is `TUNESTER_ATTEMPTS`
> (the ledger's row cap, default 40), added to `gen-conf.py`'s `TUNESTER_KEYS` and
> `.env.example` in this commit so the operator knob reaches the shared pool;
> `test_answer_store_lifetimes_reach_the_shared_tuner` now proves it arrives when
> set and stays absent when unset, like the TTL knobs beside it.
>
> Verification that the hub contract survived: `platform/tests/`
> `test_tunester_ledger.py` (21 tests, passes in-image) drives the REAL `_tune`,
> `apply_cached` and `Handler` over a stubbed world — the ledger records both
> refusals and the delivery with the gate, the reason, the blob key and the size;
> `attempts_for` resolves the raw dirty name the tuner was GIVEN and the typed
> `Artist - Title (YYYY)` it parsed to without asking any service; each candidate's
> answer provenance is attached to THAT candidate (a `miss` then a `fresh` when the
> run asked, and the store holds one entry per COPY rather than one answer shared
> by two releases); a later failed run REPLACES the record instead of leaving
> yesterday's delivery beside today's refusals; `apply_cached` refuses a source the
> ledger never attempted and an uncached blob, re-runs the probe, transcode and
> `check_output` (so an override cannot smuggle in unchecked bytes), names what it
> overruled in the log, and never writes the delivery store — the no-feedback
> invariant, tested as "the next automatic tune of the same name still searches".
> Plus 19 in `test_grabby_sources_routes.py` for the grabby half (see its row).
> `COPY stack/tunester ./tunester` bakes the docs, so `AGENTS.md`/`README.md`
> moving with the pin DOES owe an image rebuild.

2026-11-18 re-vendor (`b65948c` → `79ffd99` → `c5df587`: the `lookups.py`
answer store — one shared TTL cache for every MusicBrainz / AcoustID /
nzb.life / archive.org / yt-dlp **listing** reply, the NNTP tracklist text and
the LLM verdicts — plus source bytes published at FETCH time, then two fixes
that store exposed) installed with a **clean 3-way merge** (`git merge-file`,
0 conflicts) both times: upstream's changes land in `lookups.py` (new file),
`_acoustid_lookup`, `_nzb_sidecar_text`, `llm.LLM._send` and the discovery/QC
call sites, the hub patches in the cookie selection of `pipeline.py`,
`sources.browser_user_agent` and `web.py` — disjoint regions. Patch set proven
byte-unchanged at the new pin: the vendored-vs-upstream added/removed CONTENT
line-sets are 2/50, and the 2 removed lines plus those 50 are exactly the
`TUNESTER_COOKIES` cookie-selection patch — the ten acoustid `body` lines that
counted as vendored-only at the old pin are upstream's own now, so they cancel.
`AGENTS.md`/`README.md`/`lookups.py`/`llm.py`/`app.py`/`LICENSE` were byte-copies
of `c5df587` (`eaba24e8…`, `8f59535d…`, `9c6801ac…`, `93e8f688…`, `cba7eb54…`).
`pipeline.py`/`sources.py`/`web.py` keep only the patches above. Upstream's two
code commits changed `llm.py` and `pipeline.py`, and `COPY stack/tunester
./tunester` bakes the docs too, so the pin bump DOES want a rebuild.

2026-11-18 (`c5df587` → `a310334`: `lookups.key` now stringifies its parts,
because `("ytdlp", prefix, depth, …)` names a listing by the NUMBER of results
it asked for and `"\x1f".join` refused it — every yt-dlp-backed source
(YouTube and SoundCloud) died inside the wrapper with `sequence item 2:
expected str instance, int found`, so a tune logged an empty catalog instead of
missing a key). `a310334`'s range is exactly `lookups.py` + `AGENTS.md`, both
byte-copies here, so the install is two `cp`s with nothing to merge:
`pipeline.py`/`sources.py`/`web.py` are untouched by upstream and their
vendored-vs-pin added/removed CONTENT line-sets (52 / 25 / 231 lines) are
IDENTICAL at `c5df587` and at `a310334` — the patch set did not move.
Byte-copies at the new pin: `lookups.py` `582f7e19…`, `AGENTS.md` `dbc3eb24…`
(`README.md`/`llm.py`/`app.py`/`LICENSE` unchanged from `c5df587`). The doc
change lands in the vendored `AGENTS.md`, and `COPY stack/tunester ./tunester`
bakes it, so this pin bump wants a rebuild.

## `stack/frogrock/` — FrogRock @ 7585c54

| File | Patch | Gate |
|---|---|---|
| `server.ts` | `HOST` env (default `0.0.0.0`, i.e. today) and `server.listen(PORT, HOST)`: the hub publishes only the front broadcaster, so the others bind loopback. `normalizePath()` also strips a gateway mount (`/l/<slug>/cache/`) because DrivePod writes index.json **gateway-prefixed** and FrogRock reads that same file off disk — it owns the inverse of the prefixing, and the mount is matched generically because a broadcaster is never told its own slug and the index can name any partition | `HOST` unset ⇒ today |
| `public/player.html` | `API_BASE = new URL('.', document.baseURI).pathname` (`''` at `/`, the mount otherwise) applied to the status/playlist/shoutcast calls, `/api/thumb`, the stream URL and mediaSession artwork; the Shoutcast icon ref made relative. Works under `/`, `/radio/` and `/l/<slug>/radio/` with one file | served at `/` ⇒ `API_BASE` empty ⇒ today's URLs |

## `stack/vault/` — ytcookies @ 5583968

`cookie_exporter.py` (7 hunks against the pin, default context)

| Hunk | Patch | Gate |
|---|---|---|
| env block after `SESSION_STATE_PATH` | `COOKIE_FANOUT_FILES` / `COOKIE_SESSION_STATE_FANOUT`: comma lists of the **member** partitions' jar and state-file paths, rendered by `vault_env` from the registry. `write_session_state()` mirrors the payload to each member's state file **unconditionally** (no consumer ever writes that file, and its mtime is what their watchdogs judge liveness from), and `fanout_jar()` mirrors an accepted jar text per path under the SAME external-write hold-off the primary write obeys. `_export_if_ok()` fans out only after the primary write succeeded, so no member gets a jar the host did not accept | unset ⇒ `[]` ⇒ the single-file behavior, byte-for-byte the pre-hub exporter |
| env block after `GRABBY_API_URL` | `DRIVEPOD_PUSH_URLS` / `GRABBY_PUSH_URLS` accept comma lists (one vault serves every partition that shares it, so the UA push has to reach all of their apps); `HUB_SLUG` names this partition on every push so a shared vault cannot let one partition's exporter speak for another | unset ⇒ `[DRIVEPOD_API_URL]` / `[GRABBY_API_URL]`, no header |
| `_http_post_json` | optional `extra_headers` merged into the request | no argument ⇒ today's headers |
| before `sync_user_agent` | `_push_ua()`: push to each URL of one family, `ok` if ANY landed — which is what stops `main()`'s retry loop from pushing again — with the pre-hub one-target `ok`/`fail` wording kept verbatim for a single URL | one URL ⇒ today's wording exactly |
| `sync_user_agent` (2 hunks) | the family push goes through `_push_ua()` with `X-Partition-Slug: $HUB_SLUG`; the log line reports per-family tallies | `HUB_SLUG` unset ⇒ no header; single URL ⇒ today's summary string |

Nothing else needed patching: the exporter already reads its paths and endpoints from
the environment (`COOKIES_FILE`, `COOKIE_SESSION_STATE`, `CDP_HOST`/`CDP_PORT`,
`VNC_DRIVER_URL`, `VNC_URL`), which is how `tenant_env`/`vault_env` aim it at a
partition home and loopback ports. `auto_signin.py`, `README.md` and
`vncdriver/vncdriver.py` are byte-identical to upstream (verified with `cmp` at
`5583968`); the browser family (Xvfb/x11vnc/websockify/chromium) is launched by
`platform/vault-run.py` instead of the old `entrypoint.sh`, and the watcher itself
is now an always-on supervisor program (`exporter-<vault>`, `gen-conf.py`).

`267fc30 → 5583968` is a log-noise-only move: a parked vault's refused CDP read
now logs once an hour instead of once per poll. Upstream wrote the throttle, and
the vendored copy carries the same text in the same place, so it is **not** a hub
patch — the set-difference against the new pin is the same **84 / 10** as below,
and the hunk count stays **7**.

The patch set did not grow or change meaning at `267fc30`, and the accounting says
so. Set-difference against the pin (blank lines dropped, sorted): the vendored tree
now adds **84** non-blank lines the pin lacks and omits **10** it has; against
`8c3d090` it added **117** and omitted **20** — both new sets are strict *subsets*
of the old ones (`A_new ⊆ A_old`, `R_new ⊆ R_old`, checked), so no new hub patch
appeared and nothing upstream was newly suppressed. What left are lines upstream
wrote itself at `267fc30` (`bootstrap_state()`, `death_detail()`, the startup
verdict and their comments moved from hub-side patch to upstream text): 23 of the
33 are in the pin's own text — 22 verbatim, and the bare `state = bootstrap_state()`
call as the pin's own commented line — the other 10 are hub comment for behaviour
the pin documents in its own words. The 23 lines that carry the fan-out and push
mechanism (`COOKIE_FANOUT_FILES`, `fanout_jar`, `_push_ua`, `HUB_SLUG`,
`X-Partition-Slug`, `extra_headers`, the two URL lists, `state_payload`) are
identical line for line between the two vendored files. That is also why the hunk
count fell 9 → 7: the hub no longer re-implements the startup verdict.

## `stack/streamfix/` and `vendor/bgutil/` — unmodified

`fixer.py` + `Dockerfile` are byte-identical to `FrogRock/dnas/stream-fix` (the
header-normalizing shim DNAS relays through). Measured on the wire: through the
shim the broadcaster answers `HTTP/1.1 200` with **no** `Transfer-Encoding:
chunked` — the HTTP/1.0 downgrade this vintage ICY client needs, since a direct
`:8090` request gets chunked framing that DNAS 2.6.1 cannot parse — and the
relay logs `stream detected MPEG v2 layer 3 mono` and keeps issuing `Title
update` lines across track transitions. Only the `Dockerfile` is inert here —
`gen-conf.py` supervises `python3 stack/streamfix/fixer.py` directly, so the
shim runs in the hub and DNAS reaches it as `http://<peer>:8091/stream.mp3`
over WireGuard.

`vendor/bgutil/server/` is the upstream `2.0.2` server subtree as-is; the pip
plugin `bgutil-ytdlp-pot-provider==2.0.2` is the matching version, and the
Dockerfile follows upstream's own build recipe (`npm ci` + `tsc` →
`build/main.js`).

---

## Re-vendor checklist

```bash
# 1. parity check: only the files in the table above may differ
cd ~/projects/listen/stack
for pair in drivepod:DrivePod grabbytube:GrabbyTube tunester:tunester \
            frogrock:FrogRock vault:ytcookies; do
  v=${pair%%:*}; u=${pair##*:}
  diff -rq --exclude=.git --exclude=node_modules --exclude=dist \
           --exclude=__pycache__ --exclude=.venv --exclude=.angular \
           --exclude=data --exclude=cache --exclude=downloads --exclude=dnas \
           --exclude='*.db' --exclude='*.log' --exclude='*.json' \
           --exclude=.env --exclude=.env.example --exclude=Dockerfile \
           --exclude=docker-compose.yml --exclude=entrypoint.sh \
           --exclude=wireguard --exclude=screenshots --exclude=.vscode \
           --exclude=.hermes ~/projects/$u/ $v/
done
diff -rq --exclude=__pycache__ ~/projects/FrogRock/dnas/stream-fix streamfix
```

2. Re-copy the tracked files, re-apply every hunk in the table, and confirm each
   new behaviour is still gated: unset the hub variables and diff the tree
   against upstream again — only commented/no-op hunks may remain.
3. `python3 -m py_compile` every changed `.py` **inside `python:3.11`** (the
   image's interpreter; the host runs 3.14) and `node --check` changed `.js`;
   `npx tsc` the TS trees via the image build.
4. Record the new SHA in the table above in the same commit.
