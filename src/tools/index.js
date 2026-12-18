const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { execSync, spawn, spawnSync } = require('child_process');
const { glob: globLib } = require('glob');
const { commandRiskLabel, realpathSafe } = require('../core/permissions');
const { loadConfig } = require('../config/settings');
const { withDeadline } = require('../core/deadline');
const { buildRepoMap } = require('../core/repo-map');
const { isPrivateAddress, urlIsPublic } = require('../core/net-guard');
const { emit } = require('../core/events');

const defaultCwd = process.cwd();

function toolCwd(ctx) {
  const dir = ctx && ctx.cwd;
  return dir ? path.resolve(String(dir)) : defaultCwd;
}

function globIgnore(full) {
  const abs = full.startsWith('/') || /^[a-zA-Z]:/.test(full);
  if (!abs) return ['**/node_modules/**', '**/.git/**'];
  const base = path.posix.dirname(full);
  return ['node_modules', '.git'].map((n) => path.posix.join(base, '**', n, '**'));
}

/** @type {string|null|undefined} */
let rgPathCache;

function ripgrepPath() {
  if (rgPathCache !== undefined) return rgPathCache;
  for (const candidate of [process.env.LOOM_RG_PATH, 'rg']) {
    if (!candidate) continue;
    try {
      const res = spawnSync(candidate, ['--version'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
      if (res.status === 0) {
        rgPathCache = candidate;
        return candidate;
      }
    } catch {}
  }
  rgPathCache = null;
  return null;
}

function runRipgrep(args, ctx, timeoutMs) {
  return new Promise((resolve) => {
    const rg = ripgrepPath();
    if (!rg) {
      resolve({ unavailable: true });
      return;
    }
    let child;
    try {
      child = spawn(rg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ error: e });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const onAbort = () => {
      aborted = true;
      try { child.kill(); } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeoutMs || 30000);
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ctx && ctx.signal && ctx.signal.removeEventListener) {
        try { ctx.signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(res);
    };
    if (ctx && ctx.signal) {
      if (ctx.signal.aborted) onAbort();
      else {
        try { ctx.signal.addEventListener('abort', onAbort, { once: true }); } catch {}
      }
    }
    child.stdout.on('data', (d) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 64 * 1024) stderr += d.toString();
    });
    child.on('error', (e) => finish({ error: e }));
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut, aborted }));
  });
}

function globSearchBase(full) {
  const idx = full.search(/[*?[{]/);
  if (idx < 0) return { dir: path.posix.dirname(full), pattern: path.posix.basename(full) };
  const prefix = full.slice(0, idx);
  const slash = prefix.lastIndexOf('/');
  let dir = slash >= 0 ? prefix.slice(0, slash) : '.';
  if (/^[a-zA-Z]:$/.test(dir)) dir += '/';
  const pattern = full.slice(slash + 1);
  return { dir: dir || '/', pattern: pattern || '**/*' };
}

function relativeGlob(root, full) {
  const rel = path.posix.relative(root, full);
  if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) return null;
  return rel;
}

function rgTextField(field) {
  if (!field) return '';
  if (typeof field.text === 'string') return field.text;
  if (typeof field.bytes === 'string') return Buffer.from(field.bytes, 'base64').toString('utf8');
  return '';
}

function rgIgnoreArgs() {
  return ['--glob', '!**/node_modules/**', '--glob', '!**/.git/**'];
}

function normalizeSearchPath(file) {
  return process.platform === 'win32' ? file.replace(/\//g, '\\') : file;
}

const TOOL_CACHE_MAX = 100;
const TOOL_CACHE_TTL_MS = 1500;
const READ_CACHE_TTL_MS = 10000;
const TOOL_CACHE_MAX_CHARS = 256 * 1024;
const toolResultCache = new Map();
let toolCacheGeneration = 0;

function toolCacheGet(key) {
  const hit = toolResultCache.get(key);
  if (!hit) return undefined;
  const ttl = key.startsWith('read:') ? READ_CACHE_TTL_MS : TOOL_CACHE_TTL_MS;
  if (Date.now() - hit.at > ttl) {
    toolResultCache.delete(key);
    return undefined;
  }
  toolResultCache.delete(key);
  toolResultCache.set(key, hit);
  return hit.value;
}

function toolCacheSet(key, value) {
  if (typeof value !== 'string' || value.length > TOOL_CACHE_MAX_CHARS) return;
  toolResultCache.delete(key);
  toolResultCache.set(key, { value, at: Date.now() });
  while (toolResultCache.size > TOOL_CACHE_MAX) {
    const oldest = toolResultCache.keys().next().value;
    if (oldest === undefined) break;
    toolResultCache.delete(oldest);
  }
}

function isToolCacheMutator(name) {
  return name === 'write' || name === 'edit' || name === 'bash' || name === 'sandbox' ||
    name === 'task' || name === 'spawn_agents' || name === 'orchestrate' || name === 'mcp' ||
    (typeof name === 'string' && name.indexOf('mcp__') === 0);
}

function toolCacheBump() {
  toolCacheGeneration++;
  for (const key of toolResultCache.keys()) {
    if (key.startsWith('grep:') || key.startsWith('glob:')) toolResultCache.delete(key);
  }
}

function unquoteToken(token) {
  const t = String(token || '');
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function shellTokens(command) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '`' && quote !== "'") {
      cur += ch;
      if (i + 1 < command.length) cur += command[++i];
      has = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) {
        tokens.push(cur);
        cur = '';
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) tokens.push(cur);
  return tokens;
}

function isFlagToken(token) {
  return /^--?[A-Za-z]/.test(String(token || ''));
}

function commandTargets(args) {
  const targets = [];
  let stop = false;
  for (const t of args) {
    if (!stop && t === '--') {
      stop = true;
      continue;
    }
    if (!stop && isFlagToken(t)) continue;
    targets.push(t);
  }
  return targets;
}

function arrayArg(tokens) {
  return tokens.length > 1 ? `@(${tokens.join(',')})` : tokens[0];
}

function hasFlag(args, re) {
  return args.some((t) => re.test(unquoteToken(t)));
}

function splitRedirections(args) {
  const clean = [];
  const redirects = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(?:[12]?>>?|\*>>?|&>>?)$/.test(a)) {
      redirects.push(a);
      if (i + 1 < args.length) redirects.push(args[++i]);
      continue;
    }
    if (/^(?:[12]?>>?|\*>>?|&>>?).+/.test(a) || /^[12]>&[12]$/.test(a)) {
      redirects.push(a);
      continue;
    }
    clean.push(a);
  }
  return { args: clean, redirects };
}

function lineCount(args, fallback) {
  for (let i = 0; i < args.length; i++) {
    const a = unquoteToken(args[i]);
    const m = /^--lines=(\d+)$/.exec(a) || /^-n(\d+)$/.exec(a) || /^-(\d+)$/.exec(a);
    if (m) return Number(m[1]);
    if ((a === '-n' || a === '--lines') && i + 1 < args.length) {
      const n = Number(unquoteToken(args[i + 1]));
      if (Number.isFinite(n) && n > 0) return n;
      i++;
    }
  }
  return fallback;
}

function fileTargets(args) {
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const a = unquoteToken(args[i]);
    if (a === '-n' || a === '--lines') {
      i++;
      continue;
    }
    if (/^--lines=/.test(a) || /^-n\d+$/.test(a) || /^-\d+$/.test(a)) continue;
    if (a === '-f' || a === '--follow' || a === '-q' || a === '--quiet' || a === '-v' || a === '--verbose') continue;
    if (isFlagToken(a)) continue;
    files.push(args[i]);
  }
  return files;
}

function normalizeRedirections(command) {
  return String(command || '')
    .replace(/&>\s*\/dev\/null/gi, '*> $null')
    .replace(/2>\s*\/dev\/null/gi, '2> $null')
    .replace(/1>\s*\/dev\/null/gi, '> $null')
    .replace(/>\s*\/dev\/null/gi, '> $null')
    .replace(/2>\s*NUL\b/gi, '2> $null')
    .replace(/>\s*NUL\b/gi, '> $null');
}

function splitCommandOps(command) {
  /** @type {Array<{cmd?: string, op?: string}>} */
  const out = [];
  let buf = '';
  let quote = null;
  let depth = 0;
  const flush = () => {
    const t = buf.trim();
    if (t) out.push({ cmd: t });
    buf = '';
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '`' && quote !== "'") {
      buf += ch;
      if (i + 1 < command.length) buf += command[++i];
      continue;
    }
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '(' || ch === '{') {
      depth++;
      buf += ch;
      continue;
    }
    if (ch === ')' || ch === '}') {
      depth = Math.max(0, depth - 1);
      buf += ch;
      continue;
    }
    if (depth === 0) {
      const two = command.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        flush();
        out.push({ op: two });
        i++;
        continue;
      }
      if (ch === ';' || ch === '|') {
        flush();
        out.push({ op: ch });
        continue;
      }
    }
    buf += ch;
  }
  flush();
  return out;
}

/**
 * Translate one POSIX-flavoured command into Windows PowerShell 5.1.
 * Models routinely emit `ls -la`, `cat file`, or `mkdir -p dir`; PowerShell
 * rejects those flags before the command runs. Only the leading utility is
 * rewritten; PowerShell cmdlets pass through untouched.
 * @param {string} command
 * @returns {string}
 */
