// Startup update check — a quiet, non-blocking "is there a newer version of
// loom-agent on npm?" probe. The TUI checks on every launch and shows an
// in-app prompt; non-TUI entry points keep the throttled stderr hint.
//
// Design constraints:
//   - Non-blocking: runs concurrently with the app, never gates startup, and
//     any failure (offline, registry down, malformed body) is swallowed — this
//     must never break the app or add latency to first render.
//   - Throttled for CLI entry points: one network probe per 24h, tracked by a
//     stamp file so it survives across runs. The TUI opts into `force` so a
//     newly published release can be surfaced on the next launch.
//   - Silent when up-to-date; silent when disabled via LOOM_NO_UPDATE_CHECK.
//     Only reports when a strictly newer version is actually available.
//   - Compare is a plain semver-ish tuple compare (major.minor.patch), not a
//     library — enough for the "newer than installed?" question without a dep.

const fs = require('fs');
const path = require('path');
const os = require('os');

const PKG = require('../../package.json');
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h between probes
const FETCH_TIMEOUT_MS = 4000; // fail fast — this is best-effort only

function stampFile() {
  const dir = process.env.LOOM_CONFIG_DIR || path.join(os.homedir(), '.loom');
  return path.join(dir, 'update-check.json');
}

// Extract a comparable version tuple. Returns null for anything unparseable.
function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

// True when `latest` is strictly newer than `current`. Pre-release / build
// suffixes are ignored (treated as the base triple) — good enough here.
function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

// Read the last-check timestamp; returns 0 if absent/corrupt (so the very
// first run after install always checks).
function lastCheckAt() {
  try {
    const raw = fs.readFileSync(stampFile(), 'utf8');
    const n = Number(JSON.parse(raw).at);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function markChecked() {
  try {
    const file = stampFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: Date.now(), checked: PKG.version }));
  } catch {
    // Throttle stamp is best-effort — a failure just means we probe again
    // next run, never breaks startup.
  }
}

/**
 * @typedef {{ current: string, latest: string, name: string, command: string }} UpdateInfo
 */

/**
 * Probe npm for the latest `loom-agent` version. Throttled to one probe per
 * 24h unless `force` is set (the TUI checks on every launch). Never throws,
 * never blocks, and returns null when the installed version is current.
 *
 * @param {{ force?: boolean, ignoreDisabled?: boolean, fetchImpl?: (input: any, init?: any) => Promise<any> }} [options]
 * @returns {Promise<UpdateInfo|null>} update details when an upgrade exists
 */
async function checkForUpdate(options = {}) {
  if (process.env.LOOM_NO_UPDATE_CHECK && !options.ignoreDisabled) return null;

  const now = Date.now();
  if (!options.force && now - lastCheckAt() < CHECK_INTERVAL_MS) return null;

  // Claim the slot BEFORE the fetch: even if the network call fails we don't
  // want to retry on every startup when offline.
  markChecked();

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    const fetchImpl = options.fetchImpl || fetch;
    let res;
    try {
      res = await fetchImpl('https://registry.npmjs.org/loom-agent/latest', { signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res || !res.ok) return null;
    const body = /** @type {{version?: unknown}} */ (await res.json());
    const latest = typeof body?.version === 'string' ? body.version : null;
    if (!latest || !isNewer(latest, PKG.version)) return null;

    return {
      current: PKG.version,
      latest,
      name: PKG.name,
      command: `npm install -g ${PKG.name}@latest`,
    };
  } catch {
    return null;
  }
}

/**
 * CLI wrapper around checkForUpdate: keeps the one-line stderr upgrade hint
 * for non-TUI entry points.
 *
 * @returns {Promise<string|null>} latest version when an upgrade exists
 */
async function updateCheck() {
  const info = await checkForUpdate();
  if (!info) return null;
  process.stderr.write(
    `\n[loom] New version available: ${info.current} → ${info.latest}\n` +
    `[loom] Upgrade with: ${info.command}\n\n`
  );
  return info.latest;
}

module.exports = { updateCheck, checkForUpdate, isNewer, parseVersion };
