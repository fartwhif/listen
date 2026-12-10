import dotenv from 'dotenv';
dotenv.config({ path: '/app/.env' });

import express from 'express';
import cors from 'cors';
import { Prisma, PrismaClient, Video } from '@prisma/client';
import Parser from 'rss-parser';
import cron from 'node-cron';
import bodyParser from 'body-parser';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import https from 'https';
import compression from 'compression';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request, Response, NextFunction } from 'express';

// exec's maxBuffer, kept explicit so the group-kill runner below reproduces the
// cap `promisify(exec)` enforced on both streams.
const MAX_EXEC_BUFFER = 50 * 1024 * 1024;
const YTDLP_EXECUTABLE = process.env.DRIVEPOD_YTDLP || 'yt-dlp';

/**
 * Outcome of a bounded command run through `runInOwnGroup`. `timedOut` is true
 * only when our own deadline fired; `stdoutOverflow` when stdout crossed
 * `maxBuffer` — the condition `promisify(exec)` reported by throwing with
 * `code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'`. `error` is set only when the
 * spawn itself failed (ENOENT/EACCES), i.e. the child never ran.
 */
export interface GroupRunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdoutOverflow: boolean;
  error?: Error;
}

/** The command line exactly as an operator could paste it back into a shell:
 *  the program plus each argument, quoted where it holds whitespace or a quote
 *  character. This string is ONLY ever printed or put in an Error message —
 *  nothing here re-parses it, because the child is exec'd from the argument
 *  vector itself. */
function describeRun(exe: string, args: string[]): string {
  const quote = (s: string) => (/[\s"'`$\\]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : s);
  return [exe, ...args].map(quote).join(' ');
}
/**
 * Run a command in its OWN process group, capturing stdout/stderr up to
 * `maxBuffer`, with a deadline that kills the WHOLE GROUP.
 * `exec`'s timeout SIGTERMs only its direct child. In the hub every yt-dlp call
 * `spawn(exe, args)` execs the program directly — no shell, so no argument can
 * be re-read as part of a command line — and `detached` puts the child in its
 * own process group so the deadline can reap it.
 * goes through the concurrency gate (`platform/ytdlgated`), a wrapper that waits
 * for a token and holds it on an fd the child inherits. Killing only the direct
 * child left that wrapper — and the token — alive as an orphan of init, queuing
 * forever behind whoever froze. Observed 2026-11-30: two wedged downloads held
 * both tokens, ~100 orphaned wrappers piled up behind them, and every harvest
 * scrape died at THIS deadline (`grep -c "killed after 120s"` = 1 244 in one log
 * rotation) while the round took 4 h 54 min and added 0 videos. A group kill
 * takes the wrapper, the gate and yt-dlp down with the caller, so a command that
 * hits its deadline can never strand the gate.
 */
export function runInOwnGroup(exe: string, args: string[], timeoutMs?: number, maxBuffer: number = MAX_EXEC_BUFFER): Promise<GroupRunResult> {
  return new Promise(resolve => {
    const child = spawn(exe, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let stdoutOverflow = false;
    let timedOut = false;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const clearDeadline = () => { if (deadline) { clearTimeout(deadline); deadline = null; } };
    const reap = () => {
      // A negative pid addresses the child's whole process group; ESRCH just
      // means everyone already exited. (pid is undefined only if spawn itself
      // failed, in which case there is no group to reap.)
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    if (timeoutMs) deadline = setTimeout(() => { timedOut = true; reap(); }, timeoutMs);
    const cap = (stream: 'stdout' | 'stderr') => (d: Buffer) => {
      if (stream === 'stderr') { stderr += d; return; }
      // Past the cap, STOP accumulating: memory stays bounded and the caller
      // still gets the bytes it already holds on the error (`err.stdout`), which
      // is what `promisify(exec)` did too. No kill here — a listing caller is the
      // one that can legitimately overflow, and its deadline is the real guard.
      if (stdoutOverflow) return;
      stdout += d;
      if (stdout.length > maxBuffer) stdoutOverflow = true;
    };
    child.stdout.on('data', cap('stdout'));
    child.stderr.on('data', cap('stderr'));
    child.on('error', err => { clearDeadline(); resolve({ stdout, stderr, code: null, signal: null, timedOut, stdoutOverflow, error: err }); });
    child.on('close', (code, signal) => { clearDeadline(); resolve({ stdout, stderr, code, signal, timedOut, stdoutOverflow }); });
  });
}

if (!process.env.CACHE_DIR) {
  console.error('❌ CACHE_DIR not set. Create .env file from .env.example');
  process.exit(1);
}
if (!process.env.DATA_DIR) {
  console.error('❌ DATA_DIR not set. Create .env file from .env.example');
  process.exit(1);
}

const app = express();
const port = parseInt(process.env.PORT || '3000', 10);
// The hub supervises one backend per partition on its own loopback port and
// the gateway is the only public door, so a bind host is part of the contract;
// unset HOST stays 0.0.0.0, i.e. today's behaviour.
const host = process.env.HOST || '0.0.0.0';
// The gateway mounts a partition's backend under /l/<slug>/ and forwards BOTH
// URL shapes to it: `location ^~ /l/<slug>/api/` keeps the prefix intact while
// the front partition's bare aliases (and a direct loopback probe) arrive
// unprefixed. Every route below is declared bare (`/api/…`, `app.use('/cache',
// …)`), so the prefix is peeled off req.url before anything else reads it;
// req.originalUrl still holds what the client asked for. Unset HUB_URL_PREFIX
// registers no middleware at all, i.e. byte-identical standalone behaviour.
const URL_PREFIX = (process.env.HUB_URL_PREFIX || '').replace(/\/$/, '');
// Where media URLs must point: plain /cache standalone (today's form), this
// partition's mount under the hub. Only what is written INTO index.json uses
// it — DB rows and the per-item JSON are filesystem paths and stay bare.
const MEDIA_PREFIX = URL_PREFIX ? `${URL_PREFIX}/cache` : '/cache';
// GrabbyTube's API base: its own loopback port per partition under the hub,
// the compose service name standalone (today's value).
const GRABBY_API_URL = (process.env.GRABBY_API_URL || 'http://grabbytube:8101').replace(/\/$/, '');

if (URL_PREFIX) {
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.url.startsWith(URL_PREFIX)) req.url = req.url.slice(URL_PREFIX.length) || '/';
    next();
  });
}

const CACHE_DIR = process.env.CACHE_DIR;
const RSS_CACHE_DIR = path.join(CACHE_DIR, 'rss');
const DATA_DIR = process.env.DATA_DIR;
const TEMP_COOKIES_FILE = path.join(DATA_DIR, 'cookies.txt');
// In the hub the partition's vault OWNS this file: platform/gen-conf.py maps
// COOKIES_FILE to exactly DATA_DIR/cookies.txt, the vault's cookie exporter
// writes it and yt-dlp write-backs refresh it. When COOKIES_FILE is set the
// harvest must therefore neither unlink it at start/finish — doing that threw
// away the vault's export within the first harvest round and left every later
// yt-dlp run cookieless, which is what YouTube's bot check then punished — nor
// overwrite it from the uploaded copy (an upload is not the vault's session).
// Unset, i.e. the standalone deployment, both helpers stay byte-identical.
const COOKIES_EXTERNALLY_OWNED = Boolean((process.env.COOKIES_FILE || '').trim());
// Shared cookie export from the ytcookies container (RO mount), continuously
// refreshed by its CDP cookie exporter. Preferred over manually uploaded cookies.
const SHARED_COOKIES_FILE = '/shared-cookies/cookies.txt';
function effectiveCookiesFile(): string | null {
  if (fs.existsSync(SHARED_COOKIES_FILE) && fs.statSync(SHARED_COOKIES_FILE).size > 0) return SHARED_COOKIES_FILE;
  if (fs.existsSync(TEMP_COOKIES_FILE) && fs.statSync(TEMP_COOKIES_FILE).size > 0) return TEMP_COOKIES_FILE;
  return null;
}
const INDEX_JSON_PATH = path.join(CACHE_DIR, 'index.json');
const INDEX_TEMP_PATH = path.join(CACHE_DIR, 'index.tmp.json');
const PROGRESS_JSON_PATH = path.join(CACHE_DIR, 'progress.json');
const PROGRESS_TEMP_PATH = path.join(CACHE_DIR, 'progress.tmp.json');
const GRABBY_INDEX_PATH = path.join(CACHE_DIR, 'grabby-index.json');
const SHUFFLEBAG_JSON_PATH = path.join(CACHE_DIR, 'shufflebag.json');
const SHUFFLEBAG_TEMP_PATH = path.join(CACHE_DIR, 'shufflebag.tmp.json');
const GRABBY_CHANNEL_ID = 'UCGrabbyTube';

// === VALUE SHAPES THAT GUARD THE SINKS ===
// A route's URL segment is untrusted text from the client. Where it names a FILE
// it must be contained (see `under`); where it is interpolated into a command
// argument or a downstream URL it must be a plain identifier, and the ONLY form
// of check the scanners accept as a barrier for a command/URL sink is the
// whitelist TEST applied before the value is used.

/** A single URL segment: the characters a YouTube videoId (`[A-Za-z0-9_-]{11}`) or
 *  a channelId has ever had in this deployment — a real channel id (`UC` + 22 of
 *  the same class) or a per-artist placeholder (`'UCGrabbyTube' + base64url(artist)`,
 *  which is the SAME character class because base64url only adds `-` and `_`; the
 *  audited live set is 1 004 ids, longest 79, none with a space) — plus room for
 *  what tests mint. `/`, `.` and `%` never appear in any of them, so a segment that
 *  passes here can never be `..`, a path, or a query, whether it ends up in a joined
 *  path, a command argument, or an interpolated URL. */
function isIdSegment(value: unknown): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** Join `segments` under `dir`, and return null unless the result really stayed
 *  inside it. The containment test runs on the JOINED path, which is the form
 *  the path-injection rule accepts as a barrier (a regex test on the segment
 *  alone does not clear it); it also holds when `dir` itself is not trusted. */
function under(dir: string, ...segments: string[]): string | null {
  const joined = path.join(dir, ...segments);
  return joined.startsWith(dir + path.sep) ? joined : null;
}

/** Make a stored path harmless to use: drop `.`, `..` and empty components
 *  (which is all traversal needs to mean), and keep only characters a real cache
 *  path has used. Identity on every path this deployment has ever written. */
function tame(p: string): string {
  const parts = p.split(/[\\/]/).filter(c => c !== '' && c !== '.' && c !== '..')
    .map(c => c.replace(/[^A-Za-z0-9_.\- ]/g, ''));
  return (p.startsWith('/') ? '/' : '') + parts.join('/');
}

/** True when the database file asks for WAL journal mode (the hub always does;
 *  a standalone install that never migrated stays on SQLite's DELETE default). */
function usesWal(dbFile: string): boolean {
  try {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
      return !!row && String(row.journal_mode).toLowerCase() === 'wal';
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** Clear a stuck SQLite journal/WAL sidecar before Prisma opens the database.
 *
 *  The failure shape this exists for (observed in production 2026-12-09: every
 *  DrivePod route answered 500 for hours while the process itself looked
 *  healthy): a write transaction dies mid-flight in DELETE journal mode and
 *  leaves a `-journal` file whose writer lock outlives the transaction. Every
 *  later reader then blocks on that lock and times out. SQLite only replays a
 *  journal a fresh connection can still open, so a wedged lock makes the
 *  database look permanently "locked" from every side except a restart.
 *
 *  The repair therefore probes, then acts on what the probe proves:
 *  - no sidecar: nothing to do;
 *  - sidecar present AND the database is lock-free (a probe connection with a
 *    short busy timeout can take a write transaction): no live writer exists,
 *    so whatever sidecar SQLite did not replay is stale — remove it. This is
 *    exactly what restarting the wedged process achieves, without the restart;
 *  - sidecar present AND the database is locked: a writer is alive; deleting
 *    its journal would corrupt the database. Log and leave it alone.
 *
 *  WAL mode gets the same treatment for its `-shm`/`-wal` pair (a stale shm
 *  whose writer is gone can still wedge readers).
 *
 *  Set DRIVEPOD_SKIP_JOURNAL_REPAIR=1 to bypass (tests that want the raw
 *  failure mode). */
export function repairSqliteJournal(dbFile: string): void {
  if (process.env.DRIVEPOD_SKIP_JOURNAL_REPAIR === '1') return;
  const wal = usesWal(dbFile);
  const sidecars = wal
    ? [dbFile + '-shm', dbFile + '-wal']
    : [dbFile + '-journal'];
  const present = sidecars.filter(f => fs.existsSync(f));
  if (present.length === 0) return; // nothing was left half-written

  console.log(`🔧 [Journal] Found leftover SQLite ${wal ? 'WAL' : 'DELETE-mode'} sidecar(s) ${present.map(p => path.basename(p)).join(', ')} for ${dbFile} - probing`);

  // Probe with a short busy timeout: it replays a journal SQLite can parse,
  // and its verdict on the write lock tells us whether a writer is alive.
  let locked = false;
  try {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbFile);
    try {
      db.exec('PRAGMA busy_timeout = 250');
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/locked|busy/i.test(msg)) {
      locked = true;
      console.error(`❌ [Journal] Database is locked by a live writer (${msg}) - leaving the sidecar(s) alone`);
    } else {
      console.error(`❌ [Journal] Probe failed (${msg}) - leaving the sidecar(s) alone`);
    }
  }
  if (locked) return;

  const left = sidecars.filter(f => fs.existsSync(f));
  if (left.length === 0) {
    console.log(`🔧 [Journal] Probe replayed/cleared the sidecar(s) - database is clean`);
    return;
  }
  // Lock-free but the sidecars survived: SQLite declined to replay them (torn
  // header, or a journal from a writer that is gone). Stale by definition —
  // remove them; this is the restart-cleanup, done in-process.
  try {
    for (const f of left) fs.unlinkSync(f);
    console.log(`🔧 [Journal] Removed stale sidecar(s) ${left.map(p => path.basename(p)).join(', ')} - database is clean`);
  } catch (err) {
    console.error(`❌ [Journal] Could not remove stale sidecar(s) (${err instanceof Error ? err.message : err})`);
  }
}

/** Resolve a Prisma `file:` DATABASE_URL to the database file it names. */
export function databaseFileFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  const m = /^file:(.+)$/.exec(url);
  return m ? m[1] : null;
}

/** Switch the database to WAL journal mode (readers never block writers).
 *  Best-effort: a database that refuses WAL keeps DELETE mode and logs why. */
export function enableWalMode(dbFile: string): void {
  try {
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbFile);
    try {
      const row = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string } | undefined;
      if (row && String(row.journal_mode).toLowerCase() === 'wal') {
        console.log(`🔧 [Journal] ${dbFile} is in WAL mode`);
      } else {
        console.log(`⚠️  [Journal] WAL mode was refused for ${dbFile} (got ${row ? JSON.stringify(row) : 'no row'}) - staying in DELETE mode`);
      }
    } finally {
      db.close();
    }
  } catch (err) {
    console.error(`⚠️  [Journal] Could not enable WAL for ${dbFile} (${err instanceof Error ? err.message : err}) - staying in DELETE mode`);
  }
}

// Repair + WAL setup BEFORE the first connection exists.
{
  const dbFile = databaseFileFromUrl(process.env.DATABASE_URL);
  if (dbFile) {
    repairSqliteJournal(dbFile);
    enableWalMode(dbFile);
  }
}

const prisma = new PrismaClient();
// The RSS fetch identity is fixed here on purpose: it is NOT the Settings-tab UA
// (CONFIG_DEFAULTS.userAgent below), which only reaches yt-dlp and is overwritten
// by the browser's own UA on a live install. The feed wants a stable identity.
const parser = new Parser({
  requestOptions: {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
    }
  }
});

if (!fs.existsSync(INDEX_JSON_PATH) || !fs.existsSync(PROGRESS_JSON_PATH)) {
  updateIndexFile();
}

const upload = multer({ storage: multer.memoryStorage() });

// === SAFE EXEC WITH FULL ERROR LOGGING ===
/**
 * Run a program with a deadline, full failure logging, and a timeout that reports
 * exactly like `promisify(exec)` did (`err.killed === true`, same message shape),
 * so every existing caller's timeout handling is unchanged. The kill itself is a
 * GROUP kill — see `runInOwnGroup` for why that is load-bearing.
 */
async function safeExec(exe: string, args: string[], context: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string }> {
  const cmdLine = describeRun(exe, args);
  try {
    const result = await runInOwnGroup(exe, args, timeoutMs);
    if (result.error) throw result.error;
    if (result.timedOut) {
      throw Object.assign(
        new Error(`Command failed: ${cmdLine}\nKilled after ${Math.round((timeoutMs || 0) / 1000)}s`),
        { killed: true, signal: result.signal, code: null, stdout: result.stdout, stderr: result.stderr }
      );
    }
    if (result.stdoutOverflow) {
      throw Object.assign(new Error('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: false,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr
      });
    }
    if (result.code !== 0) {
      throw Object.assign(
        new Error(`Command failed: ${cmdLine}\n${result.stderr}`.trimEnd()),
        { code: result.code, signal: result.signal, killed: false, stdout: result.stdout, stderr: result.stderr }
      );
    }
    return { stdout: result.stdout || '', stderr: result.stderr || '' };
  } catch (err: unknown) {
    const e = err as { killed?: boolean; stdout?: string; stderr?: string; message?: string };
    const timedOut = e.killed && timeoutMs ? ` (killed after ${Math.round(timeoutMs / 1000)}s)` : '';
    console.error(`❌ [${context}] Command failed${timedOut}`);
    console.error(`   Command: ${cmdLine}`);
    if (e.stdout) console.error(`   stdout: ${e.stdout}`);
    if (e.stderr) console.error(`   stderr: ${e.stderr}`);
    console.error(`   Error: ${e.message}`);
    throw err;
  }
}

// === DOWNLOAD STALL WATCHDOG ===
// yt-dlp can wedge forever when the network connection dies mid-transfer
// (observed 2026-11-05: eUAxo-AC5Rs stuck ~4 h at 643 KB with zero progress —
// every 5-min cron harvest skipped as "already running", queue frozen). A
// wall-clock cap is NOT the right guard: large downloads over a slow link are
// legitimate and must run indefinitely. Instead we watch the .part file(s):
// NO GROWTH for STALL_WINDOW → kill + one retry (--continue resumes the .part,
// so a transient stall costs nothing). Any growth resets the window, so a
// download that slowly keeps moving never times out regardless of total size.
const STALL_WINDOW_MS = 10 * 60 * 1000; // no data movement for 10 min → dead
// A child that has written NOTHING for this long is wedged, not slow — and a
// download has NO other guard, because the caller's exec timeout cannot fire
// while a wedged child is alive. Kept separate from STALL_WINDOW_MS so the two
// failure shapes stay independently tunable and so a bounded queue wait at the
// hub's yt-dlp gate is never mistaken for a stall. Generous on purpose (30 min
// against a startup — slot hand-off, `.part` pre-clean, format resolve, POT
// generation, first byte — that the harvest's own 120 s scrape deadline proves
// completes in seconds at the cap: the scrapes share the same gate, POT provider
// and resolver, and succeed by the thousands). Killing a legitimately slow
// download costs one `--continue` resume; leaving a true wedge alive costs every
// caller queued behind it (2026-11-30: 1 231 timed-out scrapes, 4 h 54 min round).
const STALL_STARTUP_ALLOWANCE_MS = 30 * 60 * 1000;
const POLL_INTERVAL_MS = 30_000;
// Process-local circuit breaker for the stall BAN (item-level ban is
// collateral damage during an ISP/CDN outage): a twice-stalled item may only
// be IGNORED while no ban has fired since the last SUCCESSFUL download. Any
// successful download proves the link is healthy, so the next item to stall
// twice is genuinely dead and gets banned; once one ban has landed during an
// uninterrupted streak of failures, every further stall-ban is SUPPRESSED
// (item survives, its .part gets purged, it retries next cycle) — an outage
// costs at most ONE wrongly-ignored item instead of burning the whole queue.
// A container restart resets this to 0 mid-outage (worst case: one extra
// collateral ban). The .part file itself cannot carry this signal: the
// failed-download finally block always rmSync's the video dir, so a stalled
// .part never survives into the next cycle anyway.
let consecutiveStallBans = 0;
/** True while a stall-ban may be applied (no un-cleared ban on record). */
export function stallBanAllowed() { return consecutiveStallBans === 0; }
/** Snapshot for tests/ops: bans since the last successful download. */
export function getConsecutiveStallBans() { return consecutiveStallBans; }
/** Clears the breaker — same effect as a completed successful download. */
export function resetStallBanCounter() { consecutiveStallBans = 0; }

/**
 * Total size of every `.part` file under `dir`, including nested subdirs
 * (yt-dlp creates `{id}/` for its `-o` targets and downloads inside it, so a
 * top-level-only scan would report 0 and mis-flag a healthy download as stalled).
 */
export function measurePartBytesRecursive(dir: string): number {
  let total = 0;
  let entries: string[];
  try { entries = fs.readdirSync(dir); } catch { return 0; } // dir not ready yet
  for (const name of entries) {
    const p = path.join(dir, name);
    let st;
    try { st = fs.statSync(p); } catch { continue; } // vanished between readdir/stat
    if (st.isDirectory()) total += measurePartBytesRecursive(p);
    else if (name.endsWith('.part')) total += st.size;
  }
  return total;
}
/**
 * Run a command under a file-growth watchdog. While the child runs, polls the
 * total size of every `.part` file under `watchDir` (recursive — yt-dlp nests
 * them in `{id}/`), killing the child and re-running once when they do not grow
 * within STALL_WINDOW_MS (yt-dlp --continue resumes the .part), OR when it has
 * produced NO `.part` at all for STALL_STARTUP_ALLOWANCE_MS + STALL_WINDOW_MS.
 * Returns normally on success; throws the first error on non-timeout failure or a
 * second stall/timeout.
 */
