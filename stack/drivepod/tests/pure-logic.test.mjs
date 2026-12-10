#!/usr/bin/env node
/**
 * T2 — Unit tests for the pure pipeline functions, executed against the
 * REAL compiled code (backend/dist/server.js) in a scratch environment:
 * empty scratch DB, scratch CACHE_DIR/DATA_DIR, so the module's startup
 * side effects (harvest, cron, listen) are inert.
 *
 * Run via tests/run-scratch.sh (container) — do NOT run on the host:
 * the host port 3000 is occupied and the server module listens on boot.
 *
 * GrabbyTube's authorship marker (`createdAt` in the per-item JSON) is what
 * makes an index entry a library track; fixtures stamp it, and one entry is
 * deliberately left without it to prove the marker is enforced.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const CACHE_DIR = process.env.CACHE_DIR || '/scratch/cache';
const DATA_DIR = process.env.DATA_DIR || '/scratch/data';
const DB_URL = process.env.DATABASE_URL || `file:${DATA_DIR}/scratch.db`;
for (const [k, v] of Object.entries({ CACHE_DIR, DATA_DIR, DATABASE_URL: DB_URL })) {
  process.env[k] = v;
}
fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

let pass = 0, fail = 0;
const t = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL ${name} — ${detail}`); }
};

// ── Seed config BEFORE the server module boots its own PrismaClient ──
const { PrismaClient } = require(path.join(ROOT, 'backend/node_modules/@prisma/client/index.js'));
const prisma = new PrismaClient();
const setCfg = (key, value) =>
  prisma.config.upsert({ where: { key }, update: { value }, create: { key, value } });
for (const [key, value] of Object.entries({
  maxHarvestDays: '7', durationFilterEnabled: 'false', minDurationMinutes: '0', maxDurationMinutes: '720',
})) await setCfg(key, value);

const server = require(path.join(ROOT, 'backend/dist/server.js'));
await new Promise(r => setTimeout(r, 2500)); // let boot side effects settle (no channels → inert)
// Count this suite's OWN requests to :3000, so §26's "does the harness fit its own
// ip-keyed bucket?" assertion can never drift out of date when a section adds a probe.
globalThis.__t2Http = 0;
{
  const rawFetch = globalThis.fetch;
  globalThis.fetch = (...a) => {
    if (String(a[0]).includes(':3000')) globalThis.__t2Http++;
    return rawFetch(...a);
  };
}

console.log('\n== T2 Pure pipeline logic (real compiled code) ==\n');

// ── 1. cleanRssItems — real YouTube RSS fixture ──
{
  const Parser = require(path.join(ROOT, 'backend/node_modules/rss-parser'));
  const xml = fs.readFileSync(path.join(__dirname, 'fixtures/rss-superstore.xml'), 'utf-8');
  const parsed = await new Parser().parseString(xml);
  const src = parsed.items || [];
  const items = server.cleanRssItems(src);
  t('rss: all fixture items kept', items.length === src.length, `got ${items.length}/${src.length}`);
  t('rss: every item has an 11-char videoId', items.every(i => typeof i.videoId === 'string' && i.videoId.length === 11));
  t('rss: every item has a finite pubDate', items.every(i => i.pubDate instanceof Date && Number.isFinite(i.pubDate.getTime())));
  t('rss: every item has title + youtube link (watch or short)', items.every(i => typeof i.title === 'string' && i.title.length > 0 && /^https:\/\/www\.youtube\.com\/(watch\?v=|shorts\/)/.test(i.link)));
  const edge = server.cleanRssItems([
    { id: 'no-video-here', title: 'X' },
    { id: 'yt:video:abc123DEF01', title: 'Y', pubDate: '2026-10-01T00:00:00Z' },
  ]);
  t('rss: item without videoId dropped', edge.length === 1, `got ${edge.length}`);
  t('rss: videoId recovered from <id> fallback', edge[0]?.videoId === 'abc123DEF01');
}

// ── 2. parseYtDlpDuration ──
{
  t('dur: numeric seconds rounded', server.parseYtDlpDuration({ duration: 7208.6 }) === 7209);
  t('dur: HH:MM:SS', server.parseYtDlpDuration({ duration: null, duration_string: '1:02:03' }) === 3723);
  t('dur: MM:SS', server.parseYtDlpDuration({ duration_string: '5:00' }) === 300);
  t('dur: SS only', server.parseYtDlpDuration({ duration_string: '42' }) === 42);
  t('dur: junk → undefined', server.parseYtDlpDuration({ duration_string: 'n/a' }) === undefined);
  t('dur: zero/negative numeric ignored', server.parseYtDlpDuration({ duration: 0, duration_string: '1:00' }) === 60);
}

// ── 3. parseYtDlpPubDate + applyTodayMidnightRule ──
{
  const t3dAgo = Math.floor((Date.now() - 3 * 86400000) / 1000);
  const d = server.parseYtDlpPubDate({ timestamp: t3dAgo });
  t('pub: round-second timestamp preserved', d instanceof Date && Math.abs(d.getTime() - t3dAgo * 1000) < 1000);
  const d2 = server.parseYtDlpPubDate({ upload_date: '20240102' });
  t('pub: upload_date parsed (local midnight)', d2 instanceof Date && !isNaN(d2.getTime()));
  t('pub: no fields → undefined', server.parseYtDlpPubDate({}) === undefined);
  t('pub: malformed upload_date → undefined', server.parseYtDlpPubDate({ upload_date: '2024-01-02' }) === undefined);

  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const r = server.applyTodayMidnightRule(midnight);
  t('midnight rule: today-midnight → now', Math.abs(r.getTime() - Date.now()) < 10000, `got ${r.toISOString()}`);
  const other = new Date('2020-05-05T10:00:00Z');
  t('midnight rule: other dates untouched', server.applyTodayMidnightRule(other).getTime() === other.getTime());
}

// ── 4. isFilteredOutByPubDate (config-driven, hot-readable) ──
{
  const DAY = 86400000;
  t('filter: 8d old filtered at 7d window', await server.isFilteredOutByPubDate({ pubDate: new Date(Date.now() - 8 * DAY) }) === true);
  t('filter: 2d old kept', await server.isFilteredOutByPubDate({ pubDate: new Date(Date.now() - 2 * DAY) }) === false);
  t('filter: future pubDate kept (negative-age path)', await server.isFilteredOutByPubDate({ pubDate: new Date(Date.now() + 3600000) }) === false);
  t('filter: missing pubDate kept', await server.isFilteredOutByPubDate({}) === false);
  await setCfg('maxHarvestDays', '1');
  t('filter: config hot-change honored (1d window filters 2d item)', await server.isFilteredOutByPubDate({ pubDate: new Date(Date.now() - 2 * DAY) }) === true);
  await setCfg('maxHarvestDays', '7');
}

// ── 5. isFilteredOutByDuration (global + per-channel override) ──
{
  t('durfilter: disabled → kept', await server.isFilteredOutByDuration({ duration: 60 }) === false);
  await setCfg('durationFilterEnabled', 'true');
  await setCfg('minDurationMinutes', '60');
  await setCfg('maxDurationMinutes', '120');
  t('durfilter: below min filtered', await server.isFilteredOutByDuration({ duration: 30 * 60 }) === true);
  t('durfilter: within range kept', await server.isFilteredOutByDuration({ duration: 90 * 60 }) === false);
  t('durfilter: above max filtered', await server.isFilteredOutByDuration({ duration: 200 * 60 }) === true);
  await setCfg('durationFilterEnabled', 'false');
  t('durfilter: per-channel min override applies with global disabled',
    await server.isFilteredOutByDuration({ duration: 30 * 60 }, { minDuration: 60, maxDuration: null }) === true);
  t('durfilter: per-channel max override applies with global disabled',
    await server.isFilteredOutByDuration({ duration: 200 * 60 }, { minDuration: null, maxDuration: 120 }) === true);
  t('durfilter: null overrides + disabled → kept',
    await server.isFilteredOutByDuration({ duration: 60 }, { minDuration: null, maxDuration: null }) === false);
}

// ── 6. clusterTimestamp ──
{
  const ref = new Date('2026-10-16T00:00:00Z');
  const BAND = 60 * 60000;
  const draws = Array.from({ length: 200 }, () => server.clusterTimestamp(ref));
  t('cluster: NEVER lands above the newest normal video (would park music over the queue)',
    draws.every(d => d <= ref), `max offset ${Math.max(...draws.map(d => d - ref))}`);
  t('cluster: stays within the 60-min measured band',
    draws.every(d => d >= ref.getTime() - BAND && d <= ref));
  t('cluster: actually spreads over the band (uses >80% of it)',
    Math.max(...draws.map(d => ref - d)) > BAND * 0.8);
  t('cluster: randomizes (two draws differ)', server.clusterTimestamp(ref).getTime() !== server.clusterTimestamp(ref).getTime());
}

// ── 6b. grabbyTargets + planGrabbyFill — the mix planner ──
{
  const P = (o) => server.planGrabbyFill({ ratio: 1, clusterMaxSize: 0, minGrabbySec: 300, grabbyCount: 0, grabbyDurationSec: 0, ...o });
  const eight900 = ['a','b','c','d','e','f','g','h'].map(id => ({ videoId: id, durationSec: 900 }));

  // The user's complaint: 7 normal ~15-min items in the band, ratio 1:1, and
  // duration parity alone would be "satisfied" by ONE 60-min archive file.
  const parity = P({ normalCount: 7, normalDurationSec: 7 * 900,
    candidates: [{ videoId: 'mega', durationSec: 3600 }, ...eight900], clusterMaxSize: 7 });
  t('planner: count parity spreads the budget over 7 items (not one mega file)',
    parity.take.length === 7 && !parity.take.includes('mega'), JSON.stringify(parity.take));
  t('planner: that cluster hits its duration budget exactly',
    parity.placedDurationSec === 6300 && parity.reason === 'fill', `placed=${parity.placedDurationSec}`);
  t('planner: ascending sort + videoId tie-break make the pick reproducible',
    parity.take.join(',') === 'a,b,c,d,e,f,g', parity.take.join(','));

  // Count target 1 (single normal item): best fit to the remaining share —
  // neither the shortest nor the longest.
  const one = P({ normalCount: 1, normalDurationSec: 2700,
    candidates: [{ videoId: 's', durationSec: 600 }, { videoId: 'm', durationSec: 2600 }, { videoId: 'l', durationSec: 5000 }] });
  t('planner: a one-item budget takes the CLOSEST-fitting track',
    one.take.join(',') === 'm' && one.placedDurationSec === 2600, JSON.stringify(one.take));

  // Count target 1 but only short tracks exist: duration parity wins, so the
  // band gets five 60s items rather than one.
  const short = P({ normalCount: 1, normalDurationSec: 300,
    candidates: ['s1','s2','s3','s4','s5','s6'].map(id => ({ videoId: id, durationSec: 60 })) });
  t('planner: short tracks keep being taken until the duration target is met',
    short.take.length === 5 && short.placedDurationSec === 300, `n=${short.take.length} placed=${short.placedDurationSec}`);

  // Hard cap: slots, not the count target, bound the cluster.
  const capped = P({ normalCount: 7, normalDurationSec: 7 * 900,
    candidates: [{ videoId: 'mega', durationSec: 3600 }, ...eight900], clusterMaxSize: 3 });
  t('planner: grabbyClusterMaxSize is a hard slot cap',
    capped.take.length === 3, JSON.stringify(capped.take));
  t('planner: a band already at the cap places nothing (cap-met)',
    P({ normalCount: 7, normalDurationSec: 7 * 900, grabbyCount: 3, clusterMaxSize: 3, candidates: eight900 }).reason === 'cap-met');

  // No churn: a band whose grabby duration already covers the target is left alone.
  const sat = P({ normalCount: 1, normalDurationSec: 2700, grabbyCount: 1, grabbyDurationSec: 4800,
    candidates: eight900 });
  t('planner: an over-target band is satisfied — no re-shuffle churn',
    sat.take.length === 0 && sat.reason === 'satisfied', sat.reason);
  t('planner: budget exactly met is satisfied',
    P({ normalCount: 1, normalDurationSec: 900, grabbyDurationSec: 900, candidates: eight900 }).reason === 'satisfied');

  // Overshoot rule: an oversized candidate may fill an EMPTY cluster only.
  const emptyBig = P({ normalCount: 1, normalDurationSec: 200, candidates: [{ videoId: 'big', durationSec: 1200 }] });
  t('planner: an empty cluster still gets its one oversized item',
    emptyBig.take.join(',') === 'big' && emptyBig.placedDurationSec === 1200, JSON.stringify(emptyBig.take));
  const mixed = P({ normalCount: 2, normalDurationSec: 240,
    candidates: [{ videoId: 'p', durationSec: 200 }, { videoId: 'q', durationSec: 1200 }] });
  t('planner: never burns a 20-min file on a 5-min budget when a fitting one exists',
    mixed.take.join(',') === 'p' && mixed.placedDurationSec === 200, JSON.stringify(mixed.take));
  const tol = P({ normalCount: 2, normalDurationSec: 240,
    candidates: [{ videoId: 'p', durationSec: 200 }, { videoId: 'q', durationSec: 140 }] });
  t('planner: the final item may overrun only within the 15% tolerance',
    tol.take.length === 2 && tol.placedDurationSec === 340 && tol.targets.budgetSec === 300,
    `placed=${tol.placedDurationSec}`);

  t('planner: no candidates → no-candidates',
    P({ normalCount: 3, normalDurationSec: 2700, candidates: [] }).reason === 'no-candidates');
  t('planner: a duplicated candidate id is taken once',
    P({ normalCount: 2, normalDurationSec: 1800,
      candidates: [{ videoId: 'x', durationSec: 900 }, { videoId: 'x', durationSec: 900 }, { videoId: 'y', durationSec: 900 }] })
      .take.join(',') === 'x,y');

  // Exact budget accounting for every plan above (placed − duration target).
  // `capped` shows the count/slot cap doing its job: 3 slots can't hold the
  // whole 6300 s budget, so it lands short rather than overrunning.
  const overshoot = [['parity', parity, 0], ['capped', capped, -900], ['one', one, -100],
    ['short', short, 0], ['mixed', mixed, -100], ['tol', tol, 40], ['emptyBig', emptyBig, 900]]
    .filter(([n, p, exp]) => p.placedDurationSec - p.targets.budgetSec !== exp)
    .map(([n, p, exp]) => `${n}: placed ${p.placedDurationSec} vs target ${p.targets.budgetSec} (expected off by ${exp})`);
  t('planner: no plan overruns its duration budget beyond the documented 15%',
    overshoot.length === 0, overshoot.join('; '));

  // Purity: a run must be reproducible from the log line it printed, and the
  // caller's list must survive the call (it is re-read for metadata after).
  const inputCands = [{ videoId: 'z', durationSec: 1200 }, { videoId: 'y', durationSec: 300 }, { videoId: 'x', durationSec: 700 }];
  const inputOrder = inputCands.map(c => c.videoId).join(',');
  const mkRun = () => P({ normalCount: 3, normalDurationSec: 2100, candidates: inputCands });
  t('planner: pure — identical inputs produce an identical plan',
    mkRun().take.join(',') === mkRun().take.join(','));
  t('planner: does not mutate the caller\'s candidate array',
    inputCands.map(c => c.videoId).join(',') === inputOrder && inputCands[0].durationSec === 1200);

  const tg = server.grabbyTargets(6, 5400, 3, 300);
  t('targets: duration and count both scale with the ratio',
    tg.targetDurationSec === 1800 && tg.targetCount === 2, JSON.stringify(tg));
  t('targets: quiet band (no normal content) still gets the floor budget',
    server.grabbyTargets(0, 0, 3, 300).budgetSec === 300 && server.grabbyTargets(0, 0, 3, 900).budgetSec === 900);
  t('targets: a huge band is NOT floored upward (floor only lifts small bands)',
    server.grabbyTargets(40, 40 * 900, 3, 300).budgetSec === 12000);
}

// ── 6c. reconcileShuffleBag — leftovers return, catalog-deleted entries prune ──
{
  const BAG = path.join(CACHE_DIR, 'shufflebag.json');
  const seedBag = (entries) => fs.writeFileSync(BAG, JSON.stringify(entries));
  const readBag = () => JSON.parse(fs.readFileSync(BAG, 'utf-8'));
  const S = (...ids) => new Set(ids);

  // The old behavior burned every unpulled candidate as `used` until the whole
  // bag was re-initialized (1,985 entries ≈ 23 h), so length-rejected tracks
  // vanished from the rotation for hours.
  seedBag([{ videoId: 'p1', used: true }, { videoId: 'p2', used: true }, { videoId: 'k1', used: false }]);
  let r = server.reconcileShuffleBag(['p2'], S('p1', 'p2', 'k1'));
  let bag = readBag();
  const idx = (id) => bag.findIndex(e => e.videoId === id);
  t('bag: an unplaced candidate is un-used and rejoins the rotation',
    r.returned === 1 && idx('p2') >= 0 && bag[idx('p2')].used === false, JSON.stringify(bag));
  t('bag: a returned item lands at the TAIL (a head-insert starves shorter items)',
    idx('p2') === bag.length - 1 && idx('p2') > idx('k1'), JSON.stringify(bag));

  // Catalog-deleted entries leave the bag — `used` or not. A `used` one is the
  // important case: it is never pulled again, so without the prune it would sit
  // in the file forever (the A9 "stale bag entry" failure mode).
  seedBag([
    ...Array.from({ length: 20 }, (_, i) => ({ videoId: `g${i}`, used: false })),
    { videoId: 'goneUsed', used: true }, { videoId: 'goneFresh', used: false },
  ]);
  r = server.reconcileShuffleBag([], S(...Array.from({ length: 20 }, (_, i) => `g${i}`)));
  bag = readBag();
  t('bag: catalog-deleted entries are pruned whether used or unused',
    r.dropped === 2 && !bag.some(e => e.videoId.startsWith('gone')), JSON.stringify(bag.length));
  t('bag: pruning does not disturb surviving entries',
    bag.length === 20 && bag.every(e => e.videoId.startsWith('g') && e.used === false), JSON.stringify(bag.length));

  // Mass absence = the index itself is suspect (partial rewrite), so NOTHING is
  // pruned: a drained bag only refills after a full ~23 h pass.
  seedBag(Array.from({ length: 20 }, (_, i) => ({ videoId: `m${i}`, used: false })));
  const snapshot = fs.readFileSync(BAG, 'utf-8');
  r = server.reconcileShuffleBag([], S('m0'));
  t('bag: mass absence is REPORTED but not pruned (transient index failure)',
    r.absent === 19 && r.dropped === 0 && fs.readFileSync(BAG, 'utf-8') === snapshot, JSON.stringify(r));

  // Empty index set (missing grabby-index.json) prunes nothing for the same reason.
  seedBag([{ videoId: 'a1', used: false }]);
  const keep = fs.readFileSync(BAG, 'utf-8');
  r = server.reconcileShuffleBag([], new Set());
  t('bag: empty index set prunes nothing (missing index ≠ every item deleted)',
    r.dropped === 0 && r.absent === 0 && fs.readFileSync(BAG, 'utf-8') === keep, JSON.stringify(r));

  // A placed pull stays `used` (it is now a DB row) and the file is untouched.
  seedBag([{ videoId: 'p1', used: true }, { videoId: 'k1', used: false }]);
  const before = fs.readFileSync(BAG, 'utf-8');
  r = server.reconcileShuffleBag([], S('p1', 'k1'));
  t('bag: nothing to return/prune → no write, placed pulls stay used',
    r.returned === 0 && r.dropped === 0 && fs.readFileSync(BAG, 'utf-8') === before && readBag()[0].used === true);

  // ── pruneIds: the DB proved THIS track was played — leave the bag for good ──
  // A played track that rotated back would be re-pulled on the next run (it has
  // an MP3 and the catalog still lists it), burning a pull forever. Unlike index
  // absence this was checked against the DB this run, so it bypasses the
  // mass-absence guard: no transient-read risk, no reason to keep it.
  seedBag(Array.from({ length: 20 }, (_, i) => ({ videoId: `p${i}`, used: false })));
  r = server.reconcileShuffleBag([], S('p0'), ['p5']);   // 19 absent > 10 % → mass, but p5 was played
  bag = readBag();
  t('bag: a played entry is pruned even under MASS absence (the guard is bypassed)',
    r.dropped === 1 && r.absent === 19 && !bag.some(e => e.videoId === 'p5'), JSON.stringify(r));
  t('bag: mass-guard bypass prunes ONLY the played id — the other absent entries stay',
    bag.length === 19 && bag.some(e => e.videoId === 'p1') && bag.some(e => e.videoId === 'p19'),
    JSON.stringify(bag.length));
  seedBag([{ videoId: 'playedUsed', used: true }, { videoId: 'keepU', used: false }]);
  r = server.reconcileShuffleBag([], S('playedUsed', 'keepU'), ['playedUsed']);
  t('bag: a played entry leaves even when it is `used` (never a zombie slot)',
    r.dropped === 1 && !readBag().some(e => e.videoId === 'playedUsed'), JSON.stringify(readBag()));
  // Played wins over returned: a pull the plan both skipped AND proved watched left
  // the queue, so it leaves the bag too — rotating it back would re-pull a played track.
  seedBag([{ videoId: 'pboth', used: true }]);
  r = server.reconcileShuffleBag(['pboth'], S('pboth'), ['pboth']);
  t('bag: played wins over returned — never rotated back into the rotation',
    r.dropped === 1 && r.returned === 0 && readBag().length === 0, JSON.stringify(r));

  fs.rmSync(BAG);
  r = server.reconcileShuffleBag(['ghost'], S('ghost'));
  t('bag: missing shufflebag.json → no-op, no file created',
    r.returned === 0 && r.dropped === 0 && !fs.existsSync(BAG));
}

// ── 7. grabbyChannelIdForArtist ──
{
  const id = server.grabbyChannelIdForArtist('Roxette');
  t('grabby id: UCGrabbyTube + base64url(artist) roundtrip',
    id.startsWith('UCGrabbyTube') && Buffer.from(id.slice('UCGrabbyTube'.length), 'base64url').toString('utf-8') === 'Roxette');
  t('grabby id: empty artist → bare channel id', server.grabbyChannelIdForArtist('') === 'UCGrabbyTube');
  t('grabby id: no padding, url-safe', !/[+/=]/.test(id));
  t('grabby id: distinct artists → distinct ids', server.grabbyChannelIdForArtist('a') !== server.grabbyChannelIdForArtist('b'));
}

// ── 8. readMp3HeaderClaim — synthetic files ──
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp3-claim-'));
  const frame = Buffer.from([0xff, 0xe0, 0x90, 0x00]); // frame header

  const n = 1234567;
  const nb = Buffer.alloc(4); nb.writeUInt32BE(n);

  // No-ID3 file: frame header, 'Xing' at offset 4, flags=0x2 (bytes field), N —
  // padded so the reader sees >=24 bytes from tagEnd.
  const f1 = Buffer.concat([frame, Buffer.from('Xing', 'ascii'), Buffer.from([0, 0, 0, 2]), nb, Buffer.alloc(8)]);
  fs.writeFileSync(path.join(dir, 'f1.mp3'), f1);
  const c1 = server.readMp3HeaderClaim(path.join(dir, 'f1.mp3'));
  t('mp3 claim: no-ID3 Xing → tagEnd(0)+bytes', c1?.claimedSize === n, `got ${JSON.stringify(c1)}`);

  // ID3v2 tag (syncsafe size 32 → tagEnd 42) + Info with bytes field
  const id3 = Buffer.alloc(16);
  id3.write('ID3', 0, 'ascii'); id3[3] = 3;
  id3[6] = 0; id3[7] = 0; id3[8] = 0; id3[9] = 32;
  const f2 = Buffer.concat([id3, Buffer.alloc(32 - 6, 0), frame, Buffer.from('Info', 'ascii'),
    Buffer.from([0, 0, 0, 2]), nb, Buffer.alloc(8)]); // pad: reader needs >=24 bytes from tagEnd (42)
  fs.writeFileSync(path.join(dir, 'f2.mp3'), f2);
  const c2 = server.readMp3HeaderClaim(path.join(dir, 'f2.mp3'));
  t('mp3 claim: ID3v2 + Info → tagEnd(42)+bytes', c2?.claimedSize === 42 + n, `got ${JSON.stringify(c2)}`);

  // No sync, no ID3 → null
  fs.writeFileSync(path.join(dir, 'f3.mp3'), Buffer.from('plain text, not an mp3 file'));
  t('mp3 claim: non-mp3 → null', server.readMp3HeaderClaim(path.join(dir, 'f3.mp3')) === null);

  // Xing without bytes flag → null
  const f4 = Buffer.concat([frame, Buffer.from('Xing', 'ascii'), Buffer.from([0, 0, 0, 1]), nb]);
  fs.writeFileSync(path.join(dir, 'f4.mp3'), f4);
  t('mp3 claim: missing bytes flag → null', server.readMp3HeaderClaim(path.join(dir, 'f4.mp3')) === null);
}

// ── 9. writeIfChanged ──
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wic-'));
  const dest = path.join(dir, 'out.json'), temp = path.join(dir, 'out.tmp');
  server.writeIfChanged(dest, temp, 'v1', 't');
  t('writeIfChanged: first write lands', fs.readFileSync(dest, 'utf-8') === 'v1');
  const m1 = fs.statSync(dest).mtimeMs;
  await new Promise(r => setTimeout(r, 30));
  server.writeIfChanged(dest, temp, 'v1', 't');
  t('writeIfChanged: identical content skipped (mtime unchanged)', fs.statSync(dest).mtimeMs === m1);
  server.writeIfChanged(dest, temp, 'v2', 't');
  t('writeIfChanged: changed content rewritten', fs.readFileSync(dest, 'utf-8') === 'v2');
  t('writeIfChanged: temp consumed by rename', !fs.existsSync(temp));
}

// ── 10. resolveGrabbyAudioPath (stale-absolute fallback) ──
{
  const vid = 'vidX1234567';
  fs.mkdirSync(path.join(CACHE_DIR, vid), { recursive: true });
  fs.writeFileSync(path.join(CACHE_DIR, vid, `${vid}.mp3`), 'x');
  const canonical = path.join(CACHE_DIR, vid, `${vid}.mp3`);
  t('resolve: relative path (normal case)', server.resolveGrabbyAudioPath(vid, `${vid}/${vid}.mp3`) === canonical);
  t('resolve: stale absolute path → canonical fallback',
    server.resolveGrabbyAudioPath(vid, '/mnt/ext/old/cache/' + vid + '/' + vid + '.mp3') === canonical);
  t('resolve: live absolute path wins', server.resolveGrabbyAudioPath(vid, canonical) === canonical);
  t('resolve: nothing exists → literal (joined)',
    server.resolveGrabbyAudioPath('missing999999', 'missing999999/missing999999.mp3') ===
    path.join(CACHE_DIR, 'missing999999', 'missing999999.mp3'));
}

// ── 11. measurePartBytesRecursive — the watchdog's growth gauge ──
{
  const probeDir = path.join(CACHE_DIR, 'stallprobe');
  fs.mkdirSync(path.join(probeDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(probeDir, 'a.m4a.part'), Buffer.alloc(1000));
  fs.writeFileSync(path.join(probeDir, 'notpart.bin'), Buffer.alloc(9999));
  fs.writeFileSync(path.join(probeDir, 'nested/b.webm.part'), Buffer.alloc(500));
  t('measurePartBytesRecursive sums .part files across nested dirs',
    server.measurePartBytesRecursive(probeDir) === 1500,
    `got ${server.measurePartBytesRecursive(probeDir)}`);
  // The exact bug the recursive scan fixes: with only a NESTED .part (yt-dlp's
  // {id}/ layout), a top-level readdir+statSync scan reads 0 and would wrongly
  // flag a healthy download as stalled.
  const nestedOnly = path.join(CACHE_DIR, 'stallnestedonly');
  fs.mkdirSync(path.join(nestedOnly, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(nestedOnly, 'sub', 'x.m4a.part'), Buffer.alloc(100));
  const topLevelScan = fs.readdirSync(nestedOnly)
    .reduce((s, f) => { const p = path.join(nestedOnly, f); return f.endsWith('.part') ? s + fs.statSync(p).size : s; }, 0);
  t('nested-only .part is seen recursively but missed by a top-level scan',
    server.measurePartBytesRecursive(nestedOnly) === 100 && topLevelScan === 0,
    `recursive=${server.measurePartBytesRecursive(nestedOnly)} topLevel=${topLevelScan}`);
  t('measurePartBytesRecursive returns 0 for a missing dir',
    server.measurePartBytesRecursive('/nonexistent/nope') === 0);
  fs.rmSync(probeDir, { recursive: true, force: true });
  fs.rmSync(nestedOnly, { recursive: true, force: true });
}

// ── 12. safeExecWithStallWatchdog — kill/retry/ban-signal via a fake yt-dlp ──
{
  const shimDir = path.join(CACHE_DIR, 'stallshim');
  fs.mkdirSync(shimDir, { recursive: true });
  const shimBin = path.join(shimDir, 'yt-dlp');
  // SCENARIO/recover: 1st invocation starts a .part then wedges; 2nd finishes.
  // SCENARIO/freeze: every invocation wedges (kill+retry+kill+throw).
  // SCENARIO/plainfail: no .part, non-zero exit — the watchdog must NOT treat
  // an ordinary command failure as a stall, and must never set stalledTwice.
  // SCENARIO/nowrite: never writes a .part and wedges — the 2026-11-30 shape (a
  //   child killed at the cap leaves the next attempt's dir empty, so `total > 0`
  //   meant the ONLY download guard could never fire). Needs startupAllowanceMs.
  // SCENARIO/nowriteok: writes after a startup delay then finishes — a
  //   slow-to-start download inside its allowance must NOT be condemned.
  fs.writeFileSync(shimBin, `#!/bin/sh
N=$(cat "$COUNTER" 2>/dev/null || echo 0); N=$((N + 1)); echo $N > "$COUNTER"
DIR=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--output" ]; then DIR="$a"; break; fi
  prev="$a"
done
DIR=$(dirname "$DIR"); mkdir -p "$DIR"
case "$SCENARIO" in
  recover)
    if [ "$N" = "1" ]; then head -c 8000 /dev/zero > "$DIR/stage1.part"; exec sleep 3600; fi
    head -c 16000 /dev/zero > "$DIR/stage1.part"; exit 0 ;;
  freeze)
    head -c $(( N == 1 ? 8000 : 16000 )) /dev/zero > "$DIR/stage1.part"; exec sleep 3600 ;;
  plainfail) exit 1 ;;
  nowrite) exec sleep 3600 ;;
  nowriteok) head -c 4000 /dev/zero > "$DIR/stage1.part"; exit 0 ;;
  # orphan: 1st invocation wedges AFTER starting a background sleep (a
  #   descendant, exactly like the hub's gate wrapper holding the slot fd); 2nd
  #   finishes. The stall kill must take the whole group or that descendant
  #   survives as an init orphan.
  orphan)
    head -c 8000 /dev/zero > "$DIR/stage1.part"
    if [ "$N" = "1" ]; then sleep 3600 & echo $! > "$COUNTER.gpid.$$"; exec sleep 3600; fi
    head -c 16000 /dev/zero > "$DIR/stage1.part"; exit 0 ;;
esac
`);
  fs.chmodSync(shimBin, 0o755);
  const win = 600, poll = 250; // SIGKILL after ~600 ms of zero .part growth
  // 20 s ceiling: a stalled child is `sleep 3600`, so returning inside the
  // ceiling proves the watchdog actually SIGKILLed it (no hang).
  const timed = (p, ms = 20000) => new Promise((res, rej) => {
    const h = setTimeout(() => rej(new Error('watchdog test hung — child was not killed')), ms);
    p.then(v => { clearTimeout(h); res(v); }, e => { clearTimeout(h); rej(e); });
  });
  const withShim = async (scenario, counterFile, fn) => {
    const oldPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${oldPath}`;
    process.env.SCENARIO = scenario;
    process.env.COUNTER = counterFile;
    fs.writeFileSync(counterFile, '0');
    try { return await fn(); } finally {
      process.env.PATH = oldPath;
      delete process.env.SCENARIO;
      delete process.env.COUNTER;
    }
  };
  const invocations = f => parseInt(fs.readFileSync(f, 'utf-8').trim(), 10);
  // The runner takes (exe, args), so this returns BOTH: the shim below still
  // finds `--output <dir>/%(id)s.%(ext)s` followed by the URL, exactly the argv a
  // real download carries — and no quoting is left anywhere in it.
  const cmd = (id, dir) => ['yt-dlp', ['--output', `${dir}/%(id)s.%(ext)s`, `https://www.youtube.com/watch?v=${id}`]];

  // (a) clean exit — watchdog passes stdout through untouched
  const okRes = await timed(server.safeExecWithStallWatchdog(
    'echo', ['done'], 't-normal', shimDir, { stallWindowMs: win, pollMs: poll }));
  t('watchdog returns stdout on a clean exit', okRes.stdout.trim() === 'done');

  // (b) an unrelated non-zero exit must throw WITHOUT stalledTwice (no ban)
  const stubDir = path.join(CACHE_DIR, 'stall-stub');
  let plainErr = null;
  try {
    await withShim('plainfail', path.join(shimDir, 'pf.txt'), () =>
      timed(server.safeExecWithStallWatchdog(...cmd('stub', stubDir), 't-plain', stubDir, { stallWindowMs: win, pollMs: poll })));
  } catch (e) { plainErr = e; }
  t('an unrelated command failure never carries stalledTwice',
    !!plainErr && plainErr.stalledTwice === undefined, `err=${plainErr ? plainErr.message : 'no throw'}`);

  // (c) ONE freeze → kill → retry succeeds ⇒ 2 invocations, no throw, no ban
  const recovDir = path.join(CACHE_DIR, 'stall-recover');
  const recovCounter = path.join(shimDir, 'recov.txt');
  let recovErr = null;
  await withShim('recover', recovCounter, () =>
    timed(server.safeExecWithStallWatchdog(...cmd('recov', recovDir), 't-recover', recovDir, { stallWindowMs: win, pollMs: poll }))
      .catch(e => { recovErr = e; }));
  t('a single freeze is rescued by the retry (2 invocations, no throw)',
    recovErr === null && invocations(recovCounter) === 2,
    `invocations=${invocations(recovCounter)} err=${recovErr ? recovErr.message : 'none'}`);

  // (d) freeze twice → kill twice → throw tagged stalledTwice (the ban trigger)
  const frzDir = path.join(CACHE_DIR, 'stall-freeze');
  const frzCounter = path.join(shimDir, 'frz.txt');
  let frzErr = null;
  await withShim('freeze', frzCounter, () =>
    timed(server.safeExecWithStallWatchdog(...cmd('frz', frzDir), 't-freeze', frzDir, { stallWindowMs: win, pollMs: poll }))
      .catch(e => { frzErr = e; }));
  t('two freezes throw with stalledTwice set (the ban trigger)',
    !!frzErr && frzErr.stalledTwice === true, `err=${frzErr ? frzErr.message : 'no throw'}`);
  t('exactly two download attempts ran before the ban throw',
    invocations(frzCounter) === 2, `invocations=${invocations(frzCounter)}`);

  // (e) NO .part EVER + a wedged child — the 2026-11-30 hole. Before the
  // `total === 0` branch the watchdog could only stall a child that had ALREADY
  // written bytes, and a download has no other guard (the caller's exec timeout
  // cannot fire while a wedged child is alive), so two such children froze both
  // hub yt-dlp tokens for 5.5 h while everything queued behind them timed out.
  const nwDir = path.join(CACHE_DIR, 'stall-nowrite');
  const nwCounter = path.join(shimDir, 'nw.txt');
  let nwErr = null;
  await withShim('nowrite', nwCounter, () =>
    timed(server.safeExecWithStallWatchdog(...cmd('nw', nwDir), 't-nowrite', nwDir,
      { stallWindowMs: win, pollMs: poll, startupAllowanceMs: 300 }))
      .catch(e => { nwErr = e; }));
  t('a child that never writes a .part IS a stall: killed, retried, then the ban trigger',
    !!nwErr && nwErr.stalledTwice === true && invocations(nwCounter) === 2,
    `invocations=${invocations(nwCounter)} err=${nwErr ? nwErr.message : 'no throw'}`);

  // (f) The allowance must protect a slow start: this child writes at ~600 ms —
  // later than the stall window but deep inside the allowance — and exits 0.
  const slDir = path.join(CACHE_DIR, 'stall-slowstart');
  const slCounter = path.join(shimDir, 'sl.txt');
  let slowErr = null;
  try {
    await withShim('nowriteok', slCounter, () =>
      timed(server.safeExecWithStallWatchdog(...cmd('sl', slDir), 't-slow', slDir,
        { stallWindowMs: 200, pollMs: 100, startupAllowanceMs: 15_000 })));
  } catch (e) { slowErr = e; }
  t('a download that starts after the stall window but inside its allowance is NOT stalled',
    slowErr === null && invocations(slCounter) === 1,
    `invocations=${invocations(slCounter)} err=${slowErr ? slowErr.message : 'none'}`);

  // (g) The kill is a GROUP kill. The 1st invocation leaves a live background
  // `sleep` (the same shape as the hub's gate wrapper, which holds the slot on an
  // fd the child inherits); if only the direct child dies, that descendant becomes
  // an init orphan that nobody can reach again.
  const orDir = path.join(CACHE_DIR, 'stall-orphan');
  const orCounter = path.join(shimDir, 'or.txt');
  let orErr = null;
  await withShim('orphan', orCounter, () =>
    timed(server.safeExecWithStallWatchdog(...cmd('or', orDir), 't-orphan', orDir, { stallWindowMs: win, pollMs: poll }))
      .catch(e => { orErr = e; }));
  const orphanPid = parseInt(fs.readdirSync(shimDir).find(f => f.startsWith('or.txt.gpid.')).trim(), 10);
  const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let orphanGone = false;
  for (let i = 0; i < 50 && !orphanGone; i++) { orphanGone = !isAlive(orphanPid); if (!orphanGone) await new Promise(r => setTimeout(r, 100)); }
  t('the orphan-shaped descendant is reaped by the stall kill (group, not single child)',
    orErr === null && invocations(orCounter) === 2,
    `invocations=${invocations(orCounter)} err=${orErr ? orErr.message : 'none'}`);
  t('the stall kill takes the WHOLE GROUP — the descendant is gone, not an init orphan',
    orphanGone, `descendant pid ${orphanPid} still alive after the watchdog fired`);


  fs.rmSync(stubDir, { recursive: true, force: true });
  fs.rmSync(recovDir, { recursive: true, force: true });
  fs.rmSync(frzDir, { recursive: true, force: true });
  fs.rmSync(nwDir, { recursive: true, force: true });
  fs.rmSync(slDir, { recursive: true, force: true });
  fs.rmSync(orDir, { recursive: true, force: true });
}

// ── 13. twice-stalled item is BANNED durably (the frozen-queue fix) ──
// Reproduces 2026-11-05 (eUAxo-AC5Rs froze harvest ~4 h): after the watchdog
// exhausts its retry, downloadAndProcessVideo must mark the item ignored so
// discovery's existingIds filter (server.ts: findMany by videoId, NO ignored
// filter) can never re-queue it and re-freeze the harvest.
{
  const shimDir = path.join(CACHE_DIR, 'stallshim2');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, 'yt-dlp'), `#!/bin/sh
DIR=""; prev=""
for a in "$@"; do
  if [ "$prev" = "--output" ]; then DIR="$a"; break; fi
  prev="$a"
done
DIR=$(dirname "$DIR"); mkdir -p "$DIR"
head -c 8000 /dev/zero > "$DIR/stage1.part"
exec sleep 3600
`);
  fs.chmodSync(path.join(shimDir, 'yt-dlp'), 0o755);

  const banChan = 'UCStallBanChan', banVid = 'StallBanVid01';
  await prisma.channel.upsert({
    where: { channelId: banChan },
    update: { title: 'Stall Test Channel' },
    create: { channelId: banChan, title: 'Stall Test Channel' }
  });
  await prisma.video.delete({ where: { videoId: banVid } }).catch(() => {});
  await setCfg('stallWindowMs', '600');   // real download path reads this hot
  await setCfg('stallPollMs', '250');
  fs.rmSync(path.join(CACHE_DIR, banVid), { recursive: true, force: true });

  const oldPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${oldPath}`;
  let dlResult = null, dlErr = null;
  try {
    dlResult = await Promise.race([
      server.downloadAndProcessVideo(
        { videoId: banVid, title: 'Stalled Test Track', author: 'Tester', channelId: banChan, publishedAt: new Date(), duration: 120 },
        `https://www.youtube.com/watch?v=${banVid}`, 128, false),
      new Promise((_, rej) => setTimeout(() => rej(new Error('download path hung — watchdog failed to kill its child')), 20000)),
    ]);
  } catch (e) { dlErr = e; } finally { process.env.PATH = oldPath; }

  t('a twice-stalled download returns false instead of re-throwing',
    dlErr === null && dlResult === false, `err=${dlErr ? dlErr.message : 'none'} result=${dlResult}`);
  const row = await prisma.video.findUnique({ where: { videoId: banVid } });
  t('the twice-stalled item is written as an ignored (banned) DB row',
    !!row && row.ignored === true, `row=${row ? `ignored=${row.ignored}` : 'absent'}`);
  // Discovery's exclusion is "row exists for this videoId, regardless of
  // ignored" — mirror that predicate to prove the ban actually filters it out.
  const existingIds = new Set((await prisma.video.findMany({
    where: { videoId: { in: [banVid] } }, select: { videoId: true }
  })).map(v => v.videoId));
  t("a banned row satisfies discovery's existingIds exclusion", existingIds.has(banVid));
  t('the stalled .part cache dir is purged by the ban',
    !fs.existsSync(path.join(CACHE_DIR, banVid)), 'incomplete folder left behind');
  // Re-run must stay inert: ignoreVideo() is idempotent and the ban never
  // flips back to "downloadable".
  await server.ignoreVideo({ videoId: banVid, channelId: banChan, title: 'Stalled Test Track' });
  const row2 = await prisma.video.findUnique({ where: { videoId: banVid } });
  t('re-ignoring an already-banned item keeps it ignored (idempotent)', !!row2 && row2.ignored === true);
  await prisma.video.delete({ where: { videoId: banVid } }).catch(() => {});
  await prisma.channel.delete({ where: { channelId: banChan } }).catch(() => {});
  await setCfg('stallWindowMs', String(600 * 1000 * 10)).catch(() => {});
}

// ── 14. stall-ban CIRCUIT BREAKER (outage must not burn the queue) ──
// A twice-stalled download is banned, but during an ISP/CDN outage EVERY
// item's --continue retry freezes on the same dead link, so an unconditional
// ban would silently ignore one item per ~20 min for the whole outage. The
// breaker bans only the FIRST stall-item since the last SUCCESSFUL download;
// later ones are collateral damage (skipped, NOT banned, retried next cycle).
// A completed download clears the breaker, so the next real stall bans again.
{
  const win = '600', poll = '250';
  const chan = 'UCStallBreakerChan', vid = 'StallBreaker';
  await prisma.channel.upsert({
    where: { channelId: chan },
    update: { title: 'Breaker Test Channel' },
    create: { channelId: chan, title: 'Breaker Test Channel' }
  });
  await setCfg('stallWindowMs', win);
  await setCfg('stallPollMs', poll);
  server.resetStallBanCounter();
  t('breaker starts open (a stall may be banned)', server.getConsecutiveStallBans() === 0 && server.stallBanAllowed());

  const mkShim = (dir, body) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ['yt-dlp', 'ffmpeg', 'ffprobe', 'vbrfix']) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
      fs.chmodSync(path.join(dir, name), 0o755);
    }
  };
  const parseDirId = `DIR=""; ID=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--output" ]; then DIR="$a"; fi
  case "$a" in
    http*) ID="\${a##*v=}" ;;
  esac
  prev="$a"
done
DIR=$(dirname "$DIR")
mkdir -p "$DIR"
`;
  // --- fake "link dead" toolchain: every download freezes on a .part ---
  const dirStall = path.join(CACHE_DIR, 'shim-stall');
  mkShim(dirStall, parseDirId + `head -c 6000 /dev/zero > "$DIR/$ID.part"
exec sleep 3600`);
  // --- fake "link healthy" toolchain: download finishes, ffmpeg/vbrfix emit
  //     a structurally-valid MP3 (ID3-free frame sync + Xing "bytes" header
  //     claiming the exact file size) that the REAL validateMp3File accepts.
  const dirOk = path.join(CACHE_DIR, 'shim-ok');
  mkShim(dirOk, parseDirId + `head -c 5000 /dev/zero | tr "\\0" "\\001" > "$DIR/$ID.webm"
exit 0`);
  fs.writeFileSync(path.join(dirOk, 'ffmpeg'), `#!/bin/sh
out=""
for a in "$@"; do out="$a"; done
case "$out" in
  *.mp3) head -c 8176 /dev/zero | tr "\\0" "\\001" | { printf "\\377\\353\\000\\000Xing\\000\\000\\000\\002\\000\\000\\040\\000"; cat; } > "$out" ;;
  *) head -c 64 /dev/urandom > "$out" ;;
esac
exit 0`);
  fs.writeFileSync(path.join(dirOk, 'ffprobe'), `#!/bin/sh
echo 119.7
exit 0`);
  fs.writeFileSync(path.join(dirOk, 'vbrfix'), `#!/bin/sh
cat "$2" > "$3"
exit 0`);
  for (const f of ['ffmpeg', 'ffprobe', 'vbrfix']) fs.chmodSync(path.join(dirOk, f), 0o755);

  const oldPath = process.env.PATH;
  const runDl = async (id, shimDir) => {
    process.env.PATH = `${shimDir}:${oldPath}`;
    fs.rmSync(path.join(CACHE_DIR, id), { recursive: true, force: true });
    let res = null, err = null;
    try {
      res = await Promise.race([
        server.downloadAndProcessVideo(
          { videoId: id, title: `Breaker ${id}`, author: 'Tester', channelId: chan, publishedAt: new Date(), duration: 120 },
          `https://www.youtube.com/watch?v=${id}`, 128, false),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`${id} hung — watchdog failed to kill its child`)), 15000)),
      ]);
    } catch (e) { err = e; } finally { process.env.PATH = oldPath; }
    if (err) throw err;
    return res;
  };
  const rowFor = async (id) => prisma.video.findUnique({ where: { videoId: id } });
  const gone = (id) => !fs.existsSync(path.join(CACHE_DIR, id));

  // 1) first twice-stalled item of the day → BANNED (queue must keep moving)
  const r1 = await runDl(`${vid}_A`, dirStall);
  const rowA = await rowFor(`${vid}_A`);
  t('the first twice-stalled item is banned (ignored row)', r1 === false && !!rowA && rowA.ignored === true, `result=${r1} row=${rowA ? rowA.ignored : 'absent'}`);
  t('banning closes the breaker', server.getConsecutiveStallBans() === 1 && !server.stallBanAllowed());
  t('banned item cache dir purged', gone(`${vid}_A`));

  // 2/3) two MORE twice-stalled items while the breaker is closed (the outage)
  const r2 = await runDl(`${vid}_B`, dirStall);
  const r3 = await runDl(`${vid}_C`, dirStall);
  t('outage items return false without crashing', r2 === false && r3 === false, `B=${r2} C=${r3}`);
  const rowB = await rowFor(`${vid}_B`), rowC = await rowFor(`${vid}_C`);
  t('collateral-damage items are NOT banned (no ignored row)', !rowB && !rowC,
    `B=${rowB ? `ignored=${rowB.ignored}` : 'absent'} C=${rowC ? `ignored=${rowC.ignored}` : 'absent'}`);
  t('suppressed items have their .part cache purged (retryable next cycle)', gone(`${vid}_B`) && gone(`${vid}_C`));
  t('suppression does not add extra bans (exactly one item lost to the outage)',
    server.getConsecutiveStallBans() === 1);

  // 4) a SUCCESSFUL download (real validateMp3File on the canned Xing MP3)
  //    must re-open the breaker so a later genuinely-dead item can be banned.
  const r4 = await runDl(`${vid}_D`, dirOk);
  t('the healthy-toolchain download succeeds', r4 === true, `result=${r4}`);
  t('a successful download clears the breaker', server.getConsecutiveStallBans() === 0 && server.stallBanAllowed());
  fs.rmSync(path.join(CACHE_DIR, `${vid}_D`), { recursive: true, force: true });

  // 5) breaker open again → the NEXT twice-stalled item is banned for real
  const r5 = await runDl(`${vid}_E`, dirStall);
  const rowE = await rowFor(`${vid}_E`);
  t('after a success, the next twice-stalled item is banned again', r5 === false && !!rowE && rowE.ignored === true, `result=${r5} row=${rowE ? rowE.ignored : 'absent'}`);

  await prisma.video.delete({ where: { videoId: `${vid}_A` } }).catch(() => {});
  await prisma.video.delete({ where: { videoId: `${vid}_E` } }).catch(() => {});
  await prisma.channel.delete({ where: { channelId: chan } }).catch(() => {});
  server.resetStallBanCounter();
  await setCfg('stallWindowMs', String(600 * 1000 * 10)).catch(() => {});
}

// ── 15. distributeGrabbyItems end-to-end — the real band, the real bag ──
// The pure planner tests above cannot see the two things that actually broke
// live: WHERE a placed item gets timestamped (the old ±30-min jitter parked one
// grabby file ABOVE every remaining normal video, so that file "was" the
// cluster and the ratio looked satisfied while the user saw one item), and what
// the run does to shufflebag.json afterwards. This drives the compiled function
// against the scratch DB and asserts queue-level invariants, not internals.
{
  const GIDX = path.join(CACHE_DIR, 'grabby-index.json');
  const BAGF = path.join(CACHE_DIR, 'shufflebag.json');
  const HOUR = 60 * 60 * 1000;

  // Close the cookie-session gate: the 5-min cron `harvestAndPurge` must not
  // fire mid-section. It bails at the gate BEFORE cleanupCorruptedFolders()
  // (which would delete these scratch folders as orphans) and before its own
  // distributeGrabbyItems() call. Belt-and-braces with `active: false` below.
  try {
    fs.mkdirSync('/shared-cookies', { recursive: true });
    fs.writeFileSync('/shared-cookies/session-state.json',
      JSON.stringify({ ts: Math.floor(Date.now() / 1000), state: 'down' }));
  } catch { /* read-only mount: nothing depends on it */ }

  // Own the video table: every earlier section is finished, but a stray row
  // would become the band anchor and silently invalidate each expectation here.
  await prisma.video.deleteMany({});

  const chan = 'UIntegChan';
  await prisma.channel.upsert({
    where: { channelId: chan }, update: {},
    create: { channelId: chan, title: 'Integ Channel', order: 1, active: false }
  });
  // 7 normal items, 15 min each, 8 min apart so all stay inside the 60-min band.
  const anchor = new Date(Date.now() - 2 * HOUR);
  for (let i = 0; i < 7; i++) {
    await prisma.video.create({
      data: {
        videoId: `integN${i}`, channelId: chan, title: `Normal ${i}`,
        publishedAt: new Date(anchor.getTime() - i * 8 * 60 * 1000),
        audioPath: `/cache/integN${i}/integN${i}.mp3`, duration: 900
      }
    });
  }
  // Read the anchor back: assertions compare against the value the server uses.
  const dbAnchor = (await prisma.video.findUnique({
    where: { videoId: 'integN0' }, select: { publishedAt: true }
  })).publishedAt;
  const bandStartMs = dbAnchor.getTime() - HOUR;

  // Catalog: 15 tracks of 900 s + one 3600 s archive file.
  // GrabbyTube stamps createdAt into every item it downloads; DrivePod's own
  // sidecars never carry it. `integForeign` is exactly that: a DrivePod folder
  // that the old bare-sweep index used to list as music.
  const mkTrack = (vid, dur, authored = true) => {
    const dir = path.join(CACHE_DIR, vid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${vid}.mp3`), Buffer.alloc(1024, 0x41));
    const entry = { videoId: vid, title: `Track ${vid}`, author: '', duration: dur, audioPath: `${vid}/${vid}.mp3` };
    if (authored) entry.createdAt = new Date(Date.now() - 86400000).toISOString();
    return entry;
  };
  const catalog = [];
  for (let i = 0; i < 15; i++) catalog.push(mkTrack(`integG${i}`, 900));
  catalog.push(mkTrack('integMega', 3600));
  const foreign = mkTrack('integForeign', 900, false);
  fs.writeFileSync(GIDX, JSON.stringify([...catalog, foreign], null, 2));
  // `gone` = pulled once before GrabbyTube deleted it: no index record, still
  // marked used, so under the old narrow prune it sat in the file forever.
  const seedBag = () => fs.writeFileSync(BAGF, JSON.stringify(
    [{ videoId: 'integGone', used: true },
    ...catalog.map(c => ({ videoId: c.videoId, used: false }))], null, 2));
  seedBag();
  const readBag = () => JSON.parse(fs.readFileSync(BAGF, 'utf-8'));

  for (const [k, v] of Object.entries({
    grabbyMixEnabled: 'true', grabbyMixRatio: '1', grabbyClusterMaxSize: '7'
  })) await setCfg(k, v);

  const realLog = console.log;
  const runOnce = async () => {
    const lines = [];
    console.log = (...a) => lines.push(a.join(' '));
    try { await server.distributeGrabbyItems(); } finally { console.log = realLog; }
    return lines;
  };
  const grabbyRows = () => prisma.video.findMany({
    where: { isGrabby: true, ignored: false }, orderBy: { videoId: 'asc' }
  });

  // ── run 1: an empty band gets a cluster, placed INSIDE the band ──
  const l1 = await runOnce();
  const r1 = await grabbyRows();
  t('distribute: count parity places 7 items, not the one 60-min archive file',
    r1.length === 7 && r1.every(v => v.duration === 900), `rows=${r1.length} (${r1.map(v => v.videoId).join(',')})`);
  t('distribute: an index entry without GrabbyTube\'s createdAt is never placed (another app owns that folder)',
    !r1.some(v => v.videoId === 'integForeign'),
    (await prisma.video.findUnique({ where: { videoId: 'integForeign' } })) ? 'row exists' : 'no row');
  t('distribute: every placed item is timestamped inside the measured band',
    r1.every(v => v.publishedAt.getTime() <= dbAnchor.getTime() && v.publishedAt.getTime() >= bandStartMs),
    r1.map(v => `${v.videoId}@${v.publishedAt.getTime() - dbAnchor.getTime()}ms`).join(' '));
  t('distribute: the deficit log states the real 6300 s duration budget',
    l1.some(l => l.includes('Grabby deficit: 6300s')), l1.filter(l => l.includes('deficit')).join(' | '));

  const idx1 = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'index.json'), 'utf-8'));
  t('distribute: index.json lists every placed item with a streamable path',
    r1.every(v => idx1.some(m => m.videoId === v.videoId && m.audioPath === `/cache/${v.videoId}/${v.videoId}.mp3`)));
  t('distribute: the newest queue entry is a NORMAL video, never a grabby file',
    idx1[0].videoId === 'integN0' && idx1[0].isGrabby === false, `top=${idx1[0].videoId}`);

  // Bag after run 1: pull takes the first 12 unused entries in bag order
  // (G0..G11; the used `integGone` is skipped, G12..G14/Mega are never pulled).
  // All are 900 s, so the planner's tie-break is the videoId STRING order —
  // G0, G1, G10, G11, G2, G3, G4 — and those 7 stay `used`. The 5 it did not
  // place (G5..G9) rotate back un-used AT THE TAIL (a head-insert re-pulls them
  // every 5 min and starves shorter items); the catalog-deleted entry is pruned.
  const PLACED1 = ['integG0', 'integG1', 'integG10', 'integG11', 'integG2', 'integG3', 'integG4'];
  const BACK1 = ['integG5', 'integG6', 'integG7', 'integG8', 'integG9'];
  const bag1 = readBag();
  const pos = (id) => bag1.findIndex(e => e.videoId === id);
  t('distribute: unplaced pulls are un-used again (not burned for a ~23 h cycle)',
    BACK1.every(id => pos(id) >= 0 && bag1[pos(id)].used === false),
    JSON.stringify(bag1.filter(e => e.used === false).map(e => e.videoId)));
  t('distribute: returned items land at the TAIL, behind the untouched queue',
    BACK1.every((id, i) => pos(id) === bag1.length - BACK1.length + i),
    `bag=${bag1.length} positions=${BACK1.map(id => pos(id)).join(',')}`);
  t('distribute: the 7 placed items stay used',
    PLACED1.every(id => bag1[pos(id)].used === true),
    PLACED1.map(id => `${id}=${bag1[pos(id)]?.used}`).join(','));
  t('distribute: never-pulled entries are untouched and still unused',
    ['integG12', 'integG13', 'integG14', 'integMega'].every(id => bag1[pos(id)].used === false),
    ['integG12', 'integMega'].map(id => `${id}=${bag1[pos(id)]?.used}`).join(','));
  t('distribute: a catalog-deleted entry is pruned even though it is used:true',
    !bag1.some(e => e.videoId === 'integGone') && bag1.length === 16, `len=${bag1.length}`);

  // ── run 2: the old jitter's stranded row is repaired BEFORE the tally ──
  // Simulate the pre-fix state: one 3600 s grabby row timestamped 25 min ABOVE
  // the anchor (space normal content can never fill), band otherwise empty.
  await prisma.video.deleteMany({ where: { isGrabby: true } });
  seedBag();
  const strand = mkTrack('integStrand', 3600);
  fs.writeFileSync(GIDX, JSON.stringify([...catalog, strand], null, 2));
  await prisma.video.create({
    data: {
      videoId: 'integStrand', channelId: 'UCGrabbyTube', title: 'Stranded archive file',
      publishedAt: new Date(dbAnchor.getTime() + 25 * 60 * 1000),
      audioPath: `/cache/integStrand/integStrand.mp3`, duration: 3600, isGrabby: true
    }
  });
  const l2 = await runOnce();
  const r2 = await grabbyRows();
  const strandRow = r2.find(v => v.videoId === 'integStrand');
  t('distribute: a grabby row parked above the anchor is pulled back into the band',
    !!strandRow && strandRow.publishedAt.getTime() <= dbAnchor.getTime() && strandRow.publishedAt.getTime() >= bandStartMs,
    strandRow ? `+${strandRow.publishedAt.getTime() - dbAnchor.getTime()}ms` : 'row missing');
  t('distribute: the repair is logged (an operator must be able to see it happen)',
    l2.some(l => l.includes('Re-clustered 1 grabby item')), l2.filter(l => l.includes('Re-cluster')).join(' | '));
  // The tally counted the repaired 3600 s: only the 2700 s shortfall remains.
  // Had the repair run after the tally (or not at all), this run would have
  // placed the full 7-item / 6300 s cluster on top of it.
  t('distribute: the repaired file CREDITS against the budget (3 more items, not 7)',
    r2.length === 4 && r2.filter(v => v.videoId !== 'integStrand').length === 3,
    `rows=${r2.length} (${r2.map(v => v.videoId).join(',')})`);
  t('distribute: deficit reflects the in-band grabby duration (6300 - 3600)',
    l2.some(l => l.includes('Grabby deficit: 2700s')), l2.filter(l => l.includes('deficit')).join(' | '));
  t('distribute: nothing remains timestamped above the anchor',
    r2.every(v => v.publishedAt.getTime() <= dbAnchor.getTime()));
  const idx2 = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'index.json'), 'utf-8'));
  t('distribute: the repaired row is in index.json and still below the anchor',
    idx2.some(m => m.videoId === 'integStrand' && new Date(m.publishedAt).getTime() <= dbAnchor.getTime()),
    idx2.slice(0, 5).map(m => `${m.videoId}:${m.isGrabby ? 'G' : 'N'}`).join(','));
  t('distribute: duration parity is met exactly (3600 repaired + 2700 new = 6300)',
    r2.reduce((s, v) => s + v.duration, 0) === 6300, `sum=${r2.reduce((s, v) => s + v.duration, 0)}`);
  t('distribute: the newest entry is still the normal anchor, not a grabby file',
    idx2[0].videoId === 'integN0' && idx2[0].isGrabby === false, `top=${idx2[0].videoId}`);

  // ── run 3: a band already at target is left completely alone ──
  // The 5-min cron re-runs this constantly; a per-run floor made it re-inject
  // 36-180x the target per hour. Nothing may be pulled, written or touched.
  const bagBefore = fs.readFileSync(BAGF, 'utf-8');
  const rowsBefore = await grabbyRows();
  const l3 = await runOnce();
  t('distribute: a satisfied band pulls nothing and places nothing',
    fs.readFileSync(BAGF, 'utf-8') === bagBefore && (await grabbyRows()).length === rowsBefore.length,
    `rows=${(await grabbyRows()).length} vs ${rowsBefore.length}`);
  t('distribute: a satisfied band says so instead of re-shuffling',
    l3.some(l => l.includes('Band satisfied') && l.includes('nothing to place')), l3.join(' | '));

  await prisma.video.deleteMany({ where: { channelId: chan } });
  await prisma.video.deleteMany({ where: { isGrabby: true } });
  await prisma.channel.delete({ where: { channelId: chan } }).catch(() => {});
}
// ── 16. ownership: GrabbyTube's marker decides what may be music ──
// The cache dir is SHARED. GrabbyTube stamps createdAt into the item JSON of
// every track it downloads; DrivePod writes a sidecar for every video it
// harvests without that key. Every ownership decision — bag seed, candidate
// filter, the mislabel revert — keys on that marker, because a bare folder
// sweep used to catalogue DrivePod's own videos as music and 464 of the
// owner's watched videos came back into the queue forever.
{
  const GIDX = path.join(CACHE_DIR, 'grabby-index.json');
  const BAGF = path.join(CACHE_DIR, 'shufflebag.json');
  await prisma.video.deleteMany({});

  const mkSidecar = (vid, extra = {}, authored = true) => {
    const dir = path.join(CACHE_DIR, vid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${vid}.mp3`), Buffer.alloc(1024, 0x41));
    const meta = { videoId: vid, title: `Item ${vid}`, author: 'Own Artist', duration: 900,
      channelId: 'UCOwnChan', publishedAt: '2024-05-01T00:00:00.000Z',
      audioPath: `${vid}/${vid}.mp3`, ...extra };
    if (authored) meta.createdAt = new Date(Date.now() - 86400000).toISOString();
    fs.writeFileSync(path.join(dir, `${vid}.json`), JSON.stringify(meta));
    return meta;
  };
  const mkIndex = (entries) => fs.writeFileSync(GIDX, JSON.stringify(entries, null, 2));
  const idxEntry = (vid, dur = 900, authored = true) => {
    const e = { videoId: vid, title: `Track ${vid}`, author: 'Track Artist', duration: dur,
      audioPath: `${vid}/${vid}.mp3` };
    if (authored) e.createdAt = new Date(Date.now() - 86400000).toISOString();
    return e;
  };
  const readBag = () => JSON.parse(fs.readFileSync(BAGF, 'utf-8'));
  const realLog = console.log;
  const quiet = async (fn) => {
    const lines = [];
    console.log = (...a) => lines.push(a.join(' '));
    try { await fn(); } finally { console.log = realLog; }
    return lines;
  };

  // ── bag seed: authored entries with a playable file, nothing else ──
  mkSidecar('ownV1', {}, false);                       // DrivePod's own: no marker
  mkSidecar('gA', { author: 'Track Artist' });           // authored library track
  mkSidecar('gB', { author: 'Track Artist' });
  mkSidecar('gMissing', { author: 'Track Artist' });
  fs.rmSync(path.join(CACHE_DIR, 'gMissing'), { recursive: true, force: true });
  mkIndex([idxEntry('ownV1', 900, false), idxEntry('gA'), idxEntry('gB'), idxEntry('gMissing'),
    idxEntry('ownNoFile', 900, false)]);
  const seedLines = await quiet(() => server.initShuffleBag());
  const seeded = readBag().map(e => e.videoId).sort();
  t('bag seed: only GrabbyTube-authored entries with an MP3 are admitted',
    JSON.stringify(seeded) === JSON.stringify(['gA', 'gB']), `bag=${seeded.join(',')}`);
  t('bag seed: an index entry without the authorship marker never enters the rotation',
    !seeded.includes('ownV1') && !seeded.includes('ownNoFile'), seeded.join(','));
  t('bag seed: a defunct authored item is reported, not silently dropped',
    seedLines.some(l => l.includes('Skipping defunct item: gMissing')), seedLines.join(' | '));
  t('bag seed: every entry starts un-used', readBag().every(e => e.used === false));

  // ── distribution: the mix may never convert DrivePod's own video ──
  await prisma.channel.upsert({
    where: { channelId: 'UCOwnChan' }, update: {},
    create: { channelId: 'UCOwnChan', title: 'Own Channel', order: 1, active: true }
  });
  const ownDate = new Date('2024-05-01T00:00:00.000Z');
  await prisma.video.create({
    data: { videoId: 'ownV1', channelId: 'UCOwnChan', title: 'Own Video', publishedAt: ownDate,
      audioPath: '/cache/ownV1/ownV1.mp3', duration: 900, watched: true, progress: 400 }
  });
  // Band anchor: the mix clusters around the newest UNWATCHED normal video,
  // so the band needs one (ownV1 is watched, i.e. already consumed).
  await prisma.video.create({
    data: { videoId: 'normAnchor', channelId: 'UCOwnChan', title: 'Normal anchor',
      publishedAt: new Date(Date.now() - 2 * 3600 * 1000),
      audioPath: '/cache/normAnchor/normAnchor.mp3', duration: 900 }
  });
  // ownV1 IS in the catalog (GrabbyTube downloaded the same video the channels
  // already carried) and IS in the bag, so the planner would take it.
  mkIndex([idxEntry('ownV1'), idxEntry('gA'), idxEntry('gB')]);
  fs.writeFileSync(BAGF, JSON.stringify([{ videoId: 'ownV1', used: false },
  { videoId: 'gA', used: false }, { videoId: 'gB', used: false }], null, 2));
  for (const [k, v] of Object.entries({
    grabbyMixEnabled: 'true', grabbyMixRatio: '1', grabbyClusterMaxSize: '0'
  })) await setCfg(k, v);
  const dLines = await quiet(() => server.distributeGrabbyItems());
  const ownRow = await prisma.video.findUnique({ where: { videoId: 'ownV1' } });
  const placed = await prisma.video.findMany({ where: { isGrabby: true }, select: { videoId: true } });
  t('distribute: a normal row is never converted, even when the catalog lists it',
    ownRow.isGrabby === false && placed.length === 1 && placed[0].videoId === 'gA',
    `ownV1.isGrabby=${ownRow.isGrabby} placed=${placed.map(p => p.videoId).join(',')}`);
  t('distribute: the listener\'s own state and real upload date survive',
    ownRow.watched === true && ownRow.progress === 400 &&
    ownRow.publishedAt.getTime() === ownDate.getTime() && ownRow.channelId === 'UCOwnChan',
    `watched=${ownRow.watched} progress=${ownRow.progress} at=${ownRow.publishedAt.toISOString()} chan=${ownRow.channelId}`);
  t('distribute: the refusal is logged',
    dLines.some(l => l.includes("Refusing to convert DrivePod's own video ownV1")), dLines.join(' | '));
  t('distribute: the refused entry rotates back un-used instead of burning a pull',
    readBag().some(e => e.videoId === 'ownV1' && e.used === false), JSON.stringify(readBag()));

  // ── the mislabel revert: sidecar evidence restores exactly what it says ──
  await prisma.video.deleteMany({});
  // DrivePod wrote these sidecars, so they carry NO createdAt — that absence is
  // the ownership evidence revert acts on. rvAuth3 is GrabbyTube's own.
  mkSidecar('rvSeen1', {}, false);
  mkSidecar('rvSeen2', { channelId: 'UCMissingChan' }, false);
  mkSidecar('rvAuth3');                                 // authored: stays grabby
  fs.rmSync(path.join(CACHE_DIR, 'rvNoSidecar'), { recursive: true, force: true });
  fs.mkdirSync(path.join(CACHE_DIR, 'rvNoSidecar'), { recursive: true });
  fs.writeFileSync(path.join(CACHE_DIR, 'rvNoSidecar/rvNoSidecar.mp3'), Buffer.alloc(1024, 0x41));
  await prisma.channel.upsert({
    where: { channelId: 'UCGrabbyTube' }, update: {},
    create: { channelId: 'UCGrabbyTube', title: 'GrabbyTube', order: 999999, active: false }
  });
  // The channel rvSeen2's sidecar names does not exist: channel deletion only
  // removes non-grabby rows, so the row outlived its own channel.
  // Two rows the sweep-era index flipped: watched state reset by reconditioning,
  // real date replaced by a cluster draw, re-pointed at the placeholder channel.
  for (const vid of ['rvSeen1', 'rvSeen2']) {
    await prisma.video.create({
      data: { videoId: vid, channelId: 'UCGrabbyTube', title: `Flipped ${vid}`,
        publishedAt: new Date(Date.now() - 60000), audioPath: `/cache/${vid}/${vid}.mp3`,
        duration: 900, isGrabby: true, watched: true, progress: 700, protected: true }
    });
  }
  await prisma.video.create({
    data: { videoId: 'rvAuth3', channelId: 'UCGrabbyTube', title: 'Real track',
      publishedAt: new Date(Date.now() - 60000), audioPath: '/cache/rvAuth3/rvAuth3.mp3',
      duration: 900, isGrabby: true }
  });
  await prisma.video.create({
    data: { videoId: 'rvNoSidecar', channelId: 'UCGrabbyTube', title: 'No evidence',
      publishedAt: new Date(Date.now() - 60000), audioPath: '/cache/rvNoSidecar/rvNoSidecar.mp3',
      duration: 900, isGrabby: true }
  });
  // (no UCRealChan: rvSeen2's real channel was never created at all)
  const missingBefore = await prisma.channel.findUnique({ where: { channelId: 'UCMissingChan' } });
  const revLines = await quiet(() => server.revertForeignGrabbyRows());
  const rv1 = await prisma.video.findUnique({ where: { videoId: 'rvSeen1' } });
  const rv2 = await prisma.video.findUnique({ where: { videoId: 'rvSeen2' } });
  const rv3 = await prisma.video.findUnique({ where: { videoId: 'rvAuth3' } });
  const rv4 = await prisma.video.findUnique({ where: { videoId: 'rvNoSidecar' } });
  const recreated = await prisma.channel.findUnique({ where: { channelId: 'UCMissingChan' } });
  t('revert precondition: the sidecar channel UCMissingChan did not exist beforehand',
    !missingBefore, JSON.stringify(missingBefore));
  t('revert: DrivePod-authored sidecars return their rows to the normal queue',
    rv1.isGrabby === false && rv2.isGrabby === false,
    `rvSeen1=${rv1.isGrabby} rvSeen2=${rv2.isGrabby} (${revLines.join(' | ')})`);
  t('revert: the real upload date comes back from the sidecar',
    rv1.publishedAt.getTime() === Date.parse('2024-05-01T00:00:00.000Z') &&
    rv2.publishedAt.getTime() === Date.parse('2024-05-01T00:00:00.000Z'),
    `${rv1.publishedAt.toISOString()} ${rv2.publishedAt.toISOString()}`);
  t('revert: the row is re-pointed at the channel the sidecar names',
    rv1.channelId === 'UCOwnChan', `chan=${rv1.channelId}`);
  t('revert: a sidecar channel that was deleted is recreated INACTIVE (never re-harvested)',
    rv2.channelId === 'UCMissingChan' && !!recreated && recreated.active === false &&
    recreated.order === 999999 && recreated.title === 'Own Artist',
    `chan=${rv2.channelId} recreated=${JSON.stringify(recreated)}`);
  t('revert: watched/progress/protected are never touched — the listener\'s state',
    rv1.watched === true && rv1.progress === 700 && rv1.protected === true,
    `watched=${rv1.watched} progress=${rv1.progress} protected=${rv1.protected}`);
  t('revert: an authored grabby row stays grabby (evidence, not guesswork)',
    rv3.isGrabby === true && rv4.isGrabby === true,
    `rvAuth3=${rv3.isGrabby} rvNoSidecar=${rv4.isGrabby}`);
  t('revert: the index is rewritten so the reverted rows rejoin the queue',
    JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'index.json'), 'utf-8'))
      .filter(m => !m.isGrabby).map(m => m.videoId).includes('rvSeen1'),
    'index.json missing rvSeen1');

  await prisma.video.deleteMany({ where: { videoId: { in: ['ownV1', 'normAnchor', 'gA', 'gB', 'rvSeen1', 'rvSeen2', 'rvAuth3', 'rvNoSidecar'] } } });
  await prisma.channel.deleteMany({ where: { channelId: { in: ['UCOwnChan', 'UCMissingChan'] } } });
  await prisma.channel.deleteMany({ where: { channelId: { startsWith: 'UCGrabbyTube' } } });
  for (const vid of ['ownV1', 'normAnchor', 'gA', 'gB', 'rvSeen1', 'rvSeen2', 'rvAuth3', 'rvNoSidecar']) {
    fs.rmSync(path.join(CACHE_DIR, vid), { recursive: true, force: true });
  }
  fs.rmSync(GIDX, { force: true });
  fs.rmSync(BAGF, { force: true });
}

