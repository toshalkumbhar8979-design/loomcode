// Restore points — snapshot the project's file tree on every user prompt so
// the user can /restore to any earlier state if the agent breaks something.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

function restoreFile() {
  return process.env.LOOM_RESTORE_FILE || path.join(os.homedir(), '.loom', 'restore.json');
}
const MAX_POINTS = 20;

// Mirrors the TUI file walker's ignore list (node_modules, .git, dist, …) and
// skips OS/user-data trees that are never project source. Snapshotting a home
// directory recursively was the main source of multi-second synchronous
// writes in restore.json.
const IGNORE_RX = /(^|[\/\\])(node_modules|\.git|dist|build|\.next|\.venv|venv|coverage|__pycache__|\.loom|\.idea|\.vscode|AppData|Application Data|Local Settings|Library|System Volume Information|\$Recycle\.Bin)([\/\\]|$)/i;

const cwd = process.cwd();
const MAX_FILES = 400;
const MAX_DEPTH = 5;

function walkFiles(root, depth, out) {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (out.length >= MAX_FILES) break;
    const full = path.join(root, e.name);
    if (IGNORE_RX.test(e.name)) continue;
    if (e.isDirectory()) walkFiles(full, depth + 1, out);
    else out.push(full);
  }
}

async function walkFilesAsync(root, depth, out) {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  let entries;
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (out.length >= MAX_FILES) break;
    const full = path.join(root, e.name);
    if (IGNORE_RX.test(e.name)) continue;
    if (e.isDirectory()) await walkFilesAsync(full, depth + 1, out);
    else out.push(full);
  }
}

// Per-file content cap: larger files (lockfiles, bundles, big data) are not
// snapshotted — they are recorded as null and left untouched by a restore.
const FILE_CAP = 128 * 1024;
// Total snapshot cap: keeps restore.json small (~MBs, not hundreds of MBs).
// Once the budget is spent, remaining files are recorded as null.
const TOTAL_CAP = 1024 * 1024;
// Store-wide budget: when the restore file exceeds this, the oldest points
// are dropped on load (20 x TOTAL_CAP would otherwise mean 20MB on disk).
const FILE_BUDGET = 4 * 1024 * 1024;

// Snapshot current project: rel path -> content.
//   - string  = file was captured (small, text); restore overwrites it.
//   - null    = file existed but was NOT captured (too big / unreadable /
//               budget exhausted); restore must leave it alone.
//   - absent  = file did not exist at the point; restore deletes it if it
//               appeared later.
function snapshotProject(base) {
  const list = [];
  walkFiles(base, 0, list);
  const files = {};
  let budget = TOTAL_CAP;
  for (const abs of list) {
    const rel = path.relative(base, abs).replace(/\\/g, '/');
    let content = null;
    try {
      const st = fs.statSync(abs);
      if (st.size <= FILE_CAP && st.size <= budget) {
        const raw = fs.readFileSync(abs, 'utf8');
        if (!raw.includes('\u0000')) {
          content = raw;
          budget -= st.size;
        }
      }
    } catch {}
    files[rel] = content;
  }
  return files;
}

async function snapshotProjectAsync(base) {
  const list = [];
  await walkFilesAsync(base, 0, list);
  const files = {};
  let budget = TOTAL_CAP;
  for (const abs of list) {
    const rel = path.relative(base, abs).replace(/\\/g, '/');
    let content = null;
    try {
      const st = await fsp.stat(abs);
      if (st.size <= FILE_CAP && st.size <= budget) {
        const raw = await fsp.readFile(abs, 'utf8');
        if (!raw.includes('\u0000')) {
          content = raw;
          budget -= st.size;
        }
      }
    } catch {}
    files[rel] = content;
  }
  return files;
}

function compactPoints(points) {
  if (!Array.isArray(points)) return { points: [], changed: false };
  // Self-heal: older points could snapshot whole trees (huge files, hundreds
  // of MB). Compacting here keeps the file small forever after the first load.
  let size = 0;
  let needsCompact = points.length > MAX_POINTS;
  for (const p of points) {
    if (!p || typeof p.files !== 'object') continue;
    for (const c of Object.values(p.files)) {
      if (typeof c === 'string') {
        size += c.length;
        if (c.length > FILE_CAP) needsCompact = true;
      }
    }
  }
  // File-level budget: drop the oldest points until the whole store fits.
  // MAX_POINTS caps count; this caps bytes (20 x 1MB snapshots would be 20MB).
  if (size > FILE_BUDGET) {
    needsCompact = true;
    while (points.length > 1 && size > FILE_BUDGET) {
      const oldest = points.shift();
      if (oldest && typeof oldest.files === 'object') {
        for (const c of Object.values(oldest.files)) {
          if (typeof c === 'string') size -= c.length;
        }
      }
    }
  }
  if (needsCompact) {
    points = points.slice(-MAX_POINTS).map(p => {
      if (!p || typeof p.files !== 'object') return p;
      const files = {};
      for (const [rel, c] of Object.entries(p.files)) {
        if (typeof c === 'string' && c.length > FILE_CAP) files[rel] = null;
        else files[rel] = c;
      }
      return Object.assign({}, p, { files });
    });
  }
  return { points, changed: needsCompact };
}

function loadPoints() {
  let points;
  try { points = JSON.parse(fs.readFileSync(restoreFile(), 'utf8')); } catch { return []; }
  const result = compactPoints(points);
  if (result.changed) savePoints(result.points);
  return result.points;
}

async function loadPointsAsync() {
  let points;
  try { points = JSON.parse(await fsp.readFile(restoreFile(), 'utf8')); } catch { return []; }
  const result = compactPoints(points);
  if (result.changed) await savePointsAsync(result.points);
  return result.points;
}

function savePoints(points) {
  try {
    fs.mkdirSync(path.dirname(restoreFile()), { recursive: true });
    fs.writeFileSync(restoreFile(), JSON.stringify(points));
    try { fs.chmodSync(restoreFile(), 0o600); } catch {}
  } catch {}
}

async function savePointsAsync(points) {
  const tmp = restoreFile() + '.' + process.pid + '.tmp';
  try {
    await fsp.mkdir(path.dirname(restoreFile()), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify(points));
    await fsp.rename(tmp, restoreFile());
    try { await fsp.chmod(restoreFile(), 0o600); } catch {}
  } catch {
    try { await fsp.rm(tmp, { force: true }); } catch {}
  }
}

function makePoint(label, base, files) {
  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    at: Date.now(),
    label: String(label || '').slice(0, 80),
    cwd: base,
    files,
  };
}

// Create a restore point labeled with the user prompt. Keeps the last
// MAX_POINTS, oldest dropped.
export function createRestorePoint(label, base) {
  base = base || cwd;
  const point = makePoint(label, base, snapshotProject(base));
  const points = loadPoints();
  points.push(point);
  while (points.length > MAX_POINTS) points.shift();
  savePoints(points);
  return point;
}

// Async variant used by the TUI so scanning/reading/writing the (up to a few
// MB) restore file never blocks streaming or keyboard input.
export async function createRestorePointAsync(label, base) {
  base = base || cwd;
  const point = makePoint(label, base, await snapshotProjectAsync(base));
  const points = await loadPointsAsync();
  points.push(point);
  while (points.length > MAX_POINTS) points.shift();
  await savePointsAsync(points);
  return point;
}

// Newest first, for the picker. Only points belonging to the current project
// (matched by cwd) are shown, so switching projects can't restore the wrong tree.
export function listRestorePoints(base) {
  base = base || cwd;
  return loadPoints().filter(p => p.cwd === base).slice().reverse();
}

export function getRestorePoint(id) {
  return loadPoints().find(p => p.id === id) || null;
}

// Restore the project to the state captured at `id`: overwrite captured files,
// re-create ones that were deleted since, and remove files that were created
// after the point. Files recorded as null (too big to snapshot) are left alone.
// Returns a summary of what changed.
export function restoreTo(id, base) {
  base = base || cwd;
  const point = getRestorePoint(id);
  if (!point) return { ok: false, error: 'Restore point not found.' };

  const restored = [];
  const deleted = [];
  const errors = [];

  // 1. Overwrite / re-create captured files; skip the ones recorded as null
  //    (they existed but were not snapshotted — never touch them).
  for (const [rel, content] of Object.entries(point.files)) {
    if (content === null) continue;
    const abs = path.join(base, rel);
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      restored.push(rel);
    } catch (e) {
      errors.push(rel + ': ' + String(e.message || e).slice(0, 80));
    }
  }

  // 2. Remove files created after the point (not present in the snapshot).
  const nowList = [];
  walkFiles(base, 0, nowList);
  for (const abs of nowList) {
    const rel = path.relative(base, abs).replace(/\\/g, '/');
    if (!(rel in point.files)) {
      try { fs.rmSync(abs); deleted.push(rel); } catch {}
    }
  }

  // 3. Best-effort cleanup of now-empty directories (max depth 5, safe).
  for (let depth = 5; depth >= 0; depth--) {
    const dirs = [];
    walkDirs(base, 0, depth, dirs);
    for (const d of dirs) {
      try { if (fs.readdirSync(d).length === 0) fs.rmdirSync(d); } catch {}
    }
  }

  return { ok: true, restored, deleted, errors, fileCount: Object.keys(point.files).length };
}

function walkDirs(root, curDepth, maxDepth, out) {
  if (curDepth > maxDepth) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (IGNORE_RX.test(e.name)) continue;
    if (e.isDirectory()) { out.push(full); walkDirs(full, curDepth + 1, maxDepth, out); }
  }
}
