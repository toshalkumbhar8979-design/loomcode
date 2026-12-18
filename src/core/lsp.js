// LSP — tiny Language Server Protocol client that surfaces diagnostics to the
// agent (OpenCode-style). Disabled by default; enable via config.json `lsp`:
//
//   lsp: true   → all built-in servers enabled
//   lsp: { ... } → built-ins + overrides / custom servers
//   lsp: { typescript: { command: ["npx","typescript-language-server","--stdio"], extensions: [".ts"] } } → override
//   lsp: { myls: { command: ["my-ls","--stdio"], extensions: [".zzz"] } } → custom
//   lsp: { typescript: { disabled: true } } → disable one
//
// JSON-RPC runs over the server's stdio using Content-Length framing (the LSP
// wire format). Diagnostics pushed as textDocument/publishDiagnostics are
// captured per document.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig } = require('../config/settings');

/** @typedef {Object} LspServerDef
 *  @property {Array<string>} command
 *  @property {Array<string>} extensions
 */

/** @typedef {Object} LspDiagnostic
 *  @property {string} message
 *  @property {string} source
 *  @property {string} severity   error | warning | info | hint
 *  @property {number} severityCode
 *  @property {number} line
 *  @property {number} character
 *  @property {number} endLine
 *  @property {number} endCharacter
 *  @property {string} [code]
 */

/** @typedef {{line: number, character: number}} LspPosition */
/** @typedef {{start: LspPosition, end: LspPosition}} LspRange */
/** @typedef {{range: LspRange, newText: string}} LspTextEdit */
/** @typedef {{changes?: Record<string, Array<LspTextEdit>>, documentChanges?: Array<any>}} LspWorkspaceEdit */
/** @typedef {{uri: string, file: string, line: number, character: number, endLine: number, endCharacter: number}} LspLocation */
/** @typedef {{file: string, edits: number}} LspChangedFile */
/** @typedef {{ok: boolean, error?: string, id?: string, dryRun?: boolean, changedFiles?: Array<string>, edits?: number, files?: Array<LspChangedFile>, content?: string}} LspApplyResult */
/** @typedef {{ok: boolean, error?: string, id?: string, dryRun?: boolean, changedFiles?: Array<string>, edits?: number, files?: Array<LspChangedFile>}} LspRenameResult */
/** @typedef {{ok: boolean, error?: string, id?: string, locations?: Array<LspLocation>, count?: number}} LspReferencesResult */
/** @typedef {{ok: boolean, error?: string, id?: string, actions?: Array<any>}} LspCodeActionsResult */
/** @typedef {{ok: boolean, id?: string, def?: LspServerDef, conn?: LspConnection, uri?: string, error?: string}} LspConnectResult */

/** @type {Record<string, LspServerDef>} */
const DEFAULT_LSP = {
  typescript: {
    command: ['npx', 'typescript-language-server', '--stdio'],
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
  },
  eslint: {
    command: ['npx', 'vscode-langservers-extracted', '--stdio'],
    extensions: ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.vue'],
  },
  pyright: {
    command: ['npx', 'pyright-langserver', '--stdio'],
    extensions: ['.py', '.pyi'],
  },
  bash: { command: ['bash-language-server', 'start'], extensions: ['.sh', '.bash', '.zsh', '.ksh'] },
  gopls: { command: ['gopls', 'serve'], extensions: ['.go'] },
  rust: { command: ['rust-analyzer'], extensions: ['.rs'] },
  dart: { command: ['dart', 'language-server'], extensions: ['.dart'] },
  yaml: { command: ['yaml-language-server', '--stdio'], extensions: ['.yaml', '.yml'] },
  terraform: { command: ['terraform-ls', 'serve'], extensions: ['.tf', '.tfvars'] },
  clangd: { command: ['clangd', '--background-index'], extensions: ['.c', '.h', '.cpp', '.hpp', '.cc', '.cxx', '.hxx', '.ino'] },
  zig: { command: ['zls'], extensions: ['.zig', '.zon'] },
  lua: { command: ['lua-language-server'], extensions: ['.lua'] },
};

/** Resolve the enabled LSP servers from config + built-ins.
 * @returns {{enabled: boolean, servers: Record<string, LspServerDef>}} */
function enabledServers() {
  const cfg = loadConfig();
  const l = cfg.lsp;
  if (l === false || l === undefined || l === null) return { enabled: false, servers: /** @type {Record<string, LspServerDef>} */ ({}) };
  if (l === true) return { enabled: true, servers: { ...DEFAULT_LSP } };
  if (l && typeof l === 'object') {
    const out = /** @type {Record<string, LspServerDef>} */ ({});
    for (const [id, def] of Object.entries(DEFAULT_LSP)) {
      const u = l[id];
      const merged = { command: def.command, extensions: def.extensions, ...(u && typeof u === 'object' ? u : {}) };
      if (merged.disabled) continue;
      out[id] = /** @type {LspServerDef} */ ({ command: merged.command, extensions: merged.extensions });
    }
    for (const [id, u] of Object.entries(l)) {
      if (!u || typeof u !== 'object') continue;
      if (u.command && Array.isArray(u.extensions)) {
        if (!u.disabled) out[id] = /** @type {LspServerDef} */ ({ command: u.command, extensions: u.extensions });
      }
    }
    return { enabled: true, servers: out };
  }
  return { enabled: false, servers: /** @type {Record<string, LspServerDef>} */ ({}) };
}

