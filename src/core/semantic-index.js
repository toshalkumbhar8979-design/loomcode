// Local, offline semantic code search. Documents are split into overlapping
// line chunks and represented as sparse TF-IDF term vectors: identifier-aware
// tokens plus a small canonical concept map for common programming synonyms
// (auth/login, remove/delete, config/settings, ...). No network or embedding
// model is required; the index is cached under <root>/.loom/semantic-index.json
// and updated incrementally by mtime/size.
const fs = require('fs');
const path = require('path');

/** @typedef {{s: number, e: number, terms: Record<string, number>}} SemanticChunk */
/** @typedef {{mtimeMs: number, size: number, chunks: Array<SemanticChunk>}} SemanticFile */
/** @typedef {{version: number, files: Record<string, SemanticFile>}} SemanticIndex */
/** @typedef {{file: string, start: number, end: number, score: number, snippet: string}} SemanticResult */
/** @typedef {{root: string, files: number, chunks: number, indexed: number, reused: number, removed: number, rebuilt: boolean, persisted: boolean}} SemanticIndexStats */
/** @typedef {{index: SemanticIndex, stats: SemanticIndexStats}} BuildResult */
/** @typedef {{query: string, limit: number, rebuild: boolean, persist: boolean, maxFiles: number, indexFile?: string}} SemanticOptions */
/** @typedef {{df: Map<string, number>, norms: Array<number>, flat: Array<{file: string, chunk: SemanticChunk}>}} PreparedIndex */

const INDEX_VERSION = 1;
const CHUNK_LINES = 40;
const CHUNK_OVERLAP = 10;
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_CHUNKS = 24000;
const MAX_CHUNK_TERMS = 300;
const MAX_READ_CHARS = 2000;

const SEARCH_EXTS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte',
  '.py', '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.cs', '.scala', '.swift',
  '.dart', '.rb', '.rake', '.php', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp',
  '.hh', '.sh', '.bash', '.zsh', '.lua', '.zig', '.ex', '.exs', '.sql',
  '.graphql', '.gql', '.proto', '.md', '.mdx', '.txt', '.json', '.yaml', '.yml',
  '.toml', '.css', '.scss', '.html', '.htm', '.xml',
]);

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.loom', 'dist', 'build', 'out', 'target', 'vendor',
  '.next', '.nuxt', 'coverage', '__pycache__', '.venv', 'venv', 'env', '.cache',
  '.turbo', '.idea', '.vscode', '.gradle', 'Pods', 'DerivedData', '.parcel-cache',
  '.svelte-kit', '.vercel', '.netlify', 'tmp', 'temp', 'logs',
]);

const SKIP_FILES = new Set([
  'package-lock.json', 'bun.lock', 'bun.lockb', 'yarn.lock', 'pnpm-lock.yaml',
  'npm-shrinkwrap.json', 'Cargo.lock', 'poetry.lock', 'composer.lock',
]);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'under',
  'are', 'was', 'were', 'been', 'being', 'have', 'has', 'had', 'will', 'would',
  'could', 'should', 'can', 'may', 'might', 'must', 'not', 'but', 'you', 'your',
  'our', 'their', 'its', 'it', 'is', 'of', 'to', 'in', 'on', 'at', 'by', 'as',
  'or', 'an', 'be', 'do', 'does', 'did', 'if', 'else', 'then', 'than', 'so',
  'we', 'they', 'he', 'she', 'his', 'her', 'them', 'there', 'here', 'when',
  'where', 'what', 'which', 'who', 'how', 'why', 'all', 'any', 'each', 'some',
  'more', 'most', 'other', 'only', 'also', 'just', 'very', 'can', 'using',
  'use', 'used', 'get', 'got', 'via', 'per', 'about', 'above', 'below', 'after',
  'before', 'between', 'through', 'during', 'without', 'within', 'while', 'up',
  'down', 'out', 'off', 'again', 'once', 'both', 'few', 'many', 'much', 'such',
  'own', 'same', 'too', 'now', 'new', 'old', 'true', 'false', 'null', 'undefined',
]);

