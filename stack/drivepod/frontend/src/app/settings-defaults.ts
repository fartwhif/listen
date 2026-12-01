/**
 * The Settings tab's shape, and the values a settings key starts with.
 *
 * `SETTINGS_DEFAULTS` mirrors `CONFIG_DEFAULTS` in backend/src/server.ts: the
 * backend owns the rows (a row is written from that table the first time a key is
 * read, so it is what a fresh install or a fresh hub partition runs on) and this
 * copy only decides what the form shows in the ~100 ms before `/api/config`
 * answers, and what a field falls back to if the answer omits it. The two must not
 * drift: the UI bootstrapping to 128 kbps stereo while harvest was already writing
 * 64 kbps mono is the bug this file exists to prevent. T2 §24 parses BOTH sources,
 * compares every key the UI exposes, and proves a row-less database answers
 * `/api/config` with exactly this profile.
 *
 * Deliberately DOM-free and Angular-free (same shape as autoplay-order.ts,
 * stall-guard.ts and retry-policy.ts) so a test can drive it without a browser.
 *
 * Not defaulted here: the channel list (per-deployment data, on the Channel rows)
 * and the backend-only keys (`cookies`, `currentVideoId`, `stallWindowMs`,
 * `stallPollMs`).
 */

/** The tunables, in the shape `/api/config` returns and `POST /api/config` takes. */
export interface ServerSettings {
  maxHarvestDays: number;
  preferredBitrate: number;
  preferredMono: boolean;
  autoPurgeDays: number;
  userAgent: string;
  limitEnabled: boolean;
  limitVideos: number;
  limitHours: number;
  alternativeMetadataEnabled: boolean;
  scrapeVideosTab: boolean;
  scrapeStreamsTab: boolean;
  scrapeShortsTab: boolean;
  durationFilterEnabled: boolean;
  minDurationMinutes: number;
  maxDurationMinutes: number;
  grabbyMixEnabled: boolean;
  grabbyMixRatio: number;
  grabbyClusterMaxSize: number;
}

/** `/api/config`'s whole body: the tunables plus the two read-only extras. */
export interface Config extends ServerSettings {
  hasCookies: boolean;
  lastPlayedVideoId?: string | null;
}

/** Bitrate choices the transcode accepts — the Settings dropdown and nothing else. */
export const BITRATE_OPTIONS = [32, 48, 64, 96, 128, 160, 192];

/**
 * The shipped profile: the values the owner's deployment was running when these
 * became the defaults (2026-11-30) — a 3-day harvest window, 64 kbps mono,
 * per-channel rate limit ON at 2 items per 6 h, duration filter ON at 15–720 min,
 * shorts tab OFF, shufflebag OFF. `userAgent` is the browser the vault exports
 * cookies for; on a live install the vault pushes the browser's real UA into the
 * row, so this is only the pre-sync starting point.
 */
export const SETTINGS_DEFAULTS: ServerSettings = {
  maxHarvestDays: 3,
  preferredBitrate: 64,
  preferredMono: true,
  autoPurgeDays: 30,
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  limitEnabled: true,
  limitVideos: 2,
  limitHours: 6,
  alternativeMetadataEnabled: true,
  scrapeVideosTab: true,
  scrapeStreamsTab: true,
  scrapeShortsTab: false,
  durationFilterEnabled: true,
  minDurationMinutes: 15,
  maxDurationMinutes: 720,
  grabbyMixEnabled: false,
  grabbyMixRatio: 1,
  grabbyClusterMaxSize: 4
};

/**
 * Fill every tunable from the server answer, keeping the shipped default for a key
 * the answer does not carry. One function so a new setting has exactly one place
 * to be applied — the old code had a `??`-or-nothing fallback per field, which is
 * how a removed key silently became `undefined` in the form.
 */
export function withSettingsDefaults(answer: Partial<ServerSettings>): ServerSettings {
  const filled = { ...SETTINGS_DEFAULTS };
  for (const key of Object.keys(SETTINGS_DEFAULTS) as (keyof ServerSettings)[]) {
    fillOne(filled, key, answer[key]);
  }
  return filled;
}

// Generic key + its own value type, so the assignment is checked instead of
// forced through `never`: a key the answer omits keeps its default, a key it
// answers wins, `null` (an old server) counts as omitted.
function fillOne<K extends keyof ServerSettings>(
  target: ServerSettings, key: K, value: ServerSettings[K] | undefined | null
): void {
  if (value !== undefined && value !== null) target[key] = value;
}