function translateWindowsPart(command) {
  const c = String(command || '').trim();
  if (!c) return c;
  const tokens = shellTokens(c);
  if (!tokens.length) return c;
  const name = unquoteToken(tokens[0]).toLowerCase();
  const rawArgs = tokens.slice(1);
  const split = splitRedirections(rawArgs);
  const args = split.args;
  const targets = commandTargets(args);
  const redirects = split.redirects.length ? ' ' + split.redirects.join(' ') : '';
  const done = (out) => (out === c ? out : out + redirects);

  switch (name) {
    case 'ls': {
      const force = args.some((t) => {
        const a = unquoteToken(t);
        return a === '--all' || /^-[a-zA-Z]*a/.test(a);
      });
      return done(`Get-ChildItem${force ? ' -Force' : ''}${targets.length ? ' -Path ' + arrayArg(targets) : ''}`);
    }
    case 'cat':
      return targets.length ? done(`Get-Content ${arrayArg(targets)}`) : c;
    case 'pwd':
      return done('Get-Location');
    case 'cd': {
      const rest = args.filter((t) => unquoteToken(t) !== '/d');
      if (!rest.length) return done('Set-Location');
      if (rest.length > 1) return c;
      return done(`Set-Location -LiteralPath ${rest[0]}`);
    }
    case 'mkdir':
      return targets.length ? done(`New-Item -ItemType Directory -Force -Path ${arrayArg(targets)}`) : c;
    case 'rm': {
      const recursive = hasFlag(args, /^-[a-zA-Z]*r/i) || args.some((t) => unquoteToken(t) === '--recursive');
      const force = hasFlag(args, /^-[a-zA-Z]*f/i) || args.some((t) => unquoteToken(t) === '--force');
      if (!targets.length) return c;
      return done(`Remove-Item${recursive ? ' -Recurse' : ''}${force ? ' -Force' : ''} -LiteralPath ${arrayArg(targets)}`);
    }
    case 'cp': {
      const recursive = hasFlag(args, /^-[a-zA-Z]*r/i) || args.some((t) => unquoteToken(t) === '--recursive');
      if (!targets.length) return c;
      if (targets.length === 1) return done(`Copy-Item${recursive ? ' -Recurse' : ''} -Force ${targets[0]}`);
      if (targets.length === 2) return done(`Copy-Item${recursive ? ' -Recurse' : ''} -Force ${targets[0]} ${targets[1]}`);
      return done(`Copy-Item${recursive ? ' -Recurse' : ''} -Force -Path ${arrayArg(targets.slice(0, -1))} -Destination ${targets[targets.length - 1]}`);
    }
    case 'mv': {
      if (!targets.length) return c;
      if (targets.length === 1) return done(`Move-Item -Force ${targets[0]}`);
      if (targets.length === 2) return done(`Move-Item -Force ${targets[0]} ${targets[1]}`);
      return done(`Move-Item -Force -Path ${arrayArg(targets.slice(0, -1))} -Destination ${targets[targets.length - 1]}`);
    }
    case 'touch':
      return targets.length ? done(`New-Item -ItemType File -Force -Path ${arrayArg(targets)}`) : c;
    case 'which':
    case 'whereis': {
      const target = targets[0] || unquoteToken(args[0] || '');
      return target ? done(`(Get-Command ${target} -ErrorAction SilentlyContinue).Source`) : c;
    }
    case 'head': {
      const n = lineCount(args, 10);
      const files = fileTargets(args);
      if (!files.length) return done(`Select-Object -First ${n}`);
      return done(`Get-Content -LiteralPath ${arrayArg(files)} -TotalCount ${n}`);
    }
    case 'tail': {
      const n = lineCount(args, 10);
      const follow = args.some((t) => {
        const a = unquoteToken(t);
        return a === '-f' || a === '--follow';
      });
      const files = fileTargets(args);
      if (!files.length) return done(`Select-Object -Last ${n}`);
      return done(`Get-Content -LiteralPath ${arrayArg(files)} -Tail ${n}${follow ? ' -Wait' : ''}`);
    }
    case 'grep': {
      let recursive = false;
      let ignoreCase = false;
      let list = false;
      let invert = false;
      let fixed = false;
      const rest = [];
      for (let i = 0; i < args.length; i++) {
        const a = unquoteToken(args[i]);
        if (a === '--') {
          rest.push(...args.slice(i + 1));
          break;
        }
        if (a === '--recursive' || a === '--dereference-recursive') {
          recursive = true;
          continue;
        }
        if (a === '--ignore-case') {
          ignoreCase = true;
          continue;
        }
        if (a === '--files-with-matches') {
          list = true;
          continue;
        }
        if (a === '--invert-match') {
          invert = true;
          continue;
        }
        if (a === '--fixed-strings') {
          fixed = true;
          continue;
        }
        if (a === '-e' || a === '--regexp') {
          if (i + 1 < args.length) rest.push(args[++i]);
          continue;
        }
        if (isFlagToken(a)) {
          for (const ch of a.slice(1)) {
            if (ch === 'r' || ch === 'R') recursive = true;
            else if (ch === 'i') ignoreCase = true;
            else if (ch === 'l') list = true;
            else if (ch === 'v') invert = true;
            else if (ch === 'F') fixed = true;
          }
          continue;
        }
        rest.push(args[i]);
      }
      const pattern = rest.shift();
      if (!pattern) return c;
      const paths = rest;
      const opts = [];
      if (!ignoreCase) opts.push('-CaseSensitive');
      if (list) opts.push('-List');
      if (invert) opts.push('-NotMatch');
      if (fixed) opts.push('-SimpleMatch');
      const optText = opts.length ? ' ' + opts.join(' ') : '';
      if (recursive) {
        const pathText = paths.length ? ` -Path ${arrayArg(paths)}` : '';
        return done(`Get-ChildItem${pathText} -Recurse -File | Select-String -Pattern ${pattern}${optText}`);
      }
      const pathText = paths.length ? ` -Path ${arrayArg(paths)}` : '';
      return done(`Select-String${pathText} -Pattern ${pattern}${optText}`);
    }
    case 'find': {
      let dir = '.';
      let name = null;
      let type = null;
      let depth = null;
      let pathSeen = false;
      for (let i = 0; i < args.length; i++) {
        const a = unquoteToken(args[i]);
        if (a === '-name' || a === '-iname') {
          if (i + 1 < args.length) name = args[++i];
          continue;
        }
        if (a === '-type') {
          if (i + 1 < args.length) type = unquoteToken(args[++i]);
          continue;
        }
        if (a === '-maxdepth' || a === '-depth') {
          if (i + 1 < args.length) depth = unquoteToken(args[++i]);
          continue;
        }
        if (a === '-mindepth') {
          i++;
          continue;
        }
        if (isFlagToken(a)) return c;
        if (pathSeen) return c;
        dir = args[i];
        pathSeen = true;
      }
      let out = `Get-ChildItem -Path ${dir} -Recurse`;
      if (type === 'f') out += ' -File';
      else if (type === 'd') out += ' -Directory';
      if (name) out += ` -Filter ${name}`;
      if (depth) out += ` -Depth ${depth}`;
      return done(out);
    }
    case 'dir': {
      let recursive = false;
      let bare = false;
      let force = false;
      let translated = false;
      const paths = [];
      for (const t of args) {
        const a = unquoteToken(t);
        if (/^\/[a-zA-Z]+$/.test(a)) {
          translated = true;
          for (const ch of a.slice(1).toLowerCase()) {
            if (ch === 's') recursive = true;
            else if (ch === 'b') bare = true;
            else if (ch === 'a') force = true;
            else if (ch === 'w' || ch === 'p' || ch === 'q' || ch === 'o' || ch === 't') continue;
            else return c;
          }
        } else if (isFlagToken(a)) {
          return c;
        } else {
          paths.push(t);
        }
      }
      if (!translated) return c;
      let out = 'Get-ChildItem';
      if (paths.length) out += ` -Path ${arrayArg(paths)}`;
      if (recursive) out += ' -Recurse';
      if (force) out += ' -Force';
      if (bare) out += ' -Name';
      return done(out);
    }
    case 'env':
      return done('Get-ChildItem Env:');
    case 'date':
      return done('Get-Date');
    case 'ps':
      return done('Get-Process');
    case 'kill':
      return targets.length ? done(`Stop-Process -Id ${arrayArg(targets)} -Force`) : c;
    case 'export': {
      const assigns = args.map(unquoteToken).filter((a) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(a));
      if (!assigns.length) return c;
      const out = assigns.map((a) => {
        const eq = a.indexOf('=');
        const key = a.slice(0, eq);
        const value = a.slice(eq + 1).replace(/`/g, '``').replace(/"/g, '`"');
        return `$env:${key} = "${value}"`;
      }).join('; ');
      return done(out);
    }
    case 'source':
      return targets.length ? done(`. ${targets[0]}`) : c;
    default:
      return c;
  }
}

/**
 * Normalize a command for Windows PowerShell 5.1: translate common Unix
 * utilities and rewrite `a && b` / `a || b` into PowerShell conditionals.
 * @param {string} command
 * @returns {string}
 */
function windowsShellCommand(command) {
  const c = normalizeRedirections(String(command || '').trim());
  if (!c) return c;
  const parts = splitCommandOps(c);
  /** @type {Array<{connector: string|null, segments: string[]}>} */
  const pipelines = [];
  /** @type {{connector: string|null, segments: string[]}|null} */
  let current = null;
  /** @type {string|null} */
  let pending = null;
  for (const part of parts) {
    if (part.op) {
      pending = part.op;
      continue;
    }
    const translated = translateWindowsPart(part.cmd || '');
    if (pending === '|' && current) {
      current.segments.push(translated);
    } else {
      if (current) pipelines.push(current);
      current = { connector: pending, segments: [translated] };
    }
    pending = null;
  }
  if (current) pipelines.push(current);
  if (!pipelines.length) return c;
  let out = pipelines[0].segments.join(' | ');
  for (let i = 1; i < pipelines.length; i++) {
    const p = pipelines[i];
    const body = p.segments.join(' | ');
    if (p.connector === '&&') out += `; if ($?) { ${body} }`;
    else if (p.connector === '||') out += `; if (-not $?) { ${body} }`;
    else out += `; ${body}`;
  }
  return out;
}

const MODES = ['build', 'plan', 'chat'];

// Tools that never mutate the filesystem/state — safe to expose in plan mode.
// task delegates to a read-only-or-not subagent, so from the CALLER's side it
// is safe in plan mode (the subagent's own tool list gates what it may do).
const READ_ONLY_TOOLS = ['read', 'glob', 'grep', 'repo_map', 'semantic_search', 'webfetch', 'websearch', 'todowrite', 'todoread', 'task', 'spawn_agents', 'skill'];

// Optional path sandbox: when config.sandbox.paths is set, filesystem tools
// only operate inside those roots (defense in depth on top of permissions).
function sandboxRoots() {
  const cfg = loadConfig();
  const paths = cfg.sandbox && Array.isArray(cfg.sandbox.paths) ? cfg.sandbox.paths : null;
  return paths && paths.length ? paths : null;
}

function pathAllowed(absPath) {
  const roots = sandboxRoots();
  if (!roots) return true;
  const abs = realpathSafe(absPath);
  return roots.some((r) => {
    const root = realpathSafe(r);
    return abs === root || abs.startsWith(root + path.sep);
  });
}

function sandboxDenied(toolName, absPath) {
  return `Blocked by sandbox: ${toolName} on ${absPath} is outside config sandbox.paths (${sandboxRoots().join(', ')})`;
}

/**
 * @param {{path: string, branch: string, patch: string, patchPath: string, files: Array<string>, error?: string}} wt
 * @param {number} patchCap
 * @returns {string}
 */
function formatWorktreeResult(wt, patchCap) {
  const lines = ['', '[isolated worktree ' + wt.branch + ']'];
  lines.push('Changed files: ' + (wt.files.length ? wt.files.join(', ') : 'none'));
  if (wt.patchPath) lines.push('Patch: ' + wt.patchPath + ' (apply with: git apply --3way ' + wt.patchPath + ')');
  if (wt.error) lines.push('Worktree warning: ' + wt.error);
  if (wt.patch) {
    const patch = wt.patch.length > patchCap
      ? wt.patch.slice(0, patchCap) + '\n... (patch truncated; use the patch file above)'
      : wt.patch;
    lines.push('', patch);
  }
  return lines.join('\n');
}

const BASH_HEAD_CHARS = 60 * 1024;
const BASH_TAIL_CHARS = 40 * 1024;

function boundedOutput() {
  let head = '';
  let tail = '';
  let total = 0;
  return {
    push(text) {
      let s = String(text);
      total += s.length;
      if (head.length < BASH_HEAD_CHARS) {
        const take = Math.min(s.length, BASH_HEAD_CHARS - head.length);
        head += s.slice(0, take);
        s = s.slice(take);
      }
      if (!s) return;
      tail += s;
      if (tail.length > BASH_TAIL_CHARS) tail = tail.slice(-BASH_TAIL_CHARS);
    },
    get truncated() {
      return total > head.length + tail.length;
    },
    get total() {
      return total;
    },
    text() {
      if (!this.truncated) return head + tail;
      return head + `\n[... ${total - head.length - tail.length} chars omitted ...]\n` + tail;
    },
  };
}

const READ_MAX_FILE_BYTES = 512 * 1024;
const READ_WINDOW_LINES = 2000;
const READ_WINDOW_BYTES = 4 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

async function readFileWindow(filePath, startLine, maxLines) {
  const lines = [];
  /** @type {Buffer[]} */
  let current = [];
  let currentBytes = 0;
  let currentTruncated = false;
  let lineNo = 1;
  let windowBytes = 0;
  let truncated = false;
  let eof = false;
  let position = 0;

  function decodeTruncated(raw) {
    for (let cut = 0; cut <= 3 && cut <= raw.length; cut++) {
      try { return new TextDecoder('utf-8', { fatal: true }).decode(raw.subarray(0, raw.length - cut)); } catch {}
    }
    return raw.toString('utf8');
  }

  function finishLine() {
    if (lineNo >= startLine && lines.length < maxLines) {
      const prefix = lineNo + ': ';
      const prefixBytes = Buffer.byteLength(prefix, 'utf8');
      const available = READ_WINDOW_BYTES - windowBytes - prefixBytes - 1;
      if (available <= 0) {
        truncated = true;
        windowBytes = READ_WINDOW_BYTES;
      } else {
        const raw = current.length ? Buffer.concat(current) : Buffer.alloc(0);
        let text = currentTruncated ? decodeTruncated(raw) : raw.toString('utf8');
        const maxContent = READ_WINDOW_BYTES - windowBytes - prefixBytes - 1;
        if (Buffer.byteLength(text, 'utf8') > maxContent) {
          text = decodeTruncated(Buffer.from(text, 'utf8').subarray(0, Math.max(0, maxContent)));
          truncated = true;
        }
        lines.push(prefix + text);
        windowBytes += Buffer.byteLength(prefix + text, 'utf8') + 1;
        if (currentTruncated) {
          truncated = true;
          windowBytes = READ_WINDOW_BYTES;
        } else if (windowBytes >= READ_WINDOW_BYTES) {
          truncated = true;
        }
      }
    } else if (lineNo >= startLine) {
      truncated = true;
    }
    current = [];
    currentBytes = 0;
    currentTruncated = false;
    lineNo++;
  }

  function consume(segment) {
    if (!segment.length || lineNo < startLine || lines.length >= maxLines || windowBytes >= READ_WINDOW_BYTES) return;
    const prefixBytes = Buffer.byteLength(lineNo + ': ', 'utf8');
    const remaining = READ_WINDOW_BYTES - windowBytes - prefixBytes - 1 - currentBytes;
    if (remaining <= 0) {
      currentTruncated = true;
      truncated = true;
      return;
    }
    const take = Math.min(segment.length, remaining);
    if (take > 0) current.push(Buffer.from(segment.subarray(0, take)));
    currentBytes += take;
    if (take < segment.length) {
      currentTruncated = true;
      truncated = true;
    }
  }

  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (!eof && lines.length < maxLines && windowBytes < READ_WINDOW_BYTES) {
      const res = await fh.read(buf, 0, buf.length, position);
      if (!res.bytesRead) { eof = true; break; }
      position += res.bytesRead;
      let offset = 0;
      while (offset < res.bytesRead) {
        if (lines.length >= maxLines || windowBytes >= READ_WINDOW_BYTES) break;
        const nl = buf.indexOf(10, offset);
        const end = nl === -1 || nl >= res.bytesRead ? res.bytesRead : nl;
        consume(buf.subarray(offset, end));
        if (end === res.bytesRead) { offset = end; break; }
        finishLine();
        offset = end + 1;
      }
      if (currentTruncated) finishLine();
    }
    if (eof && lineNo >= startLine && lines.length < maxLines && windowBytes < READ_WINDOW_BYTES) {
      finishLine();
    }
  } finally {
    await fh.close();
  }
  return { lines, truncated: truncated || !eof };
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function decodeSearchText(value) {
  return String(value || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

/**
 * @param {string} body
 * @returns {{ result?: any, error?: Error } | undefined}
 */
function parseMcpMessage(body) {
  /**
   * @param {string} payload
   * @returns {{ result?: any, error?: Error } | undefined}
   */
  const parse = (payload) => {
    const text = payload.trim();
    if (!text.startsWith('{')) return undefined;
    try {
      const msg = JSON.parse(text);
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || !('id' in msg) || 'method' in msg) return undefined;
      if (msg.error && typeof msg.error === 'object') {
        return { error: new Error(typeof msg.error.message === 'string' ? msg.error.message : 'MCP request failed') };
      }
      if (!('result' in msg)) return undefined;
      return { result: msg.result };
    } catch {
      return undefined;
    }
  };
  const direct = parse(String(body || ''));
  if (direct) return direct;
  for (const line of String(body || '').split(/\r?\n/)) {
    const match = line.match(/^data:\s*(.*)$/);
    if (!match) continue;
    const parsed = parse(match[1]);
    if (parsed) return parsed;
  }
  return undefined;
}

/**
 * @param {string} query
 * @param {number} limit
 * @returns {Promise<string|null>}
 */
async function tinyFishSearch(query, limit) {
  const endpoint = String(process.env.TINYFISH_URL || 'https://agent.tinyfish.ai/mcp').trim();
  const apiKey = String(process.env.TINYFISH_API_KEY || '').trim();
  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'User-Agent': 'LoomCode/1.8 (+https://github.com/toshalkumbhar8979-design/loomcode)',
  };
  if (apiKey) headers['X-API-Key'] = apiKey;
  else headers['X-TinyFish-Access-Mode'] = 'keyless';

  let session = '';
  if (apiKey) {
    const init = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'loomcode', version: '1.8' },
        },
      }),
      signal: AbortSignal.timeout(15000),
    });
    session = init.headers.get('mcp-session-id') || '';
    await init.text();
    if (!init.ok || !session) return null;
    const initialized = await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, 'Mcp-Session-Id': session },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal: AbortSignal.timeout(15000),
    });
    await initialized.text();
    if (!initialized.ok) return null;
  }

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: session ? { ...headers, 'Mcp-Session-Id': session } : headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search', arguments: { query } },
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) return null;
  const body = (await resp.text()).slice(0, 256 * 1024);
  const message = parseMcpMessage(body);
  if (!message || message.error || !message.result || typeof message.result !== 'object') return null;
  if (message.result.isError) return null;
  const content = Array.isArray(message.result.content)
    ? message.result.content.find((item) => item && typeof item.text === 'string' && item.text.trim())
    : null;
  if (!content) return null;
  let data;
  try {
    data = JSON.parse(content.text);
  } catch {
    return null;
  }
  const results = data && Array.isArray(data.results) ? data.results : [];
  const rows = results.slice(0, limit).map((item, i) => {
    const title = decodeSearchText(item && item.title) || '(untitled)';
    let url = String(item && item.url || '').trim();
    if (url && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
    const snippet = decodeSearchText(item && (item.snippet || item.content));
    return `${i + 1}. ${title}\n   ${url}${snippet ? '\n   ' + snippet.slice(0, 220) : ''}`;
  });
  return rows.length ? rows.join('\n') : null;
}