export async function safeExecWithStallWatchdog(
  exe: string,
  args: string[],
  context: string,
  watchDir: string,
  // Tunable (defaults to the production constants) so tests can exercise the
  // kill-and-retry-then-ban path in seconds instead of the 20-min default.
  opts: { stallWindowMs?: number; pollMs?: number; startupAllowanceMs?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
  const stallWindowMs = opts.stallWindowMs ?? STALL_WINDOW_MS;
  const pollMs = opts.pollMs ?? POLL_INTERVAL_MS;
  // A child that has written NOTHING gets this much slack before the no-.part
  // rule condemns it: the allowance is measured from the START OF THIS
  // INVOCATION, so time a caller spent queued at the hub's yt-dlp gate (which can
  // legitimately exceed the stall window) never counts as a stall.
  const startupAllowanceMs = Math.max(1, opts.startupAllowanceMs ?? STALL_STARTUP_ALLOWANCE_MS);
  // NOTE: a stall *inside one invocation* (kill + --continue retry + kill) is
  // NOT proof the item is dead — during an ISP/CDN outage every item's retry
  // freezes on the same dead link. The ban therefore goes through the
  // consecutiveStallBans circuit breaker in downloadAndProcessVideo's catch,
  // not from this wrapper.
  const runOnce = () => new Promise<{ stdout: string; stderr: string; stalled: boolean }>((resolve, reject) => {
    // Own process group, so the stall kill below reaches the hub's gate wrapper
    // and not just its `/bin/sh` parent: killing only the direct child left the
    // wrapper — and the token it holds on an inherited fd — alive as an init
    // orphan, which is how both tokens stayed frozen for 5.5 h on 2026-11-30.
    const child = spawn(exe, args, { detached: true });
    let stdout = '';
    let stderr = '';
    let lastSize = -1;
    let lastGrowth = Date.now();
    const started = Date.now();
    // Negative pid = the child's whole group; ESRCH just means they already left.
    const reap = () => { if (child.pid === undefined) return; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setInterval(() => {
      const total = measurePartBytesRecursive(watchDir);
      if (total > lastSize) { lastSize = total; lastGrowth = Date.now(); }
      else if (total === 0) {
        // Nothing on disk yet. Legitimate for the first moments of a real download
        // (resolve format → open connection → create the .part), so this clock
        // starts here rather than at the queue wait.
        if (Date.now() - started >= startupAllowanceMs + stallWindowMs) {
          clearInterval(timer);
          reap();
          resolve({ stdout, stderr, stalled: true });
        }
      } else if (Date.now() - lastGrowth >= stallWindowMs) {
        clearInterval(timer);
        reap();
        resolve({ stdout, stderr, stalled: true });
      }
    }, pollMs);
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => { clearInterval(timer); reject(err); });
    child.on('close', code => {
      clearInterval(timer);
      if (code === 0) resolve({ stdout, stderr, stalled: false });
      else reject(Object.assign(new Error(`exit code ${code}`), { stdout, stderr, code, signal: null, killed: false }));
    });
  });

  try {
    const r = await runOnce();
    if (!r.stalled) return r;
    console.warn(`⏱️ [${context}] No download progress for ${stallWindowMs} ms — killing and retrying once (--continue will resume)`);
    const r2 = await runOnce();
    if (!r2.stalled) return r2;
    console.error(`❌ [${context}] Retry also stalled for ${stallWindowMs} ms — giving up on this video`);
    throw Object.assign(new Error(`download stalled twice (${context})`), { stdout: r2.stdout, stderr: r2.stderr, code: null, signal: null, killed: false, stalledTwice: true });
  } catch (err: any) {
    console.error(`❌ [${context}] Command failed`);
    console.error(`   Command: ${describeRun(exe, args)}`);
    if (err.stdout) console.error(`   stdout: ${err.stdout}`);
    if (err.stderr) console.error(`   stderr: ${err.stderr}`);
    console.error(`   Error: ${err.message}`);
    throw err;
  }
}

// === CRITICAL 56K MODEM OPTIMIZATIONS ===
app.use(compression({
  level: 6,
  threshold: 512,
  filter: (req: Request, res: Response) => {
    if (req.headers['x-no-compression']) return false;
    return compression.filter(req, res);
  }
}));

app.use(cors());
app.use(bodyParser.json());
app.use(upload.single('cookies'));

// === RATE LIMITING ===
// Every route here is unauthenticated, and several do real work per request: a folder
// sweep (DELETE /api/channels/:id, POST /api/purge-all), a remote call that waits 15 s
// on GrabbyTube (DELETE /api/video/:id/grabby), an mp3 open + Range stream
// (GET /api/stream/:id), and the DB behind every other verb. Without a cap any client
// that can reach the port chooses how much disk, subprocess and database time to spend.
//
// 400/min per caller, measured against what real traffic costs here rather than picked:
// one browser tab is ~12 requests/min (the 5 s always-on HEAD of /api/config, a 2 min
// index poll, progress PATCHes while playing, the stream plus its HEAD probe and
// per-second range reads while seeking), and the hub's own access log — 3 165 requests
// over a 141-minute sample — peaked at 24/min for an ENTIRE partition, its busiest
// single minute carrying 7 of the sample's 27 stream reads. So the cap is ~16x a
// member's measured peak and ~33x the always-on probe, while a client hammered at
// 500 req/s is capped instead of served. The window is 60 s because every
// legitimate cadence here is seconds-scale; a bucket that never empties would throttle
// playback rather than abuse.
//
// The key is WHO THE GATE SAID, not the socket. In the hub every request reaching a
// partition's backend arrives from this container's own nginx, i.e. 127.0.0.1, so an
// IP-keyed limiter would hand a whole partition ONE bucket: one throttled member would
// freeze its siblings' playback, and the vault exporter's push plus the watchdog probe
// would spend from the same purse as a human. `X-Partition-Slug` is a per-mount literal
// nginx sets and `X-User` is written from the gate's own answer (a client-sent X-User is
// overwritten), so a caller cannot claim someone else's bucket — or someone else's
// progress file — by choosing a header. With no slug header (a direct loopback probe, an
// exporter push) the key is the peer address, and IPv6 peers are collapsed to their /56
// by `ipKeyGenerator` so a subscriber block shares one bucket instead of minting one per
// address: that is the only unauthenticated way to grow the limiter's own store, and it
// is bounded by the block, not by the client. Behind the STANDALONE container's own
// nginx (`drivepod-ngnix`, which proxies /api/ from 127.0.0.1) every LAN client thus
// shares one bucket of 400/min for the whole deployment — the conservative reading of a
// peer address this process cannot see past its front, and ~30x a household tab. Naming
// clients is the hub gate's job, so the hub's headers are what this reads.
//
// `trust proxy` stays at express's default `false` ON PURPOSE. X-Forwarded-For arrives
// from both nginx layers, and the chain express would be told to trust is unbounded here:
// the container's nginx appends whatever address its own peer sent, which is the VPS seen
// through a WireGuard mesh, so a mesh peer can forge one entry per hop and, with
// `trust proxy: true`, choose which client express believes. Reading only the gate's
// headers makes a spoofed XFF inert: it never reaches the key. The two validations that
// would otherwise nag about this shape (`ERR_ERL_PERMISSIVE_TRUST_PROXY`,
// `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR`) live inside express-rate-limit's OWN
// keyGenerator, which `keyGenerator:` replaces — so they neither fire nor mislead here,
// and no `validate:` tuning is needed. What DOES run is
// `keyGeneratorIpFallback`, which rejects a custom key that reads `req.ip` without
// `ipKeyGenerator`: the fallback branch here calls it. `max` is spelled `limit` (the
// modern name; `max` is still accepted, but a deprecated option is a future surprise).
const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX = 400;

/** The throttle key: the partition+member the gate named, else the peer address folded
 *  to its IPv6 /56. Exported because the hub contract it reads (nginx overwriting
 *  `X-User` from the gate's answer) lives in another repo, and a test must be able to
 *  ask what one header is worth. */
export function rateLimitKey(req: Request): string {
  const slug = req.headers['x-partition-slug'];
  if (typeof slug === 'string' && slug !== '') {
    const user = req.headers['x-user'];
    return ipKeyGenerator(`${slug}|${typeof user === 'string' ? user : ''}`);
  }
  return ipKeyGenerator(req.ip ?? '');
}

// Mounted on the /api prefix, which is what the rule accepts: the scan models
// protection as the handler's middleware ancestry, and every one of the four handlers it
// flagged lives under this prefix. It sits AFTER the body parsers on purpose — a request
// that is going to be refused has already had its body read either way (measured: a
// throttled POST answers 429 + JSON + Retry-After with the parsers first, and a body
// over body-parser's limit answers 413 whichever order is configured), so consuming it
// costs nothing and never leaves a client writing into a socket that was answered. The
// order does buy one thing: with the parsers first an oversized body is refused by the
// parser BEFORE the limiter sees the request — that 413 carries no `RateLimit-*` headers
// — while with the limiter first the same 413 spends a slot (`ratelimit-remaining` drops
// to 0 on it), so a client POSTing megabytes of garbage could not throttle itself out of
// the app for a free minute.
// /cache and the SPA stay unthrottled. Neither reaches this process through a front: the
// hub's nginx serves `/{slug}/cache/` by `alias` and the bundle from its own root, and
// `drivepod-ngnix` does the same for standalone. The express `/cache` mount below is what
// a caller who reaches the port directly (a loopback probe, a WG peer) gets, and it stays
// uncapped on purpose: static file serving with `maxAge`/`etag` is the cheap path, and the
// expensive read — the mp3 Range stream — lives under /api, where the cap does apply.
app.use('/api', rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  limit: RATE_LIMIT_MAX,
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests — slow down' }
}));

app.use('/cache', express.static(CACHE_DIR, {
  maxAge: '1d',
  etag: true,
  lastModified: true,
  setHeaders: (res, filepath) => {
    if (filepath.endsWith('.mp3')) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    } else if (/\.(jpe?g|webp|png)$/i.test(filepath)) {
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  }
}));

if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(RSS_CACHE_DIR)) fs.mkdirSync(RSS_CACHE_DIR, { recursive: true });
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// === SETTINGS ===
const MAX_CONCURRENT_CHANNELS = 2;
let isHarvesting = false;
let isImporting = false;
let UseAlternateListGetterMethod = true;

// === LIVE HARVEST STATUS ===
let harvestStatus = {
  isRunning: false,
  startTime: null as string | null,
  activeItems: [] as Array<{
    channelId: string;
    channelTitle: string;
    videoId: string | null;
    videoTitle: string | null;
    action: string;
    startedAt: string;
  }>,
  processedVideos: 0,
  totalVideosThisRun: 0,
  channelsProcessed: 0,
  totalChannels: 0,
  // Scrape failures this round: a round that found nothing because discovery was
  // broken must be distinguishable from a round that genuinely found nothing.
  scrapeFailures: 0,
  lastUpdate: null as string | null
};

// === CONFIG DEFAULTS ===
// Every settings key the code reads lives in this table ONCE. `getConfig` takes no
// default argument, so a new key missing from here — or a call site trying to hand
// its own inline default — fails `tsc` instead of shipping a value that quietly
// disagrees with the Settings tab and with §10.1. A row is written the first time a
// key is read (below), so THIS is what a brand-new install or a fresh hub partition
// starts with; the row then wins for the life of that DB.
// 2026-11-30: these are the values the owner's deployment was actually running (a
// 3-day window, 64k mono, rate limit ON at 2 per 6 h, duration filter ON at
// 15–720 min, shorts tab off, shufflebag off). Channels are per-deployment data and
// deliberately not here. `stallWindowMs`/`stallPollMs` name the watchdog constants
// so an override and its default cannot drift apart.
// frontend/src/app/settings-defaults.ts mirrors this for the UI bootstrap; T2 §24
// locks the two together and proves a row-less DB answers /api/config with it.
export const CONFIG_DEFAULTS = {
  maxHarvestDays: '3',
  preferredBitrate: '64',
  preferredMono: 'true',
  autoPurgeDays: '30',
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  cookies: '',
  currentVideoId: '',
  limitEnabled: 'true',
  limitVideos: '2',
  limitHours: '6',
  alternativeMetadataEnabled: 'true',
  scrapeVideosTab: 'true',
  scrapeStreamsTab: 'true',
  scrapeShortsTab: 'false',
  durationFilterEnabled: 'true',
  minDurationMinutes: '15',
  maxDurationMinutes: '720',
  grabbyMixEnabled: 'false',
  grabbyMixRatio: '1',
  grabbyClusterMaxSize: '4',
  stallWindowMs: String(STALL_WINDOW_MS),
  stallPollMs: String(POLL_INTERVAL_MS)
};

export type ConfigKey = keyof typeof CONFIG_DEFAULTS;

// === CONFIG HELPERS ===
async function getConfig(key: ConfigKey): Promise<string> {
  const config = await prisma.config.findUnique({ where: { key } });
  if (!config) {
    await prisma.config.create({ data: { key, value: CONFIG_DEFAULTS[key] } });
    return CONFIG_DEFAULTS[key];
  }
  return config.value;
}

async function setConfig(key: string, value: string) {
  await prisma.config.upsert({ where: { key }, update: { value }, create: { key, value } });
}

// === COOKIE HELPERS ===
async function getCookies(): Promise<string> {
  return await getConfig('cookies');
}

async function writeTempCookiesFile() {
  if (COOKIES_EXTERNALLY_OWNED) {
    // The vault keeps the live jar at this exact path; a harvest must leave it
    // alone, uploaded or not. The uploaded copy stays in the config table for
    // the standalone case, where COOKIES_FILE is unset.
    if (fs.existsSync(TEMP_COOKIES_FILE) && fs.statSync(TEMP_COOKIES_FILE).size > 0) {
      console.log(`🍪 Using partition vault jar at ${TEMP_COOKIES_FILE}`);
    } else {
      // No export yet (vault still starting). Nothing to write: seeding the
      // vault's path from an old upload would only mislead the vault's own
      // liveness probe into thinking an expired session was live.
      console.log(`🍪 No partition vault jar at ${TEMP_COOKIES_FILE} yet - harvesting cookieless`);
    }
    return true;
  }
  if (effectiveCookiesFile() === SHARED_COOKIES_FILE) {
    // Shared ytcookies export is present and takes precedence; local file not needed
    console.log(`🍪 Using shared ytcookies export at ${SHARED_COOKIES_FILE}`);
    return true;
  }
  const cookieText = await getCookies();
  if (!cookieText.trim()) return false;

  fs.writeFileSync(TEMP_COOKIES_FILE, cookieText, 'utf-8');
  fs.chmodSync(TEMP_COOKIES_FILE, 0o644);
  console.log(`🍪 Temporary cookies.txt written`);
  return true;
}