/** Pick the server that handles an extension (deterministic id order).
 * @param {string} ext
 * @returns {{found: boolean, id?: string, def?: LspServerDef, reason?: string}} */
function findServerForExt(ext) {
  const { enabled, servers } = enabledServers();
  if (!enabled) return { found: false, reason: 'LSP is disabled (set config lsp: true to enable)' };
  const extLower = ext.toLowerCase();
  const ids = Object.keys(servers).sort();
  for (const id of ids) {
    if (servers[id].extensions.some((e) => e.toLowerCase() === extLower)) {
      return { found: true, id, def: servers[id] };
    }
  }
  return { found: false, reason: `no enabled LSP server handles extension "${ext}"` };
}

let nextId = 1;
const connections = new Map();

/** Incremental parser for Content-Length framed JSON-RPC messages. */
class FrameDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }
  /** Append a chunk and return any fully framed messages.
   * @param {Buffer|string} chunk
   * @returns {Array<object>} */
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    const out = [];
    let idx;
    while ((idx = this.buffer.indexOf('\r\n\r\n')) !== -1) {
      const header = this.buffer.slice(0, idx).toString('utf8');
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      const headLen = idx + 4;
      if (!m) {
        this.buffer = this.buffer.slice(headLen);
        continue;
      }
      const len = Number(m[1]);
      if (this.buffer.length < headLen + len) break;
      const body = this.buffer.slice(headLen, headLen + len);
      this.buffer = this.buffer.slice(headLen + len);
      try {
        out.push(JSON.parse(body.toString('utf8')));
      } catch {}
    }
    return out;
  }
}

/** A single LSP server process with pending-request routing. */
class LspConnection {
  /**
   * @param {string} id
   * @param {LspServerDef} def
   */
  constructor(id, def) {
    this.id = id;
    this.def = def;
    this.child = null;
    this.decoder = new FrameDecoder();
    this.pending = new Map();
    this.diagnostics = new Map(); // uri -> array of diagnostics
    this.diagSeq = new Map(); // uri -> publish count
    this.diagVersions = new Map(); // uri -> last published document version
    this.versions = new Map(); // uri -> current document version
    this.diagWaiters = new Map(); // uri -> array of resolve callbacks
    this.ready = null;
    this.openedFiles = new Set();
    /** @type {Record<string, any>} */
    this.capabilities = {};
  }