const TOOLS = {
  read: {
    name: 'read',
    description: 'Read a file from the local filesystem.',
    parameters: {
      filePath: { type: 'string', required: true, description: 'Absolute path to the file' },
      offset: { type: 'number', required: false, description: 'Line number to start reading from' },
      limit: { type: 'number', required: false, description: 'Max lines to read' },
    },
    async execute(params, ctx) {
      const filePath = path.resolve(toolCwd(ctx), params.filePath);
      if (!pathAllowed(filePath)) return { error: sandboxDenied('read', filePath) };
      if (!fsSync.existsSync(filePath)) return { error: `File not found: ${filePath}` };
      // Binary detection: a NUL byte in the first 8 KB means this isn't text —
      // reading it as utf8 produces garbage that poisons the context.
      const stat = fsSync.statSync(filePath);
      if (stat.size > 0) {
        const fd = fsSync.openSync(filePath, 'r');
        try {
          const head = Buffer.alloc(Math.min(8192, stat.size));
          fsSync.readSync(fd, head, 0, head.length, 0);
          if (head.includes(0)) {
            return `[binary file: ${filePath} — ${stat.size} bytes, content omitted]`;
          }
        } catch {
          // Unreadable head (device/fifo?) — fall through and try normally.
        } finally {
          fsSync.closeSync(fd);
        }
      }
      const cacheKey = 'read:' + JSON.stringify([filePath, stat.mtimeMs, stat.size, params.offset || 0, params.limit || 0]);
      const cached = toolCacheGet(cacheKey);
      if (cached !== undefined) return cached;
      let result;
      if (stat.size > READ_MAX_FILE_BYTES) {
        const start = Math.max(1, Math.floor(Number(params.offset) || 1));
        const wanted = params.limit ? Math.floor(Number(params.limit)) : READ_WINDOW_LINES;
        const maxLines = Math.max(1, Math.min(READ_WINDOW_LINES, wanted || READ_WINDOW_LINES));
        const win = await readFileWindow(filePath, start, maxLines);
        result = win.lines.join('\n');
        if (win.truncated) {
          result += `\n[file truncated at ${win.lines.length} lines (${stat.size} bytes total) — pass offset/limit to read more]`;
        }
      } else {
        const content = await fs.readFile(filePath, 'utf8');
        const lines = content.split('\n');
        const start = (params.offset || 1) - 1;
        const end = params.limit ? start + params.limit : lines.length;
        result = lines.slice(start, end).map((l,i) => `${start+i+1}: ${l}`).join('\n');
      }
      toolCacheSet(cacheKey, result);
      return result;
    }
  },
  write: {
    name: 'write',
    description: 'Write a file to the local filesystem. Creates or completely replaces a file and any missing parent directories. Prefer the edit tool for targeted changes to an existing file; use write when creating a new file or replacing the whole file.',
    parameters: {
      filePath: { type: 'string', required: true, description: 'Absolute path to the file' },
      content: { type: 'string', required: true, description: 'Content to write' },
    },
    async execute(params, ctx) {
      const dest = path.resolve(toolCwd(ctx), params.filePath);
      if (!pathAllowed(dest)) return { error: sandboxDenied('write', dest) };
      const dir = path.dirname(dest);
      if (!fsSync.existsSync(dir)) fsSync.mkdirSync(dir, { recursive: true });
      await fs.writeFile(dest, params.content, 'utf8');
      let extra = '';
      try { extra = await require('../core/format').formatAfterWrite(dest); } catch {}
      try { extra += await require('../core/lsp').autoVerify(dest); } catch {}
      return `File written: ${dest}${extra}`;
    }
  },
  edit: {
    name: 'edit',
    description: 'Performs exact string replacements in files. Use edit for targeted changes: oldString must match exactly and must occur exactly once unless replaceAll is true, and oldString/newString must differ. Pass either oldString/newString for one replacement, or an edits array of {oldString, newString, replaceAll?} entries applied in order (prefer this over several edit calls on the same file).',
    parameters: {
      filePath: { type: 'string', required: true, description: 'Absolute path to the file' },
      oldString: { type: 'string', required: false, description: 'Exact text to replace (single edit)' },
      newString: { type: 'string', required: false, description: 'Replacement text (must differ from oldString)' },
      edits: { type: 'array', required: false, description: 'Multiple edits applied in order: [{oldString, newString, replaceAll?}, ...]' },
      replaceAll: { type: 'boolean', required: false, description: 'Replace all occurrences of oldString (default false)' },
      dryRun: { type: 'boolean', required: false, description: 'Preview the edit without writing' },
    },
    async execute(params, ctx) {
      const filePath = path.resolve(toolCwd(ctx), params.filePath);
      if (!pathAllowed(filePath)) return { error: sandboxDenied('edit', filePath) };
      if (!fsSync.existsSync(filePath)) return { error: `File not found: ${filePath}` };
      let content = await fs.readFile(filePath, 'utf8');
      // Apply each {oldString, newString} in order against the in-memory copy,
      // then write once. Sequential application means a later edit can target
      // text an earlier edit inserted. Every entry must be a real change with a
      // unique match (unless replaceAll) — silently replacing the first of
      // several matches is how files get corrupted.
      const multi = Array.isArray(params.edits) && params.edits.length > 0;
      const edits = multi
        ? params.edits
        : (params.oldString != null || params.newString != null
          ? [{ oldString: params.oldString, newString: params.newString, replaceAll: params.replaceAll }]
          : []);
      if (!edits.length) return { error: 'edit needs oldString/newString or an edits array' };
      const applied = [];
      for (let i = 0; i < edits.length; i++) {
        const e = edits[i] || {};
        const oldStr = e.oldString;
        const newStr = e.newString;
        const prefix = multi ? `edits[${i}]: ` : '';
        if (typeof oldStr !== 'string' || typeof newStr !== 'string') {
          return { error: `${prefix}oldString and newString must be strings` };
        }
        if (oldStr === '') {
          return { error: `${prefix}oldString cannot be empty when editing an existing file — use write for a full-file replacement` };
        }
        if (oldStr === newStr) {
          return { error: `${prefix}oldString and newString are identical — no changes to apply` };
        }
        const count = content.split(oldStr).length - 1;
        if (count === 0) return { error: `${prefix}oldString not found in content` };
        if (e.replaceAll) {
          content = content.split(oldStr).join(newStr);
          applied.push(`replaced ${count} occurrences`);
        } else {
          if (count > 1) {
            return { error: `${prefix}found ${count} matches for oldString — provide more context to make it unique, or set replaceAll to true` };
          }
          content = content.replace(oldStr, newStr.replace(/\$/g, '$$$$'));
          applied.push('replaced 1 occurrence');
        }
      }
      if (params.dryRun) {
        return `Dry run — would edit ${filePath}: ${applied.join('; ')} (file not modified).\n${content.slice(0, 4000)}`;
      }
      await fs.writeFile(filePath, content, 'utf8');
      let extra = '';
      try { extra = await require('../core/format').formatAfterWrite(filePath); } catch {}
      try { extra += await require('../core/lsp').autoVerify(filePath); } catch {}
      return `Edited ${filePath}: ${applied.join('; ')}${extra}`;
    }
  },
  bash: {
    name: 'bash',
    description: 'Execute a shell command on the user\'s machine. On Windows this runs Windows PowerShell 5.1: prefer PowerShell cmdlets (Get-ChildItem, Get-Content, New-Item, Select-String) and avoid Unix-only flags. Common Unix commands (ls/cat/mkdir/rm/cp/mv/touch/grep/find/head/tail), pipes, &&/||, ;, and /dev/null redirections are translated automatically, but PowerShell syntax is safer. Pass workdir instead of cd — each call starts a fresh shell. Pass sandbox:true to run it INSIDE the Docker sandbox instead (docker exec into loom-sandbox, project at /workspace) — required for anything the user asks to run "in the sandbox".',
    parameters: {
      command: { type: 'string', required: true, description: 'The command to execute' },
      workdir: { type: 'string', required: false, description: 'Working directory' },
      timeoutMs: { type: 'number', required: false, description: 'Kill the command after this many ms (default 60000, max 600000)' },
      background: { type: 'boolean', required: false, description: 'Run without waiting (dev servers, long builds). Returns a task id immediately; check with the /tasks panel or the tasks tool.' },
      sandbox: { type: 'boolean', required: false, description: 'Run this command inside the Docker sandbox container only when the user explicitly asked for sandbox/isolation; otherwise omit it and run on the host.' },
    },
    async execute(params, ctx) {
      // Sandbox opt-in: the SAME command goes through docker exec into the
      // loom-sandbox container — never a silent host fallback if the
      // container is unavailable (the error tells the model what to do).
      if (params.sandbox && !params.background) {
        const sandbox = require('../core/sandbox');
        const risk = params._approved ? null : commandRiskLabel(params.command);
        if (risk) return { error: `Blocked by safety filter: ${risk}. Approve it via the permission prompt to run it anyway.` };
        const stream = ctx && typeof ctx.stream === 'function' ? ctx.stream : null;
        const res = await sandbox.runInSandbox(params.command, {
          workdir: params.workdir || toolCwd(ctx),
          timeoutMs: typeof params.timeoutMs === 'number' && params.timeoutMs > 0 ? Math.min(params.timeoutMs, 600000) : 120000,
          onChunk: stream ? (text, which) => stream(text, which) : undefined,
        });
        if ('error' in res) return { error: res.error };
        let out = res.output;
        if (res.code !== 0) out += `\n[exit code: ${res.code}]`;
        return out || 'command completed';
      }
      // Host commands on Windows go through PowerShell 5.1. Translate the
      // Unix idioms models habitually emit (ls -la, cat, &&) before they hit
      // the shell; sandbox commands below stay untouched (Linux container).
      const hostCommand = process.platform === 'win32' ? windowsShellCommand(params.command) : params.command;
      // Background mode: fire-and-forget via the task registry.
      if (params.background) {
        const bt = require('../core/background-tasks');
        const dir = params.workdir || toolCwd(ctx);
        if (!pathAllowed(dir)) return { error: sandboxDenied('bash', dir) };
        const risk = params._approved ? null : commandRiskLabel(params.command);
        if (risk) return { error: `Blocked by safety filter: ${risk}. Approve it via the permission prompt to run it anyway.` };
        const res = /** @type {{id:string}|{error:string}} */ (bt.startBackgroundTask(hostCommand, { cwd: dir }));
        if ('error' in res) return { error: res.error };
        return `Started background task ${res.id}. Keep working; check output with /tasks (or bash background:false re-run).`;
      }
      // Live terminal execution: when the TUI is watching, prefer a PTY so
      // the command sees a real terminal (colors, progress, interactive CLIs)
      // and chunks stream into the transcript as they arrive. If the PTY
      // cannot be created, fall through to the pipe implementation below.
      const stream = ctx && typeof ctx.stream === 'function' ? ctx.stream : null;
      if (stream && process.env.LOOM_PTY !== '0') {
        const pty = require('../core/pty');
        if (pty.available()) {
          const dir = params.workdir || toolCwd(ctx);
          if (!pathAllowed(dir)) return { error: sandboxDenied('bash', dir) };
          const risk = params._approved ? null : commandRiskLabel(params.command);
          if (risk) return { error: `Blocked by safety filter: ${risk}. Approve it via the permission prompt to run it anyway.` };
          if (!params.command.trim()) return 'command completed (empty)';
          const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 60000, 1000), 600000);
          const res = await pty.run(hostCommand, {
            cwd: dir,
            timeoutMs,
            signal: ctx && ctx.signal,
            onChunk: (text) => { try { stream(text, 'out'); } catch {} },
          });
          if (!res.fallback) {
            let out = res.output;
            if (res.timedOut) out += `\n[timed out after ${Math.round(timeoutMs / 1000)}s — killed]`;
            else if (res.aborted) out += '\n[aborted by user]';
            else if (res.code !== 0) out += `\n[exit code: ${res.code}]`;
            return out || 'command completed';
          }
        }
      }
      return new Promise((resolve) => {
        const dir = params.workdir || toolCwd(ctx);
        if (!pathAllowed(dir)) { resolve({ error: sandboxDenied('bash', dir) }); return; }
        const risk = params._approved ? null : commandRiskLabel(params.command);
        if (risk) {
          resolve({ error: `Blocked by safety filter: ${risk}. Approve it via the permission prompt to run it anyway.` });
          return;
        }
        try {
          if (!params.command.trim()) { resolve('command completed (empty)'); return; }
          const opts = { cwd: dir, windowsHide: true };
          const isWin = process.platform === 'win32';
          const child = isWin
            ? spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8;' + hostCommand], opts)
            : spawn('/bin/sh', ['-c', params.command], opts);
          // Kill after timeoutMs (default 60s, cap 600s) so a hung command
          // can never wedge the turn forever.
          const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 60000, 1000), 600000);
          let timedOut = false;
          let aborted = false;
          const killChild = () => {
            if (isWin) {
              // taskkill can itself block while a process tree is unwinding;
              // launching it asynchronously preserves the tool's deadline.
              try {
                const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
                killer.unref();
              } catch {}
            }
            try { child.kill('SIGKILL'); } catch {}
          };
          let killTimer = null;
          // ESC/interrupt: the session's abort signal kills the running
          // command so the user isn't left waiting on a zombie process.
          const sig = ctx && ctx.signal;
          if (sig) {
            if (sig.aborted) { aborted = true; killChild(); }
            else {
              const onAbort = () => {
                aborted = true;
                if (killTimer) clearTimeout(killTimer);
                killChild();
                setTimeout(() => finish(null), 250);
              };
              try { sig.addEventListener('abort', onAbort, { once: true }); child.on('close', () => { try { sig.removeEventListener('abort', onAbort); } catch {} }); } catch {}
            }
          }
          const stdout = boundedOutput();
          const stderr = boundedOutput();
          // Live terminal output: every chunk is relayed to the UI (the TUI
          // streams it in a collapsible block) while the command runs. The
          // final tool result keeps a bounded head+tail copy; the live stream
          // keeps going.
          const stream = ctx && typeof ctx.stream === 'function' ? ctx.stream : null;
          child.stdout.on('data', d => {
            const t = d.toString();
            stdout.push(t);
            if (stream) { try { stream(t, 'out'); } catch {} }
          });
          child.stderr.on('data', d => {
            const t = d.toString();
            stderr.push(t);
            if (stream) { try { stream(t, 'err'); } catch {} }
          });
          let settled = false;
          const finish = (code) => {
            if (settled) return;
            settled = true;
            if (killTimer) clearTimeout(killTimer);
            let result = '';
            const out = stdout.text();
            const err = stderr.text();
            if (out) result += out;
            if (err) result += `\n[stderr]\n${err}`;
            if (timedOut) result += `\n[timed out after ${Math.round(timeoutMs / 1000)}s — killed]`;
            else if (aborted) result += '\n[aborted by user]';
            else if (code !== 0) result += `\n[exit code: ${code}]`;
            if (stdout.truncated) result += `\n[stdout truncated: kept first 60 KB and last 40 KB of ${stdout.total} chars]`;
            if (stderr.truncated) result += `\n[stderr truncated: kept first 60 KB and last 40 KB of ${stderr.total} chars]`;
            resolve(result || 'command completed');
          };
          // Windows sometimes keeps the PowerShell pipe open after taskkill.
          // Resolve shortly after killing so a tool timeout is always bounded.
          killTimer = setTimeout(() => {
            timedOut = true;
            killChild();
            setTimeout(() => finish(null), 250);
          }, timeoutMs);
          child.on('close', finish);
          child.on('error', (err) => {
            if (settled) return;
            settled = true;
            if (killTimer) clearTimeout(killTimer);
            resolve({ error: `Error executing command: ${err.message}` });
          });
        } catch (e) {
          resolve({ error: `Error executing command: ${e.message}` });
        }
      });
    }
  },
  sandbox: {
    name: 'sandbox',
    description: 'Run a shell command INSIDE the Docker sandbox via `docker exec loom-sandbox sh -lc "<command>"` (isolated Linux container, project at /workspace). Use only when the user explicitly asks for the sandbox or isolation. Equivalent to bash with sandbox:true. One command per call.',
    parameters: {
      command: { type: 'string', required: true, description: 'The Linux shell command to run inside the container' },
      workdir: { type: 'string', required: false, description: 'Working directory inside the container (host paths under the project map to /workspace/...)' },
      timeoutMs: { type: 'number', required: false, description: 'Kill the command after this many ms (default 120000)' },
    },
    async execute(params, ctx) {
      // Opt-in isolation path: nothing is routed here automatically. The
      // container is revived/re-mounted on demand, then torn back to idle.
      const sandbox = require('../core/sandbox');
      const risk = params._approved ? null : commandRiskLabel(params.command);
      if (risk) return { error: `Blocked by safety filter: ${risk}. Approve it via the permission prompt to run it anyway.` };
      const stream = ctx && typeof ctx.stream === 'function' ? ctx.stream : null;
      const res = await sandbox.runInSandbox(params.command, {
        workdir: params.workdir || toolCwd(ctx),
        timeoutMs: typeof params.timeoutMs === 'number' && params.timeoutMs > 0 ? params.timeoutMs : undefined,
        onChunk: stream ? (text, which) => stream(text, which) : undefined,
      });
      if ('error' in res) return { error: res.error };
      let out = res.output;
      if (res.code !== 0) out += `\n[exit code: ${res.code}]`;
      return out || 'command completed';
    }
  },
  grep: {
    name: 'grep',
    description: 'Search file contents using regular expressions.',
    parameters: {
      pattern: { type: 'string', required: true, description: 'Regex pattern to search for' },
      path: { type: 'string', required: false, description: 'Directory to search in' },
      include: { type: 'string', required: false, description: 'File pattern to include' },
    },
    async execute(params, ctx) {
      const base = toolCwd(ctx).replace(/\\/g, '/');
      const dir = (params.path ? path.resolve(base, String(params.path)) : base).replace(/\\/g, '/');
      const include = (params.include || '**/*').replace(/\\/g, '/');
      const full = include.startsWith('/') || /^[a-zA-Z]:/.test(include)
        ? include
        : path.posix.join(dir, include);
      if (!pathAllowed(dir) || !pathAllowed(full)) return { error: sandboxDenied('grep', full) };
      let root = dir;
      let glob = include;
      if (include.startsWith('/') || /^[a-zA-Z]:/.test(include)) {
        const rel = relativeGlob(dir, full);
        if (rel) glob = rel;
        else {
          const base = globSearchBase(full);
          root = base.dir;
          glob = base.pattern;
          if (!pathAllowed(root)) return { error: sandboxDenied('grep', root) };
        }
      }
      const cacheKey = 'grep:' + toolCacheGeneration + ':' + JSON.stringify([String(params.pattern), root, glob]);
      const cached = toolCacheGet(cacheKey);
      if (cached !== undefined) return cached;
      const finish = (value) => { toolCacheSet(cacheKey, value); return value; };
      if (!glob.startsWith('..') && !path.posix.isAbsolute(glob)) {
        const res = await runRipgrep([
          '--json',
          '--no-config',
          '--no-ignore',
          '--hidden',
          '--color', 'never',
          '--max-columns', '500',
          '--glob', glob,
          ...rgIgnoreArgs(),
          params.pattern,
          root,
        ], ctx, 30000);
        if (res && !res.error && !res.unavailable && !res.timedOut && !res.aborted) {
          const results = [];
          for (const line of res.stdout.split(/\r?\n/)) {
            if (!line) continue;
            let ev;
            try { ev = JSON.parse(line); } catch { continue; }
            if (!ev || ev.type !== 'match' || !ev.data) continue;
            const file = normalizeSearchPath(rgTextField(ev.data.path));
            const text = rgTextField(ev.data.lines).replace(/\r?\n$/, '').trim().slice(0, 200);
            if (!file || typeof ev.data.line_number !== 'number') continue;
            results.push(`${file}:${ev.data.line_number}: ${text}`);
          }
          if (results.length) return finish(results.join('\n'));
          if (res.code === 0 || res.code === 1) return finish('No matches found');
        }
        if (res && res.aborted) return { error: 'grep aborted' };
        if (res && res.timedOut) return { error: 'grep timed out after 30s' };
      }
      const regex = new RegExp(params.pattern);
      const files = globLib.sync(full, { nodir: true, ignore: globIgnore(full) });
      const results = [];
      for (const file of files.slice(0, 50)) {
        try {
          const content = await fs.readFile(file, 'utf8');
          const lines = content.split('\n');
          lines.forEach((line, i) => {
            if (regex.test(line)) results.push(`${file}:${i+1}: ${line.trim().slice(0, 200)}`);
          });
        } catch {}
      }
      return finish(results.join('\n') || 'No matches found');
    }
  },
  glob: {
    name: 'glob',
    description: 'Find files matching pattern.',
    parameters: {
      pattern: { type: 'string', required: true, description: 'Glob pattern' },
      path: { type: 'string', required: false, description: 'Directory to search in' },
    },
    async execute(params, ctx) {
      const base = toolCwd(ctx).replace(/\\/g, '/');
      const dir = (params.path ? path.resolve(base, String(params.path)) : base).replace(/\\/g, '/');
      const pattern = params.pattern.replace(/\\/g, '/');
      const full = pattern.startsWith('/') || /^[a-zA-Z]:/.test(pattern)
        ? pattern
        : path.posix.join(dir, pattern);
      if (!pathAllowed(dir) || !pathAllowed(full)) return { error: sandboxDenied('glob', full) };
      let root = dir;
      let glob = pattern;
      if (pattern.startsWith('/') || /^[a-zA-Z]:/.test(pattern)) {
        const base = globSearchBase(full);
        root = base.dir;
        glob = base.pattern;
        if (!pathAllowed(root)) return { error: sandboxDenied('glob', root) };
      }
      const cacheKey = 'glob:' + toolCacheGeneration + ':' + JSON.stringify([root, glob]);
      const cached = toolCacheGet(cacheKey);
      if (cached !== undefined) return cached;
      const finish = (value) => { toolCacheSet(cacheKey, value); return value; };
      if (!glob.startsWith('..') && !path.posix.isAbsolute(glob)) {
        const res = await runRipgrep([
          '--files',
          '--no-config',
          '--no-ignore',
          '--hidden',
          '--color', 'never',
          '--glob', glob,
          ...rgIgnoreArgs(),
          root,
        ], ctx, 30000);
        if (res && !res.error && !res.unavailable && !res.timedOut && !res.aborted) {
          const files = res.stdout.split(/\r?\n/).filter(Boolean).map(normalizeSearchPath);
          if (files.length) return finish(files.slice(0, 100).join('\n'));
          if (res.code === 0 || res.code === 1) return finish('No files found');
        }
        if (res && res.aborted) return { error: 'glob aborted' };
        if (res && res.timedOut) return { error: 'glob timed out after 30s' };
      }
      const files = globLib.sync(full, { nodir: true, ignore: globIgnore(full) });
      return finish(files.slice(0, 100).join('\n') || 'No files found');
    }
  },
  repo_map: {
    name: 'repo_map',
    description: 'Map a repository\'s source files and top-level symbols. Use this first in an unfamiliar repo to find the right files without reading them one by one. An optional query ranks files whose path or symbols match.',
    parameters: {
      path: { type: 'string', required: false, description: 'Directory to map (defaults to the current working directory)' },
      query: { type: 'string', required: false, description: 'Words to rank files by, e.g. "auth token" or a symbol name' },
      maxFiles: { type: 'number', required: false, description: 'Max files to show (default 60, max 200)' },
      maxSymbols: { type: 'number', required: false, description: 'Max symbols per file (default 10, max 30)' },
    },
    async execute(params, ctx) {
      const dir = path.resolve(toolCwd(ctx), params.path || '');
      if (!pathAllowed(dir)) return { error: sandboxDenied('repo_map', dir) };
      try {
        if (!fsSync.statSync(dir).isDirectory()) return { error: `Not a directory: ${dir}` };
      } catch {
        return { error: `Directory not found: ${dir}` };
      }
      try {
        return buildRepoMap(dir, {
          query: params.query ? String(params.query) : undefined,
          maxFiles: params.maxFiles,
          maxSymbols: params.maxSymbols,
        });
      } catch (e) {
        return { error: 'repo_map failed: ' + (e && e.message ? e.message : String(e)) };
      }
    }
  },
  semantic_search: {
    name: 'semantic_search',
    description: 'Search the codebase by meaning using a local offline semantic index. Ranks source/docs chunks by identifier and synonym relevance (e.g. "sign in user" finds auth/login code), returns file:line snippets. Use when exact grep terms are unknown; use grep for exact strings. The index updates incrementally and is cached under .loom/. Use action "rebuild" to force a full refresh.',
    parameters: {
      query: { type: 'string', required: false, description: 'Conceptual query, e.g. "refresh auth token" or "delete saved session"' },
      path: { type: 'string', required: false, description: 'Directory to search (defaults to the current working directory)' },
      limit: { type: 'number', required: false, description: 'Max results (default 8, max 25)' },
      rebuild: { type: 'boolean', required: false, description: 'Re-index all files before searching' },
      action: { type: 'string', required: false, description: 'search (default) or rebuild (refresh index without querying)' },
      maxFiles: { type: 'number', required: false, description: 'Max files to index (default 2000)' },
    },
    async execute(params, ctx) {
      const dir = path.resolve(toolCwd(ctx), params.path || '');
      if (!pathAllowed(dir)) return { error: sandboxDenied('semantic_search', dir) };
      try {
        if (!fsSync.statSync(dir).isDirectory()) return { error: `Not a directory: ${dir}` };
      } catch {
        return { error: `Directory not found: ${dir}` };
      }
      const semantic = require('../core/semantic-index');
      const action = String(params.action || 'search').toLowerCase();
      if (action === 'rebuild' || action === 'index') {
        return semantic.formatIndexStats(dir, { force: true, maxFiles: params.maxFiles });
      }
      const query = String(params.query || '').trim();
      if (!query) return { error: 'semantic_search needs a non-empty query.' };
      return semantic.semanticSearch(dir, query, {
        limit: params.limit,
        rebuild: params.rebuild === true,
        maxFiles: params.maxFiles,
      });
    }
  },
  tool_search: {
    name: 'tool_search',
    description: 'Search deferred tools by name or capability and load them for the next turn. Deferred tools are optional built-ins (browser, sandbox, lsp, ask, tasks, mcp) and MCP server tools, which are omitted from the schema when adaptive tool loading is active. Use a concrete tool name or keywords such as "github issue" or "postgres query".',
    parameters: {
      query: { type: 'string', required: true, description: 'Tool name or capability keywords, e.g. "browser", "lsp diagnostics", or "github issue"' },
      limit: { type: 'number', required: false, description: 'Max matching tools to load (default 5, max 10)' },
    },
    async execute(params, ctx) {
      const query = String(params.query || '').trim();
      if (!query) return { error: 'tool_search needs a non-empty query.' };
      const limit = Math.max(1, Math.min(Number(params.limit) || 5, 10));
      const all = await getAllToolDefinitions('build');
      const session = ctx && ctx.parentSession;
      let available = all;
      if (session && session.agent) {
        try {
          const { filterToolDefs } = require('../core/agents');
          available = filterToolDefs(session.agent, all);
        } catch {}
      }
      const deferred = available.filter((d) => isDeferredToolName(d.name));
      if (!deferred.length) return 'No deferred tools are configured; every available tool is already loaded.';
      const matches = searchToolDefs(deferred, query, limit);
      if (!matches.length) {
        const names = deferred.slice(0, 30).map((d) => d.name).join(', ');
        return 'No deferred tools matched "' + query + '". Available: ' + names + (deferred.length > 30 ? ' ...' : '');
      }
      if (session) {
        if (!(session._loadedTools instanceof Set)) session._loadedTools = new Set();
        for (const match of matches) session._loadedTools.add(match.name);
      }
      const lines = matches.map((d) => {
        const props = d.input_schema && d.input_schema.properties ? Object.keys(d.input_schema.properties) : [];
        const desc = String(d.description || '').split('\n')[0].slice(0, 220);
        return '- ' + d.name + ': ' + desc + (props.length ? ' (params: ' + props.join(', ') + ')' : '');
      });
      return 'Loaded ' + matches.length + ' tool(s) for the next turn:\n' + lines.join('\n');
    },
  },
  webfetch: {
    name: 'webfetch',
    description: 'Fetch content from a URL.',
    parameters: {
      url: { type: 'string', required: true, description: 'URL to fetch' },
    },
    async execute(params, ctx) {
      let u;
      try {
        u = new URL(String(params.url || ''));
      } catch {
        return { error: 'Invalid URL' };
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { error: 'Blocked by webfetch policy: only http/https URLs are allowed' };
      }
      try {
        // Follow redirects manually so every hop passes the SSRF guard — a
        // public URL may legitimately bounce into an internal address.
        let current = u;
        // ESC/interrupt kills the in-flight fetch (ctx.signal) alongside the
        // 15s timeout so the turn never hangs on a stalled connection.
        const timeoutSignal = AbortSignal.timeout(15000);
        const signal = (ctx && ctx.signal) ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal;
        for (let hop = 0; hop < 5; hop++) {
          if (!(await urlIsPublic(current))) {
            return { error: `Blocked by webfetch policy: ${current.hostname} resolves to a private/reserved address (SSRF guard)` };
          }
          const resp = await fetch(current.toString(), { redirect: 'manual', signal });
          if ([301, 302, 303, 307, 308].includes(resp.status)) {
            const loc = resp.headers.get('location');
            try { resp.body && resp.body.cancel(); } catch {}
            if (!loc) return { error: `Fetch failed: redirect ${resp.status} without Location header` };
            current = new URL(loc, current);
            continue;
          }
          const text = await resp.text();
          return text.slice(0, 10000);
        }
        return { error: 'Fetch failed: too many redirects' };
      } catch (e) {
        return { error: `Fetch failed: ${e.message}` };
      }
    }
  },
  websearch: {
    name: 'websearch',
    description: 'Web search. Uses Brave (BRAVE_API_KEY) or Tavily (TAVILY_API_KEY) when configured, then TinyFish (free keyless mode, optional TINYFISH_API_KEY), then open-source SearXNG (set SEARXNG_URL or use public instances), then the DuckDuckGo HTML endpoint and Wikipedia. Returns top results with titles, URLs and snippets.',
    parameters: {
      query: { type: 'string', required: true, description: 'Search query' },
      count: { type: 'number', required: false, description: 'Max results 1-10 (default 6)' },
    },
    async execute(params) {
      const q = String(params.query || '').trim();
      if (!q) return { error: 'websearch needs a non-empty query.' };
      const n = Math.max(1, Math.min(10, Number(params.count) || 6));
      try {
        // 1) Brave
        if (process.env.BRAVE_API_KEY) {
          const r = await fetch('https://api.search.brave.com/res/v1/web/search?q=' + encodeURIComponent(q) + '&count=' + n, { headers: { 'X-Subscription-Token': process.env.BRAVE_API_KEY, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
          const j = /** @type {{web?: {results?: any[]}}} */ (await r.json());
          const rows = (j.web && j.web.results || []).slice(0, n).map((x, i) => `${i + 1}. ${decodeSearchText(x.title)}\n   ${x.url}\n   ${decodeSearchText(x.description).slice(0, 220)}`);
          return rows.length ? rows.join('\n') : 'No results for "' + q + '".';
        }
        // 2) Tavily
        if (process.env.TAVILY_API_KEY) {
          const r = await fetch('https://api.tavily.com/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key: process.env.TAVILY_API_KEY, query: q, max_results: n }), signal: AbortSignal.timeout(15000) });
          const j = /** @type {{results?: any[]}} */ (await r.json());
          const rows = (j.results || []).slice(0, n).map((x, i) => `${i + 1}. ${decodeSearchText(x.title)}\n   ${x.url}\n   ${decodeSearchText(x.content).slice(0, 220)}`);
          return rows.length ? rows.join('\n') : 'No results for "' + q + '".';
        }
        try {
          const rows = await tinyFishSearch(q, n);
          if (rows) return rows;
        } catch {}
        // 4) Open-source SearXNG (no key). Use SEARXNG_URL for a self-hosted
        // instance, SEARXNG_INSTANCES for a comma list, else a few public ones.
        const envUrl = String(process.env.SEARXNG_URL || '').trim();
        const envList = String(process.env.SEARXNG_INSTANCES || '').split(',').map(s => s.trim()).filter(Boolean);
        const searx = envUrl ? [envUrl] : envList.length ? envList : [
          'https://searx.be',
          'https://search.inetol.net',
          'https://searx.tiekoetter.com',
          'https://priv.au',
        ];
        for (const base of searx) {
          try {
            const endpoint = new URL(String(base).replace(/\/+$/, '') + '/search');
            endpoint.searchParams.set('q', q);
            endpoint.searchParams.set('format', 'json');
            endpoint.searchParams.set('safesearch', '1');
            const r = await fetch(endpoint.toString(), {
              signal: AbortSignal.timeout(6000),
              headers: { Accept: 'application/json', 'User-Agent': 'LoomCode/1.7 (+https://github.com/toshalkumbhar8979-design/loomcode)' },
            });
            if (!r.ok) continue;
            const j = /** @type {{results?: any[]}} */ (await r.json());
            const rows = (j.results || []).slice(0, n).map((x, i) =>
              `${i + 1}. ${decodeSearchText(x.title)}\n   ${x.url}\n   ${decodeSearchText(x.content || x.snippet).slice(0, 220)}`);
            if (rows.length) return rows.join('\n');
          } catch {}
        }

        // 5) DuckDuckGo HTML fallback (no key)
        try {
          const resp = await fetch('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } });
          const html = await resp.text();
          const rows = [];
          const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
          let m;
          while ((m = re.exec(html)) && rows.length < n) {
            let url = m[1];
            const u = url.match(/[?&]uddg=([^&]+)/);
            if (u) url = decodeURIComponent(u[1]);
            rows.push(`${rows.length + 1}. ${decodeSearchText(m[2])}\n   ${url}`);
          }
          const snips = [...html.matchAll(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g)].map(x => decodeSearchText(x[1]));
          const out = rows.map((r2, i) => snips[i] ? r2 + '\n   ' + snips[i].slice(0, 220) : r2);
          if (out.length) return out.join('\n');
        } catch {}

        // 6) Wikipedia OpenSearch — free, keyless, and reliable for factual
        // queries when every general search backend is blocked.
        try {
          const api = 'https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=' + n + '&srsearch=' + encodeURIComponent(q);
          const r = await fetch(api, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'LoomCode/1.7' } });
          const j = /** @type {{query?: {search?: any[]}}} */ (await r.json());
          const rows = (j.query && j.query.search || []).slice(0, n).map((x, i) =>
            `${i + 1}. ${decodeSearchText(x.title)} (Wikipedia)\n   https://en.wikipedia.org/wiki/${encodeURIComponent(String(x.title).replace(/ /g, '_'))}\n   ${decodeSearchText(x.snippet).slice(0, 220)}`);
          if (rows.length) return rows.join('\n');
        } catch {}

        return 'No results for "' + q + '" (TinyFish, SearXNG, DuckDuckGo, and Wikipedia are unavailable; set TINYFISH_API_KEY, SEARXNG_URL, BRAVE_API_KEY, or TAVILY_API_KEY).';
      } catch (e) {
        return { error: 'websearch failed: ' + e.message };
      }
    }
  },
  todowrite: {
    name: 'todowrite',
    description: 'Create and maintain a structured task list for the current session. Tracks progress for multi-step work. Use when the task requires 3+ distinct steps or the user requests a todo list.',
    parameters: {
      todos: { type: 'array', required: true, description: 'Array of todo items with content, status (pending/in_progress/completed/cancelled), and priority (high/medium/low)' },
    },
    async execute(params) {
      const todos = Array.isArray(params.todos) ? params.todos : [];
      if (!todos.length) return '(no todos provided)';
      const statuses = { pending: 0, in_progress: 0, completed: 0, cancelled: 0 };
      const lines = ['## Todo List', ''];
      for (const t of todos) {
        const status = t.status || 'pending';
        statuses[status] = (statuses[status] || 0) + 1;
        const icon = status === 'completed' ? '[x]' : status === 'in_progress' ? '[>]' : status === 'cancelled' ? '[-]' : '[ ]';
        const priority = t.priority ? ` [${t.priority}]` : '';
        lines.push(`${icon}${priority} ${t.content || '(unnamed)'}`);
      }
      lines.push('');
      lines.push(`Summary: ${statuses.completed} done, ${statuses.in_progress} in-progress, ${statuses.pending} pending, ${statuses.cancelled} cancelled`);
      return lines.join('\n');
    }
  },
  todoread: {
    name: 'todoread',
    description: 'Read the current session todo list (the same list todowrite maintains). Use to check task progress without overwriting it.',
    parameters: {},
    async execute(params, ctx) {
      const todos = (ctx && ctx.parentSession && ctx.parentSession.todos) || [];
      if (!todos.length) return '(no todos yet)';
      const statuses = { pending: 0, in_progress: 0, completed: 0, cancelled: 0 };
      const lines = ['## Todo List', ''];
      for (const t of todos) {
        const status = t.status || 'pending';
        statuses[status] = (statuses[status] || 0) + 1;
        const icon = status === 'completed' ? '[x]' : status === 'in_progress' ? '[>]' : status === 'cancelled' ? '[-]' : '[ ]';
        const priority = t.priority ? ` [${t.priority}]` : '';
        lines.push(`${icon}${priority} ${t.content || '(unnamed)'}`);
      }
      lines.push('');
      lines.push(`Summary: ${statuses.completed} done, ${statuses.in_progress} in-progress, ${statuses.pending} pending, ${statuses.cancelled} cancelled`);
      return lines.join('\n');
    }
  },
  tasks: {
    name: 'tasks',
    description: 'Inspect and manage background tasks started with bash background:true. Actions: list (all tasks with status), output (recent output of one task by id), kill (stop a running task). Use when a background command may have finished, or the user asks about dev servers/builds running in the background.',
    parameters: {
      action: { type: 'string', required: true, description: '"list" | "output" | "kill"' },
      id: { type: 'string', required: false, description: 'Task id (for output/kill), e.g. bt-1-abc' },
      tailLines: { type: 'number', required: false, description: 'How many trailing lines of output to return (default 80)' },
    },
    async execute(params) {
      const bt = require('../core/background-tasks');
      const action = String(params.action || 'list').toLowerCase();
      if (action === 'list') {
        const rows = bt.listBackgroundTasks();
        if (!rows.length) return 'No background tasks. Start one with bash {background: true}.';
        return rows.map((t) => `${t.id}  [${t.status}]${t.exitCode != null ? ' exit ' + t.exitCode : ''}  ${String(t.command).slice(0, 120)}`).join('\n');
      }
      if (action === 'output') {
        const t = bt.getBackgroundTask(String(params.id || ''));
        if (!t) return { error: 'Unknown task id. Use action="list" to see ids.' };
        const lines = String(t.output || '').split('\n');
        const n = Math.min(Math.max(Number(params.tailLines) || 80, 1), 500);
        const tail = lines.slice(-n).join('\n');
        return `[${t.id} — ${t.status}${t.exitCode != null ? ', exit ' + t.exitCode : ''}]\n` + (tail || '(no output yet)');
      }
      if (action === 'kill') {
        const ok = bt.killBackgroundTask(String(params.id || ''));
        if (!ok) return { error: 'Task not found or not running: ' + (params.id || '(none)') };
        return 'Killed ' + params.id + '.';
      }
      return { error: 'Unknown action "' + action + '". Use list, output, or kill.' };
    }
  },
  ask: {
    name: 'ask',
    description: 'Ask the user a question when you genuinely need their input (missing info, a decision between approaches, or confirmation of intent). Provide up to 3 concise options when the answer is likely one of a few choices — the user can pick one OR type their own answer. Use sparingly: prefer deciding and acting yourself; never ask what you can determine from the codebase.',
    parameters: {
      question: { type: 'string', required: true, description: 'The question for the user, one or two sentences' },
      options: { type: 'array', required: false, description: 'Up to 3 short answer options the user can click', items: { type: 'string' } },
    },
    async execute(params) {
      // Handled entirely by the session's permission gate (the popup answer
      // becomes the tool result); this executor is a safety fallback.
      return String(params.question || '');
    }
  },
  skill: {
    name: 'skill',
    description: 'Load the full instructions for one installed skill. Call this ONLY when a skill from the Skills list clearly and directly applies to the current task. Never load a skill because of one shared keyword or a general category match. Returns the SKILL.md body, the skill base directory, and a sample of supporting files.',
    parameters: {
      id: { type: 'string', required: true, description: 'Exact skill ID from the Skills list' },
    },
    async execute(params, ctx) {
      const requested = String(params.id ?? params.name ?? params.skill ?? '').trim();
      if (!requested) return { error: 'skill needs an installed skill ID.' };
      const session = ctx && ctx.parentSession;
      const { listSkills, resolveSkill } = require('../skills/skills-manager');
      const skills = listSkills();
      const lower = requested.toLowerCase();
      const match = resolveSkill(requested, skills);
      if (!match) {
        const suggestions = skills
          .filter((s) => s.id.toLowerCase().includes(lower) || lower.includes(s.id.toLowerCase()) || String(s.name || '').toLowerCase().includes(lower))
          .slice(0, 5)
          .map((s) => s.id);
        return { error: 'Unknown skill "' + requested + '".' + (suggestions.length ? ' Did you mean: ' + suggestions.join(', ') + '?' : '') + ' Use the exact skill ID from the Skills list.' };
      }
      if (match.disableModelInvocation) {
        return { error: 'Skill "' + match.id + '" cannot be invoked by the model (disable-model-invocation).' };
      }
      const disabled = new Set((session && session.config && session.config.skillDisabled) || []);
      if (disabled.has(match.id) || disabled.has(match.name) || disabled.has(path.basename(match.dir))) {
        return { error: 'Skill "' + match.id + '" is disabled. Enable it with /skills first.' };
      }
      try {
        if (session && session.permissions && session.permissions.resolveKey('skill', match.id) === 'deny') {
          return { error: 'Skill "' + match.id + '" is denied by permission rules.' };
        }
      } catch {}
      const file = match.file || path.join(match.dir, 'SKILL.md');
      let raw;
      try {
        raw = fsSync.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      } catch (e) {
        return { error: 'Could not read skill "' + match.id + '": ' + e.message };
      }
      let body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
      if (body.length > 30000) body = body.slice(0, 30000) + '\n\n[skill truncated at 30000 chars]';
      let supporting = '';
      if (!match.flat) {
        const files = [];
        const walk = (dir, prefix, depth) => {
          if (files.length >= 10 || depth > 4) return;
          let entries;
          try { entries = fsSync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (files.length >= 10) break;
            if (e.name === 'SKILL.md' || e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue;
            const rel = prefix ? prefix + '/' + e.name : e.name;
            if (e.isDirectory()) walk(path.join(dir, e.name), rel, depth + 1);
            else if (e.isFile()) files.push(rel);
          }
        };
        walk(match.dir, '', 0);
        if (files.length) supporting = '\n\nSupporting files (relative to the skill directory):\n' + files.map((f) => '- ' + f).join('\n');
      }
      if (session) {
        const active = Array.isArray(session._activeSkill) ? session._activeSkill : [];
        if (!active.includes(match.id)) session._activeSkill = active.concat([match.id]);
      }
      try { emit('trigger:skill', { skills: [match.id], latencyMs: 0 }); } catch {}
      return '[Skill: ' + match.id + ']' + (match.name !== match.id ? '\nName: ' + match.name : '') + '\nDirectory: ' + match.dir + '\nDescription: ' + match.description + '\n\n' + body + supporting + '\n\nFollow these instructions for this task. Resolve relative paths against the skill directory.';
    }
  },
  task: {
    name: 'task',
    description: 'Delegate a self-contained subtask to a subagent that runs fully autonomously and returns its final answer. Use when a piece of work can run independently (parallelizable), needs a focused toolset, or benefits from a different model. Pick the smallest suitable agent (see the agent param). Pass a COMPLETE, self-contained instruction: the goal, relevant file paths, and exactly what to return. The subagent may run tools autonomously; fold its findings into your own answer afterwards. Set worktree:true for a coding delegation that should not touch the main checkout. The security agent is manual-only: never delegate to it here; security audits run only when the user asks via /security or @security.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Complete instructions for the subagent — goal, relevant file paths, and the exact output to return' },
      agent: { type: 'string', required: false, description: 'Subagent id: general (default), explore, scout, research, architect, coder, reviewer, tester, web, or a custom configured agent' },
      model: { type: 'string', required: false, description: 'Optional model override "provider/model-id" for this delegation' },
      timeoutMs: { type: 'number', required: false, description: 'Maximum runtime in ms (default from subagentTimeoutMs; max 1800000)' },
      worktree: { type: 'boolean', required: false, description: 'Run this delegation in its own git worktree and branch so it cannot conflict with parallel edits. The result includes changed files and a patch file to review/apply.' },
    },
    async execute(params, ctx) {
      const { runSubagent } = require('../core/agents');
      const res = await runSubagent({
        agentId: params.agent || 'general',
        prompt: params.prompt,
        model: params.model,
        parentSession: ctx && ctx.parentSession,
        onProgress: ctx && ctx.progress,
        signal: ctx && ctx.signal,
        cwd: ctx && ctx.cwd,
        worktree: !!params.worktree,
        timeoutMs: typeof params.timeoutMs === 'number' ? Math.min(Math.max(params.timeoutMs, 1000), 1800000) : undefined,
      });
      if ('error' in res) return { error: res.error };
      const ms = res.durationMs;
      const usage = `[${res.agent} finished in ${(ms / 1000).toFixed(1)}s \u00B7 ${res.tokensIn + res.tokensOut} tokens \u00B7 ${res.costUsd > 0.001 ? '$' + res.costUsd.toFixed(4) : 'free'}]`;
      const wt = res.worktree ? formatWorktreeResult(res.worktree, 20000) : '';
      return usage + '\n\n' + res.content + wt;
    }
  },
  spawn_agents: {
    name: 'spawn_agents',
    description: 'Fan out a batch of independent subtasks to subagents that run CONCURRENTLY and return their reports together. Use this instead of sequential task calls whenever you can split work into 2+ independent packages (explore separate areas, review separate modules, test separate features). Each task is fully autonomous. Keep each prompt complete and self-contained: goal, file paths, and exactly what to return. Prefer explore for read-only investigation, coder for isolated implementation, reviewer/tester for verification. For parallel coders that edit files, set worktree:true on each coding task; each returns a patch you can review and apply. The security agent is manual-only: never include it in a batch; security audits run only when the user asks via /security or @security.',
    parameters: {
      tasks: {
        type: 'array',
        required: true,
        description: '1-8 independent delegations. Each item: { agent, prompt, model?, worktree? }. Agent ids: general, explore, scout, research, architect, coder, reviewer, tester, web, or a configured custom agent.',
        items: {
          type: 'object',
          properties: {
            agent: { type: 'string', description: 'Subagent id (default general)' },
            prompt: { type: 'string', description: 'Complete, self-contained instructions and the exact output to return' },
            model: { type: 'string', description: 'Optional "provider/model-id" override' },
            timeoutMs: { type: 'number', description: 'Optional per-task timeout in ms' },
            worktree: { type: 'boolean', description: 'Run this task in its own git worktree/branch (recommended for parallel coders)' },
          },
          required: ['prompt'],
        },
      },
      concurrency: { type: 'number', required: false, description: 'Max subagents running at once (1-6, default 3)' },
    },
    async execute(params, ctx) {
      const tasks = Array.isArray(params.tasks) ? params.tasks.slice(0, 8) : [];
      if (!tasks.length) return { error: 'spawn_agents needs at least one task.' };
      const { runSubagents } = require('../core/agents');
      const { batchId, results } = await runSubagents({
        tasks,
        concurrency: params.concurrency,
        parentSession: ctx && ctx.parentSession,
        onProgress: ctx && ctx.progress,
        signal: ctx && ctx.signal,
        cwd: ctx && ctx.cwd,
      });
      const sections = results.map((res, i) => {
        const name = 'agent' in res && res.agent ? res.agent : (tasks[i].agent || 'agent');
        const head = '### [' + (i + 1) + '/' + results.length + '] ' + name;
        if (res.error) return head + ' — FAILED\n' + res.error;
        const ok = /** @type {import('../core/agents').SubagentResult} */ (res);
        const secs = (ok.durationMs / 1000).toFixed(1);
        const cost = ok.costUsd > 0.001 ? '$' + ok.costUsd.toFixed(4) : 'free';
        const wt = ok.worktree ? formatWorktreeResult(ok.worktree, 6000) : '';
        return head + ' — ' + secs + 's · ' + (ok.tokensIn + ok.tokensOut) + ' tokens · ' + cost + '\n\n' + ok.content + wt;
      });
      return '[batch ' + batchId.slice(0, 8) + ' · ' + results.length + ' agents]\n\n' + sections.join('\n\n');
    }
  },
  orchestrate: {
    name: 'orchestrate',
    description: 'Run a multi-agent implement → review → fix loop. Default action "loop" sends the task to a coder, then a reviewer checks the working-tree changes and returns structured findings; the coder fixes them until the reviewer approves or maxIterations is reached. Use for non-trivial coding tasks that need independent verification. action "review" fans out parallel specialist reviewers (correctness, security, tests by default) over the current changes and returns their findings without editing. The main agent owns the final result: inspect the returned report and verify critical findings.',
    parameters: {
      task: { type: 'string', required: true, description: 'Complete implementation task for action=loop, or the review target/instructions for action=review' },
      action: { type: 'string', required: false, description: '"loop" (default: implementation + review/fix iterations) or "review" (parallel specialist review only)' },
      maxIterations: { type: 'number', required: false, description: 'Maximum reviewer passes for action=loop (1-5, default 3)' },
      reviewers: {
        type: 'array',
        required: false,
        description: 'For action=review: optional specialist list, e.g. [{name:"api",focus:"backward compatibility"}] (max 4)',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short specialist name' },
            focus: { type: 'string', description: 'Review focus / instructions' },
          },
          required: ['focus'],
        },
      },
      model: { type: 'string', required: false, description: 'Optional model override "provider/model-id" for all subagents' },
    },
    async execute(params, ctx) {
      const { runReviewFixLoop, runParallelReview, formatOrchestrationResult } = require('../core/orchestration');
      const action = params.action === 'review' ? 'review' : 'loop';
      const runner = ctx && ctx.orchestrationRunner;
      try {
        if (action === 'review') {
          const res = await runParallelReview({
            target: params.task,
            reviewers: Array.isArray(params.reviewers) ? params.reviewers : undefined,
            model: params.model,
            parentSession: ctx && ctx.parentSession,
            signal: ctx && ctx.signal,
            cwd: ctx && ctx.cwd,
            onProgress: ctx && ctx.progress,
            runner,
          });
          if (!res.ok && !res.reports.length) return { error: 'Parallel review needs a non-empty task.' };
          return formatOrchestrationResult(res);
        }
        const res = await runReviewFixLoop({
          task: params.task,
          maxIterations: params.maxIterations,
          model: params.model,
          parentSession: ctx && ctx.parentSession,
          signal: ctx && ctx.signal,
          cwd: ctx && ctx.cwd,
          onProgress: ctx && ctx.progress,
          runner,
        });
        if (!res.ok) return { error: res.error || 'Orchestration failed.' };
        return formatOrchestrationResult(res);
      } catch (e) {
        return { error: e && e.message ? e.message : String(e) };
      }
    },
  },
  browser: {
    name: 'browser',
    description: 'Drive a real headless browser (Playwright). Actions: goto (open an http/https url), click (CSS selector), fill (selector + text), press (key like Enter), text (visible page text + title/url), eval (JS expression in the page context), links (list page links), screenshot (save PNG, returns the file path), close. The browser stays open between calls so you can navigate, interact, and re-read the page. Prefer this over webfetch when the page needs JavaScript rendering or interaction.',
    parameters: {
      action: { type: 'string', required: true, description: '"goto" | "click" | "fill" | "press" | "text" | "eval" | "links" | "screenshot" | "close"' },
      url: { type: 'string', required: false, description: 'Page url (action=goto)' },
      selector: { type: 'string', required: false, description: 'CSS selector (action=click or fill)' },
      text: { type: 'string', required: false, description: 'Text to type into the selector (action=fill)' },
      key: { type: 'string', required: false, description: 'Key to press, e.g. Enter (action=press)' },
      script: { type: 'string', required: false, description: 'JS expression evaluated in the page (action=eval)' },
      path: { type: 'string', required: false, description: 'Screenshot destination path (action=screenshot; default: OS temp dir)' },
    },
    async execute(params) {
      return require('./browser').run(params);
    }
  },
  mcp: {
    name: 'mcp',
    description: 'Manage MCP (tool) servers for this workspace: list, add, remove, enable, disable. Use when the user asks to add a connector or when a task needs tools the session lacks yet (a DB, a browser, a ticketing system). Adding a server needs a stdio command (e.g. "npx -y <pkg>"); it stays disabled until enabled. If unsure a package exists, verify it with webfetch on the registry before installing — never run an unverified npm package.',
    parameters: {
      action: { type: 'string', required: true, description: '"list" | "add" | "remove" | "enable" | "disable"' },
      name: { type: 'string', required: false, description: 'MCP server name, letters/digits/-/_ (e.g. supabase)' },
      command: { type: 'string', required: false, description: 'Command to start the stdio server (add only), e.g. "npx" or "cmd" on Windows' },
      args: { type: 'string', required: false, description: 'Space-separated args (add only), e.g. "-y @supabase/mcp-server-supabase --access-token TOKEN". Never put real secrets in chat text; prefer env vars.' },
      env: { type: 'string', required: false, description: 'Optional env vars as space-separated KEY=VAL pairs (add only), e.g. "RAILWAY_API_TOKEN=token123"' },
    },
    async execute(params) {
      const mgr = require('../mcp/mcp-manager');
      const action = String(params.action || '').toLowerCase();
      if (action === 'list') {
        const rows = mgr.listServers();
        if (!rows.length) return 'No MCP servers configured.';
        return rows.map((s) => {
          const cmd = s.command + ' ' + (s.args || []).join(' ');
          return (s.enabled ? '[on]  ' : '[off] ') + s.name + ' \u2014 ' + cmd.trim();
        }).join('\n');
      }
      if (action === 'add') {
        if (!params.name || !params.command) return { error: 'add needs name + command' };
        // Adding a server spawns arbitrary processes with env secrets — same
        // safety filter as bash; the session gate prompts interactively and
        // marks the call approved before it reaches this layer.
        if (!params._approved) {
          const risk = commandRiskLabel(params.command + ' ' + (params.args || ''));
          if (risk) {
            return { error: `Blocked by safety filter: ${risk}. Approve it via the permission prompt to run it anyway.` };
          }
        }
        const args = params.args ? params.args.split(/\s+/) : [];
        const env = {};
        if (params.env) {
          for (const kv of params.env.trim().split(/\s+/)) {
            const eq = kv.indexOf('=');
            if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
          }
        }
        const res = mgr.addServer(params.name, params.command, args, Object.keys(env).length ? { env } : undefined);
        if (res && res.error) return { error: res.error };
        return 'Added MCP server "' + params.name + '". It is enabled by default; the new tools are available on the next turn (run /mcp to browse).';
      }
      if (action === 'remove') {
        if (!params.name) return { error: 'remove needs name' };
        const res = mgr.removeServer(params.name);
        if (res && res.error) return { error: res.error };
        return 'Removed MCP server "' + params.name + '".';
      }
      if (action === 'enable' || action === 'disable') {
        if (!params.name) return { error: action + ' needs name' };
        const servers = mgr.listServers();
        const cur = servers.find((s) => s.name === params.name);
        if (!cur) return { error: 'MCP server not found: ' + params.name + ' (use action="list" to see what is configured).' };
        const wantOn = action === 'enable';
        if (cur.enabled === wantOn) return 'MCP "' + params.name + '" already ' + (wantOn ? 'enabled' : 'disabled') + '.';
        const res = mgr.toggleServer(params.name);
        if (res && res.error) return { error: res.error };
        return 'MCP "' + params.name + '" is now ' + (res.enabled ? 'enabled' : 'disabled') + '.';
      }
      return { error: 'Unknown action "' + action + '". Use list, add, remove, enable, or disable.' };
    },
  },
  lsp: {
    name: 'lsp',
    description: 'Language Server Protocol actions: diagnostics (default), rename symbol (applies the workspace edit across files), find references, or list code actions. Requires config.json "lsp": true (or configured servers). Line and character parameters are 1-based. Use rename for safe project-wide symbol refactors; diagnostics also run automatically after write/edit.',
    parameters: {
      filePath: { type: 'string', required: true, description: 'Absolute path to the file' },
      action: { type: 'string', required: false, description: 'diagnostics (default) | rename | references | code_actions' },
      line: { type: 'number', required: false, description: '1-based line number of the symbol (required for rename/references)' },
      character: { type: 'number', required: false, description: '1-based column number of the symbol (required for rename/references)' },
      newName: { type: 'string', required: false, description: 'New symbol name (required for rename)' },
      apply: { type: 'boolean', required: false, description: 'For rename: apply workspace edits (default true); false previews without writing' },
      includeDeclaration: { type: 'boolean', required: false, description: 'For references: include the declaration (default true)' },
      endLine: { type: 'number', required: false, description: 'For code_actions: 1-based end line (defaults to start line)' },
      endCharacter: { type: 'number', required: false, description: 'For code_actions: 1-based end column (defaults to character)' },
    },
    async execute(params, ctx) {
      const lsp = require('../core/lsp');
      const filePath = path.resolve(toolCwd(ctx), params.filePath);
      if (!pathAllowed(filePath)) return { error: sandboxDenied('lsp', filePath) };
      const action = String(params.action || 'diagnostics').toLowerCase().replace(/[-_\s]/g, '');
      if (action === 'diagnostics' || action === 'check') {
        const res = await lsp.checkFile(filePath);
        if (!res.ok) return { error: res.error };
        const stale = res.fresh === false ? ' [no fresh response; results may be stale]' : '';
        if (!res.diagnostics.length) return `LSP (${res.id}): no diagnostics for ${params.filePath}${stale}`;
        const errors = res.diagnostics.filter((d) => d.severity === 'error');
        const warnings = res.diagnostics.filter((d) => d.severity === 'warning');
        const lines = res.diagnostics.map((d) =>
          `${d.severity === 'error' ? 'E' : d.severity === 'warning' ? 'W' : 'I'} ${d.line + 1}:${d.character + 1} [${d.source || res.id}] ${d.message}`);
        return `LSP (${res.id}) — ${errors.length} error(s), ${warnings.length} warning(s)${stale}:\n` + lines.join('\n');
      }
      const line = Number(params.line);
      const character = Number(params.character);
      if (!Number.isFinite(line) || !Number.isFinite(character) || line < 1 || character < 1) {
        return { error: `lsp ${action} needs 1-based line and character (the symbol position).` };
      }
      const root = toolCwd(ctx);
      if (action === 'rename') {
        const res = await lsp.renameSymbol(filePath, Math.floor(line) - 1, Math.floor(character) - 1, params.newName, {
          dryRun: params.apply === false,
          root,
        });
        if (!res.ok) return { error: res.error || 'rename failed' };
        return lsp.formatRenameResult(res, root) + (res.dryRun ? '\nRe-run with apply=true (or omit apply) to write these edits.' : '');
      }
      if (action === 'references') {
        const res = await lsp.findReferences(filePath, Math.floor(line) - 1, Math.floor(character) - 1, {
          includeDeclaration: params.includeDeclaration !== false,
        });
        if (!res.ok) return { error: res.error || 'references failed' };
        return lsp.formatReferencesResult(res, root);
      }
      if (action === 'codeactions') {
        const endLine = Number.isFinite(Number(params.endLine)) && Number(params.endLine) >= 1 ? Math.floor(Number(params.endLine)) - 1 : Math.floor(line) - 1;
        const endCharacter = Number.isFinite(Number(params.endCharacter)) && Number(params.endCharacter) >= 1 ? Math.floor(Number(params.endCharacter)) - 1 : Math.floor(character) - 1;
        const res = await lsp.getCodeActions(filePath, {
          start: { line: Math.floor(line) - 1, character: Math.floor(character) - 1 },
          end: { line: endLine, character: endCharacter },
        });
        if (!res.ok) return { error: res.error || 'code actions failed' };
        return lsp.formatCodeActionsResult(res);
      }
      return { error: `Unknown lsp action "${params.action}". Use diagnostics, rename, references, or code_actions.` };
    }
  },
};