const CONCEPT_GROUPS = [
  ['auth', 'authenticate', 'authentication', 'authorize', 'authorization', 'authorise', 'login', 'logout', 'signin', 'signup', 'credential', 'credentials', 'token', 'session', 'oauth', 'jwt', 'password', 'passwd'],
  ['error', 'errors', 'err', 'failure', 'fail', 'failed', 'exception', 'crash', 'bug', 'fault', 'invalid'],
  ['config', 'configuration', 'configure', 'setting', 'settings', 'option', 'options', 'preference', 'preferences', 'env', 'environment'],
  ['delete', 'remove', 'removed', 'removal', 'destroy', 'erase', 'cleanup', 'purge', 'drop'],
  ['create', 'add', 'insert', 'make', 'generate', 'construct', 'init', 'initialize'],
  ['update', 'edit', 'modify', 'change', 'patch', 'write', 'save', 'store'],
  ['search', 'find', 'lookup', 'query', 'filter', 'match', 'locate', 'discover', 'index'],
  ['user', 'users', 'account', 'accounts', 'member', 'members', 'profile', 'customer', 'client'],
  ['database', 'db', 'sql', 'postgres', 'postgresql', 'mysql', 'sqlite', 'mongo', 'mongodb', 'storage', 'persist', 'persistence'],
  ['request', 'requests', 'http', 'fetch', 'axios', 'api', 'endpoint', 'route', 'router', 'handler'],
  ['response', 'responses', 'reply', 'result', 'res', 'output'],
  ['render', 'renders', 'view', 'views', 'display', 'show', 'ui', 'component', 'components', 'template'],
  ['test', 'tests', 'testing', 'spec', 'specs', 'assert', 'assertion', 'expect', 'mock', 'vitest', 'jest'],
  ['file', 'files', 'fs', 'filesystem', 'path', 'paths', 'directory', 'folder', 'dir'],
  ['parse', 'parser', 'decode', 'deserialize', 'read', 'load', 'import', 'ingest'],
  ['serialize', 'encode', 'stringify', 'export', 'dump'],
  ['network', 'socket', 'websocket', 'ws', 'sse', 'stream', 'connection', 'connect', 'disconnect'],
  ['permission', 'permissions', 'authz', 'access', 'role', 'roles', 'policy', 'guard', 'security', 'allow', 'deny', 'block'],
  ['async', 'promise', 'await', 'then', 'callback', 'concurrent', 'parallel', 'queue', 'worker', 'background'],
  ['cache', 'caching', 'memo', 'memoize', 'buffer'],
  ['log', 'logs', 'logging', 'logger', 'debug', 'trace', 'audit', 'telemetry', 'metric', 'metrics'],
  ['validate', 'validation', 'verify', 'check', 'schema', 'sanitize', 'sanitise'],
  ['retry', 'retries', 'backoff', 'timeout', 'deadline', 'abort', 'cancel', 'cancelation', 'cancellation'],
  ['git', 'commit', 'branch', 'rebase', 'merge', 'diff', 'repo', 'repository'],
  ['agent', 'agents', 'llm', 'model', 'provider', 'prompt', 'completion', 'chat', 'message', 'tool', 'tools'],
  ['checkpoint', 'snapshot', 'backup', 'restore', 'rewind', 'undo'],
  ['plugin', 'plugins', 'extension', 'extensions', 'hook', 'hooks', 'addon'],
  ['lsp', 'language', 'server', 'diagnostic', 'diagnostics', 'symbol', 'symbols', 'reference', 'references', 'rename', 'refactor'],
  ['semantic', 'embedding', 'embeddings', 'vector', 'similarity', 'rank', 'ranking'],
  ['github', 'issue', 'issues', 'pull', 'pr', 'review', 'workflow', 'actions', 'ci'],
];

/** @type {Map<string, string>} */
const CONCEPT_BY_TOKEN = new Map();
for (const group of CONCEPT_GROUPS) {
  const tag = '~' + group[0];
  for (const word of group) CONCEPT_BY_TOKEN.set(word, tag);
}

