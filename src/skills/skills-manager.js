const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

function validateUrl(url) {
  try {
    const u = new URL(url);
    if (!['git:', 'http:', 'https:'].includes(u.protocol)) return false;
    return true;
  } catch { return false; }
}

/**
 * Reduce an install target to a single safe folder name under ~/.loom/skills.
 * Strict allowlist (alnum/_/./-, ≤64 chars): drives, separators and '..'
 * segments are rejected outright, never silently collapsed, so remote-provided
 * names can't rename unexpectedly or point outside the skills directory.
 * @param {unknown} name
 * @returns {string|null} cleaned single-segment name, or null when unusable
 */
function safeSkillName(name) {
  const s = typeof name === 'string' ? name.trim() : '';
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(s) ? s : null;
}

const LOOM_DIR = path.join(os.homedir(), '.loom');

function globalSkillsDir() {
  return path.join(process.env.LOOM_CONFIG_DIR || LOOM_DIR, 'skills');
}

// Third-party agent skills installed elsewhere on the machine (read-only):
// skills the user already has in ~/.agents/skills show up in the browser and
// can be toggled, but install/remove always target ~/.loom/skills.
function agentsSkillsDir() {
  return path.join(process.env.LOOM_AGENTS_DIR || os.homedir(), '.agents', 'skills');
}

function trustFile() {
  return path.join(process.env.LOOM_CONFIG_DIR || LOOM_DIR, 'skills-trust.json');
}

function loadTrust() {
  try {
    return JSON.parse(fs.readFileSync(trustFile(), 'utf8')) || {};
  } catch {
    return {};
  }
}

function saveTrust(trust) {
  fs.mkdirSync(path.dirname(trustFile()), { recursive: true });
  fs.writeFileSync(trustFile(), JSON.stringify(trust, null, 2));
}

// Remote skills are injected into the system prompt and their instructions run
// with full tool access, so the first install from a source must be explicitly
// approved and the approval is pinned to the exact commit that was reviewed.
// Re-installing the same URL with different content requires re-approval.
const defaultGit = {
  clone(url, tmp) {
    execSync('git clone --depth 1 ' + url + ' ' + tmp, { stdio: 'ignore', windowsHide: true });
  },
  revParse(tmp) {
    return execSync('git -C ' + tmp + ' rev-parse HEAD', { encoding: 'utf8', windowsHide: true }).trim();
  },
};

function projectSkillsDir() {
  return path.join(process.cwd(), '.loom', 'skills');
}

function skillDirs() {
  const dirs = [globalSkillsDir(), agentsSkillsDir(), projectSkillsDir()];
  const seen = new Set();
  const out = [];
  for (const d of dirs) {
    if (seen.has(d)) continue;
    seen.add(d);
    if (fs.existsSync(d)) out.push(d);
  }
  return out;
}

function unquoteYaml(value) {
  const s = String(value || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseFrontmatter(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const blockMatch = src.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const block = blockMatch ? blockMatch[1] : '';
  const scalar = (key) => {
    const m = block.match(new RegExp('^' + key + ':[ \\t]*(.*)$', 'm'));
    return m ? unquoteYaml(m[1]).trim() : '';
  };
  let description = scalar('description');
  if (!description || /^[>|][-+]?$/.test(description)) {
    const dm = block.match(/^description:\s*([>|])([-+]?)\s*\r?\n((?:[ \t]+.*(?:\r?\n|$))+)/m);
    if (dm) {
      const lines = dm[3].split(/\r?\n/).map((l) => l.replace(/^[ \t]+/, '')).filter(Boolean);
      description = dm[1] === '|' ? lines.join('\n') : lines.join(' ');
    }
  }
  const name = scalar('name');
  const disable = /^disable-model-invocation:\s*true\s*$/mi.test(block);
  const autoinvoke = /^\s*opencode\/autoinvoke:\s*false\s*$/mi.test(block);
  return {
    name: name || null,
    description,
    disableModelInvocation: disable || autoinvoke,
  };
}

function addDiscoveredSkill(out, file, id, source) {
  let raw = '';
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return;
    raw = fs.readFileSync(file, 'utf8').slice(0, 8192);
  } catch { return; }
  const meta = parseFrontmatter(raw);
  out.push({
    id,
    name: meta.name || id,
    dir: path.dirname(file),
    file,
    description: meta.description || '(no description)',
    source,
    disableModelInvocation: !!meta.disableModelInvocation,
    flat: path.basename(file) !== 'SKILL.md',
  });
}

function scanSkillRoot(dir, source, depth, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  if (depth > 0) {
    const skillMd = path.join(dir, 'SKILL.md');
    if (fs.existsSync(skillMd)) {
      addDiscoveredSkill(out, skillMd, path.basename(dir), source);
    }
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules' || e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < 6) scanSkillRoot(full, source, depth + 1, out);
    } else if (depth === 0 && e.isFile() && e.name !== 'SKILL.md' && /\.md$/i.test(e.name)) {
      addDiscoveredSkill(out, full, e.name.replace(/\.md$/i, ''), source);
    }
  }
}

function listSkills() {
  const found = [];
  for (const root of skillDirs()) {
    const source = root === globalSkillsDir() ? 'global' : (root === agentsSkillsDir() ? 'agents' : 'project');
    scanSkillRoot(root, source, 0, found);
  }
  const byId = new Map();
  for (const skill of found) byId.set(skill.id, skill);
  return Array.from(byId.values());
}