// ── 17. watched ⇄ bag — "played" leaves the rotation until un-played ──
// The old bug: a played grabby track was reconditioned back into the band on
// the next 5-min run, so un-watching it never stuck AND the rotation kept
// pulling a track the user had already heard. These lock the new contract: a
// watched id leaves the bag for good (initShuffleBag set-aside + the sync),
// and an un-watch puts it back ONLY if the catalog still lists it with a file.
{
  const GIDX = path.join(CACHE_DIR, 'grabby-index.json');
  const BAGF = path.join(CACHE_DIR, 'shufflebag.json');
  await prisma.video.deleteMany({ where: { isGrabby: true } });
  await prisma.video.deleteMany({ where: { videoId: { startsWith: 'sw' } } });
  await prisma.channel.upsert({
    where: { channelId: 'UCGrabbyTube' }, update: {},
    create: { channelId: 'UCGrabbyTube', title: 'GrabbyTube', order: 999999, active: false }
  });
  const mkFile = (vid) => {
    const dir = path.join(CACHE_DIR, vid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${vid}.mp3`), Buffer.alloc(1024, 0x41));
  };
  const idxEntry = (vid) => ({ videoId: vid, title: `Track ${vid}`, author: 'A',
    duration: 900, audioPath: `${vid}/${vid}.mp3`,
    createdAt: new Date(Date.now() - 86400000).toISOString() });
  const mkRow = (vid, isGrabby, watched) => prisma.video.create({
    data: { videoId: vid, channelId: 'UCGrabbyTube', title: vid,
      publishedAt: new Date(), audioPath: `${vid}/${vid}.mp3`, isGrabby, watched }
  });
  const readBag = () => JSON.parse(fs.readFileSync(BAGF, 'utf-8'));
  const writeBag = (e) => fs.writeFileSync(BAGF, JSON.stringify(e));
  const realLog = console.log;
  const quiet = async (fn) => {
    const lines = []; console.log = (...a) => lines.push(a.join(' '));
    try { await fn(); } finally { console.log = realLog; } return lines;
  };

  for (const vid of ['sbUnwatched', 'sbWatched', 'sbWatchedNorm', 'swA', 'swB']) mkFile(vid);
  // swNoFile is catalogued but its MP3 is gone — un-watching must not re-admit it.
  fs.writeFileSync(GIDX, JSON.stringify(
    ['sbUnwatched', 'sbWatched', 'sbWatchedNorm', 'swA', 'swB', 'swNoFile'].map(idxEntry)));
  await mkRow('sbUnwatched', true, false);
  await mkRow('sbWatched', true, true);
  await mkRow('sbWatchedNorm', false, true);   // watched but NOT grabby: still bag-eligible

  const seedLines = await quiet(() => server.initShuffleBag());
  const seeded = readBag().map(e => e.videoId).sort();
  t('seed: a played (watched) grabby track is set aside, never seeded',
    !seeded.includes('sbWatched'), seeded.join(','));
  t('seed: an unwatched grabby track and a watched NON-grabby track both stay in',
    seeded.includes('sbUnwatched') && seeded.includes('sbWatchedNorm'), seeded.join(','));
  t('seed: the set-aside is reported, not silent',
    seedLines.some(l => /played-and-set-aside/.test(l)), seedLines.join(' | '));

  // syncBagForWatched is file-only (it reads grabby-index.json, not the DB).
  writeBag([]);
  server.syncBagForWatched('swA', false);
  t('watch-sync: un-watch re-admits a listed track with a file (at the tail, unused)',
    JSON.stringify(readBag()) === JSON.stringify([{ videoId: 'swA', used: false }]),
    JSON.stringify(readBag()));
  writeBag([]);
  server.syncBagForWatched('ghostX', false);
  server.syncBagForWatched('swNoFile', false);
  t('watch-sync: un-watch never adds an unlisted id or a file-less id',
    readBag().length === 0, JSON.stringify(readBag()));
  writeBag([{ videoId: 'swA', used: true }, { videoId: 'swGone', used: true }]);
  server.syncBagForWatched('swA', true);
  server.syncBagForWatched('swGone', true);   // used entry the catalog no longer lists
  t('watch-sync: watch removes a used entry and one absent from the index alike',
    readBag().length === 0, JSON.stringify(readBag()));
  writeBag([{ videoId: 'swB', used: false }]);
  const noopBefore = fs.readFileSync(BAGF, 'utf-8');
  server.syncBagForWatched('swB', false);   // already present → no write
  t('watch-sync: un-watch of an already-present entry is a no-op (no churn)',
    fs.readFileSync(BAGF, 'utf-8') === noopBefore);
  writeBag([{ videoId: 'swB', used: false }]);
  server.syncBagForWatched('ghostY', true);   // watched but never in the bag
  t('watch-sync: watch of an absent id leaves the file untouched',
    JSON.stringify(readBag()) === JSON.stringify([{ videoId: 'swB', used: false }]));

  await prisma.video.deleteMany({ where: { videoId: { startsWith: 'sb' } } });
  for (const vid of ['sbUnwatched', 'sbWatched', 'sbWatchedNorm', 'swA', 'swB']) {
    fs.rmSync(path.join(CACHE_DIR, vid), { recursive: true, force: true });
  }
  fs.rmSync(GIDX, { force: true });
  fs.rmSync(BAGF, { force: true });
}

// ── 18. a derivative file is not corruption — and a vanished row is not a 404 ──
// The "it doesn't remember what I watched" report and the Delete key's "not
// found" alert are the same bug. The integrity cleanup counted .mp3 BY
// EXTENSION, so FrogRock's broadcast transcode — `<id>.mp3.tr64k.mp3`, written
// the first time the RADIO plays any track that isn't already 64k/mono/24kHz,
// which is every GrabbyTube track because tunester delivers 160k/44.1k/stereo —
// read as "Multiple .mp3 files" on a perfectly healthy track. The DB row was
// deleted (files preserved), taking its watched/progress state with it, and
// initShuffleBag then seeded the folder as FRESH: a track the user had already
// heard was back in the rotation forever. Delete answered 404 on exactly such a
// track — the row was already gone while index.json still listed it.
{
  const GIDX = path.join(CACHE_DIR, 'grabby-index.json');
  const BAGF = path.join(CACHE_DIR, 'shufflebag.json');
  await prisma.video.deleteMany({});
  await prisma.channel.deleteMany({ where: { channelId: { startsWith: 'UCGrabbyTube' } } });

  const now = Date.now();
  const DAY = 86400000;
  const iso = (ago) => new Date(now - ago).toISOString();
  const readBag = () => JSON.parse(fs.readFileSync(BAGF, 'utf-8'));
  const realLog = console.log;
  const quiet = async (fn) => {
    const lines = []; console.log = (...a) => lines.push(a.join(' '));
    try { await fn(); } finally { console.log = realLog; } return lines;
  };
  const corrupt = (lines) => lines.filter(l => l.includes('CORRUPTED')).join(' | ');
  // A library track's folder, exactly as GrabbyTube + FrogRock leave it.
  const putTrack = (vid, extras = [], authored = true) => {
    const dir = path.join(CACHE_DIR, vid);
    fs.mkdirSync(dir, { recursive: true });
    // An ID3 head: the post-publish header check runs on a NORMAL row's file,
    // and 0x41 filler would read as "junk at file start".
    fs.writeFileSync(path.join(dir, `${vid}.mp3`),
      Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'binary'), Buffer.alloc(1014, 0x41)]));
    fs.writeFileSync(path.join(dir, `${vid}-thumb.webp`), Buffer.alloc(64, 0x42));
    for (const n of extras) fs.writeFileSync(path.join(dir, n), Buffer.alloc(1024, 0x43));
    const meta = { videoId: vid, title: `Track ${vid}`, author: 'Track Artist', duration: 900,
      channelId: 'UCOwnChan', publishedAt: '2024-05-01T00:00:00.000Z',
      audioPath: `${vid}/${vid}.mp3` };
    if (authored) meta.createdAt = iso(DAY);
    fs.writeFileSync(path.join(dir, `${vid}.json`), JSON.stringify(meta));
  };
  const putRow = (vid, extra = {}) => prisma.video.create({
    data: { videoId: vid, channelId: 'UCGrabbyTube', title: `Row ${vid}`,
      publishedAt: new Date(now - 3600000), audioPath: `/cache/${vid}/${vid}.mp3`,
      duration: 900, isGrabby: true, ...extra }
  });
  const catEntry = (vid) => ({ videoId: vid, title: `Track ${vid}`, author: 'Track Artist',
    duration: 900, audioPath: `${vid}/${vid}.mp3`, createdAt: iso(DAY) });

  // ── the verdict is about the FILE SET, never an extension count ──
  const WHOLE = ['cA.mp3', 'cA.json', 'cA-thumb.webp'];
  t('verdict: a whole folder is whole', server.folderCorruptionReason('cA', WHOLE) === null);
  t('verdict: FrogRock\'s broadcast transcode beside the original is NOT corruption',
    server.folderCorruptionReason('cA', [...WHOLE, 'cA.mp3.tr64k.mp3']) === null);
  t('verdict: GrabbyTube\'s backup of the file it replaced is not corruption either',
    server.folderCorruptionReason('cA', [...WHOLE, 'cA.mp3.bak']) === null);
  t('verdict: in-flight downloads and ffmpeg side files are tolerated',
    server.folderCorruptionReason('cA', [...WHOLE, 'cA.mp4.part', 'cA.mp4.frag9.part',
      'cA.mp3.vbrfix.tmp', 'cA_metadata.ffmeta', 'cA.webm', 'cA.m4a']) === null);
  t('verdict: an empty folder is corruption', server.folderCorruptionReason('cB', []) === 'Empty folder');
  t('verdict: a missing audio file is named as one, backup or no backup',
    server.folderCorruptionReason('cB', ['cB.json', 'cB.mp3.bak']) === 'No .mp3 file');
  t('verdict: no sidecar is named as one', server.folderCorruptionReason('cB', ['cB.mp3']) === 'No .json file');
  t('verdict: a FOREIGN .json beside ours is not corruption — it is somebody else\'s file',
    server.folderCorruptionReason('cB', ['cB.mp3', 'cB.json', 'cB-extra.json']) === null);
  t('verdict: a third thumbnail is corruption',
    server.folderCorruptionReason('cB', ['cB.mp3', 'cB.json', 'a.webp', 'b.jpg', 'c.png']) === 'Too many thumbnails (3)');

  // ── end to end: the cleanup leaves a broadcast track's row and state ALONE ──
  await prisma.channel.upsert({
    where: { channelId: 'UCGrabbyTube' }, update: {},
    create: { channelId: 'UCGrabbyTube', title: 'GrabbyTube', order: 999999, active: false }
  });
  putTrack('clPlayed', ['clPlayed.mp3.tr64k.mp3']);                    // radio played it
  putTrack('clBaked', ['clBaked.mp3.tr64k.mp3', 'clBaked.mp3.bak']);   // + tunester replaced its file
  putTrack('clFresh', ['clFresh.mp3.tr64k.mp3']);                      // never played
  putTrack('clNoAudio');
  fs.rmSync(path.join(CACHE_DIR, 'clNoAudio/clNoAudio.mp3'), { force: true });  // genuinely broken
  await putRow('clPlayed', { watched: true, progress: 600 });
  await putRow('clBaked', { watched: true, progress: 900 });
  await putRow('clFresh');
  await putRow('clNoAudio', { watched: true, progress: 120 });
  fs.writeFileSync(GIDX, JSON.stringify(['clPlayed', 'clBaked', 'clFresh', 'clNoAudio'].map(catEntry)));
  fs.writeFileSync(BAGF, JSON.stringify(['clPlayed', 'clBaked', 'clFresh', 'clNoAudio']
    .map(v => ({ videoId: v, used: false }))));

  const clLines = await quiet(() => server.cleanupCorruptedFolders());
  t('cleanup: a played broadcast track keeps its row (the fix)',
    !clLines.some(l => l.includes('CORRUPTED: clPlayed')), corrupt(clLines));
  t('cleanup: the track carrying a backup copy keeps its row too',
    !clLines.some(l => l.includes('CORRUPTED: clBaked')), corrupt(clLines));
  t('cleanup: a folder whose audio is REALLY gone is still diagnosed',
    clLines.some(l => l.includes('CORRUPTED: clNoAudio → No .mp3 file')), corrupt(clLines));

  const cl1 = await prisma.video.findUnique({ where: { videoId: 'clPlayed' } });
  const cl4 = await prisma.video.findUnique({ where: { videoId: 'clNoAudio' } });
  t('the watched/progress state survives with the row',
    !!cl1 && cl1.watched === true && cl1.progress === 600 && cl1.isGrabby === true,
    JSON.stringify(cl1 && { watched: cl1.watched, progress: cl1.progress, isGrabby: cl1.isGrabby }));
  t('a broken grabby folder still loses its row', !cl4, JSON.stringify(cl4));
  t('the derivative files are left alone — they are somebody else\'s cache',
    fs.existsSync(path.join(CACHE_DIR, 'clPlayed/clPlayed.mp3.tr64k.mp3')) &&
    fs.existsSync(path.join(CACHE_DIR, 'clBaked/clBaked.mp3.bak')) &&
    fs.existsSync(path.join(CACHE_DIR, 'clNoAudio/clNoAudio.json')));
  t('and the original audio of a preserved folder is never touched',
    fs.existsSync(path.join(CACHE_DIR, 'clNoAudio/clNoAudio-thumb.webp')));

  const seedLines = await quiet(() => server.initShuffleBag());
  const seeded = readBag().map(e => e.videoId).sort();
  t('rotation: the played tracks stay OUT of the bag now that their rows survived',
    JSON.stringify(seeded) === JSON.stringify(['clFresh']), seeded.join(','));
  t('rotation: they are set aside AS PLAYED, not silently lost',
    seedLines.some(l => /Initialized with 1 valid items \(shuffled, 2 played-and-set-aside\)/.test(l)),
    seedLines.join(' | '));
  t('rotation: the audio-less track is reported as defunct, not played',
    seedLines.some(l => l.includes('Skipping defunct item: clNoAudio')), seedLines.join(' | '));

  // ── the Delete key: an already-vanished row is not "Video not found" ──
  // The consume route asks GrabbyTube (single owner of its catalog and files)
  // to delete first, so a stub on grabbytube:8101 (mapped by tests/run-scratch.sh
  // through --add-host) stands in for the real service here.
  const seen = [];
  let answer = {};
  const stubSrv = http.createServer((req, res) => {
    const vid = decodeURIComponent((req.url || '').split('/').pop() || '');
    seen.push(req.method + ' ' + vid);
    const st = answer[vid] ?? 200;
    res.writeHead(st, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(st === 200 ? { ok: true } : { error: 'nope' }));
  });
  await new Promise((r, j) => stubSrv.listen(8101, '127.0.0.1', (e) => e ? j(e) : r()));
  const consume = async (vid) => {
    const r = await fetch(`http://127.0.0.1:3000/api/video/${vid}/grabby`, { method: 'DELETE' });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  fs.writeFileSync(BAGF, JSON.stringify(['cnGone', 'cnAuth', 'cnNorm', 'cnFail', 'cnOwnRowless'].map(v => ({ videoId: v, used: false }))));
  putTrack('cnGone', ['cnGone.mp3.tr64k.mp3']);       // cleanup ate the row before the fix
  putTrack('cnAuth');
  putTrack('cnNorm', [], false);                      // DrivePod's own video, no marker
  await putRow('cnAuth');
  putTrack('cnOwnRowless', [], false);                 // DrivePod's own: row gone AND no marker
  await prisma.channel.upsert({
    where: { channelId: 'UCOwnChan' }, update: {},
    create: { channelId: 'UCOwnChan', title: 'Own Channel', order: 1, active: true }
  });
  await prisma.video.create({
    data: { videoId: 'cnNorm', channelId: 'UCOwnChan', title: 'Podcast', publishedAt: new Date(now - 7200000),
      audioPath: '/cache/cnNorm/cnNorm.mp3', duration: 900, watched: true, progress: 300 }
  });
  putTrack('cnFail'); await putRow('cnFail');
  putTrack('cnAlready'); await putRow('cnAlready');
  answer = { cnFail: 500, cnAlready: 404 };

  const gone = await consume('cnGone');
  t('consume: a listed track whose ROW is already gone still lands (the fix)',
    gone.status === 200 && gone.body?.remote === 'deleted' && gone.body?.localRecords === 0,
    JSON.stringify(gone));
  t('consume: the remote delete really was issued', seen.includes('DELETE cnGone'), seen.join(' | '));
  t('consume: its bag entry is pruned, so the rotation can never pull it again',
    !readBag().some(e => e.videoId === 'cnGone'), JSON.stringify(readBag()));
  t('consume: the audio files stay GrabbyTube\'s to delete, not ours',
    fs.existsSync(path.join(CACHE_DIR, 'cnGone/cnGone.mp3')));

  const auth = await consume('cnAuth');
  const authRow = await prisma.video.findUnique({ where: { videoId: 'cnAuth' } });
  t('consume: the normal case (row present) still reports the deleted record',
    auth.status === 200 && auth.body?.localRecords === 1 && !authRow, JSON.stringify(auth));
  t('consume: a consumed track leaves the rotation', !readBag().some(e => e.videoId === 'cnAuth'),
    JSON.stringify(readBag()));

  const norm = await consume('cnNorm');
  t('consume: a DrivePod video is still refused with 400, not treated as a library track',
    norm.status === 400 && norm.body?.error === 'Not a GrabbyTube item', JSON.stringify(norm));
  t('consume: and nothing is sent to GrabbyTube for it', !seen.some(s => s.endsWith('cnNorm')), seen.join(' | '));
  t('consume: the refused row keeps its watched state and its bag slot',
    !!readBag().find(e => e.videoId === 'cnNorm' && e.used === false), JSON.stringify(readBag()));

  const unknown = await consume('cnUnknownId');
  t('consume: a track with no row AND no authorship evidence is still a 404',
    unknown.status === 404 && unknown.body?.error === 'Video not found', JSON.stringify(unknown));
  const ownRowless = await consume('cnOwnRowless');
  t('consume: a DrivePod-authored sidecar is NOT ownership evidence — still a 404',
    ownRowless.status === 404 && !seen.some(s => s.endsWith('cnOwnRowless')), JSON.stringify(ownRowless));
  t('consume: the 404 path never touched GrabbyTube', !seen.some(s => s.includes('cnUnknownId')), seen.join(' | '));

  const failBody = await consume('cnFail');
  const failRow = await prisma.video.findUnique({ where: { videoId: 'cnFail' } });
  t('consume: a failed remote delete answers 502 with what to tell the user',
    failBody.status === 502 && /nothing was deleted/.test(failBody.body?.error || ''), JSON.stringify(failBody));
  t('consume: and is fail-closed — the row and its bag entry survive',
    !!failRow && !!readBag().find(e => e.videoId === 'cnFail'), JSON.stringify(failRow && failRow.videoId));

  const already = await consume('cnAlready');
  const alreadyRow = await prisma.video.findUnique({ where: { videoId: 'cnAlready' } });
  t('consume: already-gone remotely (404 there) is success here',
    already.status === 200 && already.body?.remote === 'already-gone' && !alreadyRow, JSON.stringify(already));

  stubSrv.close();
  for (const vid of ['clPlayed', 'clBaked', 'clFresh', 'clNoAudio', 'cnGone', 'cnAuth', 'cnNorm', 'cnFail', 'cnAlready']) {
    fs.rmSync(path.join(CACHE_DIR, vid), { recursive: true, force: true });
  }
  fs.rmSync(GIDX, { force: true });
  fs.rmSync(BAGF, { force: true });
}

// ── 19. the cookie session gate reads the file THIS process's jar has ──
// The hub merge deleted the `/shared-cookies` mount: each partition's vault jar
// lives at its own path, with its liveness file next to it, named by
// COOKIE_SESSION_STATE. A hardcoded mount path then ENOENTs, the catch reports
// "unknown", and the badge and the harvest gate agree on a number that is
// really "we never looked": the gate never closed for any of 93 harvest rounds
// while the vault's own file said `up`. So: the path is env-driven, ONE reader
// feeds both consumers, and `fresh` says whether a verdict was read at all.
{
  const SF = path.join(DATA_DIR, 'gate-session-state.json');
  const nowSec = () => Math.floor(Date.now() / 1000);
  const STALE = 31 * 60;                 // just past the 30 min probe window
  const put = (body) => fs.writeFileSync(SF, typeof body === 'string' ? body : JSON.stringify(body));
  const savedEnv = process.env.COOKIE_SESSION_STATE;

  const probe = () => {
    const st = server.readSessionState();
    return { ...st, gate: server.sessionGateOpen() };
  };
  const readRoute = async () => {
    const r = await fetch('http://127.0.0.1:3000/api/harvest-status');
    return { status: r.status, body: await r.json() };
  };

  try {
    process.env.COOKIE_SESSION_STATE = SF;

    // ── no verdict ⇒ nothing gates (no vault, or its container is down) ──
    fs.rmSync(SF, { force: true });
    t('gate: a missing state file gates nothing and reports unknown',
      probe().gate === true && probe().state === 'unknown' && probe().fresh === false);
    put('not json at all');
    t('gate: a torn state file gates nothing and reports unknown',
      probe().gate === true && probe().state === 'unknown' && probe().fresh === false);
    // A vault that stopped writing is itself gone: its last verdict is stale,
    // so it must not hold harvest paused forever.
    put({ state: 'down', ts: nowSec() - STALE });
    t('gate: a stale "down" is not a verdict — harvest keeps running',
      probe().gate === true && probe().fresh === false);
    // A verdict with no usable timestamp is not a verdict either.
    put({ state: 'down' });
    t('gate: "down" with no timestamp is not a verdict',
      probe().gate === true && probe().fresh === false);

    // ── fresh verdicts ──
    put({ state: 'up', ts: nowSec() });
    t('gate: a live session harvests',
      probe().gate === true && probe().state === 'up' && probe().fresh === true);
    put({ state: 'down', ts: nowSec() });
    const dead = probe();
    t('gate: a session the vault PROCLAIMS DEAD closes the gate (the enforcement)',
      dead.gate === false && dead.state === 'down' && dead.fresh === true, JSON.stringify(dead));

    // ── the badge and the gate are the same read, from the same file ──
    const route = await readRoute();
    t('route: 200 and still the harvest fields beside the session',
      route.status === 200 && typeof route.body.isRunning === 'boolean'
      && Array.isArray(route.body.activeItems), JSON.stringify(route.status));
    t('badge agrees with the gate: a dead session is shown as a fresh "down"',
      route.body.session?.state === 'down' && route.body.session?.fresh === true
      && route.body.session?.ts !== null, JSON.stringify(route.body.session));
    t('so the harvest tab renders "session dead — harvest paused", not "unknown"',
      route.body.session?.fresh === true && route.body.session?.state !== 'up');

    put({ state: 'up', ts: nowSec() });
    const upRoute = await readRoute();
    t('badge: a live session is shown live, and the gate is open',
      upRoute.body.session?.state === 'up' && upRoute.body.session?.fresh === true
      && server.sessionGateOpen() === true, JSON.stringify(upRoute.body.session));

    // ── unset ⇒ the mount fallback is READ (that is a standalone deployment) ──
    // §15 created `/shared-cookies/session-state.json` on purpose (a fresh
    // `down`, to hold the 5-min cron out of its integration window). With the
    // env unset, that file is what the gate and the badge must read — proof the
    // fallback path is live, not swallowed. If the harness could not create the
    // dir (read-only mount), the honest answer is "unknown" and nothing gates.
    let mountUsable = false;
    const MOUNT = '/shared-cookies/session-state.json';
    try {
      fs.mkdirSync('/shared-cookies', { recursive: true });
      fs.writeFileSync(MOUNT, JSON.stringify({ state: 'up', ts: nowSec() }));
      mountUsable = true;
    } catch { /* not our filesystem to write */ }

    delete process.env.COOKIE_SESSION_STATE;
    if (mountUsable) {
      const onMount = probe();
      t('unset ⇒ the mount IS the source of truth: a live session there harvests',
        onMount.state === 'up' && onMount.fresh === true && onMount.gate === true,
        JSON.stringify(onMount));
      fs.writeFileSync(MOUNT, JSON.stringify({ state: 'down', ts: nowSec() }));
      const deadMount = probe();
      t('unset ⇒ a dead session on the mount closes the gate (today\'s shape)',
        deadMount.state === 'down' && deadMount.gate === false, JSON.stringify(deadMount));
      const mountRoute = await readRoute();
      t('unset ⇒ and the badge reports it, so the tab is never stuck on "unknown"',
        mountRoute.body.session?.state === 'down' && mountRoute.body.session?.fresh === true,
        JSON.stringify(mountRoute.body.session));

      // The hub requirement: one partition's jar must not be judged by another
      // partition's (or the shared mount's) verdict.
      process.env.COOKIE_SESSION_STATE = SF;
      put({ state: 'up', ts: nowSec() });
      const mine = probe();
      t('set ⇒ MY file wins over a mount that disagrees (tenant isolation)',
        mine.state === 'up' && mine.gate === true, JSON.stringify(mine));
      fs.rmSync(MOUNT, { force: true });   // the hub: no shared mount at all
      t('set ⇒ and the mount\'s absence changes nothing', probe().gate === true);
      const hubRoute = await readRoute();
      t('set ⇒ the badge reads my file, not the missing mount',
        hubRoute.body.session?.state === 'up' && hubRoute.body.session?.fresh === true,
        JSON.stringify(hubRoute.body.session));
      fs.writeFileSync(MOUNT, JSON.stringify({ state: 'down', ts: nowSec() }));
    } else {
      const none = probe();
      t('unwritable mount ⇒ honest "unknown", and nothing gates',
        none.state === 'unknown' && none.fresh === false && none.gate === true,
        JSON.stringify(none));
    }

    process.env.COOKIE_SESSION_STATE = '   ';
    t('whitespace-only is treated as unset', probe().state === (mountUsable ? 'down' : 'unknown'));
  } finally {
    if (savedEnv === undefined) delete process.env.COOKIE_SESSION_STATE;
    else process.env.COOKIE_SESSION_STATE = savedEnv;
    fs.rmSync(SF, { force: true });
  }
}

// ── 20. a sticky cookie-file failure must not strand the harvest lock ──
// `harvestAndPurge`'s `finally` opened with `await deleteTempCookiesFile()`,
// whose body was a bare `fs.existsSync` + `fs.unlinkSync`. A throw from a
// `finally` REPLACES whatever the try/catch was doing — including the very next
// lines of that same `finally` that set `isHarvesting = false` — and node-cron
// swallows the rejection (`Task.execute` emits `task-failed`, nobody listens),
// so nothing crashed: the flag just stayed true for the life of the process.
// Every later 5-min round logged "Harvest already running — skipping", the
// import route refused on the mirror lock, and the queue never moved again
// although the disk had recovered seconds after the fault.
//
// The fault is reproduced without chmod games: `cookies.txt` is made a
// DIRECTORY, so the unlink fails on every attempt. Nothing else in the round
// touches it — the DB `cookies` config is empty, so `writeTempCookiesFile`
// returns before its `writeFileSync` — which is what makes the log evidence
// unambiguous: exactly two "Could not remove" warnings (one from the try's
// best-effort call, one from the `finally`'s) and NO "Unexpected error in
// harvest" line means the finally's delete RAN, was caught, and fell through
// to the release.
{
  const COOKIES = path.join(DATA_DIR, 'cookies.txt');
  const MOUNT = '/shared-cookies/session-state.json';
  const realLog = console.log;
  const realErr = console.error;
  const realWarn = console.warn;

  // The cleanup warnings are `console.warn`, so the capture has to take all
  // three streams: catching only log/error read "no warning" while the round
  // had warned twice, and the round-1 count assertion would have failed on
  // the harness rather than on the code.
  const capture = async (fn) => {
    const lines = [];
    const rec = (...a) => lines.push(a.join(' '));
    console.log = rec; console.error = rec; console.warn = rec;
    let err = null;
    try { await fn(); } catch (e) { err = e; } finally { console.log = realLog; console.error = realErr; console.warn = realWarn; }
    return { lines, err };
  };
  const count = (lines, needle) => lines.filter(l => l.includes(needle)).length;

  // The lock must be free before the fault goes in, and the gate must be OPEN,
  // or the round returns at its first lines and the whole section is vacuous.
  // §19 left a fresh `down` on that mount on purpose (to prove the gate closes);
  // the hub shape has no mount at all, so removing it is the honest precondition.
  fs.rmSync(MOUNT, { force: true });
  await prisma.config.upsert({ where: { key: 'cookies' }, update: { value: '' }, create: { key: 'cookies', value: '' } });
  await prisma.channel.updateMany({ where: {}, data: { active: false } });
  t('§20 precondition: the session gate is open (else a round never reaches the finally)',
    server.sessionGateOpen() === true);
  for (let i = 0; i < 40 && server.harvestLockHeld(); i++) await new Promise(r => setTimeout(r, 100));
  t('§20 precondition: no harvest holds the lock before the fault',
    server.harvestLockHeld() === false);

  fs.rmSync(COOKIES, { recursive: true, force: true });
  fs.mkdirSync(COOKIES, { recursive: true });

  // ── the hazard is real on this filesystem: an unguarded unlink DOES throw ──
  // Without this, "the guard fixed it" would be unfalsifiable — a platform that
  // happily unlinked a directory would make the end-to-end assertions pass with
  // or without the catch.
  let rawCode = null;
  try { fs.unlinkSync(COOKIES); } catch (e) { rawCode = e?.code ?? String(e); }
  t('unlinkSync on an unremovable cookies.txt really throws (the hazard, not a fiction)',
    rawCode !== null && ['EISDIR', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(String(rawCode)),
    `code=${rawCode}`);
  let rej = null;
  try { await server.deleteTempCookiesFile(); } catch (e) { rej = e?.message; }
  t('deleteTempCookiesFile never rejects (it runs in the harvest finally)',
    rej === null, `rej=${rej}`);

  // ── round 1: the fault is live ──
  const r1 = await capture(() => server.harvestAndPurge());
  t('a harvest round does not reject when its finally cannot clean up',
    r1.err === null, `err=${r1.err?.message}`);
  t('round 1: the round actually started (gate open, lock free)',
    count(r1.lines, '=== HARVEST START ===') === 1 && !count(r1.lines, 'already running'),
    r1.lines.join('\n').slice(0, 400));
  t('round 1: the unlink failure happened twice — once in the try, once in the finally',
    count(r1.lines, 'Could not remove') === 2,
    `warns=${count(r1.lines, 'Could not remove')}`);
  t('round 1: the round itself hit no other error (so the 2nd warning IS the finally)',
    count(r1.lines, 'Unexpected error in harvest') === 0, r1.lines.filter(l => l.includes('🚨')).join('\n'));
  t('round 1: the finally completed and announced the finish',
    count(r1.lines, '=== HARVEST FINISHED ===') === 1, r1.lines.slice(-3).join('\n'));
  t('round 1: the harvest lock was RELEASED (the bug kept it true forever)',
    server.harvestLockHeld() === false);
  const badge1 = await (await fetch('http://127.0.0.1:3000/api/harvest-status')).json();
  t('round 1: and the badge stopped saying "running" for a round that ended',
    badge1.isRunning === false && badge1.activeItems.length === 0, JSON.stringify(badge1).slice(0, 200));

  // ── round 2: connectivity/disk has returned; is the NEXT round allowed to run? ──
  // This is the only question the bug is about. Pre-fix, the flag was still true,
  // so this logged "already running — skipping" and did nothing — permanently.
  fs.rmSync(COOKIES, { recursive: true, force: true });
  const r2 = await capture(() => server.harvestAndPurge());
  t('recovered: the next round RUNS (was "Harvest already running — skipping" forever)',
    count(r2.lines, '=== HARVEST START ===') === 1 && !count(r2.lines, 'already running'),
    r2.lines.join('\n').slice(0, 400));
  t('recovered: a clean round reports no cleanup warnings',
    count(r2.lines, 'Could not remove') === 0 && count(r2.lines, 'Unexpected error in harvest') === 0);
  t('recovered: the lock is free again for the cron',
    server.harvestLockHeld() === false);


}

// ── 21. torn shufflebag.json / grabby-index.json — bytes nobody may act on ──
// Both files live on the shared cache mount and JSON.parse(readFileSync(...))
// sat UNGUARDED inside every consumer: a torn shufflebag.json 500'd the
// watched toggle (AFTER the row was already marked — so the outbox retried
// into the same 500 forever), aborted the harvest's distribution, and threw
// inside pullFromShuffleBag BEFORE its exhaustion re-init, so nothing ever
// healed it and the mix stayed dead until a container restart. A torn
// grabby-index.json let initShuffleBag write [], throwing away the whole
// rotation plus every `used` mark on bytes nobody could read — and
// syncBagForWatched's un-watch re-add pruned the bag down to one entry
// because the throw landed AFTER it had emptied the array in memory.
// The rule now: `missing` and `unreadable` are DIFFERENT verdicts, a torn
// read proves nothing and may never overwrite, and only a bounded
// rebuild-from-the-catalog (the bag is derived entirely from the index) is
// allowed to replace torn bytes.
{
  const BAGF = path.join(CACHE_DIR, 'shufflebag.json');
  const BAGTMP = path.join(CACHE_DIR, 'shufflebag.tmp.json');
  const GIDX = path.join(CACHE_DIR, 'grabby-index.json');
  const TORN = '[{"videoId":"t21A","used":false}, {"videoI';   // a truncated write
  const mkFile = (vid) => {
    const dir = path.join(CACHE_DIR, vid);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${vid}.mp3`), Buffer.alloc(1024, 0x41));
  };
  const t21Track = (vid) => {
    mkFile(vid);
    return { videoId: vid, title: `T ${vid}`, author: '', duration: 900, audioPath: `${vid}/${vid}.mp3`,
      createdAt: new Date(Date.now() - 86400000).toISOString() };
  };
  const putFile = (p, s) => fs.writeFileSync(p, s);
  const seedCatalog = (...vids) => putFile(GIDX, JSON.stringify(vids.map(t21Track), null, 2));
  const seedBag = (entries) => putFile(BAGF, JSON.stringify(entries, null, 2));
  const putRow21 = async (vid, watched = false) => {
    await prisma.video.upsert({
      where: { videoId: vid },
      update: { watched },
      create: { videoId: vid, channelId: 'UCGrabbyTube', title: `R ${vid}`,
        publishedAt: new Date(Date.now() - 3600000), audioPath: `/cache/${vid}/${vid}.mp3`, duration: 900, isGrabby: true, watched }
    });
  };
  const readRoute21 = async (verb, vid, body) => {
    const r = await fetch(`http://127.0.0.1:3000/api/video/${vid}/watched`,
      { method: verb, headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const runQuiet21 = async (fn) => {
    const real = { log: console.log, warn: console.warn, error: console.error };
    const lines = [];
    const rec = (...a) => lines.push(a.join(' '));
    let err = null;
    let val;
    console.log = rec; console.warn = rec; console.error = rec;
    try { val = await fn(); } catch (e) { err = e; }
    finally { console.log = real.log; console.warn = real.warn; console.error = real.error; }
    return { lines, err, val };
  };
  const has21 = (lines, needle) => lines.some(l => l.includes(needle));

  const chan21 = 'UCt21Host';
  await prisma.channel.upsert({ where: { channelId: chan21 }, update: { active: true },
    create: { channelId: chan21, title: 't21 Host', order: 1, active: true } });
  await prisma.video.deleteMany({ where: { videoId: { startsWith: 't21' } } });
  for (const [k, v] of Object.entries({ grabbyMixEnabled: 'true', grabbyMixRatio: '1', grabbyClusterMaxSize: '7' })) await setCfg(k, v);
  const cleanup21 = async () => {
    await prisma.video.deleteMany({ where: { videoId: { startsWith: 't21' } } });
    await prisma.channel.delete({ where: { channelId: chan21 } }).catch(() => {});
    for (const p of [BAGF, BAGTMP, GIDX]) fs.rmSync(p, { force: true });
  };

  try {
    // ── falsifiability: these torn bytes really do throw on THIS harness ──
    // Every "the guard caught it" assertion below would also pass if the
    // fixture were secretly parseable, so the raw parse has to throw first.
    // Pre-fix that exception is what 500'd the toggle (the route's own catch
    // turned it into `success:false`) and what made pull reject mid-harvest.
    let parseThrew = false;
    try { JSON.parse(TORN); } catch { parseThrew = true; }
    t('§21 precondition: the torn fixture really fails JSON.parse (the hazard, not a fiction)', parseThrew);

    // ── a torn bag HEALS: the rebuild-from-catalog path ──
    // The bag is derived entirely from grabby-index.json, so an init is the
    // repair; pre-fix the parse threw BEFORE this re-init could run, so the
    // condition was permanent until a container restart.
    fs.rmSync(BAGF, { force: true });
    seedCatalog('t21A', 't21B');
    putFile(BAGF, TORN);
    const heal = await runQuiet21(() => server.pullFromShuffleBag(1));
    const healed = (() => { try { return JSON.parse(fs.readFileSync(BAGF, 'utf-8')); } catch { return null; } })();
    const healIds = new Set((healed || []).map(e => e.videoId));
    t('torn bag + readable catalog: pull REBUILDS the bag from the catalog (the heal)',
      heal.err === null && Array.isArray(heal.val) && heal.val.length === 1 && Array.isArray(healed),
      `err=${heal.err?.message} pull=${JSON.stringify(heal.val)} bag=${fs.readFileSync(BAGF, 'utf-8').slice(0, 40)}`);
    t('torn bag + readable catalog: the rebuild is logged (an operator can see the heal happen)',
      has21(heal.lines, 'Bag unreadable') && has21(heal.lines, 'Initializing shufflebag'));
    t('torn bag + readable catalog: every playable catalog item is in the new bag',
      healIds.size === 2 && healIds.has('t21A') && healIds.has('t21B'), JSON.stringify(healed));
    t('torn bag + readable catalog: the atomic write consumed its temp sibling', !fs.existsSync(BAGTMP));

    // ── a torn bag with a torn catalog proves nothing and changes nothing ──
    putFile(BAGF, TORN);
    putFile(GIDX, TORN);
    const both = await runQuiet21(() => server.pullFromShuffleBag(3));
    t('torn bag + torn catalog: pulls 0 and leaves BOTH files byte-identical',
      both.err === null && both.val.length === 0
      && fs.readFileSync(BAGF, 'utf-8') === TORN && fs.readFileSync(GIDX, 'utf-8') === TORN,
      `err=${both.err?.message} pull=${JSON.stringify(both.val)}`);
    t('torn bag + torn catalog: the rebuild pass is BOUNDED (no recursion)',
      has21(both.lines, 'still unreadable after the rebuild'), both.lines.join(' | '));
    const rc21 = await runQuiet21(async () => server.reconcileShuffleBag(['t21A'], new Set(['t21A'])));
    t('torn bag: reconcile returns zero, does not throw, and does not rewrite',
      rc21.err === null && rc21.lines.length === 1 && rc21.lines[0].includes('proves nothing')
      && JSON.stringify(rc21.val) === JSON.stringify({ returned: 0, dropped: 0, absent: 0 })
      && fs.readFileSync(BAGF, 'utf-8') === TORN, JSON.stringify({ err: rc21.err?.message, val: rc21.val, lines: rc21.lines }));
    let threwSync = false;
    try { server.syncBagForWatched('t21A', true); } catch { threwSync = true; }
    t('torn bag: syncBagForWatched does not throw and preserves the bytes',
      !threwSync && fs.readFileSync(BAGF, 'utf-8') === TORN);

    // ── the user-facing half: the watched toggle answers 200, not 500 ──
    // Pre-fix the row WAS already marked watched when the parse threw, so the
    // route answered 500 over a change that had landed — the outbox retried a
    // settled op into the same torn file, each retry re-writing the row.
    await putRow21('t21W1');   // mkFile first: updateIndexFile DROPS a grabby row whose MP3 is gone
    mkFile('t21W1');
    putFile(BAGF, TORN);
    const wRes = await readRoute21('POST', 't21W1');
    const wRow = await prisma.video.findUnique({ where: { videoId: 't21W1' } });
    t('torn bag: marking watched answers 200 and the torn file survives untouched',
      wRes.status === 200 && wRes.body?.success === true && fs.readFileSync(BAGF, 'utf-8') === TORN,
      JSON.stringify(wRes));
    t('torn bag: the watched mark itself still lands in the DB', wRow?.watched === true);

    // ── distribution never burns rotation state on an unknown catalog ──
    // The bag is only ever pruned against a catalog this process could READ;
    // pullFromShuffleBag is what marks entries `used`, and it is never reached.
    seedCatalog('t21A', 't21B');
    seedBag([{ videoId: 't21A', used: false }, { videoId: 't21B', used: false }]);
    const distBytes = TORN;
    putFile(BAGF, distBytes);
    putFile(GIDX, TORN);
    await prisma.video.create({
      data: { videoId: 't21Normal', channelId: chan21, title: 'Normal podcast',
        publishedAt: new Date(Date.now() - 7200000), audioPath: '/cache/t21Normal/t21Normal.mp3', duration: 900 }
    });
    mkFile('t21Normal');
    await prisma.video.deleteMany({ where: { isGrabby: true } });   // an empty band: the run must reach the index read
    const grabbyBefore = await prisma.video.count({ where: { isGrabby: true } });
    const dist = await runQuiet21(() => server.distributeGrabbyItems());
    const grabbyAfter = await prisma.video.count({ where: { isGrabby: true } });
    t('torn grabby-index: distribute places nothing and BURNS no used-marks',
      dist.err === null && has21(dist.lines, 'grabby-index.json unreadable — no distribution this run')
      && fs.readFileSync(BAGF, 'utf-8') === distBytes && grabbyAfter === grabbyBefore,
      `err=${dist.err?.message} grabbyRows=${grabbyBefore}->${grabbyAfter}`);

    // ── init: an unreadable catalog must NOT become an empty catalog ──
    // The old code's worst loss: writing [] on a read that proved nothing
    // deleted the whole rotation plus every `used` mark.
    seedBag([{ videoId: 't21A', used: true }, { videoId: 't21B', used: true }]);
    putFile(GIDX, TORN);
    const init = await runQuiet21(() => server.initShuffleBag());
    t('torn grabby-index: initShuffleBag leaves the bag UNTOUCHED — never a blanking []',
      init.err === null && has21(init.lines, 'shufflebag.json left untouched')
      && fs.readFileSync(BAGF, 'utf-8') === JSON.stringify([{ videoId: 't21A', used: true }, { videoId: 't21B', used: true }], null, 2),
      `err=${init.err?.message} bag=${fs.readFileSync(BAGF, 'utf-8').slice(0, 80)}`);

    // ── un-watch with a torn catalog: the tail-insert waits for the heal ──
    // Pre-fix the throw landed AFTER `bag.splice(at,1)` emptied the in-memory
    // array, and the writeFileSync at the end of the function persisted the
    // pruning: the rotation collapsed to whatever was left.
    await putRow21('t21W2', true);
    mkFile('t21W2');
    putFile(GIDX, TORN);
    const uBytes = fs.readFileSync(BAGF, 'utf-8');
    const uRes = await readRoute21('PATCH', 't21W2', { watched: false });
    const uRow = await prisma.video.findUnique({ where: { videoId: 't21W2' } });
    t('torn grabby-index: un-watch answers 200, flips the row, and does not prune the bag',
      uRes.status === 200 && uRow?.watched === false && fs.readFileSync(BAGF, 'utf-8') === uBytes,
      JSON.stringify(uRes));

    // ── the chain that used to corrupt: sync on torn index + torn bag ──
    putFile(BAGF, TORN);
    let threwChain = false;
    try { server.syncBagForWatched('t21W2', false); } catch { threwChain = true; }
    t('torn index + torn bag: the un-watch chain neither throws nor rewrites either file',
      !threwChain && fs.readFileSync(BAGF, 'utf-8') === TORN && fs.readFileSync(GIDX, 'utf-8') === TORN);

    // ── a missing bag is a different verdict from a torn one ──
    fs.rmSync(BAGF, { force: true });
    seedCatalog('t21A');
    const miss = await runQuiet21(() => server.pullFromShuffleBag(2));
    t('missing bag (first boot): pulls 0 and says so — no rebuild storm',
      miss.err === null && miss.val.length === 0 && has21(miss.lines, 'No shufflebag file'), JSON.stringify({ err: miss.err?.message, lines: miss.lines }));
  } finally {
    await cleanup21();
  }
}

// ── 22. runInOwnGroup — a deadline that reaps the WHOLE GROUP ──
// Why this exists: `exec`'s timeout signals only its direct child. In the hub
// every yt-dlp call runs behind `platform/ytdlgated`, a gate wrapper that waits
// for a token and holds it on an fd the child inherits. Killing only the direct
// child orphaned that wrapper — and the token — to init, where it queued forever:
// 2026-11-30 saw two wedged downloads hold both tokens while ~100 orphaned
// wrappers piled up and 1 231 harvest scrapes died at this very deadline.
{
  const isAlive22 = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitGone22 = async (pid) => {
    for (let i = 0; i < 60; i++) { if (!isAlive22(pid)) return true; await new Promise(r => setTimeout(r, 100)); }
    return false;
  };
  const dir22 = path.join(CACHE_DIR, 'groupkill');
  fs.mkdirSync(dir22, { recursive: true });
  const marker22 = path.join(dir22, 'pids');
  // Spawns a background sleep (a descendant in the same process group), records
  // its pid, then wedges in the foreground — the gate wrapper's shape. The marker
  // path arrives as $1: the runner hands over argv, so there is no shell left to
  // prefix an assignment to.
  fs.writeFileSync(path.join(dir22, 'wedge.sh'), `#!/bin/sh
sleep 3600 & echo $! > "$1.gpid"
exec sleep 3600
`);
  fs.chmodSync(path.join(dir22, 'wedge.sh'), 0o755);
  // Every launch is (exe, args) — nothing here is a shell line any more, because
  // the production runner has no shell branch that could parse one. A caller that
  // WANTS a shell says so by naming /bin/sh itself.
  const sh = (name, body) => {
    const f = path.join(dir22, name);
    fs.writeFileSync(f, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(f, 0o755);
    return ['/bin/sh', [f]];
  };

  const r22 = await server.runInOwnGroup('/bin/sh', [path.join(dir22, 'wedge.sh'), marker22], 500);
  const descPid = parseInt(fs.readFileSync(`${marker22}.gpid`, 'utf-8').trim(), 10);
  const descGone = await waitGone22(descPid);
  t('deadline reports timedOut (so safeExec still yields err.killed)',
    r22.timedOut === true && r22.code === null, `timedOut=${r22.timedOut} code=${r22.code}`);
  t('the deadline reaps the DESCENDANT too — no init orphan survives the timeout',
    descGone, `descendant pid ${descPid} survived the group kill`);

  const clean22 = await server.runInOwnGroup(...sh('clean.sh', 'echo hello\necho oops >&2'), 5000);
  t('a clean exit is code 0 with both streams captured, timedOut false',
    clean22.code === 0 && clean22.timedOut === false && clean22.stdout.trim() === 'hello' && clean22.stderr.trim() === 'oops',
    `code=${clean22.code} stdout=${JSON.stringify(clean22.stdout)} stderr=${JSON.stringify(clean22.stderr)}`);

  const fail22 = await server.runInOwnGroup(...sh('fail.sh', 'echo bad >&2\nexit 7'), 5000);
  t('a non-zero exit surfaces its code with no timeout claim',
    fail22.code === 7 && fail22.timedOut === false && fail22.stderr.trim() === 'bad',
    `code=${fail22.code} timedOut=${fail22.timedOut}`);

  // maxBuffer: growth must STOP and the caller must still see what it holds —
  // what promisify(exec) did (bounded buffer + an ERR_… code) instead of an
  // unbounded append.
  // One stream chunk (64 KiB) of slack is the HONEST bound: the last read that
  // arrives before the flag is set can land whole, so the retained bytes stop at
  // maxBuffer + one chunk no matter how much the command prints.
  const line89 = '0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789';
  const spew = (n) => sh(`spew${n}.sh`, `i=0; while [ $i -lt ${n} ]; do echo ${line89}; i=$((i+1)); done`);
  const big22 = await server.runInOwnGroup(...spew(200), 20000, 2048);   //  20.2 kB out
  const huge22 = await server.runInOwnGroup(...spew(1600), 20000, 2048); // 161.6 kB out
  const CHUNK = 65536;
  t('stdout past maxBuffer is flagged on both sizes',
    big22.stdoutOverflow === true && huge22.stdoutOverflow === true,
    `overflow 200=${big22.stdoutOverflow} 1600=${huge22.stdoutOverflow}`);
  t('retained stdout stays BOUNDED — maxBuffer + one chunk, whatever the volume',
    big22.stdout.length > 2048 && big22.stdout.length <= 2048 + CHUNK
      && huge22.stdout.length > 2048 && huge22.stdout.length <= 2048 + CHUNK,
    `len 200=${big22.stdout.length} 1600=${huge22.stdout.length} bound=${2048 + CHUNK}`);
}

// ── 23. scrapeFailureIsAbsentTab — "no such tab" is not a failed scan ──
// Why this exists: 75 of this deployment's 337 channels have no streams tab, and
// yt-dlp exits 1 on `This channel does not have a streams tab` even though it marks
// that error expected=True. Counted as a failure, every round summary would carry
// `⚠️ 75 scrape(s) FAILED` forever — and a warning printed every round is a warning
// nobody reads, which is exactly how 1 231 real timeouts stayed invisible for a day.
{
  const absent23 = (stderr, killed = false) => ({ killed, code: killed ? null : 1, stderr });
  const ytMsg23 = (tab) =>
    `ERROR: [youtube:tab] UCXQVACzlduTbwwP_dFf8QCA: This channel does not have a ${tab} tab`;
  t('an absent-tab error is NOT a scrape failure',
    server.scrapeFailureIsAbsentTab(absent23(ytMsg23('streams')))
      && server.scrapeFailureIsAbsentTab(absent23(ytMsg23('shorts')))
      && server.scrapeFailureIsAbsentTab(absent23('ERROR: This channel does not have a videos tab')),
    'absent-tab verdicts');
  t('a timeout/kill is NEVER an absent tab, whatever the child printed on the way out',
    server.scrapeFailureIsAbsentTab(absent23(ytMsg23('streams'), true)) === false,
    'the killed flag must win');
  t('a real scrape failure still counts (timeout, transport error, no stderr yet, non-Error)',
    server.scrapeFailureIsAbsentTab(absent23('ytdlgate: at the cap (2), waiting for a slot', true)) === false
      && server.scrapeFailureIsAbsentTab(absent23('ERROR: unable to download JSON metadata: HTTP Error 503')) === false
      && server.scrapeFailureIsAbsentTab(absent23('')) === false
      && server.scrapeFailureIsAbsentTab(new Error('boom')) === false
      && server.scrapeFailureIsAbsentTab(undefined) === false,
    'failure verdicts');
  t('the match requires the word "tab" — an uploads-playlist redirect and a stray sentence differ',
    server.scrapeFailureIsAbsentTab(absent23('ERROR: This channel does not have a uploads playlist')) === false
      && server.scrapeFailureIsAbsentTab(absent23('ERROR: something does not have a tab, deep inside an unrelated message')) === true,
    'word-boundary verdicts');
  // The window is BOUNDED ([^\n]{0,200}) because the unbounded form is a DoS target on
  // exactly the input `js/polynomial-redos` names — many repetitions of "does not have a".
  // Median of 3 runs, node 24: 150 000 chars ~790 ms and 300 000 ~3.1 s unbounded, ~6 ms
  // and ~12 ms bounded. 4x the time for 2x the text is the quadratic, and the mechanism
  // is visible in the shape: every repetition of the literal is a fresh START POSITION for
  // the scan, and each one walks to the end of the string. The single-run shape ('does not
  // have a' followed by 600 000 'a's) is LINEAR either way (~1 ms at 600 000 chars,
  // 0.1 ms at 60 000) because the literal occurs once, so it is the WRONG string to probe
  // — it would let an open class pass the case below. The widest gap yt-dlp itself prints
  // is 25 characters (`…a videos, shorts, or live tab`).
  t('a multi-tab message (the widest gap yt-dlp prints) is still an absent tab',
    server.scrapeFailureIsAbsentTab(absent23(
      'ERROR: [youtube:tab] UCXQVACzlduTbwwP_dFf8QCA: This channel does not have a videos, shorts, or live tab')) === true,
    'the 25-character gap must stay inside the 200-character window');
  t('the window is finite: "does not have a" + 400 unrelated characters + "tab" is NOT an absent tab',
    server.scrapeFailureIsAbsentTab(absent23('does not have a' + 'a '.repeat(200) + 'tab')) === false,
    'a gap past the window is a sentence about something else');
  t('the bounded form answers the rule\'s own evil input (300 000 chars) in milliseconds',
    (() => {
      const hostile = absent23('does not have a'.repeat(20000));
      const t0 = Date.now();
      server.scrapeFailureIsAbsentTab(hostile);
      return Date.now() - t0 < 300;
    })(),
    'the unbounded form needs ~3.1 s on this string, so an open class fails here');
}

// ── 24. the shipped settings profile — one table, and the UI agrees with it ──
// Why this exists: every default used to be a string literal repeated at each
// `getConfig` call site, and the frontend repeated the SAME numbers a third time in
// its signal initializers. Three copies of one setting is how a fresh install ends
// up harvesting 64 kbps mono while its own Settings tab proudly displays 128
// kbps stereo, and how a later key gets an inline default that quietly disagrees
// with §10.1. `CONFIG_DEFAULTS` (backend) and `SETTINGS_DEFAULTS`
// (frontend/src/app/settings-defaults.ts) are now the only two copies — and this
// section is what keeps them two copies instead of two versions.
{
  const FE_SRC = path.join(ROOT, 'frontend/src/app/settings-defaults.ts');

  // The compiled backend's OWN export, not a re-parse of its source.
  const table = server.CONFIG_DEFAULTS;
  const ts24 = require(path.join(ROOT, 'frontend/node_modules/typescript/lib/typescript.js'));
  const js24 = ts24.transpileModule(fs.readFileSync(FE_SRC, 'utf8'), {
    compilerOptions: { module: ts24.ModuleKind.ESNext, target: ts24.ScriptTarget.ES2022 },
    fileName: FE_SRC
  }).outputText;
  const tmp24 = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-defaults-'));
  const tmpFile24 = path.join(tmp24, 'settings-defaults.mjs');
  fs.writeFileSync(tmpFile24, js24);
  const { SETTINGS_DEFAULTS, BITRATE_OPTIONS, withSettingsDefaults } = await import(tmpFile24);
  fs.rmSync(tmp24, { recursive: true, force: true });

  // Keys the backend owns but the Settings tab never shows: the uploaded cookie
  // blob, the resume target, and the two stall-knobs the watchdog reads.
  const BACKEND_ONLY = ['cookies', 'currentVideoId', 'stallWindowMs', 'stallPollMs'];
  const uiKeys = Object.keys(SETTINGS_DEFAULTS);
  t('defaults: the two tables cover the same keys (plus the four the UI never shows)',
    JSON.stringify(Object.keys(table).sort()) ===
      JSON.stringify([...uiKeys, ...BACKEND_ONLY].sort()),
    `backend=${Object.keys(table).sort().join(',')} ui=${uiKeys.sort().join(',')}`);

  // Value-by-value, through the SAME conversions the consumers use (parseInt for
  // the numbers, `=== 'true'` for the flags) — so a '0720'-style typo or a stray
  // space in the UA string is caught, not waved through by a loose compare.
  const mismatches = [];
  for (const [k, want] of Object.entries(SETTINGS_DEFAULTS)) {
    const raw = table[k];
    const got = typeof want === 'boolean' ? raw === 'true' : (k === 'userAgent' ? raw : Number(raw));
    if (got !== want) mismatches.push(`${k}: ui=${JSON.stringify(want)} backend=${JSON.stringify(raw)}`);
  }
  t('defaults: every UI setting parses to exactly the value the form shows',
    mismatches.length === 0, mismatches.join(' | '));
  t('defaults: every row-default is a string (a row is text; a number here means the table drifted)',
    Object.values(table).every(v => typeof v === 'string'), JSON.stringify(table).slice(0, 200));
  // The stall knobs name the watchdog's own constants, so an override and the value
  // it defaults to cannot drift: evaluate the COMPILED constant expressions and
  // compare, rather than trusting the comment that says they match.
  const compiled24 = fs.readFileSync(path.join(ROOT, 'backend/dist/server.js'), 'utf8');
  const constOf24 = (name) => {
    const m = compiled24.match(new RegExp(`const ${name} = ([^;]+);`));
    return m ? Number(Function(`return (${m[1]})`)()) : NaN;
  };
  t('defaults: stallWindowMs / stallPollMs equal the watchdog constants they override',
    Number(table.stallWindowMs) === constOf24('STALL_WINDOW_MS')
      && Number(table.stallPollMs) === constOf24('POLL_INTERVAL_MS')
      && Number(table.stallWindowMs) > 0 && Number(table.stallPollMs) >= 250,
    `table=${table.stallWindowMs}/${table.stallPollMs} constants=${constOf24('STALL_WINDOW_MS')}/${constOf24('POLL_INTERVAL_MS')}`);
  t('defaults: the shipped bitrate is a choice the dropdown offers',
    BITRATE_OPTIONS.includes(SETTINGS_DEFAULTS.preferredBitrate) &&
      JSON.stringify(BITRATE_OPTIONS) === JSON.stringify([32, 48, 64, 96, 128, 160, 192]),
    `options=${BITRATE_OPTIONS.join(',')} default=${SETTINGS_DEFAULTS.preferredBitrate}`);

  // The compiled artifact is the thing that runs, so check THE CALLS, not the
  // source text: an inline default would mean a second answer to the same question
  // (and a row seeded from the table disagreeing with what that call would return).
  const twoArg = compiled24.match(/getConfig\(\s*(["'])[^"']+\1\s*,/g) || [];
  t('compiled backend: no getConfig call carries its own default (the table is the only answer)',
    twoArg.length === 0, twoArg.join(' | '));
  const callKeys = [...new Set([...compiled24.matchAll(/getConfig\(\s*(["'])([^"']+)\1\s*\)/g)].map(m => m[2]))].sort();
  t('compiled backend: every key it reads is in the table, and every table row is read somewhere',
    JSON.stringify(callKeys) === JSON.stringify(Object.keys(table).sort()),
    `calls=${callKeys.join(',')}`);

  // The honest end-to-end proof: with no rows at all, the live route answers THIS
  // profile. The boot seed above deliberately pins maxHarvestDays/duration knobs
  // for §4/§5's own assertions, so this wipe + re-read is the only place the
  // shipped values meet the wire.
  const wipe = [...Object.keys(table), 'nonexistentKey'];
  await prisma.config.deleteMany({ where: { key: { in: wipe } } });
  const fresh = await (await fetch('http://127.0.0.1:3000/api/config')).json();
  const diff24 = [];
  for (const [k, want] of Object.entries(SETTINGS_DEFAULTS)) {
    if (fresh[k] !== want) diff24.push(`${k}: got ${JSON.stringify(fresh[k])} want ${JSON.stringify(want)}`);
  }
  t('a row-less database answers /api/config with the shipped profile (defaults reach the wire)',
    diff24.length === 0 && typeof fresh.hasCookies === 'boolean' && fresh.lastPlayedVideoId === null,
    `${diff24.join(' | ')} | ${JSON.stringify(fresh).slice(0, 240)}`);
  // Exactly the keys that one read touches get a row: the 18 the Settings tab
  // exposes plus the two it reads to answer (the cookie blob, the resume target).
  const touched24 = [...uiKeys, 'cookies', 'currentVideoId'].sort();
  const seeded24 = await prisma.config.findMany({ where: { key: { in: touched24 } } });
  t('reading a missing key SEEDS its row from the table (a default is written, never recomputed)',
    JSON.stringify(seeded24.map(r => r.key).sort()) === JSON.stringify(touched24) &&
      seeded24.every(r => r.value === table[r.key]),
    `${seeded24.length}/${touched24.length}: ${seeded24.map(r => `${r.key}=${r.value}`).join(' ').slice(0, 200)}`);

  // The bootstrap helper the component uses for the whole profile.
  const full24 = withSettingsDefaults(SETTINGS_DEFAULTS);
  t('fill: a complete server answer is taken as-is',
    JSON.stringify(full24) === JSON.stringify(SETTINGS_DEFAULTS));
  const partial24 = withSettingsDefaults({ maxHarvestDays: 9, userAgent: null, scrapeShortsTab: true });
  t('fill: an omitted or null key keeps the shipped default instead of becoming undefined',
    partial24.maxHarvestDays === 9 && partial24.scrapeShortsTab === true &&
      partial24.preferredBitrate === SETTINGS_DEFAULTS.preferredBitrate &&
      partial24.userAgent === SETTINGS_DEFAULTS.userAgent &&
      Object.values(partial24).every(v => v !== undefined),
    JSON.stringify(partial24).slice(0, 240));

  // §4/§5's own windows are restored so a re-run of the earlier sections in the
  // same process would read what they wrote rather than the shipped defaults.
  for (const [k, v] of Object.entries({
    maxHarvestDays: '7', durationFilterEnabled: 'false', minDurationMinutes: '0', maxDurationMinutes: '720'
  })) await setCfg(k, v);
}

// ── 25. Route guards + path containment + argv integrity (code-scanning fix) ──
// Why this exists: a URL segment reached four file sinks (a folder, a sidecar, an
// RSS cache file, the index/shufflebag lookup) and a fetch URL with no shape check
// at all, and every command ran through `/bin/sh -c "<line>"`, so a value carrying
// a `$`, a `;` or a quote WAS shell syntax. The fix is (a) whitelist the segment at
// the route head, (b) CONTAIN every join — a test on the segment alone is not what
// the path-injection rule accepts as a barrier — and (c) spawn argv. These drive
// the live compiled routes and the real resolver: a unit test of a private helper
// would prove nothing about the wire.
{
  const BASE = 'http://127.0.0.1:3000';
  const call = async (method, urlPath, body) => {
    const r = await fetch(BASE + urlPath, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* some routes answer text */ }
    return { status: r.status, json, text };
  };

  // Encoded so the bad value SURVIVES routing: `%2f` decodes to `/` only inside
  // req.params, and `%2e` to `.`. A bare `.`/`..` segment is a different case and
  // is measured, not assumed: Express normalizes the REQUEST path before routing,
  // so `%2e%2e` and `%2e` never reach any handler and answer 404 from the router.
  // Everything below does reach one, so 400-with-error is the assertion that
  // proves OUR guard ran rather than the framework's.
  const BAD_REACHABLE = [
    ['encoded-slash', 'a%2fb'],
    ['encoded-traversal', '%2e%2e%2fetc'],
    ['trailing-dotdot', '%2e%2e%2f'],
    ['absolute', '%2fetc%2fpasswd'],
    ['command-subst', '%24%28id%29'],
    ['backticks', '%60x%60'],
    ['semicolon', '%3b'],
    ['overlong', 'A'.repeat(200)]
  ];
  const BAD_ROUTER = [['dotdot', '%2e%2e'], ['dot', '%2e']];

  // (a) Every route that takes an id refuses a malformed one BEFORE touching the
  // DB, the cache dir, or GrabbyTube.
  const videoRoutes = [
    ['PATCH', '/api/video/{}/progress', { progress: 0.5 }],
    ['POST', '/api/video/{}/watched', {}],
    ['PATCH', '/api/video/{}/watched', { watched: false }],
    ['PATCH', '/api/video/{}/protect', { protected: true }],
    ['GET', '/api/stream/{}', undefined],
    ['DELETE', '/api/video/{}/grabby', undefined]
  ];
  const channelRoutes = [
    ['PATCH', '/api/channels/{}/active', { active: false }],
    ['PATCH', '/api/channels/{}/duration', { minDuration: 1 }],
    ['DELETE', '/api/channels/{}', undefined]
  ];

  // Measured against the compiled app, not assumed: a bare `.`/`..` segment is
  // normalized out of the REQUEST path by the router, so it never reaches a
  // handler and answers 404. Everything else decodes into req.params and does
  // reach one, so 400-with-a-body is what proves OUR guard ran.
  const checkRoutes = async (routes, label) => {
    let ok = true, detail = '', routerOk = true, routerDetail = '';
    for (const [method, tpl, body] of routes) {
      for (const [name, enc] of BAD_REACHABLE) {
        const r = await call(method, tpl.replace('{}', enc), body);
        if (r.status !== 400) { ok = false; detail = `${method} ${tpl} ${name} -> ${r.status} ${r.text.slice(0, 50)}`; }
      }
      for (const [name, enc] of BAD_ROUTER) {
        const r = await call(method, tpl.replace('{}', enc), body);
        if (r.status !== 404) { routerOk = false; routerDetail = `${method} ${tpl} ${name} -> ${r.status}`; }
      }
    }
    t(`${label}: ${routes.length * BAD_REACHABLE.length} malformed ids reach a handler, all answer 400 (a/b, ../etc, ../, /etc/passwd, $(id), \`x\`, ;, 200 chars)`,
      ok, detail);
    t(`${label}: a bare "." / ".." segment never reaches a handler (router answers 404)`,
      routerOk, routerDetail);
  };
  await checkRoutes(videoRoutes, 'video routes');
  await checkRoutes(channelRoutes, 'channel routes');
  const junkPost = await call('POST', '/api/channels', { channelId: '../evil', title: 'Junk' });
  t('POST /api/channels: a junk channelId is refused, not upserted',
    junkPost.status === 400 && junkPost.json?.error === 'Bad channel id',
    `${junkPost.status} ${junkPost.text.slice(0, 80)}`);
  const junkRow = await prisma.channel.count({ where: { channelId: '../evil' } });
  t('POST /api/channels: the refused id never reached the DB', junkRow === 0, `rows=${junkRow}`);

  // (b) A well-formed id is NOT collateral damage: the same verbs still work.
  const keepChan = 'UCGuardOk25aaaaaaaaaaaaaa';
  await prisma.channel.upsert({
    where: { channelId: keepChan },
    update: { title: 'Guard OK 25' },
    create: { channelId: keepChan, title: 'Guard OK 25', order: 9999 }
  });
  const keepVid = 'ZGuardVid25';
  fs.mkdirSync(path.join(CACHE_DIR, keepVid), { recursive: true });
  fs.writeFileSync(path.join(CACHE_DIR, keepVid, `${keepVid}.mp3`), 'guard');
  // The row carries an ABSOLUTE audioPath, as every row in a real deployment does
  // (the DB stores what the container mounts); /api/stream sends that value.
  const absPath25 = path.join(CACHE_DIR, keepVid, `${keepVid}.mp3`);
  await prisma.video.upsert({
    where: { videoId: keepVid },
    update: { watched: false, progress: 0, audioPath: absPath25, isGrabby: false },
    create: {
      videoId: keepVid, channelId: keepChan, title: 'Guard Vid 25',
      publishedAt: new Date(), audioPath: absPath25, isGrabby: false
    }
  });
  const okActive = await call('PATCH', `/api/channels/${keepChan}/active`, { active: false });
  const okProgress = await call('PATCH', `/api/video/${keepVid}/progress`, { progress: 0.42 });
  const okStream = await call('GET', `/api/stream/${keepVid}`, undefined);
  t('routes: a real UC channel id and a real 11-char video id still work (never 400)',
    okActive.status === 200 && okProgress.status === 200 && okProgress.json?.success === true &&
      okStream.status === 200,
    `active=${okActive.status} progress=${okProgress.status}/${okProgress.text.slice(0, 40)} stream=${okStream.status}`);
  const okDel = await call('DELETE', `/api/channels/${keepChan}`, undefined);
  t('routes: DELETE with a real id removes the channel (200, one row)',
    okDel.status === 200 && okDel.json?.deletedChannel === 1,
    `${okDel.status} ${okDel.text.slice(0, 80)}`);

  // (c) The resolver may not name a file outside CACHE_DIR whatever the stored
  // string claims: `..` is resolved by the KERNEL when the file is opened, so a
  // stored `${CACHE_DIR}/../../etc/x` really did escape before.
  const vidC = 'vidC1234567';
  fs.mkdirSync(path.join(CACHE_DIR, vidC), { recursive: true });
  fs.writeFileSync(path.join(CACHE_DIR, vidC, `${vidC}.mp3`), 'x');
  const canonC = path.join(CACHE_DIR, vidC, `${vidC}.mp3`);
  const hostile = [
    '../../../../etc/passwd',
    `${CACHE_DIR}/../../etc/passwd`,
    '/etc/passwd',
    `${vidC}/../${vidC}/${vidC}.mp3`,
    `${vidC}//${vidC}.mp3`,
    `${vidC}/./${vidC}.mp3`,
    `..${vidC}/${vidC}.mp3`
  ];
  let inside = true, insideDetail = '';
  for (const stored of hostile) {
    const got = server.resolveGrabbyAudioPath(vidC, stored);
    if (got !== '' && !got.startsWith(CACHE_DIR + path.sep)) {
      inside = false; insideDetail = `${JSON.stringify(stored)} → ${got}`;
    }
  }
  t('resolve: 7 traversal-shaped stored paths never name a file outside CACHE_DIR',
    inside, insideDetail);
  t('resolve: a traversal- or dot-prefixed path still finds the canonical file',
    server.resolveGrabbyAudioPath(vidC, `${vidC}/../${vidC}/${vidC}.mp3`) === canonC &&
      server.resolveGrabbyAudioPath(vidC, `${vidC}/./${vidC}.mp3`) === canonC,
    JSON.stringify([
      server.resolveGrabbyAudioPath(vidC, `${vidC}/../${vidC}/${vidC}.mp3`),
      server.resolveGrabbyAudioPath(vidC, `${vidC}/./${vidC}.mp3`)
    ]));
  t('resolve: an absolute path from another host is not trusted, canonical wins',
    server.resolveGrabbyAudioPath(vidC, '/etc/passwd') === canonC,
    server.resolveGrabbyAudioPath(vidC, '/etc/passwd'));
  t('resolve: a bogus videoId names nothing outside CACHE_DIR',
    server.resolveGrabbyAudioPath('..', `${vidC}/${vidC}.mp3`) === '' ||
      server.resolveGrabbyAudioPath('..', `${vidC}/${vidC}.mp3`).startsWith(CACHE_DIR + path.sep),
    JSON.stringify(server.resolveGrabbyAudioPath('..', `${vidC}/${vidC}.mp3`)));

  // (d) The runner hands arguments over as ARGV: what a shell would have executed
  // must arrive as text, byte for byte, with nothing executed and nothing created.
  const dirA = path.join(CACHE_DIR, 'argvintegrity');
  fs.mkdirSync(dirA, { recursive: true });
  const echoArgs = path.join(dirA, 'echoargs.sh');
  fs.writeFileSync(echoArgs, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n');
  fs.chmodSync(echoArgs, 0o755);
  const tricky = ['a b', 'c;d', '$(touch zzz)', '`touch yyy`', "q'q", 'x*y?', 'a|b', 'end\\'];
  const rA = await server.runInOwnGroup('/bin/sh', [echoArgs, ...tricky], 10_000);
  const lines = rA.stdout.split('\n').slice(0, tricky.length);
  t('argv: metacharacters arrive as TEXT, one arg per line, byte for byte',
    rA.code === 0 && JSON.stringify(lines) === JSON.stringify(tricky),
    JSON.stringify(lines));
  t('argv: nothing was command-substituted — the dir holds only the script',
    JSON.stringify(fs.readdirSync(dirA).sort()) === JSON.stringify(['echoargs.sh']),
    JSON.stringify(fs.readdirSync(dirA)));

  await prisma.video.deleteMany({ where: { videoId: keepVid } });
  await prisma.channel.deleteMany({ where: { channelId: keepChan } });
  await prisma.config.delete({ where: { key: 'currentVideoId' } }).catch(() => {});
  fs.rmSync(path.join(CACHE_DIR, keepVid), { recursive: true, force: true });
  fs.rmSync(path.join(CACHE_DIR, vidC), { recursive: true, force: true });
  fs.rmSync(dirA, { recursive: true, force: true });
}

// ── 26. the /api limiter — every expensive handler is behind a cap, per member ──
// Why this exists: all nine routes the Code Scanning scan flagged as "not rate
// limited" are unauthenticated and four of them do real work per request (a folder
// sweep, a 15 s GrabbyTube call, an mp3 Range stream, a DB-backed purge). A DoS fix
// nobody can measure is a guess, so this section measures the cap on the wire: the
// exact request at which a bucket turns 429, that the cap answers BEFORE the handler
// does its work, that one member's exhaustion does not freeze the next, and that the
// suite's own loopback traffic still fits. Runs LAST on purpose: it spends a bucket of
// its own (`ZProbe26`) and the requests earlier sections make are counted, so it
// cannot degrade anything above it.
{
  const MAX26 = server.RATE_LIMIT_MAX;
  const preRequests26 = globalThis.__t2Http;
  const slugOf = (slug, user) => (user === undefined
    ? { 'X-Partition-Slug': slug }
    : { 'X-Partition-Slug': slug, 'X-User': user });
  const hit26 = async (method, p, headers) => {
    const h = { ...(headers || {}) };
    if (method === 'POST') h['Content-Type'] = 'application/json';
    const r = await fetch('http://127.0.0.1:3000' + p, {
      method, headers: h, body: method === 'POST' ? '{}' : undefined
    });
    const hdr = (n) => r.headers.get(n);
    const combo = hdr('rate-limit') || '', policy = hdr('rate-limit-policy') || '';
    const field = (k) => { const m = combo.match(new RegExp(`${k}="?(-?\\d+)`)); return m ? +m[1] : null; };
    const pol = policy.match(/^(\d+)/);
    return {
      status: r.status,
      text: (await r.text().catch(() => '')) || '',
      limit: hdr('ratelimit-limit') ? +hdr('ratelimit-limit') : (field('limit') ?? (pol ? +pol[1] : null)),
      remaining: hdr('ratelimit-remaining') ? +hdr('ratelimit-remaining') : field('remaining'),
      retryAfter: hdr('retry-after'),
      standard: !!(hdr('ratelimit-limit') || combo || policy)
    };
  };

  t('the limiter reports the cap it enforces (RateLimit-* or the RateLimit/Policy pair)',
    Number.isInteger(MAX26) && MAX26 > 0 && (await hit26('GET', '/api/harvest-status')).limit === MAX26,
    `RATE_LIMIT_MAX=${MAX26}`);

  // (a) The cap is exact: MAX requests pass, request MAX+1 does not. `harvest-status`
  // is the flood target on purpose — no DB, no filesystem — so the cost of the proof is
  // the limiter's own bookkeeping.
  const t0_26 = Date.now();
  let fb26 = 0, last26 = null;
  for (let i = 1; i <= MAX26 + 1; i++) {
    last26 = await hit26('GET', '/api/harvest-status', slugOf('ZProbe26', 'ZProbe26'));
    if (last26.status === 429) { fb26 = i; break; }
  }
  const floodMs26 = Date.now() - t0_26;
  t(`a member's ${MAX26}-request window is served in full and request ${MAX26 + 1} is refused`,
    fb26 === MAX26 + 1, fb26 === 0 ? `never blocked in ${MAX26 + 1} requests` : `first 429 at ${fb26}`);
  t('a refusal answers with the backoff headers a client can act on',
    last26?.status === 429 && last26.standard && last26.retryAfter !== null
      && /Too many requests/.test(last26.text),
    `${last26?.status} retry-after=${last26?.retryAfter} body=${last26?.text.slice(0, 60)}`);
  t(`the ${MAX26 + 1}-request flood costs the harness under 30 s`,
    floodMs26 < 30_000, `${floodMs26} ms`);

  // (b) The key is the partition+member the hub's gate names, so one throttled member
  // cannot freeze its siblings — and a slug with no gate identity (a loopback call that
  // only names the mount) is still a bucket of its own.
  const otherMember26 = await hit26('GET', '/api/harvest-status', slugOf('ZProbe26', 'ZOtherUser'));
  const slugAlone26 = await hit26('GET', '/api/harvest-status', slugOf('ZProbe26'));
  t('an exhausted member does not throttle the next member of the same partition',
    otherMember26.status !== 429, `${otherMember26.status} for X-User=ZOtherUser`);
  t('a slug with no gate identity is its own bucket (the slug header alone is not a member)',
    slugAlone26.status !== 429 && slugAlone26.remaining === MAX26 - 1,
    `${slugAlone26.status} remaining=${slugAlone26.remaining}`);

  // (c) A spoofed X-Forwarded-For cannot buy a new bucket: `trust proxy` stays false
  // and a custom keyGenerator means express never consults the chain at all.
  let spoofOpen26 = 0;
  for (let i = 1; i <= 8; i++) {
    const r = await hit26('GET', '/api/harvest-status',
      { ...slugOf('ZProbe26', 'ZProbe26'), 'X-Forwarded-For': `203.0.113.${i}` });
    if (r.status !== 429) spoofOpen26++;
  }
  t('8 spoofed X-Forwarded-For addresses do NOT escape an exhausted bucket', spoofOpen26 === 0,
    `${spoofOpen26} of 8 answered normally`);

  // (d) The point of the mount: the four handlers the scan flagged answer 429 INSTEAD of
  // doing the work. A valid-shape-but-absent id would otherwise answer 404/200 from the
  // handler, and the grabby delete would reach GrabbyTube (unreachable here → 502), so
  // 429 is proof the limiter ran FIRST, not merely that it exists.
  const keepRow26 = 'ZKeepRow26';
  await prisma.video.upsert({
    where: { videoId: keepRow26 },
    update: { isGrabby: true },
    create: { videoId: keepRow26, channelId: 'UCGrabbyTube', title: 'Keep 26',
      publishedAt: new Date(), audioPath: 'ZKeepRow26/ZKeepRow26.mp3', isGrabby: true }
  });
  const countBefore26 = await prisma.video.count();
  const gated26 = {
    'GET /api/stream/:id': await hit26('GET', '/api/stream/ZGoneRow26', slugOf('ZProbe26', 'ZProbe26')),
    'DELETE /api/channels/:id': await hit26('DELETE', '/api/channels/ZGoneChan26', slugOf('ZProbe26', 'ZProbe26')),
    'POST /api/purge-all': await hit26('POST', '/api/purge-all', slugOf('ZProbe26', 'ZProbe26')),
    'DELETE /api/video/:id/grabby': await hit26('DELETE', `/api/video/${keepRow26}/grabby`, slugOf('ZProbe26', 'ZProbe26'))
  };
  const not429 = Object.entries(gated26).filter(([, r]) => r.status !== 429);
  t('all 4 flagged handlers answer 429 instead of doing their work',
    not429.length === 0, not429.map(([k, r]) => `${k} -> ${r.status}`).join('; '));
  const countAfter26 = await prisma.video.count();
  const kept26 = await prisma.video.findUnique({ where: { videoId: keepRow26 } });
  t('the refused work really did not happen (purge purged nothing, the grabby row survives)',
    countBefore26 === countAfter26 && kept26 !== null,
    `count ${countBefore26} -> ${countAfter26}, row kept=${!!kept26}`);

  // (e) The honest cost of mounting on /api: everything the earlier sections sent came
  // from loopback with no slug header, so it shares ONE ip-keyed bucket. It must fit,
  // and the reported headroom is what a future harness addition is measured against.
  const own26 = await hit26('GET', '/api/harvest-status');
  t(`harness loopback traffic (${preRequests26} calls) fits the ip-keyed bucket with headroom`,
    own26.status !== 429 && own26.remaining !== null
      && own26.remaining > MAX26 / 2 && own26.remaining >= MAX26 - preRequests26 - 25,
    `status=${own26.status} remaining=${own26.remaining} after ${preRequests26} harness calls (cap ${MAX26})`);

  await prisma.video.deleteMany({ where: { videoId: keepRow26 } });
}

// ── 27. repairSqliteJournal / enableWalMode — the stuck-writer self-heal ──
// The 2026-12-09 incident: a wedged write transaction left a hot `-journal`
// whose lock outlived the writer, and every route answered 500 for hours while
// the process looked healthy. These assertions drive the REAL exported repair
// against both failure shapes and the live-writer shape it must NOT touch.
{
  const { repairSqliteJournal, databaseFileFromUrl, enableWalMode } = server;

  // (a) URL parsing: the only shape Prisma accepts for SQLite is `file:<path>`.
  t('repair: databaseFileFromUrl parses the file: URL and nothing else',
    databaseFileFromUrl('file:/data/users/owner/database.db') === '/data/users/owner/database.db'
      && databaseFileFromUrl('file:rel.db') === 'rel.db'
      && databaseFileFromUrl('postgres://x/y') === null
      && databaseFileFromUrl(undefined) === null,
    JSON.stringify(databaseFileFromUrl('file:/data/users/owner/database.db')));

  const repDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair27-'));
  const repDb = path.join(repDir, 't.db');

  // (b) A clean database has no sidecar: repair is a no-op and changes nothing.
  {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(repDb);
    db.exec('create table x(v int)');
    db.exec('insert into x values (1)');
    db.close();
    repairSqliteJournal(repDb);
    t('repair: a clean database is left alone (no sidecar to find)',
      !fs.existsSync(repDb + '-journal'), '');
  }

  // (c) The incident shape, rebuilt: DELETE mode + a journal SQLite will not
  // replay + NO live writer. The repair must remove the stale sidecar and the
  // database must still open with its rows intact.
  {
    fs.writeFileSync(repDb + '-journal', Buffer.alloc(64)); // torn header
    repairSqliteJournal(repDb);
    const gone = !fs.existsSync(repDb + '-journal');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(repDb);
    const rows = db.prepare('select count(*) c from x').get().c;
    db.close();
    t('repair: a stale journal with no live writer is removed, rows intact',
      gone && rows === 1, `journal gone=${gone} rows=${rows}`);
  }

  // (d) The live-writer shape: a real write transaction held by another
  // connection. The repair must NOT delete the journal out from under it.
  {
    const { spawn } = require('child_process');
    const holder = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(repDb)});
      db.exec('PRAGMA busy_timeout = 30000');
      db.exec('BEGIN IMMEDIATE');
      db.exec('insert into x values (2)');
      setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, 4000);
    `], { stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 800)); // let the writer take the lock
    // Force a journal to exist: the writer's transaction is open in DELETE mode.
    const hadJournal = fs.existsSync(repDb + '-journal');
    repairSqliteJournal(repDb);
    const journalAfter = fs.existsSync(repDb + '-journal');
    t('repair: a journal owned by a LIVE writer is left alone',
      hadJournal && journalAfter, `had=${hadJournal} after=${journalAfter}`);
    holder.kill();
    await new Promise(r => holder.on('exit', r));
  }

  // (e) enableWalMode actually switches the mode, and the mode sticks.
  {
    const { DatabaseSync } = require('node:sqlite');
    enableWalMode(repDb);
    const db = new DatabaseSync(repDb);
    const mode = db.prepare('pragma journal_mode').get().journal_mode;
    db.close();
    t('repair: enableWalMode puts the database in WAL mode and it sticks',
      String(mode).toLowerCase() === 'wal', `mode=${mode}`);
  }

  fs.rmSync(repDir, { recursive: true, force: true });
}

await prisma.$disconnect();
console.log(fail === 0 ? `\nT2 PASS — ${pass} assertions\n` : `\nT2 FAIL — ${fail}/${pass + fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
