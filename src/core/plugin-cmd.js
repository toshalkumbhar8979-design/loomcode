const { listSkills, installSkill, removeSkill } = require('../skills/skills-manager');
const { loadServers, addServer, parseMcpAddArgs, removeServer, listServers, toggleServer, seedDefaults } = require('../mcp/mcp-manager');
const { CONNECTOR_PRESETS } = require('../mcp/connector-presets');
const sessionStore = require('./session-store');

// Quote-aware CLI tokenizer for slash commands, so paths with spaces survive:
//   /mcp add stm32 -- "C:\stm32-mcp\.venv\Scripts\python.exe" -m stm32_mcp.server
/**
 * @param {string} s
 * @returns {string[]}
 */
function tokenizeCli(s) {
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = '';
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (/\s/.test(c)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += c;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function skillHelp() {
  return [
    'Skill commands:',
    '  /skills                    List installed skills',
    '  /skills install <dir|git>  Install a skill (local folder or git URL)',
    '  /skills install <git-url> --trust   Approve + install a remote skill (pinned to its commit)',
    '  /skills remove <id>        Uninstall a skill',
    '',
    'Skills are discovered from ~/.loom/skills, ~/.agents/skills, and .loom/skills.',
    'The model sees each skill ID and description, then loads one with the skill tool',
    'only when it clearly applies to the task.',
    '',
    'Browse more skills at https://skills.sh',
  ].join('\n');
}

function listSkillsText() {
  const skills = listSkills();
  if (!skills.length) return 'No skills installed yet. Use /skills install <dir|git-url>.\n\n' + skillHelp();
  const { loadConfig } = require('../config/settings');
  const disabled = (loadConfig().skillDisabled || []);
  const lines = ['Installed skills (' + skills.length + '):', ''];
  for (const s of skills) {
    const id = s.id || s.name;
    const status = disabled.includes(id) || disabled.includes(s.name) ? 'OFF' : 'ON';
    const label = s.name && s.name !== id ? id + ' (' + s.name + ')' : id;
    const description = String(s.description || '').replace(/\s+/g, ' ').trim();
    lines.push('  [' + status + '] ' + label.padEnd(26) + ' [' + s.source + ']  ' + description);
  }
  lines.push('', 'Toggle via /skills modal, or add the ID to config.json skillDisabled[].', 'Browse more skills at https://skills.sh');
  return lines.join('\n');
}

// A trust approval must be bound to the exact commit that was shown in the
// block message — approving "the URL" again after the remote moved would
// bless content the user never reviewed. Remember url → commit from the last
// trustRequired response and require a matching --trust before installing.
const pendingTrust = new Map();

function installSkillCmd(args) {
  const rest = args.filter((a) => a !== '--trust' && a !== '-t');
  const trust = rest.length !== args.length;
  const target = rest[0];
  const name = rest[1];
  if (!target) return 'Usage: /skills install <folder-path|git-url> [name] [--trust]';
  const pending = trust ? pendingTrust.get(target) : undefined;
  const trustValue = typeof pending === 'string' ? pending : false;
  const res = require('../skills/skills-manager').installSkill(target, name, { trust: trustValue });
  if (res.error) {
    if (res.trustRequired) {
      pendingTrust.set(res.trustRequired.url, res.trustRequired.commit);
      const lines = [
        'Install blocked: ' + res.error + '.',
        '',
        'Remote skills run with full tool access, so the exact content must be',
        'reviewed and approved once. Approval is pinned to the commit hash.',
        '',
        '  source:  ' + res.trustRequired.url,
        '  commit:  ' + res.trustRequired.commit,
      ];
      if (res.trustRequired.previous) {
        lines.push(
          '',
          '  WARNING: this content differs from the approved version:',
          '    approved: ' + res.trustRequired.previous + ' (' + (res.trustRequired.approvedAt || '?') + ')',
          '    now:      ' + res.trustRequired.commit
        );
      }
      lines.push('', 'If you trust this source, approve this exact commit:');
      lines.push('  /skills install ' + res.trustRequired.url + ' --trust');
      return lines.join('\n');
    }
    pendingTrust.delete(target);
    return 'Install failed: ' + res.error;
  }
  pendingTrust.delete(target);
  return 'Installed skill "' + res.name + '" to ' + res.dir;
}

function removeSkillCmd(args) {
  const name = args[0];
  if (!name) return 'Usage: /skills remove <id>';
  const res = removeSkill(name);
  return res.error ? res.error : 'Removed skill: ' + res.removed;
}

function mcpHelp() {
  return [
    'MCP (Model Context Protocol) connector commands:',
    '  /mcp            List MCP servers & tools',
    '  /mcp add [-e KEY=V] <name> [--] <command> [args...]   Add a stdio server',
    '  /mcp remove <name>                    Remove a server',
    '  /mcp toggle <name>                    Enable/disable a server',
    '  /connectors     Browse hosting/cloud connectors (Supabase, Railway, Vercel, Netlify, Cloudflare, Next.js)',
    '',
    'Default servers (installed once, first launch):',
    '  enabled:  fetch, memory',
    '  disabled: time, sequential-thinking, github, filesystem, brave-search (toggle on after setup)',
    '',
    'Example (claude-compatible): /mcp add stm32 -- "C:\\stm32-mcp\\.venv\\Scripts\\python.exe" -m stm32_mcp.server',
    'Example with env: /mcp add -e BRAVE_API_KEY=x brave-search -- npx -y @modelcontextprotocol/server-brave-search',
    'From the shell (same syntax): loom add mcp [-e KEY=V] <name> [--] <command> [args...]',
    'Connectors from the shell: loom add connector <preset> [-e KEY=V]...  (or the same one-liner form)',
    'The "--" separator is optional; quote any path with spaces. Env keys are usable as $KEY in args.',
    'In the /mcp and /connectors browsers, press A (or Enter on the "+ Add" row) to add with the same one-liner syntax.',
  ].join('\n');
}

function listMcpText() {
  const servers = listServers();
  if (!servers.length) return 'No MCP servers configured. Use /mcp add <name> <command> [args].\n\n' + mcpHelp();
  const lines = ['MCP servers (' + servers.length + '):', ''];
  for (const s of servers) {
    lines.push('  ' + (s.enabled ? '[on] ' : '[off] ') + s.name + '  ->  ' + s.command + ' ' + s.args.join(' '));
  }
  lines.push('', 'Tools refresh on your next message. Use /mcp add, /mcp remove, /mcp toggle.');
  return lines.join('\n');
}

// Shared engine for /mcp add and the TUI one-line add modal. Takes the
// argv-level parse, resolves any $KEY placeholder in args from the -e env,
// wraps npx for Windows (cmd /c npx ...), persists, and returns a message.
function addServerFromArgv(argv) {
  const parsed = parseMcpAddArgs(argv);
  if ('error' in parsed) return parsed.error;
  const env = parsed.env || {};
  let cmd = parsed.command;
  let args = parsed.args.map(a =>
    typeof a === 'string' && a.startsWith('$') && env[a.slice(1)] !== undefined ? env[a.slice(1)] : a
  );
  if (process.platform === 'win32' && cmd === 'npx') { cmd = 'cmd'; args = ['/c', 'npx'].concat(args); }
  const res = addServer(parsed.name, cmd, args, Object.keys(env).length ? { env } : undefined);
  if (res.error) return res.error;
  let line = 'Added MCP server "' + parsed.name + '" -> ' + cmd + ' ' + args.join(' ');
  if (Object.keys(env).length) line += '  [env: ' + Object.keys(env).join(', ') + ']';
  return line;
}

function mcpAddCmd(args) {
  return addServerFromArgv(args);
}

// Same thing, from a single raw line (the TUI one-line add input). Forgiving
// of a leading "add" / "mcp add" prefix, and quote-aware via tokenizeCli.
function mcpAddLineCmd(line) {
  let argv = tokenizeCli(String(line || '').trim());
  if (argv[0] === 'add') argv = argv.slice(1);
  else if (argv[0] === 'mcp' && argv[1] === 'add') argv = argv.slice(2);
  return addServerFromArgv(argv);
}

function connectorUsage() {
  return [
    'Usage: /connectors add <preset> [-e KEY=V]...   (presets: ' + CONNECTOR_PRESETS.map(p => p.id).join(', ') + ')',
    '   or: /connectors add [-e KEY=V] <name> [--] <command> [args...]',
    'Example: /connectors add supabase -e SUPABASE_ACCESS_TOKEN=xxx',
  ].join('\n');
}

// /connectors add + `loom add connector` — preset-aware one-line add. A bare
// preset name expands to the full one-liner (env from -e flags anywhere, any
// leftover tokens appended as trailing args, e.g. --project-ref X); anything
// else falls through to the generic mcp one-liner. A connector IS an MCP
// server — only the wording differs. A missing required key is an error, not
// a silently broken server.
function connectorAddFromArgv(argvIn) {
  let argv = argvIn.slice();
  if (argv[0] === 'add') argv = argv.slice(1);
  else if ((argv[0] === 'connector' || argv[0] === 'connectors') && argv[1] === 'add') argv = argv.slice(2);
  else if (argv[0] === 'connector' || argv[0] === 'connectors') argv = argv.slice(1);
  if (!argv.length) return connectorUsage();

  // Collect -e/--env KEY=V pairs from the front while looking for a name.
  const env = /** @type {Record<string, string>} */ ({});
  let i = 0;
  while (i + 1 < argv.length && (argv[i] === '-e' || argv[i] === '--env')) {
    const kv = String(argv[i + 1]);
    const eq = kv.indexOf('=');
    if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
    i += 2;
  }
  const name = i < argv.length ? String(argv[i]) : '';
  // Explicit "--" means the user wrote a full custom one-liner — never expand.
  const preset = argv.indexOf('--') === -1 ? CONNECTOR_PRESETS.find(p => p.id === name) : undefined;
  if (!preset) {
    const msg = addServerFromArgv(argv);
    return typeof msg === 'string' ? msg.replace('Added MCP server', 'Added connector') : msg;
  }

  // Preset form: env flags anywhere, leftover tokens appended as extra args.
  const extras = /** @type {string[]} */ ([]);
  for (let j = i + 1; j < argv.length; j++) {
    const a = argv[j];
    if ((a === '-e' || a === '--env') && j + 1 < argv.length) {
      const kv = String(argv[j + 1]);
      const eq = kv.indexOf('=');
      if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
      j++;
      continue;
    }
    extras.push(String(a));
  }
  // Required keys = every prompt the guided TUI flow would ask for.
  const missing = (preset.prompts || []).map(p => p.key).filter(k => !env[k]);
  if (missing.length) {
    const hints = (preset.prompts || [])
      .filter(p => missing.indexOf(p.key) !== -1)
      .map(p => '  -e ' + p.key + '=...    ' + p.label);
    const firstKey = (preset.prompts.find(p => p.key === missing[0]) || { key: missing[0] }).key;
    return 'Missing key for ' + preset.label + ':\n' + hints.join('\n') +
      '\nExample: /connectors add ' + preset.id + ' -e ' + firstKey + '=...';
  }
  // Build the claude-style one-liner argv and reuse the shared engine
  // ($KEY resolution, npx wrapping, persistence).
  const out = /** @type {string[]} */ ([]);
  for (const k of Object.keys(env)) out.push('-e', k + '=' + env[k]);
  out.push(preset.id, '--');
  if (preset.command) out.push(preset.command, ...(preset.args || []));
  else out.push('npx', '-y', String(preset.package), ...(preset.args || []));
  for (const x of extras) out.push(x);
  const msg = addServerFromArgv(out);
  return typeof msg === 'string' ? msg.replace('Added MCP server', 'Added connector') : msg;
}

// argv-array flavor for /connectors add (App.tsx slash args).
function connectorAddCmd(args) {
  return connectorAddFromArgv(args);
}

// Single-raw-line flavor for `loom add connector` and the one-line add input.
function connectorAddLineCmd(line) {
  return connectorAddFromArgv(tokenizeCli(String(line || '').trim()));
}

function mcpRemoveCmd(args) {
  const name = args[0];
  if (!name) return 'Usage: /mcp remove <name>';
  const res = removeServer(name);
  return res.error ? res.error : 'Removed MCP server: ' + name;
}

function mcpToggleCmd(args) {
  const name = args[0];
  if (!name) return 'Usage: /mcp toggle <name>';
  const res = toggleServer(name);
  return res.error ? res.error : 'MCP server "' + name + '" now ' + (res.enabled ? 'enabled' : 'disabled');
}

function diffCmd() {
  const { execSync } = require('child_process');
  try {
    const stat = execSync('git diff --stat', { cwd: process.cwd(), encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
    if (!stat) return 'No changes to show (clean working tree).';
    const full = execSync('git diff', { cwd: process.cwd(), encoding: 'utf8', timeout: 5000, maxBuffer: 500 * 1024, windowsHide: true }).trim();
    return '## Git Diff\n\n```\n' + full.slice(0, 8000) + '\n```';
  } catch {
    return 'Not a git repository or git is not available. Run in a git project directory.';
  }
}

function debugCmd() {
  const os = require('os');
  const c = require('../config/settings').loadConfig();
  const lines = [
    '=== Debug Info ===',
    'Node: ' + process.version + ' on ' + os.platform() + '-' + os.arch(),
    'CWD: ' + process.cwd(),
    'Config provider: ' + (c.provider || 'none'),
    'Config keys: ' + (c.apiKeys ? Object.keys(c.apiKeys).join(',') : 'none'),
    'Default provider: ' + (c.provider || 'none'),
    'Default model: ' + ((c.model && c.model[c.provider]) || 'none'),
  ];
  return lines.join('\n');
}

function editorCmd() {
  const path = require('path');
  const fs = require('fs');
  const { spawn } = require('child_process');
  const { MEMORY_TEMPLATE } = require('./session');
  const loomMd = path.join(process.cwd(), 'LOOM.md');
  if (!fs.existsSync(loomMd)) {
    fs.writeFileSync(loomMd, MEMORY_TEMPLATE);
  }
  if (process.env.LOOM_EDITOR_DRY_RUN === '1') {
    return 'Would open LOOM.md in default editor (dry run).';
  }
  // Spawn argv directly (never through a shell): a project path containing
  // quotes or shell metacharacters must not become a command injection.
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', loomMd], { detached: true, stdio: 'ignore', windowsHide: true });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [loomMd], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [loomMd], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
    return 'Opening LOOM.md in default editor...';
  } catch (e) {
    return 'Could not open editor: ' + e.message;
  }
}

function exportCmd(messages) {
  try {
    const file = sessionStore.exportChat({ messages: messages || [] }, 'md');
    return 'Exported chat to: ' + file;
  } catch (e) {
    return 'Export failed: ' + e.message;
  }
}

function sessionsCmd() {
  const list = sessionStore.listSessions();
  if (!list.length) return 'No saved sessions for this project. Start chatting; sessions save automatically.';
  const lines = ['Saved sessions (resume with: loom -s <id>):', ''];
  for (const s of list) {
    lines.push('  ' + s.id + '  ' + (s.title || '(untitled)') + '  [ ' + (s.updatedAt || s.createdAt || 'unknown') + ' ]  ' + s.messageCount + ' messages');
  }
  return lines.join('\n');
}

function forkCmd(session) {
  if (!session) return 'No active session to fork.';
  if (!session.messages || !session.messages.length) return 'Nothing to fork yet.';
  const dup = { messages: session.messages.slice(), config: session.config };
  const saved = sessionStore.saveSession(dup);
  return 'Forked session saved as: ' + saved.id + '\nResume with: loom -s ' + saved.id;
}

function defaultMcpInstall() {
  return seedDefaults();
}

// ─── Formatters / LSP (OpenCode-style, enabled via config.json) ───
const format = require('./format');
const lsp = require('./lsp');

function formatHelp() {
  return [
    'Formatter commands:',
    '  /format                   Show formatter status + built-ins',
    '  /format on                Enable all built-in formatters',
    '  /format off               Disable all formatters',
    '  /format <id> on|off       Toggle one formatter (prettier, gofmt, ruff, ...)',
    '',
    'Formatters run automatically in the background after the agent writes or',
    'edits a file. Custom formatters: config.json "formatter": { "<name>":',
    '{ "command": ["cmd", "$FILE"], "extensions": [".ext"] } }. The $FILE',
    'placeholder is replaced with the file path.',
  ].join('\n');
}

function formatCmd(args) {
  const { loadConfig, saveConfig } = require('../config/settings');
  const state = args[0];
  if (state === 'help') return formatHelp();
  let cfg = loadConfig();
  if (state === 'on') { cfg.formatter = true; saveConfig(cfg); return 'Formatters enabled (all built-ins).'; }
  if (state === 'off') { cfg.formatter = false; saveConfig(cfg); return 'Formatters disabled.'; }
  if (args.length === 2 && /^(on|off)$/.test(args[1])) {
    const id = args[0];
    if (!(id in format.DEFAULT_FORMATTERS)) {
      return 'Unknown formatter: ' + id + '. Known: ' + Object.keys(format.DEFAULT_FORMATTERS).join(', ');
    }
    const f = cfg.formatter === true ? {} : (cfg.formatter && typeof cfg.formatter === 'object' ? cfg.formatter : {});
    f[id] = { ...(f[id] || {}), disabled: args[1] === 'off' };
    cfg.formatter = f;
    saveConfig(cfg);
    return 'Formatter "' + id + '" now ' + (args[1] === 'on' ? 'enabled' : 'disabled') + '.';
  }
  return format.formatStatusLines().join('\n') + '\n\n' + formatHelp();
}

function lspHelp() {
  return [
    'LSP commands:',
    '  /lsp                   Show LSP server status + built-ins',
    '  /lsp on                Enable all built-in LSP servers',
    '  /lsp off               Disable LSP',
    '  /lsp check <file>      Run diagnostics on a file',
    '  /lsp rename <file> <line>:<col> <newName> [--dry-run]   Rename symbol across files',
    '  /lsp refs <file> <line>:<col>       Find references to a symbol',
    '  /lsp actions <file> <line>:<col>    List code actions at a position',
    '  /lsp <id> on|off       Toggle one server (typescript, pyright, ...)',
    '',
    '',
    'When enabled, write/edit append diagnostics to the tool result automatically,',
    'so the agent can fix type/lint errors in the same turn.',
    '',
    'Custom servers: config.json "lsp": { "<name>": { "command": [...],',
    '"extensions": [".ext"] } }. The agent can also call the "lsp" tool.',
  ].join('\n');
}

function lspCmd(args) {
  const { loadConfig, saveConfig } = require('../config/settings');
  const state = args[0];
  if (state === 'help') return lspHelp();
  let cfg = loadConfig();
  if (state === 'on') { cfg.lsp = true; saveConfig(cfg); return 'LSP enabled (all built-in servers).'; }
  if (state === 'off') { cfg.lsp = false; saveConfig(cfg); return 'LSP disabled.'; }
  if (state === 'check') {
    const file = args[1];
    if (!file) return 'Usage: /lsp check <file>';
    return lsp.checkFile(file).then((res) => {
      if (!res.ok) return 'LSP check failed: ' + res.error;
      const stale = res.fresh === false ? ' [no fresh response; results may be stale]' : '';
      if (!res.diagnostics.length) return 'LSP (' + res.id + '): no diagnostics for ' + file + stale;
      const errs = res.diagnostics.filter((d) => d.severity === 'error').length;
      const warns = res.diagnostics.filter((d) => d.severity === 'warning').length;
      const lines = res.diagnostics.map((d) =>
        (d.severity === 'error' ? 'E' : d.severity === 'warning' ? 'W' : 'I') +
        ' ' + (d.line + 1) + ':' + (d.character + 1) + ' [' + (d.source || res.id) + '] ' + d.message);
      return 'LSP (' + res.id + ') - ' + errs + ' error(s), ' + warns + ' warning(s)' + stale + ':\n' + lines.join('\n');
    }).catch((e) => 'LSP check failed: ' + (e && e.message ? e.message : e));
  }
  if (state === 'rename' || state === 'refs' || state === 'references' || state === 'actions' || state === 'code-actions') {
    const file = args[1];
    const posArg = args[2] || '';
    const pos = /^(\d+):(\d+)$/.exec(posArg);
    if (!file || !pos) {
      if (state === 'rename') return 'Usage: /lsp rename <file> <line>:<col> <newName> [--dry-run] (line/col are 1-based)';
      if (state === 'actions' || state === 'code-actions') return 'Usage: /lsp actions <file> <line>:<col> (1-based)';
      return 'Usage: /lsp refs <file> <line>:<col> (line/col are 1-based)';
    }
    const target = require('path').resolve(process.cwd(), file);
    const line = Math.max(0, Number(pos[1]) - 1);
    const character = Math.max(0, Number(pos[2]) - 1);
    if (state === 'rename') {
      const newName = args[3];
      if (!newName) return 'Usage: /lsp rename <file> <line>:<col> <newName> [--dry-run]';
      const dryRun = args.includes('--dry-run');
      return lsp.renameSymbol(target, line, character, newName, { dryRun, root: process.cwd() })
        .then((res) => res.ok ? lsp.formatRenameResult(res, process.cwd()) + (res.dryRun ? '\nRe-run without --dry-run to apply.' : '') : 'LSP rename failed: ' + res.error)
        .catch((e) => 'LSP rename failed: ' + (e && e.message ? e.message : e));
    }
    if (state === 'actions' || state === 'code-actions') {
      return lsp.getCodeActions(target, { start: { line, character }, end: { line, character } })
        .then((res) => res.ok ? lsp.formatCodeActionsResult(res) : 'LSP code actions failed: ' + res.error)
        .catch((e) => 'LSP code actions failed: ' + (e && e.message ? e.message : e));
    }
    const includeDeclaration = !args.includes('--no-decl');
    return lsp.findReferences(target, line, character, { includeDeclaration })
      .then((res) => res.ok ? lsp.formatReferencesResult(res, process.cwd()) : 'LSP references failed: ' + res.error)
      .catch((e) => 'LSP references failed: ' + (e && e.message ? e.message : e));
  }
  if (args.length === 2 && /^(on|off)$/.test(args[1])) {
    const id = args[0];
    if (!(id in lsp.DEFAULT_LSP)) {
      return 'Unknown LSP server: ' + id + '. Known: ' + Object.keys(lsp.DEFAULT_LSP).join(', ');
    }
    const lv = cfg.lsp === true ? {} : (cfg.lsp && typeof cfg.lsp === 'object' ? cfg.lsp : {});
    lv[id] = { ...(lv[id] || {}), disabled: args[1] === 'off' };
    cfg.lsp = lv;
    saveConfig(cfg);
    return 'LSP server "' + id + '" now ' + (args[1] === 'on' ? 'enabled' : 'disabled') + '.';
  }
  return lsp.statusLines().join('\n') + '\n\n' + lspHelp();
}

function indexCmd(args) {
  const semantic = require('./semantic-index');
  const cwd = process.cwd();
  const first = String(args[0] || '').toLowerCase();
  if (!args.length || first === 'status') return semantic.formatIndexStats(cwd);
  if (first === 'rebuild' || first === '--rebuild' || first === 'index') {
    return semantic.formatIndexStats(cwd, { force: true });
  }
  return semantic.semanticSearch(cwd, args.join(' '), { rebuild: true });
}

module.exports = {
  tokenizeCli,
  skillHelp,
  listSkillsText,
  installSkillCmd,
  removeSkillCmd,
  mcpHelp,
  listMcpText,
  mcpAddCmd,
  mcpAddLineCmd,
  connectorAddCmd,
  connectorAddLineCmd,
  mcpRemoveCmd,
  mcpToggleCmd,
  diffCmd,
  debugCmd,
  editorCmd,
  exportCmd,
  sessionsCmd,
  forkCmd,
  defaultMcpInstall,
  formatHelp,
  formatCmd,
  lspHelp,
  lspCmd,
  indexCmd,
};