export async function deleteTempCookiesFile() {
  // Best-effort by contract: this runs in the harvest `finally`, and a throw from
  // a `finally` REPLACES whatever the try/catch was about to do — including the
  // lines further down that same block that release `isHarvesting`. A sticky
  // EACCES / EBUSY / EROFS here (the same class of mount this repo already
  // documents corrupting files after publication) would strand the harvest lock
  // for the whole life of the process, because node-cron swallows the rejection.
  if (COOKIES_EXTERNALLY_OWNED) return;  // the vault's export, not ours to remove
  try {
    if (fs.existsSync(TEMP_COOKIES_FILE)) {
      fs.unlinkSync(TEMP_COOKIES_FILE);
      console.log(`🗑️ Temporary cookies.txt deleted`);
    }
  } catch (err: unknown) {
    console.warn(`⚠️ Could not remove ${TEMP_COOKIES_FILE}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The harvest lock, readable from outside the module: T2 §20 drives a harvest
 *  to a dead end and then asks whether the NEXT one is still allowed to run. */
export function harvestLockHeld(): boolean { return isHarvesting; }
/** Import's mirror of the same lock (the import route refuses while either is held). */
export function importLockHeld(): boolean { return isImporting; }


// === HELPERS ===
function logTimestamp(): string {
  return new Date().toISOString();
}

function getFileAge(filePath: string): string {
  try {
    const stats = fs.statSync(filePath);
    const hours = ((Date.now() - stats.mtimeMs) / (1000 * 60 * 60)).toFixed(1);
    return `${hours}h old`;
  } catch {
    return 'unknown';
  }
}

async function yieldToEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

// === FULL CONSISTENCY CLEANUP ===
/**
 * Why THIS folder's file set is corrupted, or `null` when it is whole. Pure —
 * no DB, no filesystem, no logging — so a test can hand it a name list and the
 * cleanup can never disagree with that test.
 *
 * The audio file is counted by EXACT NAME (`<id>.mp3`), not by extension: a
 * derivative living beside the original is somebody else's cache, not a second
 * copy of our audio. Two derivatives are known here —
 *   `<id>.mp3.tr64k.mp3`  FrogRock's target-format transcode cache, created by
 *                         the RADIO broadcast of any track that isn't already
 *                         64k/mono/24kHz, which is every GrabbyTube track
 *                         because tunester delivers 160k/44.1k/stereo;
 *   `<id>.mp3.bak`        GrabbyTube's backup of the file it replaced.
 * Counting the first by extension read "Multiple .mp3 files" on a perfectly
 * healthy track and deleted its DB row (files preserved), so the item left the
 * queue, its watched/progress state went with the row, and the shufflebag
 * re-seeded it as FRESH — already-played tracks coming back forever.
 *
 * Transients are tolerated for the same reason: `<id>.mp4.part` /
 * `<id>.mp4.frag9.part` (a download in flight), `<id>.mp3.vbrfix.tmp`, the
 * `<id>_metadata.ffmeta` ffmpeg feeds, and the downloaded `<id>.webm`/`.m4a`
 * raw audio. A `.json` under a DIFFERENT name (`<id>-extra.json`) is somebody
 * else's file, not our sidecar doubled — the sidecar is counted by exact name, and
 * a live census of the owner's 1,832 cache folders found zero stray `.json` names,
 * so nothing real depends on flagging it. Only the counts below decide.
 */
export function folderCorruptionReason(videoId: string, files: string[]): string | null {
  if (files.length === 0) return 'Empty folder';
  if (!files.includes(`${videoId}.mp3`)) return 'No .mp3 file';
  const jsonCount = files.filter(f => f === `${videoId}.json`).length;
  if (jsonCount !== 1) return jsonCount === 0 ? 'No .json file' : `Multiple .json files (${jsonCount})`;
  // One thumbnail is what the harvest writes; one spare is tolerated because a
  // re-thump can leave the original file beside the resized `-small.webp`.
  const thumbCount = files.filter(f => /\.(webp|jpg|png)$/i.test(f)).length;
  if (thumbCount > 2) return `Too many thumbnails (${thumbCount})`;
  return null;
}

export async function cleanupCorruptedFolders() {
  console.log(`🧹 [${logTimestamp()}] Starting full consistency cleanup...`);
  if (!fs.existsSync(CACHE_DIR)) return;

  const entries = fs.readdirSync(CACHE_DIR, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'rss') continue;

    const folderPath = path.join(CACHE_DIR, entry.name);
    const videoId = entry.name;

    const videoRecord = await prisma.video.findUnique({ where: { videoId } });

    if (!videoRecord) {
      // Only GrabbyTube's own folders are protected here. DrivePod writes a
      // per-item .json for every video it harvests too, so "has a sidecar with a
      // videoId" is not ownership evidence — the missing createdAt is (see
      // isGrabbyAuthored). Without that, DrivePod's own leftovers from a deleted
      // row sat undeleted forever, skipped as "GrabbyTube items".
      if (sidecarIsGrabbyAuthored(folderPath, videoId)) {
        console.log(`   🎵 GrabbyTube item (skipping): ${videoId}`);
        continue;
      }
      console.log(`   🗑️ ORPHAN FOLDER (no DB Video entity): ${videoId}`);
      try { fs.rmSync(folderPath, { recursive: true, force: true }); await updateIndexFile(); } catch { }
      continue;
    }

    let files: string[] = [];
    try { files = fs.readdirSync(folderPath); } catch { continue; }

    const reason = folderCorruptionReason(videoId, files);

    if (reason) {
      // Protect the files only when BOTH the DB label and the sidecar marker say
      // GrabbyTube: a mislabeled normal row must not keep an undeleted folder
      // whose DB entry is being removed right here.
      const isGrabbyItem = videoRecord?.isGrabby === true && sidecarIsGrabbyAuthored(folderPath, videoId);

      console.log(`   🚨 CORRUPTED: ${videoId} → ${reason}${isGrabbyItem ? ' (🎵 grabby — preserving files)' : ''}`);
      try {
        if (!isGrabbyItem) {
          fs.rmSync(folderPath, { recursive: true, force: true });
        }
        await prisma.video.deleteMany({ where: { videoId: videoId } });
        await updateIndexFile();
        console.log(`   ✅ Deleted ${isGrabbyItem ? 'DB entry only (files preserved)' : 'corrupted folder + DB entry'}: ${videoId}`);
      } catch (e) {
        console.error(`   ❌ Failed to delete ${videoId}`);
      }
    } else if (videoRecord.isGrabby !== true) {
      // Post-publish integrity gate: the 9p-mounted Windows cache path
      // has corrupted finished MP3s after validation passed (2026-09-20:
      // one track's head spliced ahead of another track's tail, under
      // concurrent write load; no sync software involved) and leading zero-holes
      // (1.8MB of zeros replacing the ID3+Xing head and first minutes).
      // A clean published file starts with an ID3 tag or a frame sync, and
      // its Xing "bytes" field + tag size equals its file size.
      let corruption: string | null = null;
      const mp3Path = path.join(folderPath, `${videoId}.mp3`);
      try {
        const fd = fs.openSync(mp3Path, 'r');
        const head = Buffer.alloc(16);
        const hn = fs.readSync(fd, head, 0, 16, 0);
        fs.closeSync(fd);
        if (hn === 16) {
          const isId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33; // "ID3"
          const isFrameSync = head[0] === 0xFF && (head[1] & 0xE0) === 0xE0;
          if (!isId3 && !isFrameSync) {
            corruption = `junk at file start (head: ${head.slice(0, 4).toString('hex')}) — zero-hole or sync-merge artifact`;
          }
        }
      } catch { /* unreadable: skip header checks */ }
      if (!corruption) {
        const claim = readMp3HeaderClaim(mp3Path);
        if (claim) {
          const actual = fs.statSync(mp3Path).size;
          const tolerance = Math.max(4096, Math.floor(claim.claimedSize * 0.005));
          if (Math.abs(actual - claim.claimedSize) > tolerance) {
            corruption = `size/header mismatch (file ${actual}B vs header claim ${claim.claimedSize}B) — truncation or I/O-path merge`;
          }
        }
      }
      if (corruption) {
        console.log(`   🚨 CORRUPTED: ${videoId} → ${corruption}`);
        try {
          fs.rmSync(folderPath, { recursive: true, force: true });
          await prisma.video.deleteMany({ where: { videoId, isGrabby: false } });
          await updateIndexFile();
          console.log(`   ✅ Deleted corrupted folder + DB entry: ${videoId}`);
        } catch (e) {
          console.error(`   ❌ Failed to delete corrupted ${videoId}`);
        }
      }
    }
  }

  // Check orphan DB entities (skip grabby items — never delete their DB entries if files go missing)
  const allVideos = await prisma.video.findMany({
    where: { ignored: false, isGrabby: false },
    select: { id: true, videoId: true }
  });

  for (const video of allVideos) {
    const folderPath = path.join(CACHE_DIR, video.videoId);
    const mp3Path = path.join(folderPath, `${video.videoId}.mp3`);

    if (!fs.existsSync(folderPath) || !fs.existsSync(mp3Path)) {
      const reason = !fs.existsSync(folderPath) ? 'Folder missing on disk' : '.mp3 file missing';
      console.log(`   🗑️ ORPHAN DB ENTITY: ${video.videoId} → ${reason}`);
      try { await prisma.video.delete({ where: { id: video.id } }); await updateIndexFile();} catch { }
    }
  }


  // Self-heal stale audioPath: a cache-dir relocation (different host path)
  // leaves rows pointing at the old absolute path while the file lives at the
  // canonical {id}/{id}.mp3 — /api/stream would 404 and the frontend would
  // skip the track as defunct. Repair in place; the index always rewrites
  // audioPath, so only the DB row (the /api/stream source) matters.
  let repairedPaths = 0;
  const stalePathRows = await prisma.video.findMany({
    where: { ignored: false },
    select: { videoId: true, audioPath: true }
  });
  for (const row of stalePathRows) {
    if (fs.existsSync(row.audioPath)) continue;
    const canonical = path.join(CACHE_DIR, row.videoId, `${row.videoId}.mp3`);
    if (fs.existsSync(canonical)) {
      await prisma.video.updateMany({ where: { videoId: row.videoId }, data: { audioPath: canonical } });
      repairedPaths++;
    }
  }
  if (repairedPaths > 0) {
    console.log(`🔧 Repaired stale audioPath on ${repairedPaths} row(s) → canonical layout`);
    await updateIndexFile();
  }
  console.log(`🧹 Full consistency cleanup finished\n`);
}

async function backfillChannelOrders() {
  const count = await prisma.channel.count({ where: { order: 0 } });
  if (count === 0) return;
  console.log(`🔧 Backfilling order for ${count} existing channels...`);
  const channels = await prisma.channel.findMany({ orderBy: { createdAt: 'asc' } });
  for (let i = 0; i < channels.length; i++) {
    await prisma.channel.update({ where: { id: channels[i].id }, data: { order: i } });
  }
  console.log(`✅ Channel order backfill complete`);
}

// ====================== SHUFFLEBAG (GrabbyTube) ======================

interface ShuffleBagEntry {
  videoId: string;
  used: boolean;
}

/**
 * One tri-state JSON read, shared by every reader of the two `cache/` files
 * whose bytes this process cannot guarantee: `shufflebag.json` (written here,
 * but read from a route, a 5-min cron and the boot chain) and
 * `grabby-index.json` (written by GrabbyTube across a shared mount).
 *
 * `JSON.parse(readFileSync(...))` throwing is NOT a nothing-happens failure.
 * Every consumer sat INSIDE that throw, so one bad read 500'd the watched
 * toggle, aborted the harvest's distribution, and aborted the boot chain
 * before the artist backfill — and nothing on a later run could heal it,
 * because every heal path needed a successful parse of the same bytes. A
 * truncated file (a kill between truncate and close, or this cache mount's
 * documented post-publication corruption) is exactly the failure that never
 * recovers by itself.
 *
 * `missing` and `unreadable` are kept apart because the right answer differs:
 * "there is no file" is a fact to act on (write the bag, treat the catalog as
 * empty), while "the bytes are wrong" says nothing about the catalog and must
 * not be allowed to change anything on disk.
 */
type JsonRead =
  | { kind: 'ok'; data: unknown }
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: string };

function readJsonFile(file: string, label: string): JsonRead {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { kind: 'missing' };
    const error = e?.message ?? String(e);
    console.warn(`⚠️ [${label}] ${file} unreadable (${error}) — this read proves nothing`);
    return { kind: 'unreadable', error };
  }
  try {
    return { kind: 'ok', data: JSON.parse(raw) };
  } catch (e: any) {
    const error = e?.message ?? String(e);
    console.warn(`⚠️ [${label}] ${file} is not valid JSON (${error}) — this read proves nothing`);
    return { kind: 'unreadable', error };
  }
}

/** shufflebag.json as entries. `unreadable` never means "empty": a bag rebuilt
 * from bytes we cannot interpret would wipe the rotation and re-draw the items
 * the user has already heard. Malformed ENTRIES are tolerated as before (a
 * missing `used` reads as unused); only a non-array is a verdict of "torn". */
type BagRead =
  | { kind: 'ok'; entries: ShuffleBagEntry[] }
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: string };

function readShuffleBag(): BagRead {
  const r = readJsonFile(SHUFFLEBAG_JSON_PATH, 'ShuffleBag');
  if (r.kind !== 'ok') return r;
  if (!Array.isArray(r.data)) {
    console.warn(`⚠️ [ShuffleBag] shufflebag.json is ${typeof r.data}, not an array — this read proves nothing`);
    return { kind: 'unreadable', error: `not an array (${typeof r.data})` };
  }
  return { kind: 'ok', entries: r.data as ShuffleBagEntry[] };
}

/** Persist the bag the way index.json/progress.json are persisted — sibling
 * temp + rename, and no write at all when the bytes are identical. That also
 * removes the truncation the readers above exist to survive: the old
 * writeFileSync truncated the file in place, so a kill mid-write is what
 * produced the unreadable bag in the first place. */
function writeShuffleBag(entries: ShuffleBagEntry[]): void {
  writeIfChanged(SHUFFLEBAG_JSON_PATH, SHUFFLEBAG_TEMP_PATH, JSON.stringify(entries, null, 2), 'shufflebag.json');
}

/**
 * GrabbyTube tracks are grouped under per-artist placeholder channels:
 * channelId = 'UCGrabbyTube' + base64url(artist), title = artist. The SPA /
 * car head unit already display "channel name = artist", so grabby tracks
 * show their real artist with zero re-encoding and zero file re-tagging.
 * The bare GRABBY_CHANNEL_ID stays as fallback for items without an author.
 */
export function grabbyChannelIdForArtist(artist: string): string {
  return GRABBY_CHANNEL_ID + Buffer.from(artist, 'utf-8').toString('base64url');
}

function grabbyAuthor(meta: unknown): string {
  if (!meta || typeof meta !== 'object' || !('author' in meta)) return '';
  const author = meta.author;
  return typeof author === 'string' ? author.trim() : '';
}

const ensuredGrabbyArtistChannels = new Set<string>();

/**
 * Upsert the per-artist placeholder channel (inactive, order 999999 — never
 * harvested, hidden from Settings, undeletable via the UCGrabbyTube* guard).
 */
async function ensureGrabbyArtistChannel(artist: string): Promise<string> {
  const channelId = grabbyChannelIdForArtist(artist);
  if (!ensuredGrabbyArtistChannels.has(channelId)) {
    ensuredGrabbyArtistChannels.add(channelId);
    try {
      await prisma.channel.upsert({
        where: { channelId },
        update: { title: artist },
        create: { channelId, title: artist, order: 999999, active: false }
      });
    } catch (e) {
      // A concurrent startup path (backfill + first harvest) may have created
      // the same channel between our read and write — that's fine.
      const exists = await prisma.channel.findUnique({ where: { channelId } });
      if (!exists) throw e;
    }
  }
  return channelId;
}

/**
 * Startup backfill: re-point existing grabby rows at per-artist channels
 * using authors from grabby-index.json (rows created before per-artist
 * channels existed). Idempotent; no-op once everything is re-pointed.
 */
async function backfillGrabbyArtistChannels(): Promise<void> {
  const grabbyMap = loadGrabbyIndex();
  if (grabbyMap === null) {
    console.log(`⏭️ [GrabbyArtists] grabby-index.json unreadable — skipping the artist backfill`);
    return;
  }
  if (grabbyMap.size === 0) return;
  const rows = await prisma.video.findMany({
    where: { isGrabby: true },
    select: { id: true, videoId: true, channelId: true }
  });
  const byArtist = new Map<string, { channelId: string; ids: string[] }>();
  for (const row of rows) {
    const author = grabbyAuthor(grabbyMap.get(row.videoId));
    if (!author) continue;
    const channelId = grabbyChannelIdForArtist(author);
    if (channelId === row.channelId) continue;
    let entry = byArtist.get(author);
    if (!entry) { entry = { channelId, ids: [] }; byArtist.set(author, entry); }
    entry.ids.push(row.id);
  }
  let moved = 0;
  for (const [artist, { channelId, ids }] of byArtist) {
    await ensureGrabbyArtistChannel(artist);
    const res = await prisma.video.updateMany({ where: { id: { in: ids } }, data: { channelId } });
    moved += res.count;
  }
  if (moved > 0) {
    console.log(`🎨 [GrabbyArtists] Re-pointed ${moved} grabby rows across ${byArtist.size} artist channels`);
    // Regenerate so the SPA/headunit shows the new artist immediately instead
    // of waiting for the next 5-minute harvest to rewrite index.json.
    await updateIndexFile();
  } else {
    console.log(`🎨 [GrabbyArtists] All grabby rows already point at artist channels`);
  }
}

/**
 * Load grabby-index.json, filter defunct items (MP3 missing),
 * Fisher-Yates shuffle, and persist to shufflebag.json.
 */
export async function initShuffleBag(): Promise<void> {
  console.log(`🎵 [ShuffleBag] Initializing shufflebag...`);

  // Ensure GrabbyTube placeholder channel exists
  await prisma.channel.upsert({
    where: { channelId: GRABBY_CHANNEL_ID },
    update: {},
    create: { channelId: GRABBY_CHANNEL_ID, title: 'GrabbyTube', order: 999999, active: false }
  });

  const grabbyIndex = loadGrabbyIndex();
  if (grabbyIndex === null) {
    // An unparseable catalog is NOT an empty one: writing [] here would throw
    // away the whole rotation (and every `used` mark) on bytes we cannot read.
    // The file stays as it is and the next initialization reads it again.
    console.log(`⏭️ [ShuffleBag] grabby-index.json unreadable — shufflebag.json left untouched`);
    return;
  }
  if (grabbyIndex.size === 0 && !fs.existsSync(GRABBY_INDEX_PATH)) {
    console.log(`⚠️ [ShuffleBag] No ${GRABBY_INDEX_PATH} found — shufflebag disabled`);
    writeShuffleBag([]);
    return;
  }

  // Only entries GrabbyTube authored (see loadGrabbyIndex): the cache dir is
  // shared with DrivePod, so an index built by a bare folder sweep lists
  // DrivePod's own videos, and seeding the bag with them wastes a pull on
  // every rotation. A track the user PLAYED is out of the bag too: an existing
  // UNWATCHED row stays in (distributeGrabbyItems reconditions it back into
  // the band), a WATCHED row is skipped here, pruned by reconcileShuffleBag
  // when a pull stumbles on it, and dropped by syncBagForWatched the moment
  // the mark lands — so "played" now means "gone from the queue AND from the
  // rotation", which is exactly what the reconditioning used to undo.
  const playedIds = new Set(
    (await prisma.video.findMany({
      where: { isGrabby: true, watched: true },
      select: { videoId: true }
    })).map(r => r.videoId)
  );
  const valid: ShuffleBagEntry[] = [];
  let playedSkipped = 0;
  for (const item of grabbyIndex.values()) {
    const mp3Path = resolveGrabbyAudioPath(item.videoId, item.audioPath);
    if (!fs.existsSync(mp3Path)) {
      console.log(`   🗑️ [ShuffleBag] Skipping defunct item: ${item.videoId} (no MP3)`);
      continue;
    }
    if (playedIds.has(item.videoId)) { playedSkipped++; continue; }
    valid.push({ videoId: item.videoId, used: false });
  }

  // Fisher-Yates shuffle
  for (let i = valid.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [valid[i], valid[j]] = [valid[j], valid[i]];
  }

  writeShuffleBag(valid);
  console.log(`✅ [ShuffleBag] Initialized with ${valid.length} valid items (shuffled${playedSkipped ? `, ${playedSkipped} played-and-set-aside` : ''})`);
}

/**
 * Pull N unused items from the shufflebag. Reinitializes when exhausted.
 * Returns the pulled items (marks them as used).
 */
export async function pullFromShuffleBag(count: number, reinitialized = false): Promise<ShuffleBagEntry[]> {
  const read = readShuffleBag();
  if (read.kind === 'missing') {
    console.log(`⚠️ [ShuffleBag] No shufflebag file — pulling 0 items`);
    return [];
  }
  if (read.kind === 'unreadable') {
    // A torn bag IS recoverable, and this is the only reader on a schedule: the
    // bag is derived entirely from grabby-index.json, so an initialization
    // rebuilds it. The parse used to throw BEFORE the exhaustion re-init below,
    // so nothing ever healed it — the mix stayed dead until a container
    // restart. Bounded by `reinitialized`: this is the second and last pass.
    console.log(`🔁 [ShuffleBag] Bag unreadable (${read.error}) — ${reinitialized ? 'still unreadable after the rebuild — pulling 0 items' : 'rebuilding it from the catalog'}`);
    if (reinitialized) return [];
    await initShuffleBag();
    return pullFromShuffleBag(count, true);
  }
  const bag = read.entries;

  const unused = bag.filter(e => !e.used);
  if (unused.length === 0) {
    if (reinitialized) {
      // No new items available (everything in the index is already in the DB
      // or defunct) — don't loop forever reinitializing.
      console.log(`⚠️ [ShuffleBag] No unused items available (all index items already in DB or defunct)`);
      return [];
    }
    console.log(`🔄 [ShuffleBag] Exhausted — reinitializing`);
    await initShuffleBag();
    return pullFromShuffleBag(count, true); // single retry with fresh bag
  }

  const pulled = unused.slice(0, count);
  for (const entry of pulled) {
    entry.used = true;
  }

  writeShuffleBag(bag);
  console.log(`🎵 [ShuffleBag] Pulled ${pulled.length} items (${bag.filter(e => e.used).length} used / ${bag.length} total)`);
  return pulled;
}

/**
 * Reconcile the bag with one distribution run.
 *
 * `returnIds` — candidates the plan did NOT place — are un-used and moved to
 * the TAIL of the bag. Why a rotate and not a head-insert: an item too long for
 * the CURRENT deficit would be pulled and returned on every 5-minute run,
 * blocking every shorter item behind it forever. At the tail it rejoins the
 * normal rotation (~23 h for a full pass at the usual cadence) and gets its
 * chance when a bigger deficit comes along.
 *
 * Marking them `used` (the old behavior) was worse: `used` only resets when the
 * bag is exhausted and re-initialized (1,985 entries), so a candidate the
 * planner rejected for LENGTH reasons — not because it is bad — vanished from
 * the rotation for hours.
 *
 * `indexIds` — every videoId grabby-index.json currently lists — prunes bag
 * entries the catalog has since deleted (used or not): they can never be
 * placed, and `initShuffleBag` filters them out at the next re-initialization
 * anyway, so leaving them means an entry that was pulled once before the delete
 * sits `used:true` in the bag forever. Two guards keep a transient index
 * failure from draining the bag: an empty set (missing/unreadable index) prunes
 * nothing, and a MASS absence (> 10 % of the bag — a partial rewrite, not real
 * deletions) is reported but not pruned, because dropped entries only rejoin
 * after a full ~23 h pass.
 *
 * `pruneIds` — videoIds this run proved UNPLAYABLE-BY-STATE (the user watched
 * them; see syncBagForWatched) — leave the bag unconditionally, `used` or not,
 * and bypass the mass-absence guard: unlike index absence, these were checked
 * against the DB THIS run, so there is no transient-read risk. Rotating them
 * back would re-pull a played track on every run until the next
 * re-initialization wasted it.
 */
export function reconcileShuffleBag(
  returnIds: string[], indexIds: Set<string>, pruneIds: string[] = []
): { returned: number; dropped: number; absent: number } {
  const none = { returned: 0, dropped: 0, absent: 0 };
  const read = readShuffleBag();
  // missing: nothing to reconcile. unreadable: logged, and the file is left
  // EXACTLY as it is, so a later run can still act on the bag.
  if (read.kind !== 'ok') return none;
  const back = new Set(returnIds);
  const played = new Set(pruneIds);
  const bag = read.entries;
  const absent = indexIds.size > 0
    ? bag.reduce((n, e) => (indexIds.has(e.videoId) ? n : n + 1), 0) : 0;
  const pruning = absent > 0 && absent <= Math.max(1, Math.floor(bag.length * 0.1));
  const kept: ShuffleBagEntry[] = [];
  const revived: ShuffleBagEntry[] = [];
  let dropped = 0;
  for (const entry of bag) {
    if (played.has(entry.videoId) || (pruning && !indexIds.has(entry.videoId))) { dropped++; continue; }
    if (back.has(entry.videoId)) revived.push({ videoId: entry.videoId, used: false });
    else kept.push(entry);
  }
  if (revived.length === 0 && dropped === 0) return { ...none, absent };
  writeShuffleBag([...kept, ...revived]);
  return { returned: revived.length, dropped, absent };
}

/**
 * Keep shufflebag.json in step with one watched mark, so "played" means gone
 * from the queue AND gone from the rotation until the user un-plays it.
 *
 * watched=true drops the entry (initShuffleBag's played filter keeps it out at
 * the next re-initialization too). watched=false puts it back at the TAIL —
 * same rationale as reconcileShuffleBag's rotate — and only when GrabbyTube
 * still lists the track and the MP3 is still on disk, which is exactly the
 * eligibility test distributeGrabbyItems applies to a pull. A normal (non-
 * grabby) video may legitimately have an entry (GrabbyTube can download a
 * video DrivePod's channels already carried): dropping it on watch is right
 * either way — the user played it — and re-adding it on un-watch is harmless,
 * because the ownership guard refuses to convert the row.
 */
export function syncBagForWatched(videoId: string, watched: boolean): void {
  const read = readShuffleBag();
  if (read.kind !== 'ok') return;
  const bag = read.entries;
  const at = bag.findIndex(e => e.videoId === videoId);
  if (watched) {
    if (at < 0) return;
    bag.splice(at, 1);
  } else {
    if (at >= 0) return;
    const index = loadGrabbyIndex();
    if (index === null) return;
    const item = index.get(videoId);
    if (!item || !fs.existsSync(resolveGrabbyAudioPath(videoId, item.audioPath))) return;
    bag.push({ videoId, used: false });
  }
  writeShuffleBag(bag);
}

/**
 * GrabbyTube's authorship marker. GrabbyTube owns `cache/<id>/<id>.json` for
 * every track it downloads and stamps it with a non-empty `createdAt`;
 * DrivePod's two sidecar writers (harvest, import) never emit that key.
 * grabby-index.json is a sweep of those files, so the marker — not the mere
 * existence of a sidecar — is what says "this folder is a GrabbyTube library
 * track". Anything without it is DrivePod's own harvested video, whatever
 * index happens to list it.
 */
export function isGrabbyAuthored(meta: any): boolean {
  return !!meta && typeof meta === 'object' && String(meta.createdAt ?? '').trim() !== '';
}

/**
 * Load grabby-index.json as a map videoId -> metadata, keeping only the
 * entries GrabbyTube authored (see isGrabbyAuthored). Returns null when the
 * bytes are there but unparseable: "the catalog is UNKNOWN", which every
 * caller must treat as "change nothing" — never as "the catalog is empty",
 * because seeding the bag from or pruning it against unreadable bytes would
 * wipe rotation state those bytes have no authority to disprove.
 *
 * The cache dir is shared with DrivePod, so an index built by a bare folder
 * sweep lists videos another app owns. Treating those as music is exactly what
 * flipped 462 normal rows into the grabby mix (watched state reset, real upload
 * date replaced by a cluster draw, immune to auto-purge). Every consumer of the
 * index — bag seeding, distribution, artist backfill, the startup revert — sees
 * only library tracks.
 */
function loadGrabbyIndex(): Map<string, any> | null {
  const read = readJsonFile(GRABBY_INDEX_PATH, 'GrabbyIndex');
  if (read.kind === 'missing') return new Map();
  if (read.kind !== 'ok' || !Array.isArray(read.data)) {
    // null means "the catalog is UNKNOWN right now", never "the catalog is
    // empty": every consumer either seeds shufflebag.json from the index or
    // prunes against it, and both would wipe rotation state that unparseable
    // bytes have no authority to disprove.
    return null;
  }
  const grabbyIndex: any[] = read.data;
  const map = new Map<string, any>();
  let foreign = 0;
  for (const item of grabbyIndex) {
    if (isGrabbyAuthored(item)) map.set(item.videoId, item);
    else foreign++;
  }
  if (foreign > 0) {
    console.log(`🎵 [GrabbyIndex] Ignoring ${foreign} index entr(ies) without the GrabbyTube authorship marker (not library tracks)`);
  }
  return map;
}

/** Read a folder's per-item sidecar JSON; null when missing, unreadable, or when
 *  the name does not stay inside the folder it was asked about. The containment
 *  check runs on the joined path — a name test alone is not what the
 *  path-injection rule accepts as a barrier. */
function readSidecar(folderPath: string | null, videoId: string): unknown {
  const file = folderPath === null ? null : under(folderPath, `${videoId}.json`);
  if (file === null) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * True when a folder's sidecar carries GrabbyTube's authorship marker — the
 * only proof (used at every ownership decision) that the CONTENT of a folder in
 * the shared cache belongs to GrabbyTube rather than to DrivePod's harvest.
 */
function sidecarIsGrabbyAuthored(folderPath: string | null, videoId: string): boolean {
  return isGrabbyAuthored(readSidecar(folderPath, videoId));
}

/**
 * Startup repair for the mislabeled grabby rows.
 *
 * grabby-index.json was built for years by a bare sweep of the shared cache, so
 * it listed DrivePod's own videos too; reconditioning flipped each of those rows
 * to `isGrabby: true`, which reset watched/progress, replaced the real upload
 * date with a cluster draw inside the band (so auto-purge never reached them and
 * they returned to the queue forever), and re-pointed them at artist placeholder
 * channels.
 *
 * The sidecar is the ownership record: DrivePod wrote it, so it has no
 * `createdAt` (see isGrabbyAuthored). For those rows this restores exactly what
 * the sidecar says — `publishedAt` and `channelId` — and clears `isGrabby`. A
 * row whose sidecar is missing, unreadable, or authored stays grabby: without
 * evidence, the mix label is the safer assumption. watched / progress / ignored /
 * protected are never touched — that is the listener's own state.
 *
 * Runs BEFORE the bag is seeded, the artist backfill and the first harvest, so
 * nothing downstream re-mixes a row this has just returned.
 */
export async function revertForeignGrabbyRows(): Promise<{ reverted: number; unknown: number }> {
  const rows = await prisma.video.findMany({
    where: { isGrabby: true },
    select: { id: true, videoId: true, channelId: true }
  });
  let reverted = 0;
  let unknown = 0;
  const recreated = new Set<string>();
  for (const row of rows) {
    // Contained join: a row whose videoId names nothing under CACHE_DIR can have
    // no sidecar, so the read reports "unknown" and the row is left alone.
    const folderPath = under(CACHE_DIR, row.videoId);
    const sidecar = readSidecar(folderPath, row.videoId);
    if (!sidecar || typeof sidecar !== 'object' || isGrabbyAuthored(sidecar)) {
      unknown++;
      continue;
    }
    const data: Prisma.VideoUpdateInput = { isGrabby: false };
    if ('publishedAt' in sidecar && typeof sidecar.publishedAt === 'string') {
      const date = new Date(sidecar.publishedAt);
      if (Number.isFinite(date.getTime())) data.publishedAt = date;
    }
    if ('channelId' in sidecar && typeof sidecar.channelId === 'string' && sidecar.channelId.trim() && sidecar.channelId !== row.channelId) {
      const channel = await prisma.channel.findUnique({ where: { channelId: sidecar.channelId } });
      if (channel) {
        data.channel = { connect: { channelId: sidecar.channelId } };
      } else if (!recreated.has(sidecar.channelId)) {
        // The row's real channel was deleted while the row survived as grabby
        // (channel delete only removes non-grabby rows). Recreate it INACTIVE:
        // the videos need a channel to display their artist, but re-activating a
        // channel the owner removed would silently resume harvesting it.
        const artist = grabbyAuthor(sidecar);
        await prisma.channel.upsert({
          where: { channelId: sidecar.channelId },
          update: {},
          create: { channelId: sidecar.channelId, title: artist || sidecar.channelId, order: 999999, active: false }
        });
        recreated.add(sidecar.channelId);
        data.channel = { connect: { channelId: sidecar.channelId } };
      }
    }
    await prisma.video.update({ where: { id: row.id }, data });
    reverted++;
  }
  if (reverted > 0 || unknown > 0) {
    console.log(`🩹 [GrabbyMix] Reverted ${reverted} mislabeled grabby row(s) to normal videos (${unknown} grabby row(s) left alone: no DrivePod-authored sidecar)`);
  }
  if (reverted > 0) await updateIndexFile();
  return { reverted, unknown };
}

/**
 * Resolve a grabby-index audioPath against CACHE_DIR. grabby-index.json is
 * produced by GrabbyTube with paths relative to its cache, but entries written
 * on other hosts carry stale absolute paths. Prefer the literal path when it
 * exists, then fall back to the canonical {videoId}/{videoId}.mp3 layout.
 */
export function resolveGrabbyAudioPath(videoId: string, audioPath: string): string {
  // Neither input may name something outside CACHE_DIR. `audioPath` is written by
  // GrabbyTube relative to ITS cache (so it is joined here), and older hosts left
  // absolute paths behind; `..` is resolved by the KERNEL when the file is opened,
  // so a stored `${CACHE_DIR}/../../etc/x` really did read outside before. `tame`
  // drops `.`/`..`/empty components and is identity on every path this deployment
  // has ever written. A stale absolute path is then made relative to OUR cache —
  // either it names this host's layout (prefix stripped, same file) or it does not,
  // in which case `under` refuses it. One barrier, the proven shape: the
  // containment test runs on the JOINED path, and it holds even though CACHE_DIR is
  // an env value the scanner treats as tainted. The fallback ORDER is the contract
  // T1/T2 pin (live literal, then canonical {id}/{id}.mp3); '' names no path here,
  // which every caller already treats as no file.
  const tamed = tame(audioPath);
  const rel = tamed.startsWith(CACHE_DIR + path.sep) ? tamed.slice(CACHE_DIR.length + 1) : tamed;
  const literal = under(CACHE_DIR, rel) ?? '';
  if (literal !== '' && fs.existsSync(literal)) return literal;
  const canonical = under(CACHE_DIR, videoId, `${videoId}.mp3`) ?? '';
  return fs.existsSync(canonical) ? canonical : literal;
}

/**
 * The cluster band the mix is measured and placed over: the 60 minutes of
 * queue content ENDING at the newest normal video. Both sides of the ratio use
 * this one window. Measuring grabby up to `+30 min` above that anchor (the old
 * jitter ceiling) inflated it, because a normal video can never exist above
 * the anchor: a band could read "ratio satisfied" while nothing but one long
 * file sat above all the newest normal content.
 */
export const GRABBY_BAND_LOOKBACK_MS = 60 * 60 * 1000;

export interface GrabbyCandidate {
  videoId: string;
  durationSec: number;
}

export interface GrabbyTargets {
  targetDurationSec: number;
  targetCount: number;
  budgetSec: number; // how much grabby duration the band is still short
}

/**
 * The two parity targets the mix must converge on, from the band's normal
 * side. `minGrabbySec` floors the TARGET (not each injection's shortfall), so
 * quiet hours still get music but a band that is already full is not topped up
 * again on the next 5-min cron run.
 */
export function grabbyTargets(
  normalCount: number, normalDurationSec: number, ratio: number, minGrabbySec: number
): GrabbyTargets {
  const r = ratio > 0 ? ratio : 3;
  return {
    targetDurationSec: normalDurationSec / r,
    targetCount: normalCount / r,
    budgetSec: Math.max(normalDurationSec / r, minGrabbySec),
  };
}

export interface GrabbyFillInput {
  normalCount: number;
  normalDurationSec: number;
  grabbyCount: number;
  grabbyDurationSec: number;
  ratio: number;          // normal:grabby, > 0
  clusterMaxSize: number; // 0 = unlimited
  minGrabbySec: number;
  candidates: GrabbyCandidate[];
}

export interface GrabbyFillPlan {
  take: string[];
  targets: GrabbyTargets;
  placedDurationSec: number;
  reason: 'fill' | 'satisfied' | 'cap-met' | 'no-candidates';
}

/** A cluster may overrun its duration budget by this much, and only on its last item. */
const GRABBY_OVERSHOOT_RATIO = 0.15;

/**
 * Decide which grabby items to place, converging on BOTH parity targets at
 * once: duration (normalDuration / ratio) and count (normalCount / ratio).
 *
 * Duration parity on its own is what made a cluster look complete while the
 * user saw one or two items: a single 80-minute archive file satisfies a
 * 45-minute grabby budget outright, and the old loop stopped the moment the
 * duration was covered. Count parity is what forces the same budget across
 * several tracks; best-fit-by-remaining-share then picks the tracks that size
 * to it, so parity is met with items the user actually sees.
 *
 * Hard: the cluster cap, and the duration budget (±`GRABBY_OVERSHOOT_RATIO` on
 * the final item). Soft: the count target, widened toward the fewest items
 * that can still reach the budget, or narrowed to the most that can fit it.
 */
export function planGrabbyFill(input: GrabbyFillInput): GrabbyFillPlan {
  const targets = grabbyTargets(input.normalCount, input.normalDurationSec, input.ratio, input.minGrabbySec);
  const budgetSec = targets.budgetSec - input.grabbyDurationSec;
  const empty = { take: [] as string[], targets, placedDurationSec: 0 };
  if (budgetSec <= 0) return { ...empty, reason: 'satisfied' };

  const slots = input.clusterMaxSize > 0
    ? Math.max(0, input.clusterMaxSize - input.grabbyCount)
    : Number.POSITIVE_INFINITY;
  if (slots <= 0) return { ...empty, reason: 'cap-met' };

  // Ascending, videoId tie-break: the whole plan is a pure function of its
  // inputs, so a run can be reproduced from the log line it printed.
  const cands = input.candidates
    .filter(c => !!c.videoId && c.durationSec > 0)
    .sort((a, b) => a.durationSec - b.durationSec || (a.videoId < b.videoId ? -1 : 1));
  if (cands.length === 0) return { ...empty, reason: 'no-candidates' };

  const ceilingSec = budgetSec * (1 + GRABBY_OVERSHOOT_RATIO);
  // Most items that fit the budget: sum the shortest until they overrun it.
  let fitCount = 0, fitSum = 0;
  for (const c of cands) {
    if (fitCount > 0 && fitSum + c.durationSec > ceilingSec) break;
    fitCount++;
    fitSum += c.durationSec;
  }
  // Fewest items that can reach the budget: the longest ones.
  const reachCount = Math.ceil(budgetSec / cands[cands.length - 1].durationSec);
  const wantCount = Math.max(1, Math.ceil(targets.targetCount - input.grabbyCount));
  const aim = Math.max(1, Math.min(Math.max(wantCount, reachCount), slots, fitCount));

  const take: GrabbyCandidate[] = [];
  const taken = new Set<string>();
  let placedSec = 0;
  // The count target drives how many slots to fill; the duration budget is the
  // ceiling, and it may only be overrun by GRABBY_OVERSHOOT_RATIO (when the
  // shortest remaining track is the only thing left that fits at all).
  while (take.length < aim && placedSec <= ceilingSec) {
    const ideal = (budgetSec - placedSec) / (aim - take.length); // this item's share of what is left
    let pick: GrabbyCandidate | null = null;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const c of cands) {
      if (taken.has(c.videoId)) continue;
      if (c.durationSec > budgetSec - placedSec) break; // ascending: nothing later fits either
      const delta = Math.abs(c.durationSec - ideal);
      if (delta < bestDelta || (delta === bestDelta && pick && c.durationSec < pick.durationSec)) {
        pick = c;
        bestDelta = delta;
      }
    }
    if (!pick) {
      // Nothing left fits what remains. Accept the shortest spare only to fill
      // an empty cluster, or within tolerance of the total budget.
      const spare = cands.find(c => !taken.has(c.videoId));
      if (!spare) break;
      if (take.length > 0 && spare.durationSec > (budgetSec - placedSec) + budgetSec * GRABBY_OVERSHOOT_RATIO) break;
      pick = spare;
    }
    take.push(pick);
    taken.add(pick.videoId);
    placedSec += pick.durationSec;
  }

  return {
    ...empty,
    take: take.map(c => c.videoId),
    placedDurationSec: placedSec,
    reason: 'fill',
  };
}

/**
 * Distribute GrabbyTube items after harvest completes.
 *
 * The cluster band is the window the user actually scrolls: the 60 minutes of
 * queue content ending at the newest NORMAL video. Normal and grabby are both
 * measured over that one window (watched rows excluded — the queue excludes
 * them, and only grabby depends on this function for replenishment), and grabby
 * is placed inside it, so the mix stays a rolling interleave instead of a
 * single long file parked above everything else.
 *
 * Placement converges on BOTH parity targets — duration (normalDur/ratio) and
 * count (normalCount/ratio) — via the pure `planGrabbyFill`; see that function
 * for why duration parity alone collapses a cluster to one or two items.
 */
export async function distributeGrabbyItems(): Promise<void> {
  const grabbyEnabled = (await getConfig('grabbyMixEnabled')) === 'true';
  if (!grabbyEnabled) {
    console.log(`⏭️ [ShuffleBag] GrabbyTube mix disabled — skipping distribution`);
    return;
  }

  const targetRatio = parseFloat(await getConfig('grabbyMixRatio')); // normal:grabby
  if (targetRatio <= 0) {
    console.log(`⏭️ [ShuffleBag] Invalid grabbyMixRatio (${targetRatio}) — skipping`);
    return;
  }

  // Optional cap on grabby items in the cluster band. Applies across runs, not
  // just one: the 5-min cron re-distributes constantly, so a per-run cap let a
  // single cluster grow well past it. 0 = no limit.
  const clusterMaxSize = parseInt(await getConfig('grabbyClusterMaxSize')) || 0;

  // Ensure GrabbyTube channel exists
  await prisma.channel.upsert({
    where: { channelId: GRABBY_CHANNEL_ID },
    update: {},
    create: { channelId: GRABBY_CHANNEL_ID, title: 'GrabbyTube', order: 999999, active: false }
  });

  // The band anchor: the newest normal video. Everything the user sees "now"
  // clusters around it, and no normal video can exist above it by definition.
  const newestNormal = await prisma.video.findFirst({
    where: { isGrabby: false, ignored: false, watched: false },
    orderBy: { publishedAt: 'desc' },
    select: { publishedAt: true }
  });

  if (!newestNormal) {
    console.log(`⏭️ [ShuffleBag] No normal videos found — skipping distribution`);
    return;
  }

  const newestTime = newestNormal.publishedAt.getTime();
  const bandStart = new Date(newestTime - GRABBY_BAND_LOOKBACK_MS);
  // One window, both sides. A grabby-only ceiling above the anchor (the old
  // ±30 min jitter) is space normal content can never fill, so measuring
  // grabby up there — or placing items up there — skews the ratio the user
  // sees at the top of the queue.
  const bandWindow = { gte: bandStart, lte: newestNormal.publishedAt };

  // Repair what the old jitter left behind: unwatched grabby rows timestamped
  // ABOVE the anchor sit at the very top of the queue, above every remaining
  // normal video, which is how one 80-minute file came to "be" the cluster.
  // Those timestamps were invented by us (not a real upload date), so
  // re-clustering them into the band is safe, and it must happen BEFORE the
  // tally — otherwise they are invisible to the ratio and to the cluster cap.
  const stranded = await prisma.video.findMany({
    where: { isGrabby: true, ignored: false, watched: false, publishedAt: { gt: newestNormal.publishedAt } },
    select: { id: true, videoId: true }
  });
  for (const row of stranded) {
    await prisma.video.update({ where: { id: row.id }, data: { publishedAt: clusterTimestamp(newestNormal.publishedAt) } });
  }
  if (stranded.length > 0) {
    console.log(`🔧 [ShuffleBag] Re-clustered ${stranded.length} grabby item(s) that the old ±30-min jitter parked above the newest normal video`);
  }

  const bandTally = async (isGrabby: boolean) => {
    const rows = await prisma.video.findMany({
      where: { isGrabby, ignored: false, watched: false, publishedAt: bandWindow },
      select: { duration: true }
    });
    return {
      count: rows.length,
      durationSec: rows.reduce((sum, v) => sum + (v.duration || 0), 0)
    };
  };

  const normalBand = await bandTally(false);
  const grabbyBand = await bandTally(true);

  // Quiet-hours floor on the TARGET, not on each run's shortfall: music keeps
  // flowing when the channels are quiet, but a band that already meets its
  // target is not topped up again every 5 minutes (the old per-run floor of
  // max(deficit, 5–15 min) re-injected 36–180x the target per hour).
  const minGrabbySec = targetRatio <= 5 ? 5 * 60 : 15 * 60;
  const targets = grabbyTargets(normalBand.count, normalBand.durationSec, targetRatio, minGrabbySec);
  const budgetSec = targets.budgetSec - grabbyBand.durationSec;
  const bandState = `normal ${normalBand.count} items/${Math.round(normalBand.durationSec)}s, grabby ${grabbyBand.count} items/${Math.round(grabbyBand.durationSec)}s, target ${Math.round(targets.budgetSec)}s/${targets.targetCount.toFixed(1)} items`;

  if (budgetSec <= 0) {
    console.log(`✅ [ShuffleBag] Band satisfied (${bandState}) — nothing to place`);
    return;
  }
  if (clusterMaxSize > 0 && grabbyBand.count >= clusterMaxSize) {
    console.log(`✅ [ShuffleBag] Cluster cap ${clusterMaxSize} already met (${grabbyBand.count} in band) — skipping`);
    return;
  }

  console.log(`🎵 [ShuffleBag] Grabby deficit: ${Math.round(budgetSec)}s (~${Math.round(budgetSec / 60)}min of music) (${bandState})`);

  // Load grabby index for metadata lookups
  const grabbyMap = loadGrabbyIndex();
  if (grabbyMap === null) {
    console.log(`⏭️ [ShuffleBag] grabby-index.json unreadable — no distribution this run`);
    return;
  }

  // Pull only as many candidates as the plan could place: the count deficit, or
  // the fewest items that could still reach the budget with the longest tracks
  // the catalog has. The +5 absorbs unusable entries, which go back to the bag
  // below rather than being burned as `used`.
  const usableDurations = [...grabbyMap.values()]
    .map(m => (m.duration || 0))
    .filter(d => d > 0);
  const longestUsable = usableDurations.length ? Math.max(...usableDurations) : 240;
  const wantCount = Math.max(1, Math.ceil(targets.targetCount - grabbyBand.count));
  const reachCount = Math.ceil(budgetSec / longestUsable);
  const pulled = await pullFromShuffleBag(Math.max(wantCount, reachCount) + 5);
  if (pulled.length === 0) {
    console.log(`⚠️ [ShuffleBag] No items available in shufflebag`);
    return;
  }

  // Keep only candidates that are real, playable and have known length.
  // A pulled entry with NO grabby-index record is catalog-dead (deleted from
  // GrabbyTube's index) — it can never be placed, so it is pruned from the bag
  // instead of rotating back for another wasted pull. A record whose file is
  // missing stays in the bag: that can be transient (GrabbyTube moving its
  // cache), and the next run resolves the path again.
  //
  // Ownership: a videoId DrivePod harvested itself is not a library track, even
  // when the index lists it (GrabbyTube may download a video the channels
  // already carried, and the bare-sweep index used to list every DrivePod
  // folder). Converting such a row flipped its label, reset watched/progress and
  // replaced its real upload date with a cluster draw — which is how 464 watched
  // videos came back into the queue forever, invisible to auto-purge. Refusing
  // here rather than at placement time means the planner never spends a slot on
  // it and the entry rotates back into the rotation un-used.
  //
  // The same query answers "did the user play this?" — a WATCHED row is not a
  // candidate at all. Reconditioning used to reset watched/progress on every
  // existing row it placed, which is what dragged finished tracks back to the
  // top of the queue with a fresh date. Played pulls go to `playedIds` below
  // and leave the bag through reconcile rather than rotating back for another
  // wasted pull.
  const rowStates = new Map(
    (await prisma.video.findMany({
      where: { videoId: { in: pulled.map(p => p.videoId) } },
      select: { videoId: true, isGrabby: true, watched: true }
    })).map(r => [r.videoId, r])
  );
  const usable: { videoId: string; durationSec: number }[] = [];
  const playedIds: string[] = [];
  for (const entry of pulled) {
    const meta = grabbyMap.get(entry.videoId);
    if (!meta) continue; // catalog-dead: reconcile prunes it (see below)
    const st = rowStates.get(entry.videoId);
    if (st && st.isGrabby === false) {
      console.log(`   ⛔ [ShuffleBag] Refusing to convert DrivePod's own video ${entry.videoId} into a grabby item`);
      continue;
    }
    if (st?.watched) {
      console.log(`   ⏭️ [ShuffleBag] Skipping played item ${entry.videoId} (watched rows stay out of the mix)`);
      playedIds.push(entry.videoId);
      continue;
    }
    const duration = meta.duration || 0;
    if (duration <= 0) continue;
    if (!fs.existsSync(resolveGrabbyAudioPath(entry.videoId, meta.audioPath))) continue;
    usable.push({ videoId: entry.videoId, durationSec: duration });
  }

  const plan = planGrabbyFill({
    normalCount: normalBand.count,
    normalDurationSec: normalBand.durationSec,
    grabbyCount: grabbyBand.count,
    grabbyDurationSec: grabbyBand.durationSec,
    ratio: targetRatio,
    clusterMaxSize,
    minGrabbySec,
    candidates: usable
  });

  // Bag bookkeeping for this run: EVERY candidate the plan did not place
  // rotates back into the rotation un-used — the planner rejected it for LENGTH
  // reasons (or it had no playable file), not because it is bad, and `used`
  // only resets when the whole bag is re-initialized. Entries the catalog no
  // longer lists are pruned index-wide, whether or not this run pulled them,
  // and so are the played pulls (`playedIds`): the user finished them, so
  // rotating them back would burn a pull on every run until the next
  // re-initialization — which skips them anyway (see initShuffleBag).
  const placedIds = new Set(plan.take);
  const { returned, dropped, absent } = reconcileShuffleBag(
    pulled.map(p => p.videoId).filter(id => !placedIds.has(id) && !playedIds.includes(id)),
    new Set(grabbyMap.keys()),
    playedIds
  );
  if (absent > dropped) {
    console.log(`⚠️ [ShuffleBag] ${absent} bag entries missing from grabby-index but NOT pruned (mass absence — partial index rewrite?)`);
  }
  const bagNote = [returned ? `${returned} returned to bag` : '', dropped ? `${dropped} pruned (played or catalog-deleted)` : '']
    .filter(Boolean).join(', ');
  if (plan.take.length === 0) {
    console.log(`⚠️ [ShuffleBag] Nothing usable to place (${plan.reason}${bagNote ? `, ${bagNote}` : ''})`);
    return;
  }

  const toInsert: Prisma.VideoCreateManyInput[] = [];
  let reusedCount = 0;

  for (const videoId of plan.take) {
    const meta = grabbyMap.get(videoId);
    if (!meta) continue;
    const duration = meta.duration || 0;
    const mp3Path = resolveGrabbyAudioPath(videoId, meta.audioPath);

    const existing = await prisma.video.findUnique({ where: { videoId } });
    if (existing && !existing.isGrabby) {
      // Ownership guard, re-checked at placement: a normal row can appear
      // between the candidate filter and here (a concurrent import inserts
      // rows), and converting one resets watched/progress and fakes its date.
      console.log(`   ⛔ [ShuffleBag] Refusing to convert DrivePod's own video ${videoId} into a grabby item`);
      continue;
    }
    if (existing) {
      if (existing.watched) {
        // Raced with the candidate filter: the user marked it watched (via the
        // API, which drops it from the bag) between the query above and here.
        // Reconditioning a played row is exactly the resurrection the queue
        // filter exists to prevent, so leave it watched and leave it out.
        console.log(`   ⏭️ [ShuffleBag] Skipping played item ${videoId} (marked watched mid-run)`);
        continue;
      }
      // Recondition the existing row: refresh its timestamp to cluster inside
      // the band and reset its playback state, so it re-enters the mix window
      // instead of being skipped. Only UNWATCHED rows get here (see above).
      const data: Prisma.VideoUpdateInput = {
        publishedAt: clusterTimestamp(newestNormal.publishedAt),
        duration,
        title: meta.title || existing.title,
        thumbnailPath: meta.thumbnailPath ? `/cache/${meta.thumbnailPath}` : existing.thumbnailPath,
        audioPath: mp3Path,
        isGrabby: true,
        watched: false,
        progress: 0
      };
      const author = grabbyAuthor(meta);
      if (author) {
        const artistChannelId = await ensureGrabbyArtistChannel(author);
        if (artistChannelId !== existing.channelId) data.channel = { connect: { channelId: artistChannelId } };
      }
      await prisma.video.update({ where: { id: existing.id }, data });
      reusedCount++;
      console.log(`   ♻️ [ShuffleBag] Reconditioned existing: ${videoId} (${Math.round(duration)}s)`);
    } else {
      const author = grabbyAuthor(meta);
      toInsert.push({
        videoId,
        channelId: author ? await ensureGrabbyArtistChannel(author) : GRABBY_CHANNEL_ID,
        title: meta.title || 'GrabbyTube Track',
        publishedAt: clusterTimestamp(newestNormal.publishedAt),
        thumbnailPath: meta.thumbnailPath ? `/cache/${meta.thumbnailPath}` : null,
        audioPath: mp3Path,
        duration,
        ignored: false,
        protected: false,
        isGrabby: true
      });
    }
  }

  const totalChanged = toInsert.length + reusedCount;
  if (totalChanged === 0) {
    console.log(`⚠️ [ShuffleBag] No usable grabby items`);
    return;
  }

  if (toInsert.length > 0) {
    // Last-moment recheck: a concurrent grabby delete may have removed an MP3
    // after the per-item check above. Don't insert DB rows for missing files
    // (updateIndexFile's defunct filter is the backstop if one slips through).
    const live = toInsert.filter(i => fs.existsSync(i.audioPath));
    if (live.length < toInsert.length) {
      console.log(`⏭️ [ShuffleBag] Skipping ${toInsert.length - live.length} items deleted mid-harvest`);
    }
    if (live.length > 0) {
      await prisma.video.createMany({ data: live });
    }
  }
  await updateIndexFile();

  console.log(`✅ [ShuffleBag] ${toInsert.length} inserted + ${reusedCount} reconditioned grabby items (${Math.round(plan.placedDurationSec)}s placed against a ${Math.round(budgetSec)}s budget${clusterMaxSize > 0 ? `, cluster cap ${clusterMaxSize}` : ''})`);
}

