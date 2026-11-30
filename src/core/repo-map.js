const fs = require('fs');
const path = require('path');

/** @typedef {Object} RepoMapSymbol
 *  @property {string} name
 *  @property {number} line
 *  @property {string} kind
 */

/** @typedef {Object} RepoMapFile
 *  @property {string} path
 *  @property {string} rel
 *  @property {number} size
 *  @property {number} mtimeMs
 *  @property {Array<RepoMapSymbol>} symbols
 */

/** @typedef {Object} RepoMapCacheEntry
 *  @property {number} at
 *  @property {Map<string, RepoMapFile>} files
 */

/** @typedef {Object} SymbolRule
 *  @property {RegExp} re
 *  @property {string} kind
 *  @property {number} [group]
 */

/** @typedef {Object} RepoMapOptions
 *  @property {string} [query]
 *  @property {number} [maxFiles]
 *  @property {number} [maxSymbols]
 */

const DEFAULT_MAX_FILES = 60;
const MAX_FILES_CAP = 200;
const DEFAULT_MAX_SYMBOLS = 10;
const MAX_SYMBOLS_CAP = 30;
const MAX_SCAN_FILES = 5000;
const MAX_DEPTH = 8;
const MAX_SYMBOL_FILE_BYTES = 2 * 1024 * 1024;
const MAX_READ_BYTES = 128 * 1024;
const OUTPUT_CAP = 14000;
const CACHE_ROOTS = 10;

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.loom', 'dist', 'build', 'out', 'target', 'vendor',
  '.next', '.nuxt', 'coverage', '__pycache__', '.venv', 'venv', 'env', '.cache',
  '.turbo', '.idea', '.vscode', '.gradle', 'Pods', 'DerivedData', '.parcel-cache',
  '.svelte-kit', '.vercel', '.netlify', 'tmp', 'temp', 'logs',
]);

const CONFIG_FILES = new Set([
  'package.json', 'bunfig.toml',
  'tsconfig.json', 'jsconfig.json', 'pyproject.toml', 'requirements.txt',
  'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'settings.gradle', 'settings.gradle.kts', 'Gemfile', 'composer.json',
  'Makefile', 'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml',
  'README.md', 'AGENTS.md', 'LOOM.md', 'CLAUDE.md',
]);

const SOURCE_EXTS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte',
  '.py', '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.cs', '.scala', '.swift',
  '.dart', '.rb', '.rake', '.php', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp',
  '.hh', '.sh', '.bash', '.zsh', '.lua', '.zig', '.ex', '.exs', '.sql',
  '.graphql', '.gql', '.proto',
]);

const JS_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^export\s+default\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function' },
  { re: /^export\s+default\s+(?:async\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { re: /^export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function' },
  { re: /^export\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { re: /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: 'const' },
  { re: /^export\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/, kind: 'type' },
  { re: /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, kind: 'function' },
  { re: /^class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { re: /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/, kind: 'function' },
  { re: /^(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/, kind: 'export' },
]);

const PY_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^class\s+([A-Za-z_]\w*)/, kind: 'class' },
]);

const GO_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^type\s+([A-Za-z_]\w*)/, kind: 'type' },
]);

const RUST_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|type|union)\s+([A-Za-z_]\w*)/, kind: 'type' },
  { re: /^impl(?:<[^>]*>)?\s+([A-Za-z_]\w*)/, kind: 'impl' },
]);

const JVM_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|final\s+|abstract\s+|sealed\s+|open\s+|data\s+|partial\s+)*(?:class|interface|enum|record|struct|protocol|object)\s+([A-Za-z_]\w*)/, kind: 'type' },
  { re: /^(?:public\s+|private\s+|protected\s+|internal\s+)?(?:fun|func)\s+([A-Za-z_]\w*)/, kind: 'function' },
]);

const DART_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:Future<[^>]*>|void|String|int|double|bool|dynamic|num|[A-Z]\w*(?:<[^>]*>)?)\s+([A-Za-z_]\w*)\s*\(/, kind: 'function' },
  { re: /^(?:abstract\s+|sealed\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' },
]);

const RUBY_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:class|module)\s+([A-Z]\w*(?:::\w+)*)/, kind: 'type' },
  { re: /^def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/, kind: 'function' },
]);

const PHP_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/, kind: 'type' },
  { re: /^function\s+([A-Za-z_]\w*)/, kind: 'function' },
]);

const C_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:class|struct|enum|union)\s+([A-Za-z_]\w*)/, kind: 'type' },
]);

const SHELL_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{?/, kind: 'function' },
]);

const LUA_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:local\s+)?function\s+([A-Za-z_]\w*(?:[.:]\w+)*)/, kind: 'function' },
]);

const ZIG_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:pub\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^(?:pub\s+)?const\s+([A-Za-z_]\w*)\s*=\s*(?:struct|enum|union)/, kind: 'type' },
]);

const ELIXIR_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^defmodule\s+([A-Za-z_]\w*(?:\.\w+)*)/, kind: 'module' },
  { re: /^\s{2}def\s+([a-z_]\w*[!?]?)/, kind: 'function' },
]);

const SQL_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^CREATE\s+(?:TABLE|VIEW|FUNCTION|PROCEDURE|INDEX)\s+([A-Za-z_]\w*)/i, kind: 'object' },
]);

const SCHEMA_RULES = /** @type {Array<SymbolRule>} */ ([
  { re: /^(?:type|interface|enum|input|message|service)\s+([A-Za-z_]\w*)/, kind: 'type' },
]);

/** @type {Record<string, Array<SymbolRule>>} */
const SYMBOL_RULES = {
  '.js': JS_RULES, '.jsx': JS_RULES, '.ts': JS_RULES, '.tsx': JS_RULES,
  '.mjs': JS_RULES, '.cjs': JS_RULES, '.mts': JS_RULES, '.cts': JS_RULES,
  '.vue': JS_RULES, '.svelte': JS_RULES,
  '.py': PY_RULES, '.pyi': PY_RULES,
  '.go': GO_RULES,
  '.rs': RUST_RULES,
  '.java': JVM_RULES, '.kt': JVM_RULES, '.kts': JVM_RULES, '.cs': JVM_RULES,
  '.scala': JVM_RULES, '.swift': JVM_RULES,
  '.dart': DART_RULES,
  '.rb': RUBY_RULES, '.rake': RUBY_RULES,
  '.php': PHP_RULES,
  '.c': C_RULES, '.h': C_RULES, '.cc': C_RULES, '.cpp': C_RULES, '.cxx': C_RULES,
  '.hpp': C_RULES, '.hh': C_RULES,
  '.sh': SHELL_RULES, '.bash': SHELL_RULES, '.zsh': SHELL_RULES,
  '.lua': LUA_RULES,
  '.zig': ZIG_RULES,
  '.ex': ELIXIR_RULES, '.exs': ELIXIR_RULES,
  '.sql': SQL_RULES,
  '.graphql': SCHEMA_RULES, '.gql': SCHEMA_RULES, '.proto': SCHEMA_RULES,
};

/** @type {Map<string, RepoMapCacheEntry>} */
const cache = new Map();

function normalizeKey(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isSourceFile(name) {
  return CONFIG_FILES.has(name) || SOURCE_EXTS.has(path.extname(name).toLowerCase());
}

/**
 * @param {string} dir
 * @param {number} depth
 * @param {Array<string>} out
 */
function walk(dir, depth, out) {
  if (depth > MAX_DEPTH || out.length >= MAX_SCAN_FILES) return;
  /** @type {Array<import('fs').Dirent>} */
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= MAX_SCAN_FILES) break;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1, out);
    } else if (entry.isFile() && isSourceFile(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
}

/**
 * @param {string} content
 * @param {string} ext
 * @param {number} maxSymbols
 * @returns {Array<RepoMapSymbol>}
 */
function extractSymbols(content, ext, maxSymbols) {
  const rules = SYMBOL_RULES[ext];
  if (!rules) return [];
  const lines = content.split(/\r?\n/);
  /** @type {Array<RepoMapSymbol>} */
  const out = [];
  const seen = new Set();
  for (let i = 0; i < lines.length && out.length < maxSymbols; i++) {
    const line = lines[i];
    for (const rule of rules) {
      const m = rule.re.exec(line);
      if (!m) continue;
      const name = String(m[rule.group || 1] || '').trim().slice(0, 80);
      if (!name || seen.has(name)) break;
      seen.add(name);
      out.push({ name, line: i + 1, kind: rule.kind });
      break;
    }
  }
  return out;
}

/**
 * @param {string} full
 * @param {number} size
 * @returns {Array<RepoMapSymbol>}
 */
function readSymbols(full, size) {
  if (size > MAX_SYMBOL_FILE_BYTES) return [];
  const ext = path.extname(full).toLowerCase();
  if (!SYMBOL_RULES[ext]) return [];
  let content;
  try {
    content = fs.readFileSync(full, 'utf8');
  } catch {
    return [];
  }
  if (content.length > MAX_READ_BYTES) content = content.slice(0, MAX_READ_BYTES);
  return extractSymbols(content, ext, MAX_SYMBOLS_CAP);
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/**
 * @param {Array<RepoMapFile>} files
 * @param {string | undefined} query
 * @param {number} maxFiles
 * @returns {Array<RepoMapFile>}
 */
function rankFiles(files, query, maxFiles) {
  const terms = String(query || '').toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
  const scored = files.map((file) => {
    const rel = file.rel;
    const lower = rel.toLowerCase();
    let score = 0;
    if (terms.length) {
      for (const term of terms) {
        if (lower.includes(term)) score += 20;
        if (file.symbols.some((s) => s.name.toLowerCase().includes(term))) score += 12;
      }
    } else {
      if (CONFIG_FILES.has(path.posix.basename(rel))) score += 12;
      if (/^(src|lib|app|packages|cmd|internal)\//.test(rel)) score += 4;
    }
    if (/(^|\/)(test|tests|spec|__tests__)\//i.test(rel) || /\.(test|spec)\.[^.]+$/i.test(rel)) score -= 2;
    if (/\.(min|bundle)\.(js|css)$/i.test(rel) || /\.generated\./i.test(rel)) score -= 8;
    score += Math.max(0, 6 - rel.split('/').length);
    return { file, score };
  });
  scored.sort((a, b) => b.score - a.score || a.file.rel.localeCompare(b.file.rel));
  return scored.slice(0, maxFiles).map((x) => x.file);
}

/**
 * @param {Array<RepoMapFile>} files
 * @param {string} root
 * @param {number} total
 * @param {string | undefined} query
 * @param {number} maxSymbols
 * @returns {string}
 */
function render(files, root, total, query, maxSymbols) {
  if (!files.length) return `Repo map (root: ${root}): no source files found.`;
  const q = query ? `; query: ${String(query).slice(0, 120)}` : '';
  const lines = [`Repo map (root: ${root}; showing ${files.length} of ${total} files${q})`];
  for (const file of files) {
    lines.push(file.rel);
    for (const symbol of file.symbols.slice(0, maxSymbols)) {
      lines.push(`  L${symbol.line} ${symbol.kind} ${symbol.name}`);
    }
  }
  if (total > files.length) {
    lines.push(`... ${total - files.length} more files; narrow with query or maxFiles`);
  }
  let out = lines.join('\n');
  if (out.length > OUTPUT_CAP) {
    out = out.slice(0, OUTPUT_CAP);
    const lastNl = out.lastIndexOf('\n');
    if (lastNl > 0) out = out.slice(0, lastNl);
    out += '\n... (truncated; narrow with query or maxFiles)';
  }
  return out;
}

/**
 * Build a compact, ranked map of a repository's source files and symbols.
 * @param {string} root
 * @param {RepoMapOptions} [opts]
 * @returns {string}
 */
function buildRepoMap(root, opts = {}) {
  const abs = path.resolve(root);
  const key = normalizeKey(abs);
  let entry = cache.get(key);
  if (!entry) {
    entry = { at: 0, files: new Map() };
    cache.set(key, entry);
  }
  const found = [];
  walk(abs, 0, found);
  /** @type {Array<RepoMapFile>} */
  const files = [];
  const seen = new Set();
  for (const full of found) {
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    seen.add(full);
    let rec = entry.files.get(full);
    if (!rec || rec.mtimeMs !== stat.mtimeMs || rec.size !== stat.size) {
      rec = {
        path: full,
        rel: path.relative(abs, full).replace(/\\/g, '/'),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        symbols: readSymbols(full, stat.size),
      };
      entry.files.set(full, rec);
    }
    files.push(rec);
  }
  for (const full of Array.from(entry.files.keys())) {
    if (!seen.has(full)) entry.files.delete(full);
  }
  entry.at = Date.now();
  if (cache.size > CACHE_ROOTS) {
    const oldest = cache.keys().next().value;
    if (oldest && oldest !== key) cache.delete(oldest);
  }
  const maxFiles = clamp(opts.maxFiles, DEFAULT_MAX_FILES, 1, MAX_FILES_CAP);
  const maxSymbols = clamp(opts.maxSymbols, DEFAULT_MAX_SYMBOLS, 1, MAX_SYMBOLS_CAP);
  const ranked = rankFiles(files, opts.query, maxFiles);
  return render(ranked, abs, files.length, opts.query, maxSymbols);
}

module.exports = { buildRepoMap, extractSymbols };
