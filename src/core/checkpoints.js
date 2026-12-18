// Unified checkpoints: a checkpoint pairs a file restore point with the
// conversation state captured before a turn, so /rewind can roll back both the
// working tree and the transcript together. Stored under ~/.loom (or
// LOOM_CONFIG_DIR) as a compact JSON array capped at MAX_CHECKPOINTS.
const fs = require('fs');
const path = require('path');
const os = require('os');
const restore = require('./restore');

const MAX_CHECKPOINTS = 20;
const MAX_LABEL = 120;
const MAX_MESSAGES = 4000;

/** @typedef {Object} Checkpoint
 *  @property {string} id
 *  @property {number} at
 *  @property {string} label
 *  @property {string} cwd
 *  @property {string|null} restoreId
 *  @property {string|null} conversationId
 *  @property {any[]} messages
 *  @property {any[]} todos
 *  @property {any[]} [ui]
 */

/** @typedef {Object} CheckpointInput
 *  @property {string} [label]
 *  @property {string} [cwd]
 *  @property {string|null} [restoreId]
 *  @property {string|null} [conversationId]
 *  @property {any[]} [messages]
 *  @property {any[]} [todos]
 *  @property {any[]} [ui]
 *  @property {boolean} [skipRestore]
 */

/** @returns {string} */
function checkpointsFile() {
  if (process.env.LOOM_CHECKPOINTS_FILE) return process.env.LOOM_CHECKPOINTS_FILE;
  const dir = process.env.LOOM_CONFIG_DIR || path.join(os.homedir(), '.loom');
  return path.join(dir, 'checkpoints.json');
}

/** @returns {string} */
function newId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

/** @param {any} value @returns {any} */
function copyJson(value) {
  try {
    return JSON.parse(JSON.stringify(value === undefined ? null : value));
  } catch {
    return null;
  }
}

/** @param {any} value @param {number} max @returns {any[]} */
function boundedList(value, max) {
  const list = Array.isArray(value) ? value : [];
  return copyJson(list.slice(-max)) || [];
}

/** @param {any[]} points @returns {any[]} */
function compact(points) {
  if (!Array.isArray(points)) return [];
  return points.filter((p) => p && typeof p === 'object' && typeof p.id === 'string').slice(-MAX_CHECKPOINTS);
}

/** @returns {Checkpoint[]} */
function loadCheckpoints() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(checkpointsFile(), 'utf8'));
  } catch {
    return [];
  }
  return compact(parsed);
}

/** @param {any[]} points */
function writeCheckpoints(points) {
  const file = checkpointsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(compact(points)));
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

/**
 * Create and persist a checkpoint. Files are snapshotted synchronously unless
 * restoreId/skipRestore is supplied (the TUI already created the restore point
 * asynchronously so snapshotting never blocks input).
 * @param {CheckpointInput} input
 * @returns {Checkpoint}
 */
function createCheckpoint(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const cwd = path.resolve(opts.cwd || process.cwd());
  let restoreId = typeof opts.restoreId === 'string' && opts.restoreId ? opts.restoreId : null;
  if (!restoreId && !opts.skipRestore) {
    try {
      const rp = restore.createRestorePoint(String(opts.label || ''), cwd);
      if (rp && rp.id) restoreId = rp.id;
    } catch {}
  }
  /** @type {Checkpoint} */
  const checkpoint = {
    id: newId(),
    at: Date.now(),
    label: String(opts.label || '').slice(0, MAX_LABEL),
    cwd,
    restoreId,
    conversationId: typeof opts.conversationId === 'string' ? opts.conversationId : null,
    messages: boundedList(opts.messages, MAX_MESSAGES),
    todos: boundedList(opts.todos, 500),
  };
  if (Array.isArray(opts.ui)) checkpoint.ui = boundedList(opts.ui, MAX_MESSAGES);
  const points = loadCheckpoints();
  points.push(checkpoint);
  writeCheckpoints(points);
  return checkpoint;
}

/**
 * Async wrapper used by the TUI. When restoreId is absent, snapshots the
 * project asynchronously with restore.createRestorePointAsync.
 * @param {CheckpointInput} input
 * @returns {Promise<Checkpoint>}
 */
async function createCheckpointAsync(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const cwd = path.resolve(opts.cwd || process.cwd());
  let restoreId = typeof opts.restoreId === 'string' && opts.restoreId ? opts.restoreId : null;
  if (!restoreId && !opts.skipRestore) {
    try {
      const rp = await restore.createRestorePointAsync(String(opts.label || ''), cwd);
      if (rp && rp.id) restoreId = rp.id;
    } catch {}
  }
  /** @type {Checkpoint} */
  const checkpoint = {
    id: newId(),
    at: Date.now(),
    label: String(opts.label || '').slice(0, MAX_LABEL),
    cwd,
    restoreId,
    conversationId: typeof opts.conversationId === 'string' ? opts.conversationId : null,
    messages: boundedList(opts.messages, MAX_MESSAGES),
    todos: boundedList(opts.todos, 500),
  };
  if (Array.isArray(opts.ui)) checkpoint.ui = boundedList(opts.ui, MAX_MESSAGES);
  const points = loadCheckpoints();
  points.push(checkpoint);
  writeCheckpoints(points);
  return checkpoint;
}

/**
 * List checkpoints for a project, newest first.
 * @param {string} [base]
 * @returns {Checkpoint[]}
 */
function listCheckpoints(base) {
  const cwd = path.resolve(base || process.cwd());
  return loadCheckpoints().filter((p) => p.cwd === cwd).slice().reverse();
}

/**
 * @param {string} id
 * @returns {Checkpoint|null}
 */
function getCheckpoint(id) {
  return loadCheckpoints().find((p) => p.id === id) || null;
}

/**
 * Resolve "last", a 1-based newest-first index, or a full/unique id prefix.
 * @param {string} ref
 * @param {string} [base]
 * @returns {Checkpoint|null}
 */
function resolveCheckpointRef(ref, base) {
  const list = listCheckpoints(base);
  if (!list.length) return null;
  const raw = String(ref == null ? '' : ref).trim();
  if (!raw || raw === 'last' || raw === 'latest') return list[0];
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw) - 1;
    return idx >= 0 && idx < list.length ? list[idx] : null;
  }
  const exact = list.find((p) => p.id === raw);
  if (exact) return exact;
  const matches = list.filter((p) => p.id.startsWith(raw));
  return matches.length === 1 ? matches[0] : null;
}

/** @param {string} [base] @returns {Checkpoint|null} */
function latestCheckpoint(base) {
  return listCheckpoints(base)[0] || null;
}

/**
 * Rewind working tree and return the stored conversation snapshot. The caller
 * applies checkpoint.messages/ui/todos to its live session/UI. If the file
 * restore point is missing, conversation state is still returned and the
 * restore section reports the error.
 * @param {string} [ref]
 * @param {{cwd?: string, restoreFiles?: boolean}} [opts]
 * @returns {{ok: boolean, error?: string, checkpoint?: Checkpoint, restore?: any}}
 */
function rewindCheckpoint(ref, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const base = path.resolve(options.cwd || process.cwd());
  const checkpoint = resolveCheckpointRef(ref || 'last', base);
  if (!checkpoint) return { ok: false, error: 'Checkpoint not found.' };
  let restoreResult = null;
  if (options.restoreFiles !== false && checkpoint.restoreId) {
    restoreResult = restore.restoreTo(checkpoint.restoreId, checkpoint.cwd || base);
    if (!restoreResult || !restoreResult.ok) {
      return {
        ok: false,
        error: (restoreResult && restoreResult.error) || 'Restore point not found.',
        checkpoint,
        restore: restoreResult,
      };
    }
  }
  return { ok: true, checkpoint, restore: restoreResult };
}

/**
 * @param {string} [base] Removes checkpoints for one project, or all when omitted.
 * @returns {number} removed count
 */
function clearCheckpoints(base) {
  const all = loadCheckpoints();
  if (!base) {
    writeCheckpoints([]);
    return all.length;
  }
  const cwd = path.resolve(base);
  const kept = all.filter((p) => p.cwd !== cwd);
  writeCheckpoints(kept);
  return all.length - kept.length;
}

module.exports = {
  MAX_CHECKPOINTS,
  checkpointsFile,
  createCheckpoint,
  createCheckpointAsync,
  listCheckpoints,
  getCheckpoint,
  resolveCheckpointRef,
  latestCheckpoint,
  rewindCheckpoint,
  clearCheckpoints,
};