/**
 * Cluster a grabby item's timestamp INSIDE the measured band: it lands at or
 * below the anchor, up to `bandMs` earlier. Placing items above the newest
 * normal video (the old ±30 min jitter) put a single grabby file at the very
 * top of the queue, above everything the user had left to watch.
 */
export function clusterTimestamp(reference: Date, bandMs: number = GRABBY_BAND_LOOKBACK_MS): Date {
  const offsetMs = Math.random() * Math.max(0, bandMs);
  return new Date(reference.getTime() - offsetMs);
}

// === HELPER: Channel title extraction ===
function extractChannelTitle(parsed: any): string {
  return (
    parsed.title?.trim() ||
    parsed.author?.name?.trim() ||
    parsed.feed?.title?.trim() ||
    parsed.feed?.['title']?.trim() ||
    'Unknown Channel'
  );
}

// === ROBUST CHANNEL TITLE FETCHING ===
async function getChannelTitle(channelId: string, preferCache: boolean = false): Promise<string> {
  const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
  // Same containment rule as getRssFeedWithCache (see there).
  const cacheFile = under(RSS_CACHE_DIR, `${channelId}.xml`);
  if (cacheFile === null) {
    console.warn(`❌ [getChannelTitle] channelId names no cache file: ${channelId}`);
    return 'Unknown Channel';
  }

  console.log(`🔍 [getChannelTitle] Fetching title for ${channelId}${preferCache ? ' (preferCache=true → skipping live RSS)' : ''}`);

  if (!preferCache) {
    try {
      const xml = await fetchRssRaw(rssUrl, channelId);
      fs.writeFileSync(cacheFile, xml);

      const parsed = await parser.parseString(xml);
      const title = extractChannelTitle(parsed);

      console.log(`✅ [getChannelTitle] LIVE SUCCESS → "${title}" for ${channelId}`);
      return title;
    } catch (err: any) {
      console.warn(`⚠️ [getChannelTitle] Live RSS failed for ${channelId}: ${err.message}`);
    }
  } else {
    console.log(`🔄 [getChannelTitle] Skipping live RSS (preferCache=true) for ${channelId}`);
  }

  if (fs.existsSync(cacheFile)) {
    try {
      const xml = fs.readFileSync(cacheFile, 'utf-8');
      const parsed = await parser.parseString(xml);
      const title = extractChannelTitle(parsed);
      console.log(`✅ [getChannelTitle] Used cached title → "${title}" for ${channelId} (age: ${getFileAge(cacheFile)})`);
      return title;
    } catch { }
  }

  console.warn(`❌ [getChannelTitle] Could not fetch title for ${channelId}`);
  return 'Unknown Channel';
}

// === RSS + FALLBACK ===
async function fetchRssRaw(url: string, channelId: string): Promise<string> {
  const timestamp = logTimestamp();
  console.log(`📡 [${timestamp}] Fetching live RSS for ${channelId}`);

  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/rss+xml, text/xml' } }, (res) => {
      const status = res.statusCode || 0;
      if (status === 404) return reject(new Error('HTTP 404'));
      if (status !== 200) return reject(new Error(`HTTP ${status}`));
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        console.log(`✅ [${timestamp}] Live RSS success for ${channelId}`);
        resolve(data);
      });
    }).on('error', reject).on('timeout', () => reject(new Error('timeout')));
  });
}

async function getRssFeedWithCache(channelId: string): Promise<{ items: any[], channelTitle: string }> {
  const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
  // Contained join, not a name test: `channelId` reaches here from a route segment
  // or an import string, and the file it names must stay in the RSS cache dir.
  // Every use below (write, read, age) goes through this one value.
  const cacheFile = under(RSS_CACHE_DIR, `${channelId}.xml`);
  if (cacheFile === null) {
    console.error(`❌ All methods failed for ${channelId} (the id names no cache file)`);
    return { items: [], channelTitle: 'Unknown Channel' };
  }
  const timestamp = logTimestamp();
  const maxDays = parseInt(await getConfig('maxHarvestDays'));

  const altEnabled = (await getConfig('alternativeMetadataEnabled')) === 'true';
  if (!UseAlternateListGetterMethod || !altEnabled) {
    // Normal flow (RSS first, then alternative, then cache)
    try {
      const xml = await fetchRssRaw(rssUrl, channelId);
      fs.writeFileSync(cacheFile, xml);
      console.log(`Fresh RSS cached for ${channelId}`);
      const parsed = await parser.parseString(xml);
      const channelTitle =
        parsed.title?.trim() ||
        parsed.author?.name?.trim() ||
        parsed.feed?.title?.trim() ||
        parsed.feed?.['title']?.trim() ||
        'Unknown Channel';
      return { items: cleanRssItems(parsed.items || []), channelTitle };
    } catch {
      console.warn(`Live RSS failed for ${channelId} → trying ALTERNATIVE METHOD (if enabled)`);
    }
  }

  if (altEnabled) {
    try {
      console.log(`[${timestamp}] Alternative method started for ${channelId}`);
      const items = await getLatestVideosAlternative(channelId, maxDays, false);
      const channelTitle = await getChannelTitle(channelId, true);
      return { items, channelTitle };
    } catch {
      console.warn(`Alternative method failed → falling back to cached RSS`);
    }
  } else {
    console.log(`[${timestamp}] Alternative metadata fetch disabled — skipping fallback for ${channelId}`);
  }

  if (fs.existsSync(cacheFile)) {
    try {
      const xml = fs.readFileSync(cacheFile, 'utf-8');
      const parsed = await parser.parseString(xml);
      const channelTitle =
        parsed.title?.trim() ||
        parsed.author?.name?.trim() ||
        parsed.feed?.title?.trim() ||
        parsed.feed?.['title']?.trim() ||
        'Unknown Channel';
      console.log(`Used cached RSS for ${channelId} (age: ${getFileAge(cacheFile)})`);
      return { items: cleanRssItems(parsed.items || []), channelTitle };
    } catch {
      console.error(`Cache parse failed for ${channelId}`);
    }
  }

  console.error(`All methods failed for ${channelId}`);
  return { items: [], channelTitle: 'Unknown Channel' };
}

