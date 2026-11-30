const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/** @typedef {Object} GitResult
 *  @property {number|null} status
 *  @property {string} stdout
 *  @property {string} stderr
 */

/** @typedef {Object} WorktreeInfo
 *  @property {string} path
 *  @property {string} branch
 *  @property {string} repoRoot
 *  @property {string} base
 */

/** @typedef {Object} WorktreeResult
 *  @property {string} path
 *  @property {string} branch
 *  @property {string} patch
 *  @property {string} patchPath
 *  @property {Array<string>} files
 *  @property {string} [error]
 */

/** @typedef {{ok: true, path: string, branch: string, repoRoot: string, base: string} | {ok: false, error: string}} CreateWorktreeResult */

/**
 * @param {Array<string>} args
 * @param {string} cwd
 * @returns {GitResult}
 */
function git(args, cwd) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    status: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || '') || (res.error ? String(res.error.message || res.error) : ''),
  };
}

/**
 * @param {string} [start]
 * @returns {string|null}
 */
function repoRoot(start) {
  const cwd = path.resolve(start || process.cwd());
  const res = git(['rev-parse', '--show-toplevel'], cwd);
  if (res.status !== 0) return null;
  const root = res.stdout.trim();
  return root ? path.resolve(root) : null;
}

/**
 * @param {string} root
 * @returns {string}
 */
function headSha(root) {
  const res = git(['rev-parse', 'HEAD'], root);
  return res.status === 0 ? res.stdout.trim() : '';
}

/**
 * @param {string} [id]
 * @returns {string}
 */
function safeId(id) {
  const cleaned = String(id || '').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+/, '').slice(0, 64);
  return cleaned || ('wt-' + Date.now().toString(36));
}

/**
 * Create a git worktree on its own branch for an isolated run.
 * @param {{cwd?: string, repoRoot?: string, base?: string, id?: string, branch?: string}} [opts]
 * @returns {CreateWorktreeResult}
 */
function createWorktree(opts = {}) {
  const start = path.resolve(opts.cwd || process.cwd());
  const root = opts.repoRoot ? path.resolve(opts.repoRoot) : repoRoot(start);
  if (!root) return { ok: false, error: 'Not a git repository: ' + start };
  const base = String(opts.base || headSha(root) || '');
  if (!base) return { ok: false, error: 'Cannot resolve HEAD in ' + root };
  const id = safeId(opts.id);
  const branch = String(opts.branch || ('loom/wt-' + id));
  const dir = path.join(root, '.loom', 'worktrees', id);
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
  } catch (e) {
    return { ok: false, error: 'Cannot create worktree parent: ' + e.message };
  }
  if (fs.existsSync(dir)) return { ok: false, error: 'Worktree path already exists: ' + dir };
  const res = git(['worktree', 'add', '-b', branch, dir, base], root);
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || 'git worktree add failed').trim() };
  }
  return { ok: true, path: dir, branch, repoRoot: root, base };
}

/**
 * Stage all changes in the worktree and capture them as a binary-safe patch.
 * @param {WorktreeInfo} info
 * @returns {{ok: true, patch: string, files: Array<string>} | {ok: false, error: string}}
 */
function collectPatch(info) {
  const add = git(['add', '-A'], info.path);
  if (add.status !== 0) {
    return { ok: false, error: (add.stderr || add.stdout || 'git add failed').trim() };
  }
  const diff = git(['diff', '--cached', info.base, '--binary', '--no-color'], info.path);
  if (diff.status !== 0) {
    return { ok: false, error: (diff.stderr || diff.stdout || 'git diff failed').trim() };
  }
  const names = git(['diff', '--cached', info.base, '--name-status'], info.path);
  const files = names.status === 0
    ? names.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.replace(/\t/g, ' '))
    : [];
  return { ok: true, patch: diff.stdout, files };
}

/**
 * @param {string} root
 * @param {string} id
 * @param {string} patch
 * @returns {string}
 */
function writePatch(root, id, patch) {
  const dir = path.join(root, '.loom', 'patches');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeId(id) + '.patch');
  fs.writeFileSync(file, patch, 'utf8');
  return file;
}

/**
 * @param {WorktreeInfo} info
 * @returns {boolean}
 */
function removeWorktree(info) {
  const res = git(['worktree', 'remove', '--force', info.path], info.repoRoot);
  if (res.status === 0) git(['branch', '-D', info.branch], info.repoRoot);
  return res.status === 0;
}

/**
 * Capture the worktree diff, save it under .loom/patches, and clean up.
 * @param {WorktreeInfo} info
 * @param {string} id
 * @returns {WorktreeResult}
 */
function finishWorktree(info, id) {
  const collected = collectPatch(info);
  if (!collected.ok) {
    return { path: info.path, branch: info.branch, patch: '', patchPath: '', files: [], error: collected.error };
  }
  let patchPath = '';
  if (collected.patch.trim()) {
    try {
      patchPath = writePatch(info.repoRoot, id, collected.patch);
    } catch (e) {
      return { path: info.path, branch: info.branch, patch: collected.patch, patchPath: '', files: collected.files, error: 'Cannot write patch: ' + e.message };
    }
  }
  const removed = removeWorktree(info);
  /** @type {WorktreeResult} */
  const result = { path: info.path, branch: info.branch, patch: collected.patch, patchPath, files: collected.files };
  if (!removed) result.error = 'Could not remove worktree; inspect it at ' + info.path;
  return result;
}

module.exports = { repoRoot, createWorktree, collectPatch, finishWorktree };