  start() {
    if (this.child) return this.ready || Promise.resolve();
    const def = this.def;
    const isWin = process.platform === 'win32';
    // npx on Windows must go through cmd so the shim resolves.
    const cmd = def.command[0];
    const rest = def.command.slice(1);
    this.child = isWin && cmd === 'npx'
      ? spawn('cmd', ['/c', 'npx', ...rest], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      : spawn(cmd, rest, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child.stdout.on('data', (d) => {
      for (const msg of this.decoder.push(d)) this.handleMessage(msg);
    });
    this.child.stdin.on('error', () => {});
    const initTimer = setTimeout(() => {
      if (this._readyReject) this._readyReject(new Error(`LSP server ${this.id} initialize timed out`));
    }, 30000);
    this.ready = new Promise((resolve, reject) => {
      this._readyResolve = (v) => { clearTimeout(initTimer); resolve(v); };
      this._readyReject = (e) => { clearTimeout(initTimer); reject(e); };
    });
    this.child.on('error', (err) => {
      if (this._readyReject) this._readyReject(err && err.message ? err : new Error(`LSP server ${this.id} failed to start`));
      this.stop();
    });
    this.child.on('exit', () => {
      this.child = null;
      if (this._readyReject) this._readyReject(new Error(`LSP server ${this.id} exited`));
      for (const p of this.pending.values()) p.reject(new Error(`LSP server ${this.id} exited`));
      this.pending.clear();
    });
    // initialize handshake
    this.sendRequest('initialize', {
      processId: process.pid,
      rootUri: pathToUri(process.cwd()),
      capabilities: {
        textDocument: {
          publishDiagnostics: { relatedInformation: true },
          rename: { prepareSupport: true },
          references: {},
          codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: [] } } },
        },
        workspace: { workspaceEdit: { documentChanges: true } },
      },
    }).then((result) => {
      this.capabilities = (result && result.capabilities) || {};
      this.sendNotification('initialized', {});
      if (this._readyResolve) this._readyResolve(null);
    }).catch((e) => {
      if (this._readyReject) this._readyReject(e);
    });
    return this.ready;
  }

  /** Route a parsed frame to a response or a notification handler.
   * @param {object} msg */
  handleMessage(msg) {
    if (msg.id != null) {
      const p = this.pending.get(String(msg.id));
      if (p) {
        this.pending.delete(String(msg.id));
        if (msg.error) p.reject(new Error(msg.error.message || 'LSP error'));
        else p.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      const uri = msg.params && msg.params.uri;
      if (uri) {
        this.diagnostics.set(uri, msg.params.diagnostics || []);
        this.diagSeq.set(uri, (this.diagSeq.get(uri) || 0) + 1);
        if (msg.params.version != null) this.diagVersions.set(uri, msg.params.version);
        const waiters = this.diagWaiters.get(uri);
        if (waiters && waiters.length) {
          this.diagWaiters.delete(uri);
          for (const resolve of waiters) resolve();
        }
      }
    }
  }

  /** Wait until a publishDiagnostics notification arrives for `uri` after
   *  `afterSeq`. Resolves immediately if one already arrived.
   *  @param {string} uri
   *  @param {number} afterSeq
   *  @param {number} timeoutMs
   *  @returns {Promise<void>} */
  waitForDiagnostics(uri, afterSeq, timeoutMs) {
    if ((this.diagSeq.get(uri) || 0) > afterSeq) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      /** @type {NodeJS.Timeout|undefined} */
      let timer;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        const list = this.diagWaiters.get(uri);
        if (list) {
          const i = list.indexOf(finish);
          if (i >= 0) list.splice(i, 1);
          if (!list.length) this.diagWaiters.delete(uri);
        }
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      const list = this.diagWaiters.get(uri) || [];
      list.push(finish);
      this.diagWaiters.set(uri, list);
      if ((this.diagSeq.get(uri) || 0) > afterSeq) finish();
    });
  }

  /** Send a request to the server. When `timeoutMs` is set, reject and drop
   *  the pending entry if no response arrives in time.
   *  @param {string} method
   *  @param {object} params
   *  @param {number} [timeoutMs]
   *  @returns {Promise<any>} */
  sendRequest(method, params, timeoutMs) {
    if (!this.child) return Promise.reject(new Error('LSP server not started'));
    const id = String(nextId++);
    return new Promise((resolve, reject) => {
      /** @type {NodeJS.Timeout|undefined} */
      let timer;
      const settle = () => { if (timer) { clearTimeout(timer); timer = undefined; } };
      this.pending.set(id, {
        resolve: (/** @type {any} */ value) => { settle(); resolve(value); },
        reject: (/** @type {any} */ err) => { settle(); reject(err); },
      });
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`LSP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.write({ jsonrpc: '2.0', id: Number(id), method, params: params || {} });
    });
  }

  /** Start the server if needed, open the document, and return its URI.
   *  @param {string} filePath
   *  @returns {Promise<string>} */
  async openDocument(filePath) {
    await this.start();
    await this.didOpen(path.resolve(filePath));
    return pathToUri(filePath);
  }

  /** Send a request after ensuring the document is open.
   *  @param {string} filePath
   *  @param {string} method
   *  @param {object} params
   *  @param {number} [timeoutMs]
   *  @returns {Promise<any>} */
  async requestForDocument(filePath, method, params, timeoutMs = 10000) {
    await this.openDocument(filePath);
    return this.sendRequest(method, params, timeoutMs);
  }

  /** @param {string} method
   *  @param {object} params */
  sendNotification(method, params) {
    if (!this.child) return;
    this.write({ jsonrpc: '2.0', method, params: params || {} });
  }

  /** @param {object} obj */
  write(obj) {
    if (!this.child || this.child.stdin.destroyed) return;
    const body = JSON.stringify(obj);
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  /** @param {string} filePath */
  async didOpen(filePath) {
    if (this.openedFiles.has(filePath)) return;
    const text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    const uri = pathToUri(filePath);
    const languageId = {
      '.ts': 'typescript', '.tsx': 'typescriptreact',
      '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
      '.py': 'python',
    }[path.extname(filePath).toLowerCase()] || 'plaintext';
    this.versions.set(uri, 1);
    this.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId, version: 1, text },
    });
    this.openedFiles.add(filePath);
  }

  /** Push the on-disk contents after an edit so diagnostics are not stale.
   *  @param {string} filePath
   *  @returns {number} the new document version */
  didChange(filePath) {
    const uri = pathToUri(filePath);
    const text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    const version = (this.versions.get(uri) || 1) + 1;
    this.versions.set(uri, version);
    this.sendNotification('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
    return version;
  }

  /** @param {string} uri
   * @returns {Array<LspDiagnostic>} */
  getDiagnosticsForUri(uri) {
    return normalizeDiagnostics(this.diagnostics.get(uri) || []);
  }

  stop() {
    if (this.child) {
      try {
        this.child.stdin.end();
        this.child.kill();
      } catch {}
      this.child = null;
    }
    this.ready = null;
  }
}

/** @param {string} p
 * @returns {string} */
function pathToUri(p) {
  const abs = path.resolve(p).replace(/\\/g, '/');
  return 'file://' + (abs.startsWith('/') ? '' : '/') + abs;
}

/** Map LSP severity ints to readable labels.
 * @param {Array<object>} diags
 * @returns {Array<LspDiagnostic>} */
function normalizeDiagnostics(diags) {
  return (diags || []).map((d) => {
    const sev = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' }[d.severity] || 'info';
    const r = d.range || { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
    return {
      message: String(d.message || '').replace(/\s+/g, ' ').trim(),
      source: String(d.source || ''),
      severity: sev,
      severityCode: d.severity || 0,
      line: (r.start && r.start.line) || 0,
      character: (r.start && r.start.character) || 0,
      endLine: (r.end && r.end.line) || 0,
      endCharacter: (r.end && r.end.character) || 0,
      code: d.code != null ? String(d.code) : undefined,
    };
  });
}

const STALE = new Map(); // filePath -> last diagnostics

/** Run diagnostics for a file: start the server if needed, open the doc,
 *  refresh it when it is already open, wait for the new publishDiagnostics,
 *  cache it, and return it.
 * @param {string} filePath
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.force] send didChange for already-open files (default true)
 * @returns {Promise<{ok: boolean, diagnostics: Array<LspDiagnostic>, id?: string, fresh?: boolean, error?: string}>} */
async function checkFile(filePath, opts = {}) {
  filePath = path.resolve(filePath);
  const timeoutMs = opts.timeoutMs || 4000;
  const force = opts.force !== false;
  const connected = await connectForFile(filePath);
  if (!connected.ok || !connected.conn || !connected.uri || !connected.id) {
    return { ok: false, diagnostics: [], error: connected.error || 'server not resolved' };
  }
  const id = connected.id;
  const conn = connected.conn;
  const uri = connected.uri;
  const wasOpen = conn.openedFiles.has(filePath);
  const beforeSeq = conn.diagSeq.get(uri) || 0;
  await conn.didOpen(filePath);
  if (force && wasOpen) conn.didChange(filePath);
  const version = conn.versions.get(uri) || 1;
  const deadline = Date.now() + timeoutMs;
  let seen = beforeSeq;
  let fresh = false;
  while (Date.now() < deadline) {
    const seq = conn.diagSeq.get(uri) || 0;
    if (seq > seen) {
      seen = seq;
      const published = conn.diagVersions.get(uri);
      if (published == null || published >= version) {
        fresh = true;
        break;
      }
      continue;
    }
    await conn.waitForDiagnostics(uri, seen, Math.max(1, deadline - Date.now()));
  }
  const diags = conn.getDiagnosticsForUri(uri);
  STALE.set(filePath, diags);
  return { ok: true, diagnostics: diags, id, fresh };
}

/** Render a compact note for an edit result. Only errors and warnings are
 *  included; a clean check adds a short marker so the model knows it ran.
 * @param {any} res
 * @returns {string} */
function formatDiagnosticNote(res) {
  if (!res || !res.ok || res.fresh === false) return '';
  const diags = /** @type {Array<LspDiagnostic>} */ (res.diagnostics || []);
  const errors = diags.filter((d) => d.severity === 'error');
  const warnings = diags.filter((d) => d.severity === 'warning');
  const id = res.id || 'lsp';
  if (!errors.length && !warnings.length) return `\n[lsp ${id}: clean]`;
  const picked = errors.slice(0, 10).concat(warnings.slice(0, 5));
  const lines = picked.map((d) =>
    `${d.severity === 'error' ? 'E' : 'W'} ${d.line + 1}:${d.character + 1} [${d.source || id}] ${d.message.slice(0, 300)}`);
  let note = `\n[lsp ${id}: ${errors.length} error(s), ${warnings.length} warning(s)]\n` + lines.join('\n');
  const extra = errors.length + warnings.length - picked.length;
  if (extra > 0) note += `\n... ${extra} more`;
  return note.slice(0, 4000);
}

const AUTO_VERIFY_BACKOFF = new Map(); // server id -> retry-after timestamp
const AUTO_VERIFY_BACKOFF_MS = 30000;

/** Auto-verify a file after write/edit when an LSP server is enabled.
 *  Returns '' when LSP is disabled, no server handles the extension, or the
 *  check could not complete in time. A failed/slow start backs off for 30s so
 *  repeated edits do not each pay the timeout.
 * @param {string} filePath
 * @returns {Promise<string>} */
async function autoVerify(filePath) {
  const found = findServerForExt(path.extname(filePath));
  if (!found.found) return '';
  const id = found.id || '';
  if (Date.now() < (AUTO_VERIFY_BACKOFF.get(id) || 0)) return '';
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), 6000);
  });
  let res = null;
  try {
    res = await Promise.race([
      checkFile(filePath, { timeoutMs: 4000 }).catch(() => null),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res || !res.ok || res.fresh === false) {
    AUTO_VERIFY_BACKOFF.set(id, Date.now() + AUTO_VERIFY_BACKOFF_MS);
    return '';
  }
  AUTO_VERIFY_BACKOFF.delete(id);
  return formatDiagnosticNote(res);
}

/** Find the configured server for a file, start/reuse its connection.
 *  @param {string} filePath
 *  @returns {Promise<LspConnectResult>} */
async function connectForFile(filePath) {
  const ext = path.extname(filePath);
  const found = findServerForExt(ext);
  if (!found.found || found.id == null || found.def == null) {
    return { ok: false, error: found.reason || 'server not resolved' };
  }
  const id = found.id;
  const def = found.def;
  if (!connections.has(id)) connections.set(id, new LspConnection(id, def));
  const conn = /** @type {LspConnection} */ (connections.get(id));
  try {
    await conn.start();
  } catch (e) {
    connections.delete(id);
    return { ok: false, error: `failed to start ${id}: ${e && e.message ? e.message : e}` };
  }
  return { ok: true, id, def, conn, uri: pathToUri(filePath) };
}

/** Convert a file:// URI back to a local filesystem path.
 *  @param {string} uri
 *  @returns {string} */
function uriToPath(uri) {
  if (!/^file:/i.test(String(uri || ''))) return '';
  try {
    const u = new URL(uri);
    let p = decodeURIComponent(u.pathname);
    if (process.platform === 'win32') {
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      p = p.replace(/\//g, '\\');
      if (u.host) p = '\\\\' + u.host + p;
    } else if (u.host) {
      p = '//' + u.host + p;
    }
    return p;
  } catch {
    return '';
  }
}

/** @param {string} text @returns {Array<number>} */
function lineStartsOf(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

/** Convert an LSP position (0-based line/UTF-16 character) to a string offset.
 *  @param {string} text
 *  @param {Array<number>} starts
 *  @param {LspPosition} pos
 *  @returns {number} */
function positionToOffset(text, starts, pos) {
  const rawLine = pos && Number.isFinite(Number(pos.line)) ? Math.floor(Number(pos.line)) : 0;
  const line = Math.max(0, Math.min(rawLine, starts.length - 1));
  const lineStart = starts[line];
  let lineEnd = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  const rawChar = pos && Number.isFinite(Number(pos.character)) ? Math.floor(Number(pos.character)) : 0;
  const character = Math.max(0, Math.min(rawChar, lineEnd - lineStart));
  return lineStart + character;
}

/** Apply LSP TextEdits to a string: offsets are computed against the original
 *  text, edits are validated for overlaps, then applied from the end.
 *  @param {string} text
 *  @param {Array<LspTextEdit>} edits
 *  @returns {{ok: boolean, content?: string, applied?: number, error?: string}} */
function applyTextEdits(text, edits) {
  if (!Array.isArray(edits)) return { ok: false, error: 'edits must be an array' };
  const starts = lineStartsOf(text);
  /** @type {Array<{start: number, end: number, newText: string}>} */
  const spans = [];
  for (const edit of edits) {
    if (!edit || !edit.range || !edit.range.start || !edit.range.end || typeof edit.newText !== 'string') {
      return { ok: false, error: 'malformed text edit' };
    }
    const start = positionToOffset(text, starts, edit.range.start);
    const end = positionToOffset(text, starts, edit.range.end);
    if (end < start) return { ok: false, error: 'edit range ends before it starts' };
    spans.push({ start, end, newText: edit.newText });
  }
  spans.sort((a, b) => b.start - a.start || b.end - a.end);
  let prevStart = Number.POSITIVE_INFINITY;
  for (const span of spans) {
    if (span.end > prevStart) return { ok: false, error: 'overlapping edits in workspace edit' };
    prevStart = span.start;
  }
  let content = text;
  for (const span of spans) {
    content = content.slice(0, span.start) + span.newText + content.slice(span.end);
  }
  return { ok: true, content, applied: spans.length };
}

/** Collect per-file edits from a WorkspaceEdit (`changes` or
 *  `documentChanges`). Resource operations are rejected because applying file
 *  creates/renames/deletes without transactional support is unsafe.
 *  @param {LspWorkspaceEdit} edit
 *  @returns {{ok: boolean, files?: Map<string, Array<LspTextEdit>>, error?: string}} */
function collectWorkspaceEdits(edit) {
  /** @type {Map<string, Array<LspTextEdit>>} */
  const files = new Map();
  if (!edit || typeof edit !== 'object') return { ok: false, error: 'invalid workspace edit' };
  /** @param {string} uri @param {Array<LspTextEdit>} list */
  const add = (uri, list) => {
    const file = uriToPath(uri);
    if (!file) return 'invalid file URI in workspace edit: ' + String(uri);
    const existing = files.get(file) || [];
    if (!Array.isArray(list)) return 'malformed edits list for ' + file;
    existing.push(...list);
    files.set(file, existing);
    return '';
  };
  if (edit.changes && typeof edit.changes === 'object') {
    for (const [uri, list] of Object.entries(edit.changes)) {
      const err = add(uri, list);
      if (err) return { ok: false, error: err };
    }
  }
  if (Array.isArray(edit.documentChanges)) {
    for (const change of edit.documentChanges) {
      if (change && change.textDocument && Array.isArray(change.edits)) {
        const err = add(String(change.textDocument.uri || ''), change.edits);
        if (err) return { ok: false, error: err };
      } else if (change && change.kind) {
        return { ok: false, error: 'unsupported resource operation in workspace edit: ' + String(change.kind) };
      } else {
        return { ok: false, error: 'malformed documentChanges entry in workspace edit' };
      }
    }
  }
  return { ok: true, files };
}

/** Validate and apply an LSP WorkspaceEdit. Text edits for all files are
 *  computed before anything is written; write failures roll back written
 *  files. When `root` is provided, edits outside that directory are rejected.
 *  @param {LspWorkspaceEdit} edit
 *  @param {{root?: string, dryRun?: boolean}} [opts]
 *  @returns {LspApplyResult} */
function applyWorkspaceEdit(edit, opts = {}) {
  const collected = collectWorkspaceEdits(edit);
  if (!collected.ok || !collected.files) return { ok: false, error: collected.error || 'invalid workspace edit' };
  const root = opts.root ? path.resolve(opts.root) : null;
  /** @type {Array<{file: string, edits: number, content: string, original: string}>} */
  const pending = [];
  let totalEdits = 0;
  for (const [file, list] of collected.files.entries()) {
    if (!list.length) continue;
    if (root) {
      const rel = path.relative(root, file);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return { ok: false, error: `Blocked workspace edit outside root: ${file}` };
      }
    }
    if (!fs.existsSync(file)) return { ok: false, error: `Workspace edit target not found: ${file}` };
    let original;
    try {
      original = fs.readFileSync(file, 'utf8');
    } catch (e) {
      return { ok: false, error: `Cannot read workspace edit target ${file}: ${e && e.message ? e.message : e}` };
    }
    const applied = applyTextEdits(original, list);
    if (!applied.ok || typeof applied.content !== 'string') return { ok: false, error: `${file}: ${applied.error || 'failed to apply edits'}` };
    if (applied.content === original) continue;
    pending.push({ file, edits: applied.applied || 0, content: applied.content, original });
    totalEdits += applied.applied || 0;
  }
  const changedFiles = pending.map((p) => p.file);
  const summaryFiles = pending.map((p) => ({ file: p.file, edits: p.edits }));
  if (opts.dryRun) {
    return { ok: true, dryRun: true, changedFiles, edits: totalEdits, files: summaryFiles };
  }
  /** @type {Array<string>} */
  const written = [];
  try {
    for (const item of pending) {
      fs.mkdirSync(path.dirname(item.file), { recursive: true });
      fs.writeFileSync(item.file, item.content, 'utf8');
      written.push(item.file);
    }
  } catch (e) {
    for (const file of written) {
      const item = pending.find((p) => p.file === file);
      if (!item) continue;
      try { fs.writeFileSync(file, item.original, 'utf8'); } catch {}
    }
    return { ok: false, error: 'Failed to write workspace edit: ' + (e && e.message ? e.message : String(e)) };
  }
  for (const item of pending) {
    for (const conn of connections.values()) {
      if (!conn.openedFiles.has(item.file)) continue;
      try { conn.didChange(item.file); } catch {}
    }
  }
  return { ok: true, dryRun: false, changedFiles, edits: totalEdits, files: summaryFiles };
}

/** Validate a 0-based LSP position.
 *  @param {unknown} line
 *  @param {unknown} character
 *  @returns {string} */
function validatePosition(line, character) {
  const l = Number(line);
  const c = Number(character);
  if (!Number.isFinite(l) || !Number.isFinite(c) || l < 0 || c < 0 || Math.floor(l) !== l || Math.floor(c) !== c) {
    return 'line and character must be non-negative 0-based integers';
  }
  return '';
}

/** Rename the symbol at an LSP position and apply the returned workspace edit.
 *  @param {string} filePath
 *  @param {number} line 0-based line
 *  @param {number} character 0-based UTF-16 column
 *  @param {string} newName
 *  @param {{dryRun?: boolean, root?: string, timeoutMs?: number}} [opts]
 *  @returns {Promise<LspRenameResult>} */
async function renameSymbol(filePath, line, character, newName, opts = {}) {
  const posError = validatePosition(line, character);
  if (posError) return { ok: false, error: posError };
  const cleanName = String(newName || '').trim();
  if (!cleanName) return { ok: false, error: 'newName is required for rename' };
  const target = path.resolve(filePath);
  if (!fs.existsSync(target)) return { ok: false, error: `File not found: ${target}` };
  const connected = await connectForFile(target);
  if (!connected.ok || !connected.conn || !connected.uri || !connected.id) return { ok: false, error: connected.error || 'server not resolved' };
  const conn = connected.conn;
  const timeoutMs = Number(opts.timeoutMs) || 10000;
  try {
    await conn.openDocument(target);
    if (!conn.capabilities || !conn.capabilities.renameProvider) {
      return { ok: false, error: `LSP server "${connected.id}" does not advertise rename support` };
    }
    const edit = await conn.sendRequest('textDocument/rename', {
      textDocument: { uri: connected.uri },
      position: { line: Number(line), character: Number(character) },
      newName: cleanName,
    }, timeoutMs);
    if (!edit || typeof edit !== 'object') return { ok: false, error: 'LSP server returned no workspace edit for rename' };
    const applied = applyWorkspaceEdit(/** @type {LspWorkspaceEdit} */ (edit), { root: opts.root, dryRun: opts.dryRun });
    if (!applied.ok) return { ok: false, error: applied.error || 'workspace edit failed' };
    return { ...applied, id: connected.id };
  } catch (e) {
    return { ok: false, error: `rename failed: ${e && e.message ? e.message : String(e)}` };
  }
}

/** Find references to the symbol at an LSP position.
 *  @param {string} filePath
 *  @param {number} line 0-based line
 *  @param {number} character 0-based UTF-16 column
 *  @param {{includeDeclaration?: boolean, timeoutMs?: number}} [opts]
 *  @returns {Promise<LspReferencesResult>} */
async function findReferences(filePath, line, character, opts = {}) {
  const posError = validatePosition(line, character);
  if (posError) return { ok: false, error: posError };
  const target = path.resolve(filePath);
  if (!fs.existsSync(target)) return { ok: false, error: `File not found: ${target}` };
  const connected = await connectForFile(target);
  if (!connected.ok || !connected.conn || !connected.uri || !connected.id) return { ok: false, error: connected.error || 'server not resolved' };
  const conn = connected.conn;
  const timeoutMs = Number(opts.timeoutMs) || 10000;
  try {
    await conn.openDocument(target);
    if (!conn.capabilities || !conn.capabilities.referencesProvider) {
      return { ok: false, error: `LSP server "${connected.id}" does not advertise references support` };
    }
    const raw = await conn.sendRequest('textDocument/references', {
      textDocument: { uri: connected.uri },
      position: { line: Number(line), character: Number(character) },
      context: { includeDeclaration: opts.includeDeclaration !== false },
    }, timeoutMs);
    /** @type {Array<LspLocation>} */
    const locations = [];
    for (const loc of Array.isArray(raw) ? raw : []) {
      if (!loc || typeof loc !== 'object') continue;
      const uri = String(loc.uri || '');
      const file = uriToPath(uri);
      const range = loc.range || loc.targetSelectionRange;
      if (!file || !range || !range.start || !range.end) continue;
      locations.push({
        uri,
        file,
        line: Number(range.start.line) || 0,
        character: Number(range.start.character) || 0,
        endLine: Number(range.end.line) || 0,
        endCharacter: Number(range.end.character) || 0,
      });
    }
    locations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.character - b.character);
    return { ok: true, id: connected.id, locations, count: locations.length };
  } catch (e) {
    return { ok: false, error: `references failed: ${e && e.message ? e.message : String(e)}` };
  }
}

/** Request code actions for a range (0-based LSP positions).
 *  @param {string} filePath
 *  @param {{start: LspPosition, end: LspPosition}} range
 *  @param {{diagnostics?: Array<any>, only?: Array<string>, timeoutMs?: number}} [opts]
 *  @returns {Promise<LspCodeActionsResult>} */
async function getCodeActions(filePath, range, opts = {}) {
  if (!range || !range.start || !range.end) return { ok: false, error: 'range with start and end positions is required' };
  const startErr = validatePosition(range.start.line, range.start.character);
  const endErr = validatePosition(range.end.line, range.end.character);
  if (startErr || endErr) return { ok: false, error: startErr || endErr };
  const target = path.resolve(filePath);
  if (!fs.existsSync(target)) return { ok: false, error: `File not found: ${target}` };
  const connected = await connectForFile(target);
  if (!connected.ok || !connected.conn || !connected.uri || !connected.id) return { ok: false, error: connected.error || 'server not resolved' };
  const conn = connected.conn;
  const timeoutMs = Number(opts.timeoutMs) || 10000;
  try {
    await conn.openDocument(target);
    if (!conn.capabilities || !conn.capabilities.codeActionProvider) {
      return { ok: false, error: `LSP server "${connected.id}" does not advertise code actions` };
    }
    const context = /** @type {Record<string, any>} */ ({
      diagnostics: Array.isArray(opts.diagnostics) ? opts.diagnostics : [],
      triggerKind: 1,
    });
    if (Array.isArray(opts.only) && opts.only.length) context.only = opts.only;
    const raw = await conn.sendRequest('textDocument/codeAction', {
      textDocument: { uri: connected.uri },
      range,
      context,
    }, timeoutMs);
    const actions = Array.isArray(raw) ? raw : [];
    return { ok: true, id: connected.id, actions };
  } catch (e) {
    return { ok: false, error: `code actions failed: ${e && e.message ? e.message : String(e)}` };
  }
}

/** @param {LspRenameResult} res @param {string} [root] @returns {string} */
function formatRenameResult(res, root) {
  if (!res.ok) return '';
  const files = res.changedFiles || [];
  const verb = res.dryRun ? 'Rename preview (not applied)' : 'Renamed symbol';
  if (!files.length) return `${verb}: no file changes returned by the server.`;
  const base = root ? path.resolve(root) : '';
  const list = files.map((file) => {
    let shown = file;
    if (base) {
      const rel = path.relative(base, file);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) shown = rel.replace(/\\/g, '/');
    }
    const info = (res.files || []).find((f) => f.file === file);
    return `${shown} (${info ? info.edits : '?'} edit${info && info.edits === 1 ? '' : 's'})`;
  });
  return `${verb}: ${files.length} file(s), ${res.edits || 0} edit(s)\n` + list.join('\n');
}

/** @param {LspReferencesResult} res @param {string} [root] @returns {string} */
function formatReferencesResult(res, root) {
  if (!res.ok) return '';
  const locations = res.locations || [];
  if (!locations.length) return 'No references found.';
  const base = root ? path.resolve(root) : '';
  const max = 200;
  const lines = locations.slice(0, max).map((loc) => {
    let shown = loc.file;
    if (base) {
      const rel = path.relative(base, loc.file);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) shown = rel.replace(/\\/g, '/');
    }
    return `${shown}:${loc.line + 1}:${loc.character + 1}`;
  });
  const extra = locations.length > max ? `\n... ${locations.length - max} more reference(s)` : '';
  return `References (${locations.length}):\n` + lines.join('\n') + extra;
}

/** @param {LspCodeActionsResult} res @returns {string} */
function formatCodeActionsResult(res) {
  if (!res.ok) return '';
  const actions = res.actions || [];
  if (!actions.length) return 'No code actions available for this range.';
  const lines = actions.slice(0, 50).map((a, i) => {
    const title = String(a && a.title || 'Untitled action');
    const kind = a && a.kind ? ` [${a.kind}]` : '';
    const pref = a && a.isPreferred ? ' (preferred)' : '';
    const hasEdit = a && (a.edit || a.command) ? ' — applies edit/command' : '';
    return `${i + 1}. ${title}${kind}${pref}${hasEdit}`;
  });
  const extra = actions.length > 50 ? `\n... ${actions.length - 50} more action(s)` : '';
  return `Code actions (${actions.length}):\n` + lines.join('\n') + extra;
}

/** @param {string} filePath
 * @returns {Array<LspDiagnostic>} */
function cachedDiagnostics(filePath) {
  return STALE.get(filePath) || [];
}

/** @returns {Array<string>} */
function statusLines() {
  const { enabled, servers } = enabledServers();
  const lines = [`LSP: ${enabled ? 'ENABLED' : 'DISABLED'} (set config.json "lsp": true to enable)`];
  if (enabled) {
    for (const [id, def] of Object.entries(servers)) {
      lines.push(`  ${id.padEnd(14)} ${(def.command[0] + ' ...') || ''}  [${def.extensions.join(' ')}]`);
    }
  }
  return lines;
}

function shutdownAll() {
  for (const conn of connections.values()) {
    try {
      conn.sendNotification('shutdown');
      conn.sendNotification('exit');
    } catch {}
    conn.stop();
  }
  connections.clear();
}

process.once('exit', shutdownAll);

module.exports = {
  DEFAULT_LSP,
  enabledServers,
  findServerForExt,
  checkFile,
  autoVerify,
  formatDiagnosticNote,
  cachedDiagnostics,
  statusLines,
  shutdownAll,
  LspConnection,
  FrameDecoder,
  pathToUri,
  uriToPath,
  applyTextEdits,
  applyWorkspaceEdit,
  renameSymbol,
  findReferences,
  getCodeActions,
  formatRenameResult,
  formatReferencesResult,
  formatCodeActionsResult,
};