// Optional tools are useful but not needed on every turn. When the full schema
// exceeds the budget, they move behind tool_search; the model loads just the
// ones it needs, and the following turn includes their schemas.
const OPTIONAL_TOOL_NAMES = new Set(['sandbox', 'tasks', 'ask', 'browser', 'mcp', 'lsp']);
const TOOL_SCHEMA_BUDGET_CHARS = 16000;
const BASE_TOOL_NAMES = Object.keys(TOOLS);

function isDeferredToolName(name) {
  return OPTIONAL_TOOL_NAMES.has(name) || String(name).indexOf('mcp__') === 0;
}

function toolDefinition(tool) {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: {
      type: 'object',
      properties: tool.parameters,
      required: Object.keys(tool.parameters).filter(k => tool.parameters[k].required),
    },
  };
}

function getBuiltinToolDefinitions(mode = 'build') {
  const names = mode === 'chat' ? [] : mode === 'plan' ? READ_ONLY_TOOLS : BASE_TOOL_NAMES;
  return names.map(t => toolDefinition(TOOLS[t]));
}

function getPluginToolDefs() {
  try {
    return /** @type {Array<any>} */ (require('../core/plugins').getPluginToolDefinitions());
  } catch {
    return [];
  }
}

function getToolDefinitions(mode = 'build') {
  const base = getBuiltinToolDefinitions(mode);
  if (mode !== 'build') return base;
  const pluginDefs = getPluginToolDefs();
  return pluginDefs.length ? base.concat(pluginDefs) : base;
}

