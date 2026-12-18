const fs = require('fs');
const path = require('path');

const MAX_AUDIT_BYTES = 2 * 1024 * 1024;
const MAX_INPUT_CHARS = 3000;
const MAX_STRING_CHARS = 600;
const MAX_PREVIEW_CHARS = 360;
const MAX_RULE_KEY_CHARS = 240;

// Keys whose values must never be written to disk. Keep this specific enough
// that ordinary fields like "author" are not redacted.
const SENSITIVE_KEY = /(?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|api_?token|access[_-]?key|private[_-]?key|authorization|auth[_-]?token|cookie|credential)/i;
const REDACTED = '[REDACTED]';

/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function truncate(text, max) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  if (max <= 3) return s.slice(0, Math.max(0, max));
  return s.slice(0, max - 3) + '...';
}

/**
 * Redact common secret shapes from a free-form string (commands, errors,
 * rule keys, previews). This is best-effort defense in depth; structured
 * sensitive keys are redacted separately by sanitizeValue().
 * @param {any} value
 * @returns {string}
 */
function redactText(value) {
  let s = String(value == null ? '' : value);
  s = s.replace(/(\bBearer\s+)[A-Za-z0-9._~+\/-]{6,}/gi, '$1' + REDACTED);
  s = s.replace(/(\bhttps?:\/\/[^:\/\s@]+:)([^@\/\s]+)(@)/gi, '$1' + REDACTED + '$3');
  s = s.replace(
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret|password|passwd|passphrase|pwd|token|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    '$1' + REDACTED,
  );
  s = s.replace(
    /(\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/g,
    '$1' + REDACTED,
  );
  return s;
}

/**
 * @param {any} value
 * @param {number} [max]
 * @returns {string}
 */
function previewText(value, max = MAX_PREVIEW_CHARS) {
  let raw;
  if (typeof value === 'string') raw = value;
  else if (value == null) raw = '';
  else {
    try { raw = JSON.stringify(value); } catch { raw = String(value); }
  }
  return truncate(redactText(raw).replace(/\s+/g, ' ').trim(), max);
}

/**
 * @param {any} value
 * @param {Set<any>} seen
 * @returns {Record<string, any>|null}
 */
function redactMap(value, seen) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (seen.has(value)) return { _circular: true };
  const out = /** @type {Record<string, any>} */ ({});
  for (const key of Object.keys(value).slice(0, 50)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = REDACTED;
  }
  return out;
}

/**
 * @param {any} value
 * @param {number} depth
 * @param {Set<any>} seen
 * @param {number} maxString
 * @returns {any}
 */
function sanitizeValue(value, depth, seen, maxString) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string') return truncate(redactText(value), maxString);
  if (type === 'number' || type === 'boolean') return value;
  if (type === 'bigint') return truncate(String(value), maxString);
  if (type !== 'object') return truncate(redactText(String(value)), maxString);
  if (seen.has(value)) return '[Circular]';
  if (depth >= 4) return previewText(value, 200);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1, seen, maxString));
      if (value.length > 50) out.push('...+(' + (value.length - 50) + ' more)');
      return out;
    }
    const out = /** @type {Record<string, any>} */ ({});
    const keys = Object.keys(value);
    for (const key of keys.slice(0, 50)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const lower = key.toLowerCase();
      const raw = /** @type {any} */ (value)[key];
      if (SENSITIVE_KEY.test(key)) {
        out[key] = REDACTED;
      } else if (lower === 'env' || lower === 'headers') {
        const mapped = redactMap(raw, seen);
        out[key] = mapped || sanitizeValue(raw, depth + 1, seen, maxString);
      } else {
        out[key] = sanitizeValue(raw, depth + 1, seen, maxString);
      }
    }
    if (keys.length > 50) out._truncatedKeys = keys.length - 50;
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * @param {any} input
 * @returns {Record<string, any>}
 */
function sanitizeInput(input) {
  let clean = sanitizeValue(input === undefined ? {} : input, 0, new Set(), MAX_STRING_CHARS);
  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) clean = { value: clean };
  let serialized = '';
  try { serialized = JSON.stringify(clean); } catch { serialized = '[unserializable]'; }
  if (serialized.length > MAX_INPUT_CHARS) {
    return {
      _truncated: true,
      preview: truncate(redactText(serialized), MAX_INPUT_CHARS),
    };
  }
  return /** @type {Record<string, any>} */ (clean);
}

/**
 * @param {any} at
 * @returns {string}
 */
function normalizeAt(at) {
  if (at instanceof Date && !Number.isNaN(at.getTime())) return at.toISOString();
  if (typeof at === 'number' && Number.isFinite(at)) return new Date(at).toISOString();
  if (typeof at === 'string' && at.trim()) {
    const d = new Date(at);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Normalize entry fields, redacting secrets and bounding every free-form
 * value before it is written as one JSONL row.
 * @param {Record<string, any>} entry
 * @returns {Record<string, any>}
 */
function normalizeEntry(entry) {
  const src = entry && typeof entry === 'object' ? entry : {};
  const out = /** @type {Record<string, any>} */ ({ at: normalizeAt(src.at) });
  for (const [key, value] of Object.entries(src)) {
    if (key === 'at') continue;
    if (key === 'input') {
      out.input = sanitizeInput(value);
    } else if (key === 'resultPreview' || key === 'result') {
      out.resultPreview = previewText(value, MAX_PREVIEW_CHARS);
    } else if (key === 'error') {
      out.error = previewText(value, 500);
    } else if (key === 'arg') {
      out.arg = previewText(value, 240);
    } else if (key === 'ruleKey') {
      out.ruleKey = previewText(value, MAX_RULE_KEY_CHARS);
    } else if (key === 'reason' || key === 'note' || key === 'ruleChange') {
      out[key] = previewText(value, 240);
    } else if (key === 'tool' || key === 'sessionId' || key === 'agent' || key === 'mode' ||
               key === 'status' || key === 'decision' || key === 'source' || key === 'type' ||
               key === 'from' || key === 'to') {
      out[key] = value == null ? value : previewText(value, 160);
    } else {
      out[key] = sanitizeValue(value, 0, new Set(), MAX_STRING_CHARS);
    }
  }
  return out;
}

/**
 * Resolve the project-scoped audit log path. Precedence: explicit opts.file,
 * LOOM_AUDIT_FILE, then <cwd>/.loom/audit.jsonl.
 * @param {{ cwd?: string, file?: string }} [opts]
 * @returns {string}
 */
function auditFile(opts = {}) {
  if (opts.file) return path.resolve(String(opts.file));
  if (process.env.LOOM_AUDIT_FILE) return path.resolve(process.env.LOOM_AUDIT_FILE);
  const cwd = opts.cwd ? path.resolve(String(opts.cwd)) : process.cwd();
  return path.join(cwd, '.loom', 'audit.jsonl');
}

/**
 * Append one redacted audit row. Rotates to audit.jsonl.1 once the active file
 * reaches 2 MB so a long-lived project cannot grow without bound.
 * @param {Record<string, any>} entry
 * @param {{ cwd?: string, file?: string }} [opts]
 * @returns {Record<string, any>}
 */
function appendAudit(entry, opts = {}) {
  const normalized = normalizeEntry(entry);
  const file = auditFile(opts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const st = fs.statSync(file);
    if (st.size >= MAX_AUDIT_BYTES) {
      const rotated = file + '.1';
      try { fs.rmSync(rotated, { force: true }); } catch {}
      try { fs.renameSync(file, rotated); } catch {}
    }
  } catch {}
  fs.appendFileSync(file, JSON.stringify(normalized) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return normalized;
}

/**
 * Read audit entries oldest -> newest, including the rotated file when
 * present. Malformed lines are skipped instead of breaking the whole log.
 * @param {{ cwd?: string, file?: string, limit?: number, since?: number, type?: string, sessionId?: string }} [opts]
 * @returns {Array<Record<string, any>>}
 */
function readAudit(opts = {}) {
  const file = auditFile(opts);
  const files = [file + '.1', file];
  const entries = [];
  for (const candidate of files) {
    let raw = '';
    try { raw = fs.readFileSync(candidate, 'utf8'); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      if (opts.type && row.type !== opts.type) continue;
      if (opts.sessionId && row.sessionId !== opts.sessionId) continue;
      if (opts.since != null) {
        const ts = Date.parse(String(row.at || ''));
        if (!Number.isFinite(ts) || ts < Number(opts.since)) continue;
      }
      entries.push(row);
    }
  }
  const limit = Number(opts.limit);
  if (Number.isFinite(limit) && limit > 0) return entries.slice(-Math.floor(limit));
  return entries;
}

/**
 * Delete the active audit log and its rotated backup.
 * @param {{ cwd?: string, file?: string }} [opts]
 * @returns {{ cleared: boolean, file: string }}
 */
function clearAudit(opts = {}) {
  const file = auditFile(opts);
  let cleared = false;
  for (const candidate of [file, file + '.1']) {
    try {
      if (fs.existsSync(candidate)) {
        fs.rmSync(candidate, { force: true });
        cleared = true;
      }
    } catch {}
  }
  return { cleared, file };
}

/**
 * Copy the normalized JSONL log to an export path (default:
 * .loom/audit-export.jsonl beside the active log).
 * @param {{ cwd?: string, file?: string, out?: string }} [opts]
 * @returns {{ exported: number, file: string, error?: string }}
 */
function exportAudit(opts = {}) {
  const source = auditFile(opts);
  const entries = readAudit(opts);
  const cwd = opts.cwd ? path.resolve(String(opts.cwd)) : process.cwd();
  const outPath = opts.out
    ? path.resolve(cwd, String(opts.out))
    : path.join(path.dirname(source), 'audit-export.jsonl');
  if (path.resolve(outPath) === path.resolve(source) || path.resolve(outPath) === path.resolve(source + '.1')) {
    return { exported: 0, file: outPath, error: 'Export path must differ from the active audit log.' };
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const body = entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : '');
  fs.writeFileSync(outPath, body, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(outPath, 0o600); } catch {}
  return { exported: entries.length, file: outPath };
}

/**
 * @param {any} input
 * @returns {string}
 */
function inputSummary(input) {
  if (!input || typeof input !== 'object') return '';
  const preferred = ['command', 'filePath', 'path', 'pattern', 'query', 'url', 'agent', 'action', 'id', 'name', 'prompt', 'question'];
  for (const key of preferred) {
    const value = /** @type {Record<string, any>} */ (input)[key];
    if (value != null && value !== '') return previewText(value, 160);
  }
  return previewText(input, 100);
}

/**
 * Human-readable one-line-per-entry rendering for /audit and CLI output.
 * @param {Array<Record<string, any>>} entries
 * @returns {string}
 */
function formatAudit(entries) {
  if (!Array.isArray(entries) || !entries.length) return 'No audit entries yet.';
  return entries.map((entry) => {
    const at = entry && entry.at ? String(entry.at).replace('T', ' ').slice(0, 19) : '?';
    if (entry.type === 'profile') {
      return '[' + at + '] [profile] ' + (entry.from || '?') + ' -> ' + (entry.to || '?');
    }
    if (entry.type === 'rule') {
      const change = entry.ruleChange || entry.change || entry.value || 'changed';
      const rule = entry.ruleKey ? '  ' + truncate(String(entry.ruleKey), MAX_RULE_KEY_CHARS) : '';
      return '[' + at + '] [rule] ' + change + rule;
    }
    const tool = entry.tool || 'tool';
    const status = entry.status || (entry.error ? 'error' : 'ok');
    const flags = [];
    if (entry.decision) flags.push(String(entry.decision));
    if (entry.approved === true) flags.push('approved');
    if (entry.approved === false && entry.decision === 'ask') flags.push('not approved');
    if (entry.auto) flags.push('auto');
    if (entry.source) flags.push('source=' + entry.source);
    let line = '[' + at + '] [' + status + '] ' + tool + (flags.length ? ' (' + flags.join(', ') + ')' : '');
    const arg = entry.arg || inputSummary(entry.input);
    if (arg) line += ' ' + previewText(arg, 160);
    if (entry.durationMs != null && Number.isFinite(Number(entry.durationMs))) {
      line += '  ' + Math.round(Number(entry.durationMs)) + 'ms';
    }
    if (entry.error) line += '  error: ' + previewText(entry.error, 200);
    return line;
  }).join('\n');
}

/**
 * @param {boolean} enabled
 * @param {string} file
 * @returns {string}
 */
function auditHelp(enabled, file) {
  return [
    'Audit log (' + (enabled ? 'ON' : 'OFF') + '): ' + file,
    '  /audit                 Status + recent entries',
    '  /audit tail [n]        Show the last n entries (default 20, max 200)',
    '  /audit on | off        Enable/disable audit logging (saved to config)',
    '  /audit clear           Delete the audit log and its rotated backup',
    '  /audit export [path]   Export entries as JSONL (default .loom/audit-export.jsonl)',
    '',
    'Every tool call records its redacted input, permission decision, outcome, and',
    'duration. Profile and saved-rule changes are recorded too. Secrets are redacted',
    'and values are bounded before anything is written.',
  ].join('\n');
}

module.exports = {
  MAX_AUDIT_BYTES,
  MAX_INPUT_CHARS,
  MAX_PREVIEW_CHARS,
  REDACTED,
  SENSITIVE_KEY,
  truncate,
  redactText,
  previewText,
  sanitizeInput,
  sanitizeValue,
  normalizeEntry,
  auditFile,
  appendAudit,
  readAudit,
  clearAudit,
  exportAudit,
  formatAudit,
  auditHelp,
};