/** @param {string} token @returns {string} */
function stemToken(token) {
  if (token.length <= 3) return token;
  if (token.endsWith('ies') && token.length > 4) return token.slice(0, -3) + 'y';
  if (token.endsWith('sses')) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us') && !token.endsWith('is')) {
    return token.slice(0, -1);
  }
  return token;
}

/**
 * Split text into lowercased identifier-aware tokens, including canonical
 * concept tags prefixed with "~". Never returns empty tokens.
 * @param {string} text
 * @returns {Array<string>}
 */
function tokenize(text) {
  const split = String(text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  const raw = split.split(/[^a-z0-9]+/);
  /** @type {Array<string>} */
  const out = [];
  for (const piece of raw) {
    for (const bit of piece.split(/_+/)) {
      if (bit.length < 2 || bit.length > 64) continue;
      if (STOP_WORDS.has(bit)) continue;
      if (/^\d+$/.test(bit) && bit.length < 4) continue;
      const stem = stemToken(bit);
      if (!stem || STOP_WORDS.has(stem)) continue;
      out.push(stem);
      const concept = CONCEPT_BY_TOKEN.get(stem) || CONCEPT_BY_TOKEN.get(bit);
      if (concept) out.push(concept);
    }
  }
  return out;
}

/**
 * @param {string} text
 * @param {number} [weight]
 * @returns {Record<string, number>}
 */
function termCounts(text, weight = 1) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const token of tokenize(text)) {
    counts[token] = (counts[token] || 0) + weight;
  }
  return counts;
}

/**
 * @param {Record<string, number>} counts
 * @param {number} maxTerms
 * @returns {Record<string, number>}
 */
function trimTerms(counts, maxTerms) {
  const entries = Object.entries(counts);
  if (entries.length <= maxTerms) return counts;
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  /** @type {Record<string, number>} */
  const out = {};
  for (const [term, n] of entries.slice(0, maxTerms)) out[term] = n;
  return out;
}

/**
 * @param {string} content
 * @param {string} rel
 * @returns {Array<SemanticChunk>}
 */
function chunkFile(content, rel) {
  const lines = content.split(/\r?\n/);
  if (!lines.length) return [];
  const pathCounts = termCounts(rel, 0.5);
  /** @type {Array<SemanticChunk>} */
  const chunks = [];
  const step = Math.max(1, CHUNK_LINES - CHUNK_OVERLAP);
  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(lines.length, start + CHUNK_LINES);
    const text = lines.slice(start, end).join('\n');
    const counts = termCounts(text);
    for (const [term, n] of Object.entries(pathCounts)) counts[term] = (counts[term] || 0) + n;
    const terms = trimTerms(counts, MAX_CHUNK_TERMS);
    if (Object.keys(terms).length) {
      chunks.push({ s: start + 1, e: end, terms });
    } else if (start + CHUNK_LINES >= lines.length) {
      chunks.push({ s: start + 1, e: end, terms: {} });
    }
    if (end >= lines.length) break;
    if (chunks.length >= MAX_CHUNKS) break;
  }
  return chunks;
}

/** @param {string} p @returns {string} */
function normalizeKey(p) {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/** @param {string} root @param {string} [indexFile] @returns {string} */
function indexPathFor(root, indexFile) {
  return indexFile ? path.resolve(indexFile) : path.join(path.resolve(root), '.loom', 'semantic-index.json');
}

/** @type {Map<string, SemanticIndex>} */
const memoryCache = new Map();

/** @returns {SemanticIndex} */
function emptyIndex() {
  return { version: INDEX_VERSION, files: {} };
}

/**
 * @param {unknown} raw
 * @returns {SemanticIndex|null}
 */
function validateIndex(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.version !== INDEX_VERSION || !obj.files || typeof obj.files !== 'object' || Array.isArray(obj.files)) return null;
  const files = /** @type {Record<string, SemanticFile>} */ (obj.files);
  for (const [rel, rec] of Object.entries(files)) {
    if (!rec || typeof rec !== 'object') return null;
    if (typeof rec.mtimeMs !== 'number' || typeof rec.size !== 'number' || !Array.isArray(rec.chunks)) return null;
    for (const chunk of rec.chunks) {
      if (!chunk || typeof chunk !== 'object' || typeof chunk.s !== 'number' || typeof chunk.e !== 'number') return null;
      if (!chunk.terms || typeof chunk.terms !== 'object' || Array.isArray(chunk.terms)) return null;
    }
    if (!rel) return null;
  }
  return { version: INDEX_VERSION, files };
}

