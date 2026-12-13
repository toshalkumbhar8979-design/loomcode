// File-diff capture for the chat area — right-side visual panel showing
// which files the agent edited and the actual +/- hunks.
// Snapshot BEFORE a write/edit/bash tool runs, then record AFTER to build the diff.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { diffLines } = require('diff');

const cwd = process.cwd();

// Binary content (png/pdf/zip/exe…) read as utf8 is meaningless garbage, and
// diffing it fills the panel with noise. Detect it up front and show a short
// "(binary file)" line instead of the hunks.
function looksBinary(text) {
  if (!text) return false;
  const sample = text.slice(0, 8192);
  if (sample.indexOf('\0') >= 0) return true;
  let bad = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c < 8) bad++;
  }
  return bad / Math.max(1, sample.length) > 0.02;
}

// Mirrors the TUI file walker's ignore list (node_modules, .git, dist, …).
const IGNORE_RX = /(^|[\/])(node_modules|\.git|dist|build|\.next|\.venv|venv|coverage|__pycache__|\.loom|\.idea|\.vscode)([\/]|$)/i;

function relPath(abs) {
  const rel = path.relative(cwd, abs).replace(/\\/g, '/');
  return rel || abs;
}

// The diff panel is a visual aid, not a backup. Cap files so a huge log or
// generated bundle cannot freeze the TUI while diffing it.
const DIFF_FILE_CAP = 512 * 1024;

// Read file content, or null if missing/too large.
function readFileOrNull(abs) {
  try {
    const st = fs.statSync(abs);
    if (st.size > DIFF_FILE_CAP) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch { return null; }
}

// Track edits per session: abs path -> { before, after }
const edits = new Map();

export function snapshotBefore(filePath) {
  const abs = path.resolve(filePath);
  const before = readFileOrNull(abs);
  const prev = edits.get(abs);
  // Keep the earliest snapshot for the current turn so a second edit to the
  // same file still shows the cumulative diff. App clears this map at the
  // start of each turn.
  if (prev) {
    prev.after = before;
    edits.set(abs, prev);
    return { abs, before: prev.before };
  }
  edits.set(abs, { before, after: before });
  return { abs, before };
}

// After the tool finished, re-read the file and build the diff vs. the
// pre-edit snapshot. Accumulates: if the same file is edited twice in one
// turn, diff is always against the ORIGINAL snapshot (cumulative view).
export function snapshotAfter(filePath) {
  const abs = path.resolve(filePath);
  const prev = edits.get(abs) || { before: null };
  const after = readFileOrNull(abs);
  prev.after = after;
  edits.set(abs, prev);
  return buildFileDiff(abs, prev.before, prev.after);
}

// ─── Bash tool detection ───
// The bash tool can modify files outside write/edit (sed -i, git apply, npm
// install, scaffolders, …). Snapshot the repo state before the call, then
// diff after it: git repos use `git diff` (accurate, no content copies);
// non-git directories snapshot small file contents + mtimes.
// Keyed by tool call id: parallel bash calls each get their own baseline.
/** @type {Map<string, any>} */
const bashSnapshots = new Map();

function walkFiles(root, depth, out) {
  if (depth > 5 || out.length > 400) return;
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (IGNORE_RX.test(full)) continue;
    if (e.isDirectory()) walkFiles(full, depth + 1, out);
    else out.push(full);
  }
}

/**
 * Async git runner: a large `git status`/`git diff` no longer blocks the TUI
 * event loop while the command runs.
 * @param {string[]} args
 * @returns {Promise<string|null>}
 */
function git(args) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    }, (err, stdout) => resolve(err ? null : stdout));
  });
}

// Read-only shell commands cannot change the working tree, so their `git
// status`/`git diff` snapshots are pure latency. Shell operators are rejected
// because `git status && rm -rf x` and `ls > file` do write.
const READ_ONLY_CMD = /^\s*(?:ls|dir|pwd|cd|cat|type|head|tail|grep|rg|ag|fd|find|which|where|whoami|hostname|date|echo|printf|wc|stat|file|du|df|tree|Get-ChildItem|Get-Content|Get-Location|Get-Date|Get-Process|Get-Service|Select-String|node\s+(?:--version|-v)|bun\s+(?:--version|-v)|npm\s+(?:--version|ls|list|view|outdated)|docker\s+(?:ps|images|version|info)|kubectl\s+(?:get|describe)|systeminfo)\b/i;
const READ_ONLY_GIT = /^\s*git\s+(?:status|diff|log|show|rev-parse|ls-files|blame|shortlog|describe|remote\s+-v|config\s+--get|--version)\b/i;

export function isReadOnlyBash(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  if (/[;&<>]|\||\r|\n/.test(cmd)) return false;
  if (/\s--output(?:=|\s)|(?:^|\s)-o(?:\s|$)/.test(cmd)) return false;
  return READ_ONLY_CMD.test(cmd) || READ_ONLY_GIT.test(cmd);
}

/**
 * @param {string} [command]
 * @param {string} [key]
 * @returns {Promise<boolean>}
 */
export async function snapshotBashBefore(command, key = 'default') {
  if (command && isReadOnlyBash(command)) {
    bashSnapshots.delete(key);
    return false;
  }
  const isGit = String(await git(['rev-parse', '--is-inside-work-tree']) || '').trim() === 'true';
  const files = new Map();
  if (isGit) {
    const untracked = new Set();
    const st = await git(['status', '--porcelain']);
    for (const line of String(st || '').split('\n')) {
      if (/^\?\?/.test(line)) untracked.add(path.resolve(cwd, line.slice(3).trim()));
    }
    bashSnapshots.set(key, { git: true, files, untracked });
  } else {
    const list = [];
    walkFiles(cwd, 0, list);
    for (const f of list) {
      try {
        const st = fs.statSync(f);
        let content = null;
        if (st.size <= 1024 * 1024) content = readFileOrNull(f);
        files.set(f, { content, mtimeMs: st.mtimeMs, size: st.size });
      } catch {}
    }
    bashSnapshots.set(key, { git: false, files, untracked: new Set() });
  }
  return isGit;
}

/**
 * Drop a pending bash baseline without paying for a git diff.
 * @param {string} [key]
 * @returns {void}
 */
export function discardBashSnapshot(key = 'default') {
  bashSnapshots.delete(key);
}

/**
 * After the bash tool finished, return diffs for everything it changed.
 * @param {string} [key]
 * @returns {Promise<Array<any>>}
 */
export async function diffBashAfter(key = 'default') {
  const before = bashSnapshots.get(key);
  bashSnapshots.delete(key);
  if (!before) return [];
  const out = [];
  if (before.git) {
    const diffText = await git(['diff', '--no-color', '--no-ext-diff']) || '';
    for (const d of parseGitDiff(diffText)) out.push(d);
    // New untracked files → all-added diffs.
    const st = await git(['status', '--porcelain']) || '';
    for (const line of st.split('\n')) {
      if (!/^\?\?/.test(line)) continue;
      const abs = path.resolve(cwd, line.slice(3).trim());
      if (before.untracked.has(abs)) continue; // was already there
      const d = buildFileDiff(abs, null, readFileOrNull(abs));
      if (d.added || d.removed) out.push(d);
    }
  } else {
    const list = [];
    walkFiles(cwd, 0, list);
    const now = new Map();
    for (const f of list) {
      try {
        const st = fs.statSync(f);
        now.set(f, { mtimeMs: st.mtimeMs, size: st.size });
      } catch {}
    }
    // Changed or deleted files.
    const changed = [];
    for (const [abs, st] of before.files) {
      const cur = now.get(abs);
      if (!cur || cur.mtimeMs !== st.mtimeMs || cur.size !== st.size) changed.push(abs);
    }
    for (const abs of now.keys()) {
      if (!before.files.has(abs)) changed.push(abs); // newly created
    }
    for (const abs of changed) {
      const beforeText = before.files.get(abs)?.content;
      const after = readFileOrNull(abs);
      const d = buildFileDiff(abs, beforeText, after);
      if (d.added || d.removed) out.push(d);
    }
  }
  return out;
}

// Parse a unified `git diff` into per-file { path, added, removed, lines }.
function parseGitDiff(text) {
  const out = [];
  const filePat = /^diff --git a\/(.*) b\/(.*)$/;
  let cur = null;
  const lines = String(text).split('\n');
  for (const line of lines) {
    const fm = line.match(filePat);
    if (fm) {
      if (cur && (cur.added || cur.removed)) out.push(cur);
      const p = fm[2].replace(/^"|"$/g, '');
      cur = { path: p, abs: path.resolve(cwd, p), added: 0, removed: 0, lines: /** @type {Array<{kind: string, text: string}>} */ ([]) };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('@@')) continue;
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('\\')) continue;
    if (/^Binary files/.test(line)) { cur.added++; cur.removed++; cur.lines.push({ kind: 'ctx', text: '(binary file changed)' }); continue; }
    if (line.startsWith('+')) { if (looksBinary(line.slice(1))) continue; cur.added++; cur.lines.push({ kind: 'add', text: line.slice(1) }); }
    else if (line.startsWith('-')) { if (looksBinary(line.slice(1))) continue; cur.removed++; cur.lines.push({ kind: 'del', text: line.slice(1) }); }
    else { if (looksBinary(line.slice(1))) continue; cur.lines.push({ kind: 'ctx', text: line.slice(1) }); }
  }
  if (cur && (cur.added || cur.removed)) out.push(cur);
  for (const d of out) {
    d.lines = trimContext(d.lines, 2);
    d.lines = d.lines.length > 24 ? d.lines.slice(0, 24) : d.lines;
  }
  return out;
}

// Build a compact visual diff: counts + colored hunk lines.
export function buildFileDiff(abs, before, after) {
  if (looksBinary(after) || looksBinary(before)) {
    // Unchanged binary file (snapshot taken before a tool that didn't touch
    // it) → empty diff; don't show a bogus "0 bytes changed" entry.
    if (before !== null && after !== null && before === after) {
      return { path: relPath(abs), abs, added: 0, removed: 0, lines: [], isNew: false };
    }
    const beforeBytes = before ? Buffer.byteLength(before, 'utf8') : 0;
    const afterBytes = after ? Buffer.byteLength(after, 'utf8') : 0;
    const bytesChanged = Math.max(0, Math.abs(afterBytes - beforeBytes));
    return {
      path: relPath(abs),
      abs,
      added: 1,
      removed: 0,
      lines: [{ kind: 'ctx', text: '(binary file, ' + bytesChanged + ' bytes changed)' }],
      isNew: before === null && after !== null,
    };
  }
  const parts = diffLines(before || '', after || '');
  let added = 0;
  let removed = 0;
  const hunks = [];
  for (const part of parts) {
    if (part.added) { added += part.count; }
    else if (part.removed) { removed += part.count; }
  }
  // Line-by-line with kind markers; trim context to keep the panel compact.
  const lines = diffToLines(parts);
  const trimmed = trimContext(lines, 2);
  const shown = trimmed.length > 24 ? trimmed.slice(0, 24) : trimmed;
  return {
    path: relPath(abs),
    abs,
    added,
    removed,
    lines: shown,
    isNew: before === null && after !== null,
  };
}

function diffToLines(parts) {
  const out = [];
  for (const part of parts) {
    const kind = part.added ? 'add' : part.removed ? 'del' : 'ctx';
    // diffLines groups whole hunks into one part; split them so each row is
    // rendered (and clipped) as a single line instead of one giant blob.
    const rows = String(part.value ?? '').split(/\r?\n/);
    if (rows.length && rows[rows.length - 1] === '') rows.pop();
    for (const text of rows) out.push({ kind, text });
  }
  return out;
}

// Keep 2 context lines around each hunk, drop the rest (ellipsis marker).
function trimContext(lines, ctx) {
  if (!lines.length) return lines;
  const keep = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind !== 'ctx') {
      for (let j = Math.max(0, i - ctx); j <= Math.min(lines.length - 1, i + ctx); j++) {
        if (!keep.includes(j)) keep.push(j);
      }
    }
  }
  keep.sort((a, b) => a - b);
  if (!keep.length) return [];
  const out = [];
  let last = -10;
  for (const i of keep) {
    if (i - last > 1) out.push({ kind: 'ctx', text: '…' });
    out.push(lines[i]);
    last = i;
  }
  return out;
}

// Pair unified-diff rows into old/new columns for the inline side-by-side
// renderer. Consecutive deletions and additions are zipped index-wise; a
// missing counterpart becomes a blank cell. Context rows appear on both sides.
/**
 * @typedef {{kind: string, text: string}} DiffRow
 * @typedef {{left: DiffRow|null, right: DiffRow|null}} SideBySideRow
 * @param {Array<DiffRow>} lines
 * @returns {Array<SideBySideRow>}
 */
export function toSideBySide(lines) {
  const src = Array.isArray(lines) ? lines : [];
  /** @type {Array<SideBySideRow>} */
  const out = [];
  let i = 0;
  while (i < src.length) {
    const ln = src[i];
    if (!ln) { i++; continue; }
    if (ln.kind === 'ctx') {
      out.push({ left: ln, right: ln });
      i++;
      continue;
    }
    /** @type {Array<DiffRow>} */
    const dels = [];
    /** @type {Array<DiffRow>} */
    const adds = [];
    while (i < src.length && src[i] && src[i].kind === 'del') { dels.push(src[i]); i++; }
    while (i < src.length && src[i] && src[i].kind === 'add') { adds.push(src[i]); i++; }
    if (!dels.length && !adds.length) {
      // Unknown row kind: never drop content.
      out.push({ left: ln, right: ln });
      i++;
      continue;
    }
    const n = Math.max(dels.length, adds.length);
    for (let j = 0; j < n; j++) out.push({ left: dels[j] || null, right: adds[j] || null });
  }
  return out;
}

export function clearFileDiffs() { edits.clear(); bashSnapshots.clear(); }
export function getFileDiffs() {
  const out = [];
  for (const [abs, e] of edits) {
    const d = buildFileDiff(abs, e.before, e.after);
    if (d.added || d.removed) out.push(d);
  }
  return out;
}
export function formatDiffCount(d) {
  const parts = [];
  if (d.added) parts.push('+' + d.added);
  if (d.removed) parts.push('-' + d.removed);
  return parts.join(' ') || '±0';
}

export { parseGitDiff };