/**
 * Resolve an exact ID, display name, case-insensitive name, or directory name
 * to one discovered skill.
 * @param {string} name
 * @param {Array<any>=} skills
 * @returns {any}
 */
function resolveSkill(name, skills) {
  const requested = String(name || '').trim();
  if (!requested) return null;
  const list = Array.isArray(skills) ? skills : listSkills();
  const lower = requested.toLowerCase();
  return list.find((s) => s.id === requested)
    || list.find((s) => s.name === requested)
    || list.find((s) => s.id.toLowerCase() === lower || String(s.name || '').toLowerCase() === lower)
    || list.find((s) => path.basename(s.dir) === requested)
    || null;
}

function isInstalled(name) {
  return listSkills().some((s) => s.id === name || s.name === name || path.basename(s.dir) === name);
}

function installFrom(srcDir, targetName) {
  const src = path.resolve(srcDir);
  if (!fs.existsSync(path.join(src, 'SKILL.md'))) {
    return { error: `No SKILL.md in ${src}` };
  }
  const name = safeSkillName(targetName != null ? targetName : path.basename(src));
  if (!name) {
    return { error: `Invalid skill name: ${JSON.stringify(targetName)} — use letters/digits/-/_ only` };
  }
  const destRoot = globalSkillsDir();
  const dest = path.join(destRoot, name);
  // Paranoia check: `name` is already a sanitized single segment, so this can
  // not trip short of path.join behavior changing underneath us.
  if (path.resolve(dest) !== path.join(path.resolve(destRoot), name)) {
    return { error: 'Invalid install location' };
  }
  if (fs.existsSync(dest)) {
    fs.rmSync(dest, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
  return { installed: true, name: name, dir: dest };
}

function findSkillIn(root) {
  const candidates = [path.join(root, 'SKILL.md')];
  const subs = ['skill', 'skills', '.loom/skills', 'packages'];
  for (const sub of subs) candidates.push(path.join(root, sub, 'SKILL.md'));
  const existing = candidates.find((c) => fs.existsSync(c));
  if (existing) return path.dirname(existing);
  for (const name of fs.readdirSync(root, { withFileTypes: true })) {
    if (!name.isDirectory()) continue;
    const p = path.join(root, name.name, 'SKILL.md');
    if (fs.existsSync(p)) return path.dirname(p);
  }
  return root;
}

function cloneFromGit(url, targetName, opts, git) {
  if (!validateUrl(url)) throw new Error(`Invalid git URL: ${url}`);
  const base = url.split('/').pop().replace(/\.git$/, '');
  const name = targetName || base;
  const tmp = path.join(os.tmpdir(), 'loom-skill-' + Date.now());
  const impl = git || defaultGit;
  try {
    impl.clone(url, tmp);
    const commit = impl.revParse(tmp);
    const trust = loadTrust();
    const record = trust[url];
    // A string trust value is an approval bound to one specific commit (the
    // one the user was shown). If HEAD moved since, refuse — re-review needed.
    if (typeof opts.trust === 'string' && opts.trust !== commit) {
      return {
        error: 'Remote content changed since it was presented for approval',
        trustRequired: { url, commit, previous: opts.trust },
      };
    }
    if (!opts || !opts.trust) {
      if (!record) {
        return {
          error: 'Untrusted remote skill: ' + url,
          trustRequired: { url, commit },
        };
      }
      if (record.commit !== commit) {
        return {
          error: 'Skill content changed since it was approved',
          trustRequired: { url, commit, previous: record.commit, approvedAt: record.approvedAt },
        };
      }
    }
    const found = findSkillIn(tmp);
    const res = installFrom(found, name);
    if (res.error) return res;
    trust[url] = { commit, approvedAt: new Date().toISOString() };
    saveTrust(trust);
    return res;
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function installSkill(name, targetName, opts, git) {
  if (!fs.existsSync(globalSkillsDir())) fs.mkdirSync(globalSkillsDir(), { recursive: true });
  let src = name;
  if (src.startsWith('file:')) src = src.slice(5);
  if (src.startsWith('git') || src.startsWith('http')) {
    return cloneFromGit(src, targetName, opts, git);
  }
  const found = findSkillIn(path.resolve(src));
  return installFrom(found, targetName || path.basename(path.resolve(src)));
}

function removeSkill(name) {
  // Only ~/.loom/skills is writable; agents-dir and project-dir skills are
  // read-only and must never be deleted from here.
  const safe = safeSkillName(name);
  const match = listSkills().find((s) => s.id === name || s.name === name || path.basename(s.dir) === name);
  const candidates = [];
  if (match) {
    if (match.source !== 'global') {
      return { error: 'Skill "' + match.id + '" is read-only (' + match.source + ').' };
    }
    candidates.push(match.flat ? match.file : match.dir);
  }
  if (safe) {
    candidates.push(path.join(globalSkillsDir(), safe));
    candidates.push(path.join(globalSkillsDir(), safe + '.md'));
  }
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    fs.rmSync(p, { recursive: true, force: true });
    return { removed: p };
  }
  return { error: 'Skill not installed: ' + name };
}

module.exports = {
  listSkills,
  resolveSkill,
  isInstalled,
  installSkill,
  installFrom,
  removeSkill,
  globalSkillsDir,
  agentsSkillsDir,
  projectSkillsDir,
  safeSkillName,
};