export function cleanRssItems(items: any[]): any[] {
  return items.map(item => {
    let videoId = item.videoId || item['yt:videoId'] || '';
    if (!videoId && item.id && typeof item.id === 'string') {
      const match = item.id.match(/yt:video:(.+)/);
      if (match) videoId = match[1];
    }

    let pubDateRaw = item.pubDate || item.published || item.updated || null;
    let pubDate = pubDateRaw ? new Date(pubDateRaw) : undefined;
    if (pubDate && isNaN(pubDate.getTime())) pubDate = undefined;

    return {
      ...item,
      videoId,
      pubDate,
      title: item.title || 'Untitled',
      link: item.link || `https://www.youtube.com/watch?v=${videoId}`
    };
  }).filter(item => item.videoId);
}

export function parseYtDlpDuration(json: any): number | undefined {
  // 1. Prefer direct numeric duration (seconds, may be float like 7208.0)
  if (typeof json.duration === 'number' && !isNaN(json.duration) && json.duration > 0) {
    return Math.round(json.duration);
  }

  // 2. Fallback to duration_string
  const durStr = json?.duration_string;
  if (typeof durStr === 'string' && durStr.trim()) {
    const parts = durStr.trim().split(':').map(p => parseFloat(p.trim())).filter(p => !isNaN(p));
    if (parts.length === 3) {
      // HH:MM:SS
      return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
    } else if (parts.length === 2) {
      // MM:SS
      return Math.round(parts[0] * 60 + parts[1]);
    } else if (parts.length === 1) {
      // SS (or just a plain number as string)
      return Math.round(parts[0]);
    }
  }
  return undefined;
}

export function applyTodayMidnightRule(date: Date): Date {
  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (date.getTime() === todayMidnight.getTime()) {
    return now;
  }
  return date;
}

export function parseYtDlpPubDate(json: any): Date | undefined {
  // 1. Prefer timestamp (Unix timestamp in seconds) — now with midnight rule
  if (typeof json?.timestamp === 'number' && json.timestamp > 0) {
    const date = new Date(json.timestamp * 1000);
    if (!isNaN(date.getTime())) {
      return applyTodayMidnightRule(date);
    }
  }
  
  if (typeof json?.upload_date === 'string' && json.upload_date.length === 8) {
    const year = parseInt(json.upload_date.slice(0, 4), 10);
    const month = parseInt(json.upload_date.slice(4, 6), 10) - 1; // JS months are 0-based
    const day = parseInt(json.upload_date.slice(6, 8), 10);

    if (!isNaN(year) && !isNaN(month) && !isNaN(day)) {
      const candidateDate = new Date(year, month, day);
      if (!isNaN(candidateDate.getTime())) {
        return applyTodayMidnightRule(candidateDate);
      }
    }
  }
  
  return undefined;
}

/**
 * True when a scrape failure is yt-dlp telling us the tab does not exist rather
 * than a failure to read it. yt-dlp marks this `ExtractorError(expected=True)`
 * (`extractor/youtube/_tab.py`: `This channel does not have a {tab} tab`) but still
 * exits 1, and `--ignore-errors` cannot absorb it because it is raised for the tab
 * itself. `--break-on-reject` would stop a playlist mid-scan on one such error, so
 * the classification lives in the caller, not in the command line.
 *
 * The window is BOUNDED because the unbounded form is not free on hostile text. The
 * input `js/polynomial-redos` names as its evil shape — "many repetitions of 'does not
 * have a'" — scales QUADRATICALLY: the 150 000-character string (the literal repeated
 * 10 000 times) took ~790 ms and the 300 000-character one (20 000 times) ~3.1 s — 4.0x
 * for 2x the text — where the bounded form took ~6 ms and ~12 ms (median of 3 runs,
 * node 24). 200 characters is 8x the WIDEST gap yt-dlp prints between "does not have a"
 * and "tab": its multi-tab message (`_tab.py`, `The channel does not have a videos,
 * shorts, or live tab`) is a 25-character gap, its single-tab forms 6–13 (`live` 6,
 * `videos`/`shorts` 8, `streams` 9, `playlists` 11, `memberships` 13). A gap wider than
 * the window is a sentence about something else, so the bound tightens the classifier as
 * well as the worst case. `js/polynomial-redos` flags the unbounded form and clears on
 * this one (probe-verified against the query pack that produced the alert).
 */
export function scrapeFailureIsAbsentTab(err: unknown): boolean {
  const e = err as { stderr?: unknown; killed?: boolean };
  if (typeof e?.stderr !== 'string') return false;
  // A timeout/kill is never an absent tab, whatever the child printed on the way out.
  if (e.killed) return false;
  return /does not have a[^\n]{0,200}\btab\b/i.test(e.stderr);
}

async function scrapeTab(channelId: string, tab: string, maxDays: number, scrapeIgnore: boolean): Promise<any[]> {
  const url = `https://www.youtube.com/channel/${channelId}/${tab}`;
  try {
    const date = new Date();
    date.setDate(date.getDate() - maxDays);
    const dateStr = date.toISOString().split('T')[0].replace(/-/g, '');

    const args = [...await ytDlpBaseArgs()];
    if (!scrapeIgnore) args.push('--playlist-items', '1-10');
    args.push('--break-on-reject', '--extractor-args', 'youtubetab:approximate_date',
      '--dump-json', '--flat-playlist', '--dateafter', dateStr, '--ignore-errors', url);

    const { stdout } = await safeExec(YTDLP_EXECUTABLE, args, `scrapeTab ${tab} for ${channelId}`, 120_000);
    return stdout.trim().split('\n')
      .filter(l => l.trim())
      .map(line => {
        try {
          const json = JSON.parse(line);
          let res = {
            videoId: json.id,
            title: json.title || 'Untitled',
            duration: parseYtDlpDuration(json),
            link: `https://www.youtube.com/watch?v=${json.id}`
          };

          return res;

        } catch {
          return null;
        }
      })
      .filter(item => item !== null);
  } catch (err: unknown) {
    // A failed scrape is NOT "no new videos". Without this line a timed-out scrape
    // looked exactly like a channel with nothing new, and the round just moved on
    // (2026-11-30: 1 231 scrapeTab timeouts in one log rotation, none of them
    // visible from the harvest's own accounting). safeExec has already printed the
    // full command and the child's stderr.
    //
    // The one failure that is NOT a missed scan: yt-dlp raises `expected=True` for
    // a channel that has no such tab at all ("This channel does not have a streams
    // tab"), which is an empty result by definition, not discovery degradation.
    // Counting it would put `⚠️ N scrape(s) FAILED` on every round forever (75 of
    // this deployment's 337 channels have no streams tab) and so hide the failures
    // that matter.
    if (scrapeFailureIsAbsentTab(err)) {
      console.log(`ℹ️  [Discovery] ${channelId} has no ${tab} tab — nothing to scan`);
      return [];
    }
    harvestStatus.scrapeFailures++;
    let reason = 'error';
    if (err && typeof err === 'object') {
      if ('code' in err && typeof err.code === 'string') reason = err.code;
      else if ('killed' in err && err.killed) reason = 'timeout';
      else if ('code' in err && typeof err.code === 'number') reason = `exit ${err.code}`;
    }
    console.warn(`🚨 [Discovery] scrapeTab ${tab} for ${channelId} failed (${reason}) — this channel's new uploads were NOT scanned`);
    return [];
  }
}

// === IGNORE SWEEP ===
async function performIgnoreSweep(channelId: string) {
  const channelRecord = await prisma.channel.findUnique({ where: { channelId } });
  if (!channelRecord || channelRecord.ignoreScrapeDone) return;

  console.log(`🛡️ [IGNORE SWEEP] Starting for ${channelRecord.title} (${channelId})`);

  const maxDaysForSweep = 365 * 2;
  // The sweep re-scrapes with a 2-year window, so for a channel with many uploads
  // this is a FULL playlist scrape (no `--playlist-items` cap) and can exceed the
  // 120 s discovery deadline. Acceptable HERE, and must not be "fixed" by raising
  // the timeout: what it saw is added and the sweep is one-shot per channel
  // (`ignoreScrapeDone`), so a truncated list costs nothing but a later re-scan.
  // Discovery — where a truncated playlist silently loses candidates — keeps the cap.
  const items = await getLatestVideosAlternative(channelId, maxDaysForSweep, true);

  let count = 0;
  for (const videoItem of items) {
    const existingVideo = await prisma.video.findUnique({ where: { videoId: videoItem.videoId } });
    if (existingVideo) continue;

    let publishedAt = videoItem.pubDate && !isNaN(videoItem.pubDate.getTime()) && videoItem.pubDate.getTime() < Date.now()
      ? videoItem.pubDate
      : new Date();

    await prisma.video.create({
      data: {
        videoId: videoItem.videoId,
        channelId,
        title: videoItem.title || 'Untitled (Ignored)',
        publishedAt,
        thumbnailPath: null,
        audioPath: '',
        ignored: true,
      }
    });
    count++;
  }

  await prisma.channel.update({
    where: { channelId },
    data: { ignoreScrapeDone: true }
  });

  console.log(`✅ [IGNORE SWEEP] Flagged ${count} existing videos for ${channelRecord.title}`);
}

// === ALTERNATIVE METHOD (updated to respect global + per-tab toggles) ===
async function getLatestVideosAlternative(channelId: string, maxDays: number, includeIgnored: boolean = false): Promise<any[]> {
  const altEnabled = (await getConfig('alternativeMetadataEnabled')) === 'true';
  if (!altEnabled) {
    console.log(`🔧 [Alternative] Disabled globally for ${channelId}`);
    return [];
  }

  const useVideos = (await getConfig('scrapeVideosTab')) === 'true';
  const useStreams = (await getConfig('scrapeStreamsTab')) === 'true';
  const useShorts = (await getConfig('scrapeShortsTab')) === 'true';

  console.log(`🔧 Alternative tabs for ${channelId}: videos=${useVideos}, streams=${useStreams}, shorts=${useShorts}`);

  const scrapePromises: Promise<any[]>[] = [];
  if (useVideos) scrapePromises.push(scrapeTab(channelId, 'videos', maxDays, includeIgnored));
  if (useStreams) scrapePromises.push(scrapeTab(channelId, 'streams', maxDays, includeIgnored));
  if (useShorts) scrapePromises.push(scrapeTab(channelId, 'shorts', maxDays, includeIgnored));

  const results = scrapePromises.length > 0
    ? await Promise.all(scrapePromises)
    : [];

  const allItems = results.flat();

  let ignoredVideoIds = new Set<string>();
  if (!includeIgnored) {
    const ignoredVideos = await prisma.video.findMany({
      where: { channelId },
      select: { videoId: true }
    });
    ignoredVideoIds = new Set(ignoredVideos.map((v: { videoId: string }) => v.videoId));
  }

  const seenVideoIds = new Set<string>();
  const uniqueItems = allItems.filter(item =>
    !ignoredVideoIds.has(item.videoId) && !seenVideoIds.has(item.videoId) && seenVideoIds.add(item.videoId)
  );


  console.log(`✅ Alternative method completed for ${channelId} (includeIgnored=${includeIgnored}, returned ${uniqueItems.length})`);
  return uniqueItems;
}

export async function fillMissingMetadata(item: any): Promise<any> {
  try {
    if (!item.pubDate || !item.duration || !item.liveStatus) {
      console.log(`fetching metadata for ${item.videoId}`);
      const args = [...await ytDlpBaseArgs(), '--no-warnings', '--print', '%(timestamp)s|%(duration_string)s|%(live_status)s', item.link];
      const { stdout } = await safeExec(YTDLP_EXECUTABLE, args, `fetch metadata for ${item.videoId}`, 120_000);
      const [rawTs, dur, liveStatusRaw] = stdout.trim().split('|');
      const result = {
        timestamp: parseInt(rawTs, 10) || undefined,
        duration_string: dur || undefined,
        live_status: liveStatusRaw?.trim() || 'not_live',
      };

      item.duration = parseYtDlpDuration(result);
      item.pubDate = parseYtDlpPubDate(result);
      item.liveStatus = result.live_status;
      item.liveStatuses = 'not_live|is_live|is_upcoming|was_live|post_live';
      item.VODNow = (item.liveStatus == 'not_live' || item.liveStatus == 'was_live');
      // Only streams that are genuinely not downloadable yet are hard-blocked.
      // `post_live` is deliberately NOT blocked: YouTube frequently leaves an
      // ended stream flagged `post_live` long after its VOD is already served
      // (stale state), which would otherwise strand finished streams forever.
      // `post_live` items fall through to the download attempt below — the real
      // availability check — and are retried next cycle if the VOD isn't ready.
      item.VODFuture = (item.liveStatus == 'is_live' || item.liveStatus == 'is_upcoming');

      return { res: !!(item.duration && item.pubDate && item.liveStatus), err: '' }
    }
    return { res: true, err: '' };
  } catch (err) {
    console.error('fillMissingMetadata failed:', err);
    return { res: false, err };
  }
}

/** The yt-dlp flag vector every call shares, WITHOUT the executable: each caller
 *  passes `YTDLP_EXECUTABLE` as the program to spawn, so no shell ever parses any
 *  of these words (or a URL) — which is also what keeps a user-supplied value out
 *  of a command line. In the hub `DRIVEPOD_YTDLP` names the concurrency-gate
 *  wrapper; unset (standalone) it is plain `yt-dlp`, same as before. */
async function ytDlpBaseArgs(): Promise<string[]> {
  const userAgent = await getConfig('userAgent');

  const args = ['--no-progress',
    '--remote-components', 'ejs:github',
    '--extractor-args', 'youtube:player_client=mweb',
    '--extractor-args', `youtubepot-bgutilhttp:base_url=${process.env.DRIVEPOD_BGUTIL_URL || 'http://drivepod-bgutil:4416'}`,
    '--min-sleep-interval', '5',
    '--max-sleep-interval', '15',
    '--user-agent', userAgent];

  const cookieFile = effectiveCookiesFile();
  if (cookieFile) {
    args.push('--cookies', cookieFile);
    console.log(`🍪 Using cookies: ${cookieFile}`);
  }
  return args;
}

// === DOWNLOAD + TRANSCODE ===
export async function downloadAndProcessVideo(
  videoInfo: any,
  videoUrl: string,
  preferredBitrate: number,
  preferredMono: boolean,
  onStatusChange?: (status: string) => void
) {
  const { videoId, title: videoTitle, author = 'Unknown', publishedAt } = videoInfo;
  const videoDir = path.join(CACHE_DIR, videoId);
  const mp3 = path.join(videoDir, `${videoId}.mp3`);

  if (fs.existsSync(mp3)) return false;
  if (!fs.existsSync(videoDir)) fs.mkdirSync(videoDir, { recursive: true });

  let success = false;
  const metadataPath = path.join(videoDir, `${videoId}_metadata.ffmeta`);

  try {
    console.log(`📥 Starting download: ${videoId} (${author})`);

    const downloadArgs = [...await ytDlpBaseArgs(),
      '-f', 'b[acodec!=none][height<=360]/b[acodec!=none]/ba/b', '--write-thumbnail', '--no-overwrites', '--continue',
      '--match-filter', 'live_status != is_live & live_status != is_upcoming',
      '--output', `${videoDir}/%(id)s.%(ext)s`, videoUrl];

    // Stall budget is hot-configurable (default 10 min) so it can be tuned
    // without a rebuild — and driven to sub-second values in the scratch tests.
    const dlStallWindowMs = Math.max(1, parseInt(await getConfig('stallWindowMs'), 10) || STALL_WINDOW_MS);
    const dlPollMs = Math.max(250, parseInt(await getConfig('stallPollMs'), 10) || POLL_INTERVAL_MS);
    await safeExecWithStallWatchdog(YTDLP_EXECUTABLE, downloadArgs, `yt-dlp download ${videoId}`, videoDir, { stallWindowMs: dlStallWindowMs, pollMs: dlPollMs });

    let raw = path.join(videoDir, `${videoId}.webm`);
    const alt = path.join(videoDir, `${videoId}.m4a`);
    const mp4alt = path.join(videoDir, `${videoId}.mp4`);
    if (!fs.existsSync(raw) && fs.existsSync(alt)) raw = alt;
    if (!fs.existsSync(raw) && fs.existsSync(mp4alt)) raw = mp4alt;

    if (!fs.existsSync(raw)) throw new Error('No audio file was downloaded');

    if (onStatusChange) onStatusChange('Transcoding');
    console.log(`🎚️ Transcoding ${videoId} (${videoTitle})...`);

    const files = fs.readdirSync(videoDir);
    let originalThumbFile = files.find(f => /\.(jpe?g|webp|png)$/i.test(f));
    let thumbnailPath: string | null = null;

    if (originalThumbFile) {
      const originalPath = path.join(videoDir, originalThumbFile);
      const smallPath = path.join(videoDir, `${videoId}-small.webp`);

      try {
        await safeExec('ffmpeg', ['-i', originalPath, '-vf', 'scale=400:225:force_original_aspect_ratio=decrease', '-y', smallPath], `thumbnail resize ${videoId}`);
        thumbnailPath = `/cache/${videoId}/${videoId}-small.webp`;
        console.log(`📏 Created small thumbnail: ${videoId}-small.webp`);
      } catch (e: any) {
        console.warn(`⚠️ Could not create small thumbnail for ${videoId}`);
        thumbnailPath = `/cache/${videoId}/${originalThumbFile}`;
      }
    }

    const dateStr = publishedAt instanceof Date ? publishedAt.toISOString().split('T')[0] : new Date().toISOString().split('T')[0];
    const dateStr2 = publishedAt instanceof Date ? publishedAt.toISOString() : new Date().toISOString();

    const commentData = { ...videoInfo, publishedAt: dateStr2 };
    const metadataContent = `;FFMETADATA1
title=${escapeFFmetadata(videoTitle)}
artist=${escapeFFmetadata(author)}
date=${dateStr}
comment=${JSON.stringify(commentData)}
`;
    fs.writeFileSync(metadataPath, metadataContent, 'utf-8');

    let args: string[];
    if (thumbnailPath && thumbnailPath.includes('-small.webp')) {
      const smallThumbPath = path.join(videoDir, `${videoId}-small.webp`);
      args = ['-i', raw, '-i', smallThumbPath, '-f', 'ffmetadata', '-i', metadataPath,
        '-map', '0:a', '-map', '1:0', '-map_metadata', '2',
        '-c:a', 'libmp3lame', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic',
        '-id3v2_version', '3', '-ar', '24000', '-b:a', `${preferredBitrate}k`, '-f', 'mp3', mp3];
    } else if (originalThumbFile) {
      const originalThumb = path.join(videoDir, originalThumbFile);
      args = ['-i', raw, '-i', originalThumb, '-f', 'ffmetadata', '-i', metadataPath,
        '-map', '0:a', '-map', '1:0', '-map_metadata', '2',
        '-c:a', 'libmp3lame', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic',
        '-id3v2_version', '3', '-ar', '24000', '-b:a', `${preferredBitrate}k`, '-f', 'mp3', mp3];
    } else {
      args = ['-i', raw, '-f', 'ffmetadata', '-i', metadataPath,
        '-map', '0:a', '-map_metadata', '1',
        '-id3v2_version', '3', '-write_id3v1', '0', '-write_xing', '0', '-fflags', '+bitexact',
        '-vn', '-c:a', 'libmp3lame', '-ar', '24000', '-b:a', `${preferredBitrate}k`, '-f', 'mp3', mp3];
    }
    if (preferredMono) args.splice(args.length - 1, 0, '-ac', '1');

    const transcode = async (attempt: number) => {
      await safeExec('ffmpeg', args, `ffmpeg transcoding ${videoId} (attempt ${attempt})`);
      // The old one line `vbrfix -always "…" "…" && mv -f "…" "…"`: two awaits give
      // the same all-or-nothing (a failed vbrfix throws before the rename runs)
      // with no shell parsing the paths, and rename is what `mv -f` does anyway —
      // same directory, so it is atomic and cannot cross a device boundary.
      await safeExec('vbrfix', ['-always', mp3, `${mp3}.vbrfix.tmp`], `vbrfix ${videoId} (attempt ${attempt})`);
      fs.renameSync(`${mp3}.vbrfix.tmp`, mp3);
    };

    await transcode(1);

    // Validate the finished file before publishing. Silent I/O failures on
    // the synced cache drive have produced zero-holed MP3s that ffprobe
    // still reports as valid (duration estimated from file size) but that
    // no player can demux. One re-transcode attempt, then discard.
    const expectedDuration = typeof videoInfo.duration === 'number' && videoInfo.duration > 0
      ? videoInfo.duration
      : null;
    let validation = await validateMp3File(mp3, expectedDuration);
    if (!validation.ok) {
      console.warn(`⚠️ MP3 validation failed for ${videoId} (${validation.reason}) — re-transcoding once`);
      try { fs.unlinkSync(mp3); } catch { }
      await transcode(2);
      validation = await validateMp3File(mp3, expectedDuration);
    }
    if (!validation.ok) {
      console.error(`❌ MP3 failed validation for ${videoId} after re-transcode (${validation.reason}) — discarding track`);
      try { fs.unlinkSync(mp3); } catch { }
      return false;
    }

    if (fs.existsSync(raw)) fs.unlinkSync(raw);

    success = true;
    consecutiveStallBans = 0;   // a completed download proves the link is alive
    return true;
  } catch (err: any) {
    console.error(`❌ Download / FFmpeg failed for ${videoId}`);
    const errorMsg = (err.stderr || err.message || '').toLowerCase();

    // Two watchdog interventions on the SAME item (kill + --continue retry +
    // kill) mean this item refuses to transfer. Ban it via ignoreVideo():
    // discovery's existingIds filter skips ANY row (ignored or not), so it is
    // never re-queued and can never re-freeze the serialized harvest.
    // BUT during an ISP/CDN outage EVERY item's retry freezes on the same dead
    // link, so an unconditional ban would silently ignore the whole queue, one
    // item per ~20 min. Circuit breaker: ban only the FIRST twice-stalled item
    // since the last successful download — that one really is dead. While a
    // ban is already on record with no success since, later stalls are
    // collateral damage: skip WITHOUT banning so the item retries post-outage.
    // (A restart mid-outage resets the counter: at worst one extra collateral
    // ban. Un-ban any item via import/un-ignore.)
    if (err && err.stalledTwice) {
      if (consecutiveStallBans === 0) {
        consecutiveStallBans = 1;
        console.error(`⛔ [${videoId}] Download stalled twice — permanently ignoring this item to keep the queue moving`);
        await ignoreVideo({
          videoId,
          channelId: videoInfo.channelId || 'unknown',
          title: videoTitle,
          pubDate: publishedAt,
          duration: typeof videoInfo.duration === 'number' ? videoInfo.duration : undefined
        });
      } else {
        console.warn(`⛔→🚧 [${videoId}] stalled twice but a stall-ban is already on record with no successful download since — link/CDN outage: skipped WITHOUT banning, retries next cycle`);
      }
      return false;
    }
    if (errorMsg.includes('cookies are no longer valid') ||
      errorMsg.includes('invalid cookies') ||
      (errorMsg.includes('cookie') && errorMsg.includes('expired'))) {
      console.log(`🔑 [AUTO-CLEAR] Cookies are no longer valid → cleared from database`);
      await setConfig('cookies', '');
    }

    if (errorMsg.includes('live') || errorMsg.includes('is_live')) {
      console.log(`⏳ Skipped LIVE stream: ${videoId}`);
      return false;
    }
    if (errorMsg.includes('premiere') || errorMsg.includes('is_upcoming')) {
      console.log(`⏳ Skipped upcoming premiere: ${videoId}`);
      return false;
    }
    if (errorMsg.includes('sign in to confirm your age')) {
      console.log(`⏳ Skipped age-restricted video: ${videoId}`);
      return false;
    }

    return false;
  } finally {
    if (fs.existsSync(metadataPath)) {
      try { fs.unlinkSync(metadataPath); } catch { }
    }

    if (!success && fs.existsSync(videoDir) && !fs.existsSync(mp3)) {
      fs.rmSync(videoDir, { recursive: true, force: true });
      await updateIndexFile();
      console.log(`🧹 Cleaned up incomplete folder for ${videoId}`);
    }
  }
}

function escapeFFmetadata(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/=/g, '\\=')
    .replace(/;/g, '\\;')
    .replace(/#/g, '\\#')
    .replace(/\n/g, '\\\n');
}

async function getAudioDuration(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await safeExec('ffprobe', ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath], `ffprobe duration ${filePath}`);
    const d = parseFloat(stdout.trim());
    return isNaN(d) ? null : Math.round(d * 10) / 10;
  } catch {
    return null;
  }
}

/**
 * Parse the leading ID3v2 tag + Xing/Info header of a CBR MP3 and return
 * the total file size the header claims (tag end + Xing "bytes" field).
 * vbrfix's byte count is exact for an untouched file, so any real deviation
 * means the file was truncated or had foreign bytes spliced in. Returns
 * null when the header can't be read (then the size check is skipped).
 */
export function readMp3HeaderClaim(filePath: string): { claimedSize: number } | null {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(16);
      if (fs.readSync(fd, head, 0, 16, 0) < 16) return null;
      let tagEnd = 0;
      if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) { // "ID3"
        const sz = ((head[6] & 127) << 21) | ((head[7] & 127) << 14) | ((head[8] & 127) << 7) | (head[9] & 127);
        tagEnd = 10 + sz;
        if (tagEnd > 1 << 20) return null;
      } else if (!(head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) {
        return null;
      }
      const tail = Buffer.alloc(256);
      const tn = fs.readSync(fd, tail, 0, 256, tagEnd);
      if (tn < 24) return null;
      for (let i = 0; i + 16 <= tn; i++) {
        const t = tail.slice(i, i + 4).toString('ascii');
        if (t !== 'Xing' && t !== 'Info') continue;
        // Accept only the canonical position (i=4, right after the frame
        // header) or a zero-filled gap (vbrfix pads 0x00 before its Info
        // tag) — never audio bytes that happen to spell "Xing"/"Info".
        let canonical = true;
        for (let j = 4; j < i; j++) {
          if (tail[j] !== 0) { canonical = false; break; }
        }
        if (!canonical) break;
        const flags = tail.readUInt32BE(i + 4);
        if (!(flags & 2)) return null; // no "bytes" field — cannot verify
        const countOff = i + 8 + ((flags & 1) ? 4 : 0);
        return { claimedSize: tagEnd + tail.readUInt32BE(countOff) };
      }
      return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Validate a finished MP3 before it is published to the queue.
 *
 * The cache dir lives on a synced Windows drive (9p), where silent I/O
 * failures have produced files with zero-padded holes (observed: 46MB of
 * leading zeros on an otherwise complete file). ffprobe cannot catch that —
 * it estimates duration from file size and reports success — but no player
 * can demux such a file (Chrome: MEDIA_ERR_SRC_NOT_SUPPORTED,
 * "DEMUXER_ERROR_COULD_NOT_OPEN"). Checks:
 *  1. No run of 256KB+ consecutive zero bytes. Valid MP3 frames are
 *     417–480 bytes and start with a 0xFF sync; even silence is framed,
 *     so a run this long is always a hole, never audio.
 *  2. File starts with an ID3 tag or an MP3 frame sync.
 *  3. Has a Xing/Info header. vbrfix -always guarantees one; ffprobe warns
 *     "Estimating duration from bitrate" when the header is missing.
 *  4. Probed duration is finite and, if the caller knows the expected one,
 *     within 10% (min 30s).
 *  5. File size matches the Xing/Info header claim (tag end + "bytes"
 *     field). vbrfix writes an exact count; the 9p-mounted Windows cache
 *     path has merged bytes of a concurrently-written file into a
 *     finished MP3 — hybrids with real audio from two videos that pass
 *     every other check (observed 2026-09-20: 23.8MB of one track spliced
 *     ahead of another track's tail).
 */
async function validateMp3File(filePath: string, expectedDuration: number | null): Promise<{ ok: boolean; reason: string }> {
  const MAX_ZERO_RUN = 256 * 1024;
  try {
    const fd = fs.openSync(filePath, 'r');
    let totalBytes = 0;
    try {
      const CHUNK = 4 * 1024 * 1024;
      const buf = Buffer.alloc(CHUNK);
      let carriedRun = 0;
      let offset = 0;
      let headChecked = false;
      while (true) {
        const n = fs.readSync(fd, buf, 0, CHUNK, offset);
        if (n === 0) break;
        totalBytes += n;
        if (!headChecked) {
          headChecked = true;
          const isId3 = buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33; // "ID3"
          const isFrameSync = buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0;
          if (!isId3 && !isFrameSync) {
            return { ok: false, reason: `no ID3 tag or frame sync at file start (head: ${buf.slice(0, 4).toString('hex')})` };
          }
        }
        let run = carriedRun;
        for (let i = 0; i < n; i++) {
          if (buf[i] === 0) {
            if (++run > MAX_ZERO_RUN) {
              return { ok: false, reason: `zero-hole: ${run >> 10}KB+ of consecutive zero bytes` };
            }
          } else {
            run = 0;
          }
        }
        carriedRun = run;
        offset += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (totalBytes === 0) return { ok: false, reason: 'empty file' };

    let stdout: string, stderr: string;
    try {
      ({ stdout, stderr } = await safeExec(
        'ffprobe',
        ['-v', 'warning', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
        `ffprobe validate ${path.basename(filePath)}`
      ));
    } catch (err) {
      return { ok: false, reason: `ffprobe failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    const duration = parseFloat(stdout.trim());
    if (isNaN(duration) || duration <= 0) {
      return { ok: false, reason: `ffprobe duration invalid: "${stdout.trim()}"` };
    }
    if (/estimating duration from bitrate/i.test(stderr)) {
      return { ok: false, reason: 'missing Xing/Info header (vbrfix output not applied?)' };
    }
    if (expectedDuration && expectedDuration > 0) {
      const tolerance = Math.max(30, expectedDuration * 0.1);
      if (Math.abs(duration - expectedDuration) > tolerance) {
        return { ok: false, reason: `duration mismatch: probed ${duration.toFixed(1)}s vs expected ${expectedDuration.toFixed(1)}s` };
      }
    }
    const claim = readMp3HeaderClaim(filePath);
    if (claim) {
      const tolerance = Math.max(4096, Math.floor(claim.claimedSize * 0.005));
      if (Math.abs(totalBytes - claim.claimedSize) > tolerance) {
        return { ok: false, reason: `size/header mismatch: file is ${totalBytes}B but Xing header claims ${claim.claimedSize}B (truncated or I/O-path merge)` };
      }
    }
    return { ok: true, reason: '' };
  } catch (err) {
    return { ok: false, reason: `validation error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The subset of index fields the progress overlay cares about. */
interface IndexEntry {
  videoId: string;
  watched: boolean;
  ignored: boolean;
  progress: number;
  duration: number | null;
}

/** One entry of progress.json: what is still in the queue, and how far into it. */
interface ProgressEntry {
  videoId: string;
  progress: number;
}

// A gateway member name as it may arrive in X-User — the exact shape the
// gateway's own progress alias matches (gen-conf), so nginx and this handler
// can never name different per-member files. hubdb mints names that fit
// (USERNAME_RE), and nothing looser may become a filename here.
const MEMBER_USER_RE = /^[a-z0-9_.-]{1,40}$/;

// Returns the in-queue progress list it just wrote, so a caller that knows who
// asked can mirror it into that member's own progress file. null on failure:
// a mirror must never clear a member's file because a regeneration threw.
async function updateIndexFile(): Promise<ProgressEntry[] | null> {
  try {
    console.log(`📋 Updating ${INDEX_JSON_PATH} (atomic write)`);

    const videos = await prisma.video.findMany({
      where: { ignored: false },
      // Stable ordering: publishedAt desc, then videoId asc to break ties
      // deterministically. Without the tie-breaker, videos sharing a
      // publishedAt (batched imports, grabby cluster timestamps) are returned
      // in a different order on every regeneration, so the index — and thus
      // the playlist — looks inconsistent across refreshes.
      orderBy: [{ publishedAt: 'desc' }, { videoId: 'asc' }],
      include: { channel: true }
    });

    const playlist: any[] = [];

    for (const v of videos) {
      const folder = path.join(CACHE_DIR, v.videoId);
      const jsonPath = path.join(folder, `${v.videoId}.json`);

      // Self-heal: drop grabby items whose MP3 is gone. Grabby MP3s are
      // pre-downloaded, so a missing file means the track was deleted (mid-harvest
      // here, or via the GrabbyTube UI). The stale DB row is removed too so it
      // can't be reconditioned back into the mix on the next harvest.
      if (v.isGrabby) {
        if (!fs.existsSync(path.join(folder, `${v.videoId}.mp3`))) {
          console.log(`🗑️ [Index] Dropping defunct grabby item: ${v.videoId} (no MP3)`);
          await prisma.video.deleteMany({ where: { videoId: v.videoId, isGrabby: true } });
          continue;
        }
      }

      let meta: any = { ...v }; // fallback from DB

      if (fs.existsSync(jsonPath)) {
        try {
          const fileMeta = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
          meta = { ...meta, ...fileMeta }; // prefer rich per-item JSON
        } catch (e) {
          console.warn(`⚠️ Could not read ${v.videoId}.json, using DB fallback`);
        }
      }

      // publishedAt is DB-authoritative for ALL items: it is this index's sort
      // key and the input to backend logic (auto-purge, grabby clustering).
      // The per-item JSON can carry a diverged time (e.g. a re-import that
      // wrote a fresh timestamp into the file while the DB kept the original) —
      // letting it override here makes the displayed order violate the file
      // order. (Grabby files carry the original YouTube date; the DB holds
      // the cluster time — covered by the same pin.)
      meta.publishedAt = v.publishedAt;

      // Paths are relative to CACHE_DIR — keep the media-mount prefix for nginx.
      // Unset HUB_URL_PREFIX makes MEDIA_PREFIX plain /cache, i.e. today's form;
      // under the hub it is /l/<slug>/cache, so the SPA (served at /l/<slug>/)
      // gets root-absolute media URLs that resolve at its own mount instead of
      // trusting <base href>. The guard accepts BOTH the bare /cache/ form —
      // which DB rows and per-item JSON keep, being filesystem paths — and an
      // already-prefixed value, so a bare path is still normalized and nothing
      // is ever mounted twice. FrogRock reads this same file straight off disk
      // and strips the mount prefix again in its normalizePath.
      if (meta.thumbnailPath && !meta.thumbnailPath.startsWith('http')) {
        if (!meta.thumbnailPath.startsWith(`${MEDIA_PREFIX}/`)) {
          meta.thumbnailPath = `${MEDIA_PREFIX}/${v.videoId}/${path.basename(meta.thumbnailPath)}`;
        }
      }
      if (meta.audioPath) {
        meta.audioPath = `${MEDIA_PREFIX}/${v.videoId}/${v.videoId}.mp3`;
      }

      playlist.push(meta);
    }

    // ── progress.json: the only file that churns during playback ──
    // In-queue items (matches the frontend's getQueueVideos: !watched &&
    // !ignored) with partial progress — usually 0–3 items, a few hundred
    // bytes. Duration unknown → can't judge "max", so include it.
    const progressList = playlist
      .filter((m: IndexEntry) => !m.watched && !m.ignored && (m.progress || 0) > 0 &&
        (m.duration == null || m.duration <= 0 || m.progress < m.duration))
      .map((m: IndexEntry) => ({ videoId: m.videoId, progress: m.progress }));

    // ── index.json: zero the progress ──
    // Live progress lives in progress.json, so index.json stays byte-stable
    // between real state changes and 304s while a track plays.
    for (const m of playlist) m.progress = 0;

    writeIfChanged(INDEX_JSON_PATH, INDEX_TEMP_PATH,
      JSON.stringify(playlist, null, 2), `index.json (${playlist.length} items)`);
    writeIfChanged(PROGRESS_JSON_PATH, PROGRESS_TEMP_PATH,
      JSON.stringify(progressList, null, 2), `progress.json (${progressList.length} items)`);
    return progressList;
  } catch (err: any) {
    console.error(`❌ Failed to update playlist.json: ${err.message}`);
    // Nothing trustworthy to hand a caller that would mirror it per member.
    return null;
  }
}

/**
 * Atomically write `content` to `destPath` via `tempPath`, skipping when the
 * existing file is byte-identical. A no-op rewrite would still bump
 * inode/mtime and change nginx's ETag, turning every unchanged regeneration
 * into a full 200 re-download instead of a free 304 revalidation.
 */
export function writeIfChanged(destPath: string, tempPath: string, content: string, label: string): void {
  if (fs.existsSync(destPath) && fs.readFileSync(destPath, 'utf-8') === content) {
    console.log(`📋 ${label} unchanged — skipping write`);
    return;
  }
  fs.writeFileSync(tempPath, content, 'utf-8');
  fs.renameSync(tempPath, destPath);
  console.log(`✅ ${label} updated`);
}

/**
 * Mirror `progressList` into this gateway member's own progress file — the
 * multi-device guarantee. The gateway aliases GET/PUT `cache/progress.json` to
 * `progress-<X-User>.json` using the username its gate resolved, so a member's
 * browser reads exactly the file this writes: two members of one partition, or
 * one user's phone and car, never overwrite each other's resume point. A
 * direct loopback request carries no X-User, so no extra file is written and
 * the single progress.json remains the whole story (standalone behaviour).
 * A per-member temp path keeps two members' writes independent of each other.
 */
function writeMemberProgress(userHeader: string | string[] | undefined, progressList: ProgressEntry[]): void {
  const user = typeof userHeader === 'string' ? userHeader : '';
  // Anything that is not a hubdb-shaped name (absent, or spoofed straight in
  // from a client that bypassed the gate) simply gets the shared file.
  if (!MEMBER_USER_RE.test(user)) return;
  writeIfChanged(
    path.join(CACHE_DIR, `progress-${user}.json`),
    path.join(CACHE_DIR, `progress-${user}.tmp.json`),
    JSON.stringify(progressList, null, 2),
    `progress-${user}.json (${progressList.length} items)`);
}

export async function isFilteredOutByPubDate(item: any): Promise<boolean> {
  if (item.pubDate) {
    const maxDays = parseInt(await getConfig('maxHarvestDays'));
    let publishedAt = new Date(item.pubDate);
    const ageMs = Date.now() - publishedAt.getTime();
    if (ageMs < 0) publishedAt = new Date();
    if (ageMs / (1000 * 60 * 60) > maxDays * 24) return true;
  }
  return false;
}
export async function isFilteredOutByDuration(item: any, channel?: any): Promise<boolean> {
  if (item.duration) {
    const durationFilterEnabled = (await getConfig('durationFilterEnabled')) === 'true';
    const globalMin = parseInt(await getConfig('minDurationMinutes'));
    const globalMax = parseInt(await getConfig('maxDurationMinutes'));

    // Per-channel overrides: null = use global, set = override that field
    const channelMin = channel?.minDuration ?? globalMin;
    const channelMax = channel?.maxDuration ?? globalMax;
    const hasChannelOverride = channel?.minDuration != null || channel?.maxDuration != null;
    const enabled = hasChannelOverride || durationFilterEnabled;

    if (enabled) {
      const durMinutes = (item.duration || 0) / 60;
      if (durMinutes < channelMin || durMinutes > channelMax) {
        return true;
      }
    }
  }
  return false;
}


export async function ignoreVideo(videoInfo: {
  videoId: string;
  channelId: string;
  title?: string;
  pubDate?: Date | string | null;
  duration?: number;
  [key: string]: any;
}): Promise<void> {
  const { videoId, channelId, title, pubDate, duration } = videoInfo;

  if (!videoId?.trim() || !channelId?.trim()) {
    console.warn(`⚠️ [ignoreVideo] Missing videoId or channelId`);
    return;
  }

  console.log(`🛡️ [ignoreVideo] Processing ignore request for ${videoId}`);

  try {
    const existing = await prisma.video.findUnique({ where: { videoId } });

    if (existing) {
      if (existing.ignored) {
        console.log(`ℹ️ [ignoreVideo] ${videoId} is already marked ignored`);
      } else {
        await prisma.video.update({
          where: { videoId },
          data: { ignored: true }
        });
        console.log(`✅ [ignoreVideo] Updated existing video → ignored: true (${videoId})`);
      }
    } else {
      let publishedAt: Date;
      if (pubDate) {
        publishedAt = new Date(pubDate);
        if (isNaN(publishedAt.getTime())) publishedAt = new Date();
      } else {
        publishedAt = new Date();
      }

      await prisma.video.create({
        data: {
          videoId,
          channelId,
          title: (title || 'Untitled (Ignored)').trim(),
          publishedAt,
          duration: duration || null,
          thumbnailPath: null,
          audioPath: '',
          ignored: true,
        }
      });
      console.log(`✅ [ignoreVideo] Created new ignored record for ${videoId}`);
    }

    const videoDir = path.join(CACHE_DIR, videoId);
    if (fs.existsSync(videoDir)) {
      try {
        fs.rmSync(videoDir, { recursive: true, force: true });
        await updateIndexFile();
        console.log(`🗑️ [ignoreVideo] Deleted cache folder for ignored video: ${videoId}`);
      } catch (err: any) {
        console.warn(`⚠️ [ignoreVideo] Could not delete cache folder ${videoId}: ${err.message}`);
      }
    }

    const currentVideoId = await getConfig('currentVideoId');
    if (currentVideoId === videoId) {
      await setConfig('currentVideoId', '');
      console.log(`🧹 [ignoreVideo] Cleared currentVideoId (was ignored)`);
    }

    await updateIndexFile();
    
  } catch (err: any) {
    console.error(`❌ [ignoreVideo] Failed to ignore ${videoId}: ${err.message}`);
  }
}

// === SESSION GATE (ytcookies) ===
// ytcookies writes the shared cookie file's liveness next to it. While the
// session is dead, harvesting only burns yt-dlp runs against dead cookies
// (worse for keeping a session alive) and every write-back refreshes the
// file's mtime, delaying ytcookies' re-seed after a re-sign-in. Missing or
// stale file (ytcookies container down) means "don't gate".
// COOKIE_SESSION_STATE relocates the state file to wherever THIS process's
// cookie jar lives (a multi-tenant host gives each partition its own jar, and
// the exporter writes each jar's liveness beside it); unset ⇒ the compose
// mount, i.e. every standalone deployment. Reading a hardcoded mount that
// does not exist is not "unknown", it is a silently unenforced gate.
export interface SessionState { state: string; ts: number | null; fresh: boolean }

function sessionStateFile(): string {
  return (process.env.COOKIE_SESSION_STATE || '').trim() || '/shared-cookies/session-state.json';
}

const SESSION_STATE_MAX_AGE_MS = 30 * 60 * 1000; // probes run every ~10.5 min
let lastSessionGateSkipLog = 0;

/**
 * The vault's own verdict about its session, read on every call (the path and
 * the age window are env facts, so a reconfiguration takes effect without a
 * restart). ONE reader for both consumers — the harvest gate below and the
 * harvest tab's badge — because a badge that reads "unknown" while the gate
 * quietly never fires is exactly the failure this function exists to prevent.
 * `fresh` distinguishes a verdict from the absence of one: a file with no
 * usable timestamp (missing, torn, or older than the probe interval) means
 * nothing gated, and the badge says "session status unknown".
 */
export function readSessionState(file: string = sessionStateFile()): SessionState {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const ts: number | null = typeof parsed?.ts === 'number' ? parsed.ts : null;
    return {
      state: typeof parsed?.state === 'string' ? parsed.state : 'unknown',
      ts,
      fresh: ts !== null && Date.now() - ts * 1000 <= SESSION_STATE_MAX_AGE_MS,
    };
  } catch {
    // No state file at all (no vault in this deployment, or its container is
    // down): not a verdict, so nothing gates.
    return { state: 'unknown', ts: null, fresh: false };
  }
}

/** Harvest may run unless the vault said "down" and said it RECENTLY. */
export function sessionGateOpen(): boolean {
  const session = readSessionState();
  return !session.fresh || session.state === 'up';
}


// === HARVESTER ===
/**
 * One full harvest round. Exported because the cron has no route and swallows
 * rejections: T2 §20 needs to drive a round from outside and then ask the only
 * question the lock fix is about — is the NEXT round still allowed to run?
 */
export async function harvestAndPurge() {
  if (isHarvesting) {
    console.log(`⏳ [${logTimestamp()}] Harvest already running — skipping`);
    return;
  }
  if (isImporting) {
    console.log(`⏳ [${logTimestamp()}] Import in progress — skipping harvest`);
    return;
  }

  if (!sessionGateOpen()) {
    if (Date.now() - lastSessionGateSkipLog > 10 * 60 * 1000) {
      lastSessionGateSkipLog = Date.now();
      console.log(`⏸️ [${logTimestamp()}] Cookie session dead (ytcookies state file) — skipping harvest round`);
    }
    return;
  }

  try {
    // The lock is taken as the FIRST act inside the try so that from the moment
    // it exists, the `finally` that releases it is already armed. Taking it here
    // and entering the try on a later line left a window — and, more importantly,
    // the release sits in a `finally` whose own first statement was an unguarded
    // `fs.unlinkSync` (see `deleteTempCookiesFile`): a throw from THAT line
    // propagated out of the function before `isHarvesting = false` ever ran.
    // node-cron swallows the rejection (`Task.execute` emits `task-failed` and
    // nothing listens), so the process stayed up and the flag stayed true: every
    // later 5-min harvest logged "already running — skipping" forever, with the
    // import route refusing for the same reason, i.e. a queue frozen permanently
    // after a one-second disk/socket hiccup.
    isHarvesting = true;

    harvestStatus = {
      isRunning: true,
      startTime: new Date().toISOString(),
      activeItems: [],
      processedVideos: 0,
      totalVideosThisRun: 0,
      channelsProcessed: 0,
      totalChannels: 0,
      scrapeFailures: 0,
      lastUpdate: new Date().toISOString()
    };

    console.log(`\n🔄 [${logTimestamp()}] === HARVEST START ===`);
    await cleanupCorruptedFolders();
    await backfillChannelOrders();

    await deleteTempCookiesFile();
    await writeTempCookiesFile();

    if (UseAlternateListGetterMethod) {
      UseAlternateListGetterMethod = false;
    }
    else if (!UseAlternateListGetterMethod) {
      UseAlternateListGetterMethod = true;
    }

    const maxDays = parseInt(await getConfig('maxHarvestDays'));
    const preferredBitrate = parseInt(await getConfig('preferredBitrate'));
    const preferredMono = (await getConfig('preferredMono')) === 'true';
    const autoPurgeDays = parseInt(await getConfig('autoPurgeDays'));

    // NEW: X videos per Y hours rate limit (shipped default: ON, 2 videos per 6 h)
    const limitEnabled = (await getConfig('limitEnabled')) === 'true';
    const limitVideos = parseInt(await getConfig('limitVideos'));
    const limitHours = parseInt(await getConfig('limitHours'));

    // NEW: DB-backed global duration filter (shipped default: ON, 15–720 minutes)
    const durationFilterEnabled = (await getConfig('durationFilterEnabled')) === 'true';
    const minDurationMinutes = parseInt(await getConfig('minDurationMinutes'));
    const maxDurationMinutes = parseInt(await getConfig('maxDurationMinutes'));

    const channels = await prisma.channel.findMany({ where: { active: true }, orderBy: { order: 'asc' } });
    // Skip channels with invalid channel IDs (URLs, handles, etc.)
    const validChannels = channels.filter(ch => ch.channelId.startsWith('UC'));
    if (channels.length !== validChannels.length) {
      const invalid = channels.filter(ch => !ch.channelId.startsWith('UC'));
      console.warn(`⚠️ Skipping ${invalid.length} channel(s) with invalid channelId: ${invalid.map(c => c.channelId.substring(0, 40)).join(', ')}`);
    }
    harvestStatus.totalChannels = validChannels.length;

    const queue = [...validChannels];
    const running: Promise<void>[] = [];

    while (queue.length > 0 || running.length > 0) {
      while (running.length < MAX_CONCURRENT_CHANNELS && queue.length > 0) {
        const currentChannel = queue.shift()!;

        // === CHANNEL-LEVEL RATE LIMIT (skip entire channel if already at limit) ===
        if (limitEnabled) {
          const cutoff = new Date(Date.now() - limitHours * 60 * 60 * 1000);
          const recentCount = await prisma.video.count({
            where: {
              channelId: currentChannel.channelId,
              ignored: false,
              createdAt: { gte: cutoff }
            }
          });

          if (recentCount >= limitVideos) {
            console.log(`⏭️ [Rate Limit ${limitVideos}/${limitHours}h] Skipping entire channel "${currentChannel.title}" (${currentChannel.channelId}) — already ${recentCount} videos in last ${limitHours} hours`);
            harvestStatus.channelsProcessed++;
            harvestStatus.lastUpdate = new Date().toISOString();
            continue;
          }
        }

        harvestStatus.activeItems.push({
          channelId: currentChannel.channelId,
          channelTitle: currentChannel.title,
          videoId: null,
          videoTitle: null,
          action: currentChannel.ignoreScrapeDone ? 'Fetching RSS' : 'Ignore Sweep',
          startedAt: new Date().toISOString()
        });
        harvestStatus.lastUpdate = new Date().toISOString();

        const promise = (async () => {
          try {
            if (!currentChannel.ignoreScrapeDone) {
              const activeItem = harvestStatus.activeItems.find(i => i.channelId === currentChannel.channelId);
              if (activeItem) activeItem.action = 'Ignore Sweep';
              harvestStatus.lastUpdate = new Date().toISOString();

              await performIgnoreSweep(currentChannel.channelId);
            }

            const { items } = await getRssFeedWithCache(currentChannel.channelId);


            
            harvestStatus.totalVideosThisRun += items.length;

            const candidateIds = items.map(item => item.videoId).filter(Boolean);
            const existingIds = new Set(
              (await prisma.video.findMany({
                where: { videoId: { in: candidateIds } },
                select: { videoId: true }
              })).map((v: { videoId: string }) => v.videoId)
            );

            const newVideosToInsert: any[] = [];
            let downloadedThisRun = 0;

            let recentCount: number = 0
            if (limitEnabled) {
              const cutoff = new Date(Date.now() - limitHours * 60 * 60 * 1000);
              recentCount = await prisma.video.count({
                where: {
                  channelId: currentChannel.channelId,
                  ignored: false,
                  createdAt: { gte: cutoff }
                }
              });
            }
            for (const item of items) {
              const videoId = item.videoId || '';
              if (!videoId || existingIds.has(videoId)) continue;

              if (limitEnabled) {
                if (recentCount + downloadedThisRun >= limitVideos) {
                  console.log(`⏹️ [Rate Limit ${limitVideos}/${limitHours}h] Reached limit for channel "${currentChannel.title}" (${recentCount + downloadedThisRun}/${limitVideos} total) — stopping further downloads for this channel`);
                  break;
                }
              }

              const item2 = {
                videoId: item.videoId,
                channelId: currentChannel.channelId,
                title: item.title || '',
                pubDate: item.pubDate || new Date(),
                duration: item.duration || 0
              };
              if (await isFilteredOutByPubDate(item) || await isFilteredOutByDuration(item, currentChannel)) {
                await ignoreVideo(item2);
                continue;
              }

              let meta = await fillMissingMetadata(item);
              
              if (!meta.res) {
                const errorMsg = String(meta.err?.message ?? meta.err ?? '').toLowerCase();
                if (errorMsg.includes('members-only content')) {
                  await ignoreVideo(item2);
                } else if (!errorMsg) {
                  // Command succeeded but metadata is incomplete (e.g. empty
                  // timestamp) — without this line the item would be retried
                  // every cycle with zero logging (the "missed content" blind spot).
                  console.log(`⏭️ [${item.videoId}] Incomplete metadata (duration=${item.duration ?? '—'}, pubDate=${item.pubDate ?? '—'}) — will retry next cycle`);
                }
                continue;
              }
              if (item.VODFuture) {
                // Live / upcoming streams only — genuinely not downloadable.
                // `post_live` is intentionally NOT blocked here (see the
                // VODFuture assignment in fillMissingMetadata); it falls
                // through to the download attempt, which is the real
                // availability check and retries next cycle if not ready.
                console.log(`⏭️ [${item.videoId}] ${item.liveStatus} — not downloadable yet, will retry next cycle`);
                continue;
              }

              if (await isFilteredOutByPubDate(item) || await isFilteredOutByDuration(item, currentChannel)) {
                await ignoreVideo({ ...item2, duration: item.duration || 0 });
                continue;
              }

              let publishedAt = new Date(item.pubDate);

              let videoInfo: any = {
                videoId,
                channelId: currentChannel.channelId,
                title: item.title || 'Untitled',
                author: currentChannel.title || 'Unknown Channel',
                publishedAt,
                duration: item.duration ? Number(item.duration) : undefined,
              };

              const activeItem = harvestStatus.activeItems.find(i => i.channelId === currentChannel.channelId);
              if (activeItem) {
                activeItem.videoId = videoId;
                activeItem.videoTitle = item.title || videoId;
                activeItem.action = 'Downloading';
                harvestStatus.lastUpdate = new Date().toISOString();
              }

              const success = await downloadAndProcessVideo(
                videoInfo,
                item.link || `https://www.youtube.com/watch?v=${videoId}`,
                preferredBitrate,
                preferredMono,
                (newStatus) => {
                  if (activeItem) {
                    activeItem.action = newStatus;
                    harvestStatus.lastUpdate = new Date().toISOString();
                  }
                }
              );

              if (success) {
                downloadedThisRun++;
                const videoDir = path.join(CACHE_DIR, videoId);
                const audioPath = path.join(videoDir, `${videoId}.mp3`);

                let thumbnailPath: string | null = null;
                try {
                  const files = fs.readdirSync(videoDir);
                  const thumbFile = files.find(f => f.endsWith('-small.webp')) || files.find(f => /\.(jpe?g|webp|png)$/i.test(f));
                  if (thumbFile) thumbnailPath = `/cache/${videoId}/${thumbFile}`;
                } catch (e) { }

                const duration = await getAudioDuration(audioPath) || undefined;

                videoInfo.thumbnailPath = thumbnailPath;
                videoInfo.audioPath = audioPath;
                videoInfo.duration = duration;

                const jsonPath = path.join(videoDir, `${videoId}.json`);
                try {
                  fs.writeFileSync(jsonPath, JSON.stringify(videoInfo, null, 2), 'utf-8');
                  console.log(`📄 Wrote ${videoId}.json with metadata`);
                } catch (e) {
                  console.error(`Failed to write ${videoId}.json`);
                }

                delete (videoInfo as any).author;
                newVideosToInsert.push(videoInfo);
              }
            }

            if (newVideosToInsert.length > 0) {
              await prisma.video.createMany({ data: newVideosToInsert });
              harvestStatus.processedVideos += newVideosToInsert.length;
              await updateIndexFile();
              console.log(`   ✅ Batch inserted ${newVideosToInsert.length} videos for ${currentChannel.title}`);
            }

          } catch (err: any) {
            console.error(`   ❌ Error processing channel ${currentChannel.title}: ${err.message}`);
          } finally {
            harvestStatus.activeItems = harvestStatus.activeItems.filter(i => i.channelId !== currentChannel.channelId);
            harvestStatus.channelsProcessed++;
            harvestStatus.lastUpdate = new Date().toISOString();
          }
        })();

        running.push(promise);
        promise.finally(() => {
          const idx = running.indexOf(promise);
          if (idx > -1) running.splice(idx, 1);
        });
      }

      if (running.length > 0) await Promise.race(running);
      await yieldToEventLoop();
    }

    harvestStatus.activeItems = [];

    // === DISTRIBUTE GRABBY ITEMS (after harvest, before auto-purge) ===
    try {
      await distributeGrabbyItems();
    } catch (err: any) {
      console.error(`🚨 [ShuffleBag] Error distributing grabby items: ${err.message}`);
    }

    // === AUTO-PURGE (skip grabby items) ===
    const cutoff = new Date(Date.now() - autoPurgeDays * 24 * 60 * 60 * 1000);
    const oldVideos: Video[] = await prisma.video.findMany({
      where: { publishedAt: { lt: cutoff }, ignored: false, protected: false, isGrabby: false }
    });
    
    for (const video of oldVideos) {
      const dir = path.join(CACHE_DIR, video.videoId);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      await prisma.video.delete({ where: { videoId: video.videoId } });
    }
    if (oldVideos.length > 0) {
      await updateIndexFile();
    }
    
    const currentVideoId = await getConfig('currentVideoId');
    if (currentVideoId && oldVideos.some(v => v.videoId === currentVideoId)) {
      await setConfig('currentVideoId', '');
      console.log(`🧹 Cleared currentVideoId because it was auto-purged`);
    }
  } catch (err: any) {
    console.error(`🚨 Unexpected error in harvest: ${err.message}`);
  } finally {
    await deleteTempCookiesFile();

    isHarvesting = false;
    harvestStatus.isRunning = false;
    harvestStatus.activeItems = [];
    harvestStatus.lastUpdate = new Date().toISOString();
    const roundMs = harvestStatus.startTime ? Date.now() - Date.parse(harvestStatus.startTime) : 0;
    const degraded = harvestStatus.scrapeFailures > 0
      ? ` ⚠️ ${harvestStatus.scrapeFailures} scrape(s) FAILED (timeout/error) — discovery degraded, not empty`
      : '';
    console.log(`📊 [${logTimestamp()}] Round: ${harvestStatus.channelsProcessed}/${harvestStatus.totalChannels} channels, ${harvestStatus.totalVideosThisRun} videos seen, ${harvestStatus.processedVideos} inserted in ${Math.round(roundMs / 1000)}s${degraded}`);
    console.log(`🏁 [${logTimestamp()}] === HARVEST FINISHED ===\n`);
  }
}

// ====================== API ROUTES ======================

// === HARVEST STATUS ===
// The same reader the harvest gate uses, so the badge can never disagree
// with what harvest actually did.
app.get('/api/harvest-status', (_, res) => {
  res.json({ ...harvestStatus, session: readSessionState() });
});

app.get('/api/config', async (_, res) => {
  const maxHarvestDays = await getConfig('maxHarvestDays');
  const preferredBitrate = await getConfig('preferredBitrate');
  const preferredMono = await getConfig('preferredMono');
  const autoPurgeDays = await getConfig('autoPurgeDays');
  const userAgent = await getConfig('userAgent');
  // The badge must answer "does harvest have cookies?", which in the hub means the
  // vault's exported jar (COOKIES_FILE), not the `cookies` config row — that row is
  // only what a standalone install uploaded. Reading the row alone showed "No
  // cookies loaded" while every scrape ran with a real jar.
  const cookieContent = await getCookies();
  const cookieFileInUse = effectiveCookiesFile();

  const limitEnabled = await getConfig('limitEnabled');
  const limitVideos = await getConfig('limitVideos');
  const limitHours = await getConfig('limitHours');
  const currentVideoId = await getConfig('currentVideoId');

  const alternativeMetadataEnabled = await getConfig('alternativeMetadataEnabled');
  const scrapeVideosTab = await getConfig('scrapeVideosTab');
  const scrapeStreamsTab = await getConfig('scrapeStreamsTab');
  const scrapeShortsTab = await getConfig('scrapeShortsTab');

  // NEW: DB-backed global duration filter
  const durationFilterEnabled = await getConfig('durationFilterEnabled');
  const minDurationMinutes = await getConfig('minDurationMinutes');
  const maxDurationMinutes = await getConfig('maxDurationMinutes');

  // NEW: GrabbyTube shufflebag mix
  const grabbyMixEnabled = await getConfig('grabbyMixEnabled');
  const grabbyMixRatio = await getConfig('grabbyMixRatio');
  const grabbyClusterMaxSize = await getConfig('grabbyClusterMaxSize');

  res.json({
    maxHarvestDays: parseInt(maxHarvestDays),
    preferredBitrate: parseInt(preferredBitrate),
    preferredMono: preferredMono === 'true',
    autoPurgeDays: parseInt(autoPurgeDays),
    userAgent,
    hasCookies: !!cookieContent.trim() || cookieFileInUse !== null,
    lastPlayedVideoId: currentVideoId || null,
    limitEnabled: limitEnabled === 'true',
    limitVideos: parseInt(limitVideos),
    limitHours: parseInt(limitHours),
    alternativeMetadataEnabled: alternativeMetadataEnabled === 'true',
    scrapeVideosTab: scrapeVideosTab === 'true',
    scrapeStreamsTab: scrapeStreamsTab === 'true',
    scrapeShortsTab: scrapeShortsTab === 'true',
    // NEW duration filter fields
    durationFilterEnabled: durationFilterEnabled === 'true',
    minDurationMinutes: parseInt(minDurationMinutes),
    maxDurationMinutes: parseInt(maxDurationMinutes),
    // NEW GrabbyTube shufflebag mix
    grabbyMixEnabled: grabbyMixEnabled === 'true',
    grabbyMixRatio: parseInt(grabbyMixRatio),
    grabbyClusterMaxSize: parseInt(grabbyClusterMaxSize)
  });
});

app.post('/api/config', async (req, res) => {
  const { maxHarvestDays, preferredBitrate, preferredMono, autoPurgeDays, userAgent, cookies,
    limitEnabled, limitVideos, limitHours,
    alternativeMetadataEnabled, scrapeVideosTab, scrapeStreamsTab, scrapeShortsTab,
    // NEW duration filter
    durationFilterEnabled, minDurationMinutes, maxDurationMinutes,
    // NEW GrabbyTube shufflebag mix
    grabbyMixEnabled, grabbyMixRatio, grabbyClusterMaxSize } = req.body;

  if (maxHarvestDays !== undefined) await setConfig('maxHarvestDays', String(maxHarvestDays));
  if (preferredBitrate !== undefined) await setConfig('preferredBitrate', String(preferredBitrate));
  if (preferredMono !== undefined) await setConfig('preferredMono', String(preferredMono));
  if (autoPurgeDays !== undefined) await setConfig('autoPurgeDays', String(autoPurgeDays));
  if (userAgent !== undefined) await setConfig('userAgent', userAgent);
  if (cookies !== undefined) await setConfig('cookies', cookies);

  if (limitEnabled !== undefined) await setConfig('limitEnabled', String(limitEnabled));
  if (limitVideos !== undefined) await setConfig('limitVideos', String(limitVideos));
  if (limitHours !== undefined) await setConfig('limitHours', String(limitHours));

  if (alternativeMetadataEnabled !== undefined) await setConfig('alternativeMetadataEnabled', String(alternativeMetadataEnabled));
  if (scrapeVideosTab !== undefined) await setConfig('scrapeVideosTab', String(scrapeVideosTab));
  if (scrapeStreamsTab !== undefined) await setConfig('scrapeStreamsTab', String(scrapeStreamsTab));
  if (scrapeShortsTab !== undefined) await setConfig('scrapeShortsTab', String(scrapeShortsTab));

  // NEW duration filter config
  if (durationFilterEnabled !== undefined) await setConfig('durationFilterEnabled', String(durationFilterEnabled));
  if (minDurationMinutes !== undefined) await setConfig('minDurationMinutes', String(minDurationMinutes));
  if (maxDurationMinutes !== undefined) await setConfig('maxDurationMinutes', String(maxDurationMinutes));

  // NEW GrabbyTube shufflebag mix config
  if (grabbyMixEnabled !== undefined) await setConfig('grabbyMixEnabled', String(grabbyMixEnabled));
  if (grabbyMixRatio !== undefined) await setConfig('grabbyMixRatio', String(grabbyMixRatio));
  if (grabbyClusterMaxSize !== undefined) await setConfig('grabbyClusterMaxSize', String(grabbyClusterMaxSize));

  res.json({ success: true });
});

app.post('/api/cookies', (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: 'No cookies.txt file uploaded' });

  const content = req.file.buffer.toString('utf-8');
  setConfig('cookies', content).then(() => {
    console.log(`✅ cookies.txt uploaded and saved (${content.length} characters)`);
    res.json({ success: true });
  });
});

app.get('/api/channels', async (_, res) => {
  const channels = await prisma.channel.findMany({ orderBy: { order: 'asc' } });
  res.json(channels);
});

app.patch('/api/channels/:channelId/active', async (req, res) => {
  if (!isIdSegment(req.params.channelId)) return res.status(400).json({ error: 'Bad channel id' });
  const { active } = req.body as { active: boolean };
  await prisma.channel.update({
    where: { channelId: req.params.channelId },
    data: { active }
  });
  console.log(`${active ? '✅' : '⏸️'} [CHANNEL] ${req.params.channelId} → active=${active}`);
  res.json({ success: true });
});

app.patch('/api/channels/:channelId/duration', async (req, res) => {
  const { minDuration, maxDuration } = req.body as { minDuration: number | null; maxDuration: number | null };
  if (!isIdSegment(req.params.channelId)) return res.status(400).json({ error: 'Bad channel id' });
  const data: { minDuration?: number | null; maxDuration?: number | null } = {};
  if (minDuration !== undefined) data.minDuration = minDuration;
  if (maxDuration !== undefined) data.maxDuration = maxDuration;
  if (Object.keys(data).length === 0) return res.status(400).json({ success: false, error: 'No fields to update' });
  const result = await prisma.channel.update({
    where: { channelId: req.params.channelId },
    data,
  });
  console.log(`⏱️ [CHANNEL] ${req.params.channelId} → min=${result.minDuration}, max=${result.maxDuration}`);
  res.json({ success: true });
});

app.post('/api/channels', async (req, res) => {
  let { channelId, title } = req.body;
  // Shape-checked before it can become an RSS cache filename downstream: the
  // title autofetch passes this value to getChannelTitle, whose join is contained
  // too — but a bad id should fail here rather than silently fetch no title.
  if (!isIdSegment(channelId)) return res.status(400).json({ error: 'Bad channel id' });
  const trimmedTitle = (title || '').toString().trim();

  if (!trimmedTitle || trimmedTitle === 'Unknown Channel') {
    console.log(`🔍 Auto-fetching channel title for ${channelId}`);
    title = await getChannelTitle(channelId);
  } else {
    title = trimmedTitle;
  }

  const maxOrder = await prisma.channel.aggregate({ _max: { order: true } });
  const nextOrder = (maxOrder._max.order ?? 0) + 1;

  const channel = await prisma.channel.upsert({
    where: { channelId },
    update: { title },
    create: { channelId, title, order: nextOrder, ignoreScrapeDone: false }
  });

  res.json(channel);
});

// === ROBUST CHANNEL DELETE ENDPOINT ===
app.delete('/api/channels/:channelId', async (req, res) => {
  const channelId = req.params.channelId;
  // The id names a DB row and a file in the RSS cache dir; the unlink is guarded
  // by the containment join there, this test rejects the request early.
  console.log(`🗑️ Deleting channel: ${channelId}`);
  if (!isIdSegment(channelId)) return res.status(400).json({ error: 'Bad channel id' });

  // Protect the GrabbyTube placeholder channels (base + per-artist) from deletion
  if (channelId.startsWith(GRABBY_CHANNEL_ID)) {
    console.log(`🛡️ Refusing to delete GrabbyTube placeholder channel`);
    return res.status(403).json({ error: 'Cannot delete GrabbyTube channel' });
  }

  try {
    const videos = await prisma.video.findMany({
      where: { channelId, isGrabby: false },
      select: { videoId: true }
    });

    const videoIds = videos.map(v => v.videoId);

    for (const videoId of videoIds) {
      const dir = path.join(CACHE_DIR, videoId);
      if (fs.existsSync(dir)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          console.log(`   🗑️ Deleted folder: ${videoId}`);
        } catch (e) {
          console.warn(`   ⚠️ Could not delete folder ${videoId}`);
        }
      }
    }

    const deletedVideos = await prisma.video.deleteMany({
      where: { channelId, isGrabby: false }
    });
    console.log(`   ✅ Deleted ${deletedVideos.count} video records (grabby items preserved)`);

    const currentVideoId = await getConfig('currentVideoId');
    if (currentVideoId && videoIds.includes(currentVideoId)) {
      await setConfig('currentVideoId', '');
      console.log(`   🧹 Cleared stale currentVideoId → ${currentVideoId} (channel deleted)`);
    }

    // Containment, not a test: this channelId is a URL segment, and only the
    // joined-path check is what the path-injection rule accepts as a barrier.
    const rssFile = under(RSS_CACHE_DIR, `${channelId}.xml`);
    if (rssFile !== null && fs.existsSync(rssFile)) {
      try {
        fs.unlinkSync(rssFile);
        console.log(`   🗑️ Deleted RSS cache: ${channelId}.xml`);
      } catch (e) {
        console.warn(`   ⚠️ Could not delete RSS cache`);
      }
    }

    const deletedChannel = await prisma.channel.deleteMany({
      where: { channelId }
    });

    if (deletedChannel.count === 0) {
      console.warn(`   ⚠️ Channel ${channelId} was already deleted or did not exist`);
    } else {
      await updateIndexFile();
      console.log(`✅ Channel ${channelId} fully deleted`);
    }
    
    res.json({
      success: true,
      deletedVideos: deletedVideos.count,
      deletedChannel: deletedChannel.count
    });

  } catch (e: any) {
    console.error(`❌ Failed to delete channel ${channelId}: ${e.message}`);
    res.status(500).json({
      success: false,
      error: e.message
    });
  }
});


// === URL CLASSIFICATION ===

type ImportItemType = 'channel' | 'video';

interface ParsedImportItem {
  type: ImportItemType;
  videoId?: string;
  channelId?: string;
  originalInput: string;
  isHandle?: boolean;
}

function classifyYouTubeUrl(input: string): ParsedImportItem | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Direct channel ID (UC...)
  if (/^UC[A-Za-z0-9_-]{22}$/.test(trimmed)) {
    return { type: 'channel', channelId: trimmed, originalInput: trimmed };
  }

  // Video URL: youtube.com/watch?v=VIDEO_ID
  // The window is bounded because an unbounded one over user-supplied text is what
  // `js/polynomial-redos` flags, and it is measurably quadratic on the input that rule
  // names ("many repetitions of 'youtube.com/watch?'"): the 180 000-character string
  // (the literal repeated 10 000 times) took ~1.1 s and the 360 000-character one (20 000
  // times) ~4.5 s — 4.0x for 2x the text — where `[^\n]{0,512}` took ~16 ms and ~32 ms
  // (median of 3 runs, node 24). 512 characters is 21x the longest `watch?`→`v=` gap in
  // this deployment's own data: the widest gap in the 5 512 watch links found across its
  // 394 cached RSS files is 24 characters (`?is=…&v=`). A query carrying more than 512
  // characters before its `v=` is not a watch URL anyone pasted.
  const watchMatch = trimmed.match(/youtube\.com\/watch\?[^\n]{0,512}v=([A-Za-z0-9_-]{11})/);
  if (watchMatch) {
    return { type: 'video', videoId: watchMatch[1], originalInput: trimmed };
  }

  // Video URL: youtu.be/VIDEO_ID
  const shortMatch = trimmed.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
  if (shortMatch) {
    return { type: 'video', videoId: shortMatch[1], originalInput: trimmed };
  }

  // Video URL: youtube.com/shorts/VIDEO_ID
  const shortsMatch = trimmed.match(/youtube\.com\/shorts\/([A-Za-z0-9_-]{11})/);
  if (shortsMatch) {
    return { type: 'video', videoId: shortsMatch[1], originalInput: trimmed };
  }

  // Channel URL: youtube.com/channel/CHANNEL_ID
  const channelMatch = trimmed.match(/youtube\.com\/channel\/([A-Za-z0-9_-]+)/);
  if (channelMatch) {
    return { type: 'channel', channelId: channelMatch[1], originalInput: trimmed };
  }

  // Channel handle: youtube.com/@HANDLE or youtube.com/c/HANDLE or youtube.com/user/HANDLE
  const handleMatch = trimmed.match(/youtube\.com\/(?:@|c\/|user\/)([A-Za-z0-9_-]+)/);
  if (handleMatch) {
    return { type: 'channel', channelId: handleMatch[1], originalInput: trimmed, isHandle: true };
  }

  // Fallback: treat as channel ID (existing behavior)
  return { type: 'channel', channelId: trimmed, originalInput: trimmed };
}

/** First JSON object line of a `--dump-json` reply. yt-dlp may print several
 *  objects, and its own warnings go to stderr — which `safeExec` keeps separate
 *  from stdout — so the first `{` line is the reply, exactly what the old
 *  `2>/dev/null | head -1` inside the command string selected. */
function firstJsonLine(stdout: string): string | null {
  return stdout.split('\n').map(l => l.trim()).find(l => l.startsWith('{')) ?? null;
}

// Resolve @handle, /c/name, /user/name to actual UC... channel ID using yt-dlp.
// Probes the channel page, then falls back to listing videos to find a real UC... ID.
async function resolveChannelHandle(handle: string): Promise<string | null> {
  const normalized = handle.startsWith('@') ? handle : '@' + handle;
  const url = `https://www.youtube.com/${normalized}`;

  // Strategy 1: probe the channel page for channel_id / uploader_url
  try {
    const args = [...await ytDlpBaseArgs(), '--skip-download', '--dump-json', url];
    const { stdout } = await safeExec(YTDLP_EXECUTABLE, args, `resolve handle ${normalized}`);
    const info = JSON.parse(firstJsonLine(stdout) ?? '');

    // Extract UC... from any available field
    const extracted = extractChannelId(info);
    if (extracted) return extracted;

    // channel_id might be the handle itself — not useful
    if (info.channel_id && info.channel_id.startsWith('UC')) return info.channel_id;
  } catch {
    console.warn(`[resolveChannelHandle] Strategy 1 failed for ${normalized}`);
  }

  // Strategy 2: list channel videos and grab channel_id from the first video
  try {
    const playlistUrl = `https://www.youtube.com/${normalized}/videos`;
    const args = [...await ytDlpBaseArgs(), '--flat-playlist', '--dump-json', playlistUrl];
    const { stdout } = await safeExec(YTDLP_EXECUTABLE, args, `resolve handle via playlist ${normalized}`);
    const videoInfo = JSON.parse(firstJsonLine(stdout) ?? '');
    const extracted = extractChannelId(videoInfo);
    if (extracted) return extracted;
    if (videoInfo.channel_id && videoInfo.channel_id.startsWith('UC')) return videoInfo.channel_id;
  } catch {
    console.warn(`[resolveChannelHandle] Strategy 2 failed for ${normalized}`);
  }

  console.warn(`[resolveChannelHandle] Could not resolve "${normalized}" to a UC... ID`);
  return null;
}

// Extract a UC... channel ID from yt-dlp metadata.
// Tries channel_id, uploader_url, channel_url, url fields.
// Returns null if no valid UC... ID can be extracted.
function extractChannelId(info: any): string | null {
  // Helper: extract UC... from a string that might contain it
  function tryExtract(str: string): string | null {
    if (!str || typeof str !== 'string') return null;
    // Already a UC... ID
    if (str.startsWith('UC') && /^[A-Za-z0-9_-]+$/.test(str)) return str;
    // In a channel URL: /channel/UCxxxxxxxxxxxxxx
    const m = str.match(/(?:^|\/|channel=)(UC[A-Za-z0-9_-]{22})/);
    if (m) return m[1];
    return null;
  }

  // 1. channel_id — often the UC... ID directly
  const found = tryExtract(info.channel_id);
  if (found) return found;

  // 2. uploader_url — e.g. "https://www.youtube.com/channel/UCxxxxxxxxxxxxxx"
  const found2 = tryExtract(info.uploader_url);
  if (found2) return found2;

  // 3. channel_url
  const found3 = tryExtract(info.channel_url);
  if (found3) return found3;

  return null;
}

// Get channel info from a video using yt-dlp.
// Returns { channelId (UC...), channelTitle, videoTitle } or null.
async function getChannelFromVideo(videoId: string): Promise<{ channelId: string; channelTitle: string; videoTitle: string } | null> {
  try {
    const args = [...await ytDlpBaseArgs(), '--skip-download', '--dump-json', `https://www.youtube.com/watch?v=${videoId}`];
    const { stdout } = await safeExec(YTDLP_EXECUTABLE, args, `get channel for video ${videoId}`);
    const trimmed = stdout.trim();

    if (!trimmed) {
      console.warn(`[IMPORT] yt-dlp returned empty output for video ${videoId} (age-gated? blocked?)`);
      return null;
    }

    // yt-dlp --dump-json prints one JSON object per line; take the first one.
    const jsonLine = firstJsonLine(trimmed);
    if (!jsonLine) {
      console.warn(`[IMPORT] No JSON found in yt-dlp output for video ${videoId}`);
      return null;
    }
    const info = JSON.parse(jsonLine);

    // Extract UC... channel ID
    let channelId = extractChannelId(info);

    // Fallback: if channel_id is a handle (not UC...), resolve it
    if (!channelId && info.channel_id && typeof info.channel_id === 'string' && !info.channel_id.startsWith('UC')) {
      console.log(`[IMPORT] channel_id is a handle "${info.channel_id}" — resolving via yt-dlp...`);
      const handle = info.channel_id.startsWith('@') ? info.channel_id : '@' + info.channel_id;
      const resolved = await resolveChannelHandle(handle);
      if (resolved) channelId = resolved;
    }

    if (!channelId) {
      console.warn(`[IMPORT] Could not extract channel ID for video ${videoId}: channel_id=${JSON.stringify(info.channel_id)}, uploader_url=${JSON.stringify(info.uploader_url)}, channel_url=${JSON.stringify(info.channel_url)}`);
      return null;
    }

    console.log(`[IMPORT] Video ${videoId} -> Channel ${channelId} (${info.channel || info.uploader || 'Unknown'})`);

    return {
      channelId,
      channelTitle: info.channel || info.uploader || 'Unknown Channel',
      videoTitle: info.title || 'Untitled'
    };
  } catch (err: any) {
    console.error(`Failed to get channel info for video ${videoId}: ${err.message}`);
    return null;
  }
}


// === SINGLE VIDEO IMPORT ===
async function importSingleVideo(
  videoId: string,
  channelId: string,
  channelTitle: string,
  videoTitle: string
): Promise<{ success: boolean; reason?: string }> {
  // Already exists? Unignore, then check if we need to re-download.
  const existing = await prisma.video.findUnique({ where: { videoId } });
  const videoExisted = !!existing;
  const originalPublishedAt = existing?.publishedAt;
  if (existing) {
    console.log(`[IMPORT] Video ${videoId} already exists — unignoring, checking cache`);
    await prisma.video.update({
      where: { videoId },
      data: { ignored: false, protected: true }
    });
    // Check if cached files exist and DB has valid paths — skip download if so
    const videoDir = path.join(CACHE_DIR, videoId);
    const dbAudioPath = existing.audioPath || null;
    const filesExist = dbAudioPath && fs.existsSync(dbAudioPath) && fs.existsSync(videoDir);
    if (filesExist) {
      console.log(`[IMPORT] Cache files exist for ${videoId} — skipping download`);
      await updateIndexFile();
      return { success: true, reason: 'already-exists' };
    }
    // Files missing — fall through to download
    console.log(`[IMPORT] Cache files missing for ${videoId} — downloading`);
  }

  const preferredBitrate = parseInt(await getConfig('preferredBitrate'));
  const preferredMono = (await getConfig('preferredMono')) === 'true';

  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const videoInfo = {
    videoId,
    channelId,
    title: videoTitle,
    author: channelTitle,
    publishedAt: new Date()
  };

  const success = await downloadAndProcessVideo(
    videoInfo,
    videoUrl,
    preferredBitrate,
    preferredMono
  );

  if (!success) {
    return { success: false, reason: 'download-failed' };
  }

  // Build DB record
  const videoDir = path.join(CACHE_DIR, videoId);
  const audioPath = path.join(videoDir, `${videoId}.mp3`);

  let thumbnailPath: string | null = null;
  try {
    const files = fs.readdirSync(videoDir);
    const thumbFile = files.find(f => f.endsWith('-small.webp')) ||
                      files.find(f => /\.(jpe?g|webp|png)$/i.test(f));
    if (thumbFile) thumbnailPath = `/cache/${videoId}/${thumbFile}`;
  } catch { }

  const duration = await getAudioDuration(audioPath) || undefined;

  const dbVideo = {
    videoId,
    channelId,
    title: videoTitle,
    publishedAt: new Date(),
    thumbnailPath,
    audioPath,
    duration,
    protected: true
  };

  // Use upsert — handles both new videos and existing videos that needed re-download
  // For existing videos, preserve the original publishedAt
  const updateData = videoExisted && originalPublishedAt ? { ...dbVideo, publishedAt: originalPublishedAt } : dbVideo;
  await prisma.video.upsert({
    where: { videoId },
    create: dbVideo,
    update: updateData
  });

  // Write metadata JSON from the PERSISTED record (updateData), not dbVideo:
  // on re-import of an existing video the DB keeps originalPublishedAt while
  // dbVideo carries the re-import time — writing dbVideo diverges file from DB.
  const jsonPath = path.join(videoDir, `${videoId}.json`);
  try {
    fs.writeFileSync(jsonPath, JSON.stringify(updateData, null, 2), 'utf-8');
  } catch { }

  await updateIndexFile();
  console.log(`[IMPORT] Added video ${videoId} (${videoTitle}) from ${channelTitle}`);
  return { success: true };
}


app.post('/api/import', async (req, res) => {
  const { items } = req.body as { items: string[] };
  const results: any[] = [];

  if (isImporting) {
    return res.status(409).json({ error: 'Import already in progress' });
  }
  if (isHarvesting) {
    return res.status(409).json({ error: 'Harvest in progress — try again later' });
  }
  isImporting = true;
  try {
    // Phase 1: Parse and classify all inputs
    const parsed: ParsedImportItem[] = [];
    for (const raw of items) {
      const item = classifyYouTubeUrl(raw);
      if (item) parsed.push(item);
    }

    const channelImports = parsed.filter(i => i.type === 'channel');
    const videoImports = parsed.filter(i => i.type === 'video');

    // Track newly added channels
    const newlyAddedChannels = new Map<string, string>();

    // === Phase 2: Process channel imports ===
    let currentOrder = (await prisma.channel.aggregate({ _max: { order: true } }))._max.order ?? 0;

    for (const ch of channelImports) {
      let channelId = ch.channelId!;

      // Resolve @handle / c/name to UC... ID if needed
      if (ch.isHandle) {
        const resolved = await resolveChannelHandle(channelId);
        if (!resolved) {
          results.push({ input: ch.originalInput, type: 'channel', status: 'failed', reason: 'Could not resolve handle' });
          continue;
        }
        channelId = resolved;
      }

      // Already exists?
      if (await prisma.channel.findUnique({ where: { channelId } })) {
        results.push({ input: ch.originalInput, type: 'channel', status: 'skipped', reason: 'already exists' });
        continue;
      }

      try {
        const { channelTitle } = await getRssFeedWithCache(channelId);
        currentOrder += 1;
        await prisma.channel.create({
          data: { channelId, title: channelTitle, order: currentOrder, ignoreScrapeDone: false, active: true }
        });
        newlyAddedChannels.set(ch.originalInput, channelId);
        results.push({ input: ch.originalInput, type: 'channel', status: 'added', title: channelTitle, channelId });
        console.log(`[IMPORT] Added channel ${channelId} (${channelTitle})`);
      } catch (e: any) {
        results.push({ input: ch.originalInput, type: 'channel', status: 'failed', reason: e.message?.substring(0, 100) });
      }

      await new Promise(r => setTimeout(r, 500));
    }

    // === Phase 3: Process video imports ===
    const videoChannelCache = new Map<string, { channelId: string; channelTitle: string; videoTitle: string }>();

    for (const vid of videoImports) {
      const videoId = vid.videoId!;

      try {
        // Get channel info for this video (cache to avoid repeated yt-dlp calls)
        let channelInfo: { channelId: string; channelTitle: string; videoTitle: string } | undefined =
          videoChannelCache.get(videoId);
        if (!channelInfo) {
          const fetched = await getChannelFromVideo(videoId);
          if (fetched) {
            channelInfo = fetched;
            videoChannelCache.set(videoId, fetched);
          }
        }

        if (!channelInfo) {
          results.push({ input: vid.originalInput, type: 'video', status: 'failed', reason: 'Could not fetch video info' });
          continue;
        }

        // Check if channel exists, if not create as inactive
        const existingChannel = await prisma.channel.findUnique({
          where: { channelId: channelInfo.channelId }
        });

        if (!existingChannel) {
          currentOrder += 1;
          await prisma.channel.create({
            data: {
              channelId: channelInfo.channelId,
              title: channelInfo.channelTitle,
              order: currentOrder,
              active: false,
              ignoreScrapeDone: false
            }
          });
          console.log(`[IMPORT] Created inactive channel ${channelInfo.channelId} (${channelInfo.channelTitle}) for video import`);
        }

        // Download and protect the video
        const result = await importSingleVideo(
          videoId,
          channelInfo.channelId,
          channelInfo.channelTitle,
          channelInfo.videoTitle
        );

        if (result.success) {
          results.push({
            input: vid.originalInput,
            type: 'video',
            status: result.reason === 'already-exists' ? 'skipped' : 'added',
            title: channelInfo.videoTitle,
            channelTitle: channelInfo.channelTitle,
            reason: result.reason
          });
        } else {
          results.push({
            input: vid.originalInput,
            type: 'video',
            status: 'failed',
            reason: result.reason || 'Download failed'
          });
        }
      } catch (e: any) {
        results.push({ input: vid.originalInput, type: 'video', status: 'failed', reason: e.message?.substring(0, 100) });
      }

      await new Promise(r => setTimeout(r, 500));
    }
  } finally {
    isImporting = false;
  }
  res.json({ success: true, results });
});

// Legacy alias for backward compatibility
app.post('/api/channels/import', async (req, res) => {
  const { channelIds } = req.body as { channelIds: string[] };
  const results: any[] = [];
  let currentOrder = (await prisma.channel.aggregate({ _max: { order: true } }))._max.order ?? 0;

  for (const rawId of channelIds) {
    const channelId = rawId.trim();
    if (!channelId) continue;

    if (await prisma.channel.findUnique({ where: { channelId } })) {
      results.push({ channelId, status: 'skipped' });
      continue;
    }

    try {
      const { channelTitle } = await getRssFeedWithCache(channelId);
      currentOrder += 1;
      await prisma.channel.create({
        data: { channelId, title: channelTitle, order: currentOrder, ignoreScrapeDone: false }
      });
      results.push({ channelId, status: 'added', title: channelTitle });
    } catch (e: any) {
      results.push({ channelId, status: 'failed' });
    }
    await new Promise(r => setTimeout(r, 800));
  }

  res.json({ success: true, results });
});



app.post('/api/channels/reorder', async (req, res) => {
  const { channelIds } = req.body as { channelIds: string[] };
  if (!Array.isArray(channelIds)) return res.status(400).json({ success: false, error: 'Invalid payload' });

  try {
    for (let i = 0; i < channelIds.length; i++) {
      await prisma.channel.update({
        where: { channelId: channelIds[i] },
        data: { order: i }
      });
    }
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.patch('/api/video/:videoId/progress', async (req, res) => {
  const videoId = req.params.videoId;
  if (!isIdSegment(videoId)) return res.status(400).json({ success: false, error: 'Bad video id' });
  const progress = req.body.progress;

  try {
    const result = await prisma.video.updateMany({
      where: { videoId },
      data: { progress: progress ?? undefined }
    });

    if (result.count === 0) {
      const currentId = await getConfig('currentVideoId');
      if (currentId === videoId) {
        await setConfig('currentVideoId', '');
        console.log(`🧹 Cleared stale currentVideoId → ${videoId} no longer exists`);
      }
      console.warn(`⚠️ Progress update skipped (video ${videoId} was purged/deleted)`);
      return res.json({ success: true });
    }

    await setConfig('currentVideoId', videoId);
    // progress.json and progress-<user>.json are two views of the one list
    // updateIndexFile derived from the DB, so they can never disagree. A failed
    // regeneration leaves both alone (progress.json was not rewritten either).
    const progressList = await updateIndexFile();
    if (progressList) writeMemberProgress(req.headers['x-user'], progressList);
    res.json({ success: true });
  } catch (e: any) {
    console.error(`❌ Failed to save progress for ${videoId}: ${e.message}`);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/video/:videoId/watched', async (req, res) => {
  if (!isIdSegment(req.params.videoId)) return res.status(400).json({ error: 'Bad video id' });
  try {
    const result = await prisma.video.updateMany({
      where: { videoId: req.params.videoId },
      data: { watched: true }
    });
    if (result.count === 0) {
      console.warn(`⚠️ Mark watched skipped — video ${req.params.videoId} not found`);
    }
    // A played track is done with the rotation too, not just the queue —
    // otherwise the next distribution reconditions it back into the band
    // (watched reset, fresh cluster date) and it reappears near the top.
    syncBagForWatched(req.params.videoId, true);
    await updateIndexFile();
    res.json({ success: true });
  } catch (e: any) {
    console.error(`❌ Failed to mark watched: ${e.message}`);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.patch('/api/video/:videoId/watched', async (req, res) => {
  const { watched } = req.body as { watched: boolean };
  // Guarded at the head: every later use of this id — the bag entry, the folder
  // path the eligibility check builds, the index lookup — inherits the verdict.
  if (!isIdSegment(req.params.videoId)) return res.status(400).json({ error: 'Bad video id' });
  try {
    const result = await prisma.video.updateMany({
      where: { videoId: req.params.videoId },
      data: { watched }
    });
    if (result.count === 0) {
      console.warn(`⚠️ Toggle watched skipped — video ${req.params.videoId} not found`);
    }
    // The other half of the round trip: un-watching re-joins the rotation
    // immediately (tail-insert, guarded by grabby-index + MP3 presence).
    syncBagForWatched(req.params.videoId, !!watched);
    await updateIndexFile();
    res.json({ success: true });
  } catch (e: any) {
    console.error(`❌ Failed to toggle watched: ${e.message}`);
    res.status(500).json({ success: false, error: e.message });
  }
});


app.get('/api/player/current', async (_, res) => {
  const videoId = await getConfig('currentVideoId');
  res.json({ videoId: videoId || null });
});

app.patch('/api/player/current', async (req, res) => {
  const { videoId } = req.body;
  await setConfig('currentVideoId', videoId || '');
  res.json({ success: true });
});

app.post('/api/purge-all', async (req, res) => {
  console.log(`🗑️ [PURGE-ALL] Starting purge of non-ignored, non-grabby videos only`);

  if (fs.existsSync(CACHE_DIR)) {
    const nonIgnoredVideos = await prisma.video.findMany({
      where: { ignored: false, protected: false, isGrabby: false },
      select: { videoId: true }
    });

    for (const video of nonIgnoredVideos) {
      const folderPath = path.join(CACHE_DIR, video.videoId);
      if (fs.existsSync(folderPath)) {
        try {
          fs.rmSync(folderPath, { recursive: true, force: true });
          console.log(`   🗑️ Deleted folder: ${video.videoId}`);
        } catch (e) {
          console.error(`   ❌ Failed to delete folder ${video.videoId}`);
        }
      }
    }
  }

  const deletedCount = await prisma.video.deleteMany({
    where: { ignored: false, protected: false, isGrabby: false }
  });
  await updateIndexFile();
  console.log(`✅ Purge complete — ${deletedCount.count} non-ignored videos removed (grabby items preserved)`);
  res.json({ success: true, deletedCount: deletedCount.count });
});

app.patch('/api/video/:videoId/protect', async (req, res) => {
  const { videoId } = req.params;
  if (!isIdSegment(videoId)) return res.status(400).json({ error: 'Bad video id' });
  const { protected: isProtected } = req.body;

  const video = await prisma.video.findUnique({ where: { videoId } });
  if (!video) return res.status(404).json({ error: 'Video not found' });

  await prisma.video.update({
    where: { videoId },
    data: { protected: isProtected }
  });

  console.log(`${isProtected ? '🔒' : '🔓'} [PROTECT] ${videoId} → ${isProtected}`);
  await updateIndexFile();
  res.json({ success: true, protected: isProtected });
});

app.delete('/api/video/:videoId/grabby', async (req, res) => {
  const { videoId } = req.params;
  // The same shape rule as the other video routes, and the one test the
  // request-forgery rule accepts: this id is interpolated into the GrabbyTube
  // URL below, so it may not be a path or a query in disguise.
  if (!isIdSegment(videoId)) return res.status(400).json({ error: 'Bad video id' });

  // No concurrency lock here — delete-during-harvest is allowed on purpose.
  // The only race (harvest inserting a DB row for a track whose MP3 was just
  // deleted) is neutralized by updateIndexFile()'s defunct-grabby filter, which
  // also self-heals deletes made directly from the GrabbyTube UI.

  // A missing DB row is NOT "unknown track", and answering 404 here was a real
  // robustness bug rather than a meaningful signal: the row is also absent when
  // something else already consumed the track (cleanup, the defunct filter in
  // updateIndexFile, a delete made from the GrabbyTube UI, or a second tab),
  // while the caller's index.json copy — regenerated only on a harvest — still
  // lists it. The folder's sidecar is the ownership record, so when it carries
  // GrabbyTube's marker the track IS a library track and the consume still
  // lands: the remote delete runs, the bag entry goes, and the caller drops it
  // locally instead of being told to try again on an id that will never appear.
  const video = await prisma.video.findUnique({ where: { videoId } });
  if (video && !video.isGrabby) return res.status(400).json({ success: false, error: 'Not a GrabbyTube item' });
  if (!video && !sidecarIsGrabbyAuthored(under(CACHE_DIR, videoId), videoId)) {
    return res.status(404).json({ error: 'Video not found' });
  }

  // Remote delete (GrabbyTube owns its catalog/index/files — single writer).
  // 200 = deleted, 404 = already gone remotely (treat as success).
  const grabbyUrl = `${GRABBY_API_URL}/tracks/${videoId}`;
  // Which partition — and which member — the delete comes from. An empty value
  // is omitted rather than sent empty: the slug header exists only under the
  // hub, and a header with an empty value is a different request than none.
  const deleteHeaders: Record<string, string> = { 'X-Grabby-Token': process.env.GRABBY_API_TOKEN || '' };
  if (process.env.HUB_SLUG) deleteHeaders['X-Partition-Slug'] = process.env.HUB_SLUG;
  const actingUser = typeof req.headers['x-user'] === 'string' ? req.headers['x-user'] : '';
  if (actingUser) deleteHeaders['X-User'] = actingUser;
  let remote: 'deleted' | 'already-gone' | 'error';
  try {
    const r = await fetch(grabbyUrl, {
      method: 'DELETE',
      headers: deleteHeaders,
      signal: AbortSignal.timeout(15000)
    });
    if (r.ok) remote = 'deleted';
    else if (r.status === 404) remote = 'already-gone';
    else {
      console.error(`❌ [GRABBY-DELETE] Remote delete ${videoId} failed: HTTP ${r.status}`);
      return res.status(502).json({ success: false, error: `GrabbyTube delete failed (HTTP ${r.status}) — nothing was deleted` });
    }
  } catch (e: any) {
    console.error(`❌ [GRABBY-DELETE] GrabbyTube unreachable for ${videoId}: ${e.message}`);
    return res.status(502).json({ success: false, error: 'GrabbyTube unreachable — nothing was deleted' });
  }

  // Local cleanup — only after the remote side succeeded (fail-closed).
  const deleted = await prisma.video.deleteMany({ where: { videoId, isGrabby: true } });

  // Remove from shufflebag so it can't be re-distributed
  const read = readShuffleBag();
  if (read.kind === 'ok') {
    const filtered = read.entries.filter(e => e.videoId !== videoId);
    if (filtered.length !== read.entries.length) writeShuffleBag(filtered);
  }

  await updateIndexFile();
  console.log(`🗑️ [GRABBY-DELETE] ${videoId} → remote: ${remote}, local records removed: ${deleted.count}`);
  res.json({ success: true, deleted: videoId, remote, localRecords: deleted.count });
});

app.get('/api/stream/:videoId', async (req, res) => {
  // The id is a lookup key, not a path component — but the same shape rule keeps
  // a hostile URL segment from becoming a lookup value here either.
  if (!isIdSegment(req.params.videoId)) return res.status(400).send('Bad video id');
  const video = await prisma.video.findUnique({ where: { videoId: req.params.videoId } });
  if (!video || !fs.existsSync(video.audioPath)) return res.status(404).send('Video not found');
  res.sendFile(video.audioPath);
});

// === START ===
// The ownership revert runs FIRST: it decides which rows are music at all, so
// the bag seed and the artist backfill must not run against rows this function
// is about to return to the normal queue. (The first harvest is safe either way:
// its cleanup keys on the sidecar marker, and distribute can only ever place a
// candidate that the authored index lists.)
revertForeignGrabbyRows()
  .catch((err: unknown) =>
    console.error(`❌ [GrabbyMix] Startup revert failed: ${err instanceof Error ? err.message : err}`))
  .then(() => initShuffleBag())
  .then(() => {
    console.log(`🎵 [ShuffleBag] Startup init complete`);
    return backfillGrabbyArtistChannels();
  })
  .catch((err: unknown) =>
    console.error(`❌ [GrabbyArtists] Startup backfill failed: ${err instanceof Error ? err.message : err}`));

cron.schedule('*/5 * * * *', harvestAndPurge);
harvestAndPurge();

app.listen(port, host, () => {
  console.log(`🚀 DrivePod Backend ready on http://${host}:${port}`);
  console.log(`   Cache: ` + CACHE_DIR);
  console.log(`   Data:  ` + DATA_DIR);
});