/**
 * @param {string} root
 * @param {string} [indexFile]
 * @param {boolean} [forceReload]
 * @returns {{index: SemanticIndex, fromDisk: boolean}}
 */
function loadIndex(root, indexFile, forceReload = false) {
  const key = normalizeKey(root);
  if (!forceReload && memoryCache.has(key)) return { index: /** @type {SemanticIndex} */ (memoryCache.get(key)), fromDisk: false };
  const file = indexPathFor(root, indexFile);
  try {
    if (fs.existsSync(file)) {
      const parsed = validateIndex(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (parsed) {
        memoryCache.set(key, parsed);
        return { index: parsed, fromDisk: true };
      }
    }
  } catch {}
  const fresh = emptyIndex();
  memoryCache.set(key, fresh);
  return { index: fresh, fromDisk: false };
}

/**
 * @param {string} root
 * @param {SemanticIndex} index
 * @param {string} [indexFile]
 * @returns {boolean}
 */
function persistIndex(root, index, indexFile) {
  const file = indexPathFor(root, indexFile);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(index), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} dir
 * @param {number} depth
 * @param {Array<string>} out
 * @param {number} maxFiles
 */
function walk(dir, depth, out, maxFiles) {
  if (depth > 10 || out.length >= maxFiles) return;
  /** @type {Array<import('fs').Dirent>} */
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1, out, maxFiles);
    } else if (entry.isFile()) {
      if (SKIP_FILES.has(entry.name)) continue;
      if (entry.name.endsWith('.min.js') || entry.name.endsWith('.min.css')) continue;
      if (SEARCH_EXTS.has(path.extname(entry.name).toLowerCase())) out.push(path.join(dir, entry.name));
    }
  }
}

/** @param {unknown} value @param {number} fallback @param {number} min @param {number} max @returns {number} */
function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** @param {SemanticIndex} index @returns {number} */
function countChunks(index) {
  let total = 0;
  for (const rec of Object.values(index.files)) total += rec.chunks.length;
  return total;
}

/**
 * Scan the workspace and incrementally refresh the cached semantic index.
 * Unchanged files (same mtime + size) keep their chunks; deleted files drop out.
 * @param {string} root
 * @param {{force?: boolean, persist?: boolean, maxFiles?: number, indexFile?: string}} [opts]
 * @returns {BuildResult}
 */
function buildIndex(root, opts = {}) {
  const abs = path.resolve(root);
  const force = !!opts.force;
  const persist = opts.persist !== false;
  const maxFiles = clampInt(opts.maxFiles, MAX_FILES, 1, MAX_FILES);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error('Directory not found: ' + abs);
  }
  if (!stat.isDirectory()) throw new Error('Not a directory: ' + abs);

  const loaded = force
    ? { index: emptyIndex(), fromDisk: false }
    : loadIndex(abs, opts.indexFile, true);
  const prev = loaded.index;
  /** @type {SemanticIndex} */
  const next = { version: INDEX_VERSION, files: {} };

  const found = [];
  walk(abs, 0, found, maxFiles);
  let indexed = 0;
  let reused = 0;
  let removed = 0;

  for (const full of found) {
    const rel = path.relative(abs, full).replace(/\\/g, '/');
    let fstat;
    try {
      fstat = fs.statSync(full);
    } catch {
      continue;
    }
    if (fstat.size > MAX_FILE_BYTES) continue;
    const old = prev.files[rel];
    if (!force && old && old.mtimeMs === fstat.mtimeMs && old.size === fstat.size) {
      next.files[rel] = old;
      reused++;
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\u0000')) continue;
    if (content.length > MAX_FILE_BYTES) content = content.slice(0, MAX_FILE_BYTES);
    next.files[rel] = {
      mtimeMs: fstat.mtimeMs,
      size: fstat.size,
      chunks: chunkFile(content, rel),
    };
    indexed++;
  }

  for (const rel of Object.keys(prev.files)) {
    if (!(rel in next.files)) removed++;
  }

  const rebuilt = force || indexed > 0 || removed > 0 || Object.keys(prev.files).length !== Object.keys(next.files).length;
  const persisted = (persist && rebuilt) ? persistIndex(abs, next, opts.indexFile) : false;
  memoryCache.set(normalizeKey(abs), next);
  const stats = {
    root: abs,
    files: Object.keys(next.files).length,
    chunks: countChunks(next),
    indexed,
    reused,
    removed,
    rebuilt,
    persisted,
  };
  return { index: next, stats };
}

/** @param {SemanticIndex} index @returns {PreparedIndex} */
function prepare(index) {
  /** @type {Array<{file: string, chunk: SemanticChunk}>} */
  const flat = [];
  /** @type {Map<string, number>} */
  const df = new Map();
  for (const [file, rec] of Object.entries(index.files)) {
    for (const chunk of rec.chunks) {
      flat.push({ file, chunk });
      for (const term of Object.keys(chunk.terms)) df.set(term, (df.get(term) || 0) + 1);
    }
  }
  const n = flat.length;
  /** @param {string} term @returns {number} */
  const idf = (term) => {
    const d = df.get(term) || 0;
    return Math.log(1 + (n + 1) / (d + 1)) + 0.2;
  };
  /** @type {Array<number>} */
  const norms = flat.map(({ chunk }) => {
    let sum = 0;
    for (const [term, tf] of Object.entries(chunk.terms)) {
      const w = (1 + Math.log(1 + tf)) * idf(term);
      sum += w * w;
    }
    return Math.sqrt(sum) || 1;
  });
  return { df, norms, flat };
}

/**
 * @param {string} full
 * @param {SemanticChunk} chunk
 * @param {Array<string>} queryTokens
 * @returns {string}
 */
function makeSnippet(full, chunk, queryTokens) {
  let lines;
  try {
    lines = fs.readFileSync(full, 'utf8').split(/\r?\n/).slice(chunk.s - 1, chunk.e);
  } catch {
    return '';
  }
  const q = queryTokens.filter((t) => !t.startsWith('~'));
  /** @type {Array<{line: number, text: string, hits: number}>} */
  const scored = lines.map((line, idx) => {
    const toks = new Set(tokenize(line));
    let hits = 0;
    for (const token of q) if (toks.has(token)) hits++;
    return { line: chunk.s + idx, text: line.trim().slice(0, 180), hits };
  });
  const matched = scored.filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits || a.line - b.line).slice(0, 3);
  const picked = (matched.length ? matched : scored.slice(0, 2)).sort((a, b) => a.line - b.line);
  return picked.map((x) => `  ${x.line}: ${x.text}`).join('\n');
}

/**
 * @param {string} root
 * @param {string} query
 * @param {{limit?: number, rebuild?: boolean, persist?: boolean, maxFiles?: number, indexFile?: string}} [opts]
 * @returns {{results: Array<SemanticResult>, stats: SemanticIndexStats, query: string}}
 */
function searchSemanticIndex(root, query, opts = {}) {
  const abs = path.resolve(root);
  const built = buildIndex(abs, {
    force: !!opts.rebuild,
    persist: opts.persist !== false,
    maxFiles: opts.maxFiles,
    indexFile: opts.indexFile,
  });
  const qText = String(query || '').trim();
  const queryTokens = tokenize(qText);
  const limit = clampInt(opts.limit, 8, 1, 25);
  if (!qText || !queryTokens.length) return { results: [], stats: built.stats, query: qText };

  const index = built.index;
  const prepared = prepare(index);
  const n = prepared.flat.length;
  /** @type {Map<string, number>} */
  const df = new Map();
  for (const entry of prepared.flat) {
    for (const term of Object.keys(entry.chunk.terms)) df.set(term, (df.get(term) || 0) + 1);
  }
  /** @param {string} term @returns {number} */
  const idf = (term) => {
    const d = df.get(term) || 0;
    return Math.log(1 + (n + 1) / (d + 1)) + 0.2;
  };
  /** @type {Record<string, number>} */
  const qCounts = {};
  for (const token of queryTokens) qCounts[token] = (qCounts[token] || 0) + 1;
  /** @type {Array<[string, number]>} */
  const qWeights = [];
  let qNorm = 0;
  for (const [term, count] of Object.entries(qCounts)) {
    const w = (1 + Math.log(1 + count)) * idf(term);
    qWeights.push([term, w]);
    qNorm += w * w;
  }
  qNorm = Math.sqrt(qNorm) || 1;

  /** @type {Array<{file: string, chunk: SemanticChunk, score: number}>} */
  const matches = [];
  for (let i = 0; i < prepared.flat.length; i++) {
    const { file, chunk } = prepared.flat[i];
    let dot = 0;
    for (const [term, w] of qWeights) {
      const tf = chunk.terms[term];
      if (!tf) continue;
      dot += w * (1 + Math.log(1 + tf)) * idf(term);
    }
    if (dot <= 0) continue;
    const score = dot / (qNorm * prepared.norms[i]);
    if (score > 0.015) matches.push({ file, chunk, score });
  }
  matches.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.chunk.s - b.chunk.s);

  const results = matches.slice(0, limit).map((m) => ({
    file: m.file,
    start: m.chunk.s,
    end: m.chunk.e,
    score: Math.round(m.score * 1000) / 1000,
    snippet: makeSnippet(path.join(abs, m.file), m.chunk, queryTokens),
  }));
  return { results, stats: built.stats, query: qText };
}

/**
 * @param {Array<SemanticResult>} results
 * @param {string} query
 * @param {SemanticIndexStats} stats
 * @returns {string}
 */
function formatSemanticResults(results, query, stats) {
  if (!results.length) {
    return `No semantic matches for "${query}" (indexed ${stats.files} files, ${stats.chunks} chunks).`;
  }
  const lines = [`Semantic search: ${results.length} result(s) for "${query}" (indexed ${stats.files} files, ${stats.chunks} chunks)`];
  let out = lines.join('\n');
  for (const r of results) {
    const block = `${r.file}:${r.start}-${r.end} (score ${r.score.toFixed(3)})\n${r.snippet}`;
    if (out.length + block.length + 2 > 8000) {
      out += '\n... (more results omitted; narrow the query or lower limit)';
      break;
    }
    out += '\n' + block;
  }
  return out.slice(0, 8000);
}

/**
 * @param {string} root
 * @param {string} query
 * @param {{limit?: number, rebuild?: boolean, persist?: boolean, maxFiles?: number, indexFile?: string}} [opts]
 * @returns {string}
 */
function semanticSearch(root, query, opts = {}) {
  try {
    const res = searchSemanticIndex(root, query, opts);
    return formatSemanticResults(res.results, res.query || String(query || ''), res.stats);
  } catch (e) {
    return 'Semantic search failed: ' + (e && e.message ? e.message : String(e));
  }
}

/**
 * @param {string} root
 * @param {{force?: boolean, persist?: boolean, maxFiles?: number, indexFile?: string}} [opts]
 * @returns {string}
 */
function formatIndexStats(root, opts = {}) {
  try {
    const { stats } = buildIndex(root, opts);
    return `Semantic index: ${stats.files} file(s), ${stats.chunks} chunk(s) — ${stats.indexed} indexed, ${stats.reused} reused, ${stats.removed} removed${stats.persisted ? ' (saved)' : ''}.`;
  } catch (e) {
    return 'Semantic index failed: ' + (e && e.message ? e.message : String(e));
  }
}

/** @param {string} [root] */
function clearSemanticCache(root) {
  if (root) memoryCache.delete(normalizeKey(root));
  else memoryCache.clear();
}

module.exports = {
  buildIndex,
  searchSemanticIndex,
  semanticSearch,
  formatSemanticResults,
  formatIndexStats,
  clearSemanticCache,
  tokenize,
  indexPathFor,
  INDEX_VERSION,
  CHUNK_LINES,
  CHUNK_OVERLAP,
};