function searchToolDefs(defs, query, limit = 5) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  return defs
    .map((d) => {
      const name = String(d.name || '').toLowerCase();
      const desc = String(d.description || '').toLowerCase();
      let score = name === q ? 100 : 0;
      for (const term of terms) {
        if (name === term) score += 30;
        else if (name.includes(term)) score += 12;
        if (desc.includes(term)) score += 4;
      }
      return score > 0 ? { d, score } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || String(a.d.name).localeCompare(String(b.d.name)))
    .slice(0, Math.max(1, Math.min(Number(limit) || 5, 10)))
    .map((x) => x.d);
}

/**
 * @param {Array<{name: string}>} defs
 * @param {{mode?: string, loaded?: Set<string>, config?: object}} [opts]
 * @returns {Array<{name: string}>}
 */
function selectToolDefinitions(defs, opts = {}) {
  const mode = opts.mode || 'build';
  if (mode === 'chat') return [];
  const config = opts.config || {};
  const setting = config.toolSchemaMode === 'all' || config.toolSchemaMode === 'search'
    ? config.toolSchemaMode
    : 'auto';
  const deferred = defs.filter((d) => isDeferredToolName(d.name));
  if (!deferred.length) return defs;
  if (setting === 'all') return defs;
  // Without tool_search in this agent's list, hiding a deferred tool would make
  // it unreachable. Keep the full schema instead.
  if (!defs.some((d) => d.name === 'tool_search')) return defs;
  const adaptive = setting === 'search' || JSON.stringify(defs).length > TOOL_SCHEMA_BUDGET_CHARS;
  if (!adaptive) return defs;
  const loaded = opts.loaded instanceof Set ? opts.loaded : new Set();
  return defs.filter((d) => !isDeferredToolName(d.name) || loaded.has(d.name));
}

// Session-level tool-result cap: a tool that returns megabytes (huge bash
// output, MCP payloads, giant file reads) poisons the context window and can
// even break the provider request. Cap at 100k chars, head+tail so both the
// start AND the error tail survive.
const TOOL_RESULT_CAP = 100 * 1000;

function truncateToolText(text) {
  const s = String(text);
  if (s.length <= TOOL_RESULT_CAP) return s;
  const head = Math.floor(TOOL_RESULT_CAP * 0.6);
  const tail = TOOL_RESULT_CAP - head - 100;
  return s.slice(0, head) +
    `\n\n[…truncated ${s.length - head - tail} chars — full output was ${s.length} chars; re-run with narrower scope]\n\n` +
    s.slice(-tail);
}

/** Execute one tool. `ctx` is passed through to tool executors that need
 *  session context (parent session, abort signal, subagent progress relay).
 *  @param {string} [toolName]
 *  @param {object} [params]
 *  @param {string} [mode]
 *  @param {object} [ctx] */
async function executeTool(toolName, params, mode = 'build', ctx = null) {
  if (mode && mode !== 'build') {
    if (mode === 'chat') {
      return { error: 'Blocked in chat mode: no tools are available. Switch to Build mode to use tools.' };
    }
    if (toolName && toolName.indexOf('mcp__') === 0) {
      return { error: `Blocked in ${mode} mode: MCP tools are not available outside Build mode.` };
    }
    if (toolName && !READ_ONLY_TOOLS.includes(toolName)) {
      return { error: `Blocked in ${mode} mode: ${toolName} is not read-only. Switch to Build mode to use it.` };
    }
  }
  if (toolName && toolName.indexOf('mcp__') === 0) {
    try {
      const mcp = require('../mcp/mcp-client');
      const idx = toolName.indexOf('__', 5);
      if (idx < 0) return { error: 'Malformed MCP tool name: ' + toolName };
      const server = toolName.slice(5, idx);
      const tool = toolName.slice(idx + 2);
      const timeoutMs = Number(ctx && ctx.toolTimeoutMs) || 180000;
      const res = await withDeadline('MCP tool "' + toolName + '"', timeoutMs, ctx && ctx.signal, (signal) =>
        mcp.callTool(server, tool, params || {}, { signal })
      );
      toolCacheBump();
      if (res && typeof res === 'object' && res.error) return { error: truncateToolText(res.error) };
      if (res && typeof res === 'object' && typeof res.result === 'string') return { result: truncateToolText(res.result) };
      return res;
    } catch (e) {
      toolCacheBump();
      return { error: truncateToolText('MCP error: ' + e.message) };
    }
  }
  if (toolName && toolName.indexOf('plugin__') === 0) {
    try {
      const plugins = require('../core/plugins');
      const timeoutMs = Number(ctx && ctx.toolTimeoutMs) || 180000;
      const res = await withDeadline('Plugin tool "' + toolName + '"', timeoutMs, ctx && ctx.signal, () =>
        plugins.executePluginTool(toolName, params || {}, ctx)
      );
      toolCacheBump();
      if (res && typeof res === 'object' && res.error) return { error: truncateToolText(String(res.error)) };
      return { result: typeof res === 'string' ? truncateToolText(res) : res };
    } catch (e) {
      toolCacheBump();
      return { error: truncateToolText('Plugin error: ' + (e && e.message ? e.message : String(e))) };
    }
  }
  const tool = TOOLS[toolName];
  if (!tool) return { error: `Unknown tool: ${toolName}` };
  try {
    const timeoutMs = toolName === 'task' || toolName === 'orchestrate'
      ? (Number(ctx && ctx.subagentTimeoutMs) || 900000)
      : (Number(ctx && ctx.toolTimeoutMs) || 180000);
    const result = await withDeadline('Tool "' + toolName + '"', timeoutMs, ctx && ctx.signal, (signal) =>
      tool.execute(params, { ...(ctx || {}), signal })
    );
    if (isToolCacheMutator(toolName)) toolCacheBump();
    if (result && typeof result === 'object' && result.error) return { error: truncateToolText(result.error) };
    return { result: typeof result === 'string' ? truncateToolText(result) : result };
  } catch (e) {
    if (isToolCacheMutator(toolName)) toolCacheBump();
    return { error: truncateToolText(e.message) };
  }
}

const baseDefsCache = { build: null, plan: null };
let mcpDefsCache = null;
let mcpDefsFingerprint = '';
let mcpFirstWaitTimedOut = false;

function mcpDefsFrom(servers, mcp) {
  const out = [];
  for (const s of servers || []) {
    if (s.error) continue;
    for (const t of s.tools || []) {
      out.push({
        name: mcp.buildToolName(s.server, t.name),
        description: (t.description || ('MCP tool ' + t.name + ' from ' + s.server)).slice(0, 500),
        input_schema: t.inputSchema || { type: 'object', properties: {} },
      });
    }
  }
  return out;
}

async function getAllToolDefinitions(mode = 'build') {
  if (mode === 'chat') return [];
  // Built-in tool schemas are static - build the base list once per mode.
  // Plugin and MCP schemas are appended dynamically so new plugins/servers
  // become visible without restarting the process.
  const base = baseDefsCache[mode] || (baseDefsCache[mode] = getBuiltinToolDefinitions(mode));
  if (mode === 'plan') return base; // no MCP/plugin tools in plan mode (unknown side effects)
  const pluginDefs = getPluginToolDefs();
  const withPlugins = pluginDefs.length ? base.concat(pluginDefs) : base;
  try {
    const mcp = require('../mcp/mcp-client');
    // Warm discovery started at session boot. Wait at most 2s on the first
    // turn so it never blocks on npx downloads; after that timeout, never
    // block a later turn again - use the resolved cache when it lands.
    let servers = mcp.peekCachedTools();
    if (servers == null && !mcpFirstWaitTimedOut) {
      servers = await Promise.race([
        mcp.getCachedTools().catch(() => []),
        new Promise(res => setTimeout(() => res(null), 2000)),
      ]);
      if (servers == null) mcpFirstWaitTimedOut = true;
    }
    if (!servers || !servers.length) return withPlugins;
    const fingerprint = JSON.stringify(servers.map((s) => [s.server, (s.tools || []).map((t) => t.name)]));
    if (mcpDefsCache && fingerprint === mcpDefsFingerprint) return withPlugins.concat(mcpDefsCache);
    const mcpDefs = mcpDefsFrom(servers, mcp);
    mcpDefsCache = mcpDefs;
    mcpDefsFingerprint = fingerprint;
    return withPlugins.concat(mcpDefs);
  } catch (e) {
    return withPlugins;
  }
}

module.exports = { TOOLS, MODES, READ_ONLY_TOOLS, getToolDefinitions, getAllToolDefinitions, selectToolDefinitions, searchToolDefs, TOOL_SCHEMA_BUDGET_CHARS, executeTool, isPrivateAddress, truncateToolText, windowsShellCommand };
