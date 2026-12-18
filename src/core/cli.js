const readline = require('readline');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Session, MEMORY_TEMPLATE } = require('./session');
const { connect, disconnect, status } = require('../config/provider-cmd');
const { loadConfig, saveConfig, LOOM_DIR } = require('../config/settings');
const { ProviderRouter, PROVIDERS } = require('../providers');
const { saveSession, loadSession, latestSession } = require('./session-store');
const { defaultMcpInstall } = require('./plugin-cmd');
const { authCmd } = require('./auth-cmd');

// Single source of truth for every version string the CLI prints (banner,
// --version). package.json is the only place to bump.
const VERSION = require('../../package.json').version;

const LOOM_BASE = `
 ██╗      ██████╗  ██████╗ ███╗   ███╗      ██████╗ ██████╗ ██████╗ ███████╗
 ██║     ██╔═══██╗██╔═══██╗████╗ ████║     ██╔════╝██╔═══██╗██╔══██╗██╔════╝
 ██║     ██║   ██║██║   ██║██╔████╔██║     ██║     ██║   ██║██║  ██║█████╗
 ██║     ██║   ██║██║   ██║██║╚██╔╝██║     ██║     ██║   ██║██║  ██║██╔══╝
 ███████╗╚██████╔╝╚██████╔╝██║ ╚═╝ ██║     ╚██████╗██████╔╝██████╔╝███████╗
 ╚══════╝ ╚═════╝  ╚═════╝ ╚═╝     ╚═╝      ╚═════╝╚═════╝ ╚═════╝ ╚══════╝`;

class LoomCLI {
  /** @type {import('readline').Interface | null} */
  rl = null;
  /** @type {import('./session').Session} */
  session = new Session();
  constructor() {
    this.running = true;
    this.config = loadConfig();
    this.initialPrompt = null;
    this.initialSession = null;
  }

  async start() {
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: '\x1b[36m> \x1b[0m',
      completer: (line) => this.completer(line),
      terminal: true,
    });
    console.log(LOOM_BASE);
    console.log(`\n  Loom Code v${VERSION} — AI Coding Agent for the terminal`);
    console.log(`  Press Ctrl+C or ESC to interrupt | /help for commands\n`);

    process.stdin.on('keypress', (str, key) => {
      if (key && key.name === 'escape') {
        this.onEscape();
      }
    });

    if (this.initialSession) {
      this.session.messages = this.initialSession.messages || [];
      this.session.conversationId = this.initialSession.id || this.session.conversationId;
    }
    this.running = true;

    this.showPrompt();
    if (this.initialPrompt) {
      const prompt = this.initialPrompt;
      this.initialPrompt = null;
      const rl = this.rl;
      setImmediate(() => rl?.emit('line', prompt));
    }
    return this.runLoop();
  }

  onEscape() {
    if (this.session) {
      this.session.interrupt();
    }
  }

  showPrompt() {
    process.stdout.write(`\n👁 > `);
  }

  async runLoop() {
    return new Promise((resolve /** @type {() => void} */) => {
      if (!this.rl) return resolve(undefined);
      this.rl.on('line', async (line) => {
        try {
          const trimmed = line.trim();
          if (!trimmed) { this.showPrompt(); return; }

          if (trimmed.startsWith('/')) {
            await this.handleSlashCommand(trimmed);
          } else {
            await this.handleMessage(trimmed);
          }
        } catch (err) {
          console.log(`\nError: ${err.message}`);
        }
        this.showPrompt();
      });
    });
  }

  async handleMessage(text) {
    console.log(`\n[You] ${text}`);
    console.log('\n[Loom is thinking...]');

    try {
      const resp = await this.session.sendUserMessage(text);
      this.printResponse(resp);
    } catch (err) {
      console.log(`\nError: ${err.message}`);
    }
  }

  printResponse(resp) {
    if (!resp) return console.log('(no response)');
    if (resp.type === 'text') {
      console.log(`\n[Loom] ${resp.content}`);
    } else if (resp.type === 'error') {
      console.log(`\n[Error] ${resp.content}`);
    } else if (resp.type === 'tool_call') {
      console.log(`\n[Tool: ${resp.name}(${JSON.stringify(resp.params)})]`);
    } else {
      console.log('(no response)');
    }
  }

  async headless(text) {
    if (!text) {
      console.error('Usage: loom -p "query"');
      process.exit(1);
    }
    this.session = new Session();
    if (this.initialSession) {
      this.session.messages = this.initialSession.messages || [];
      this.session.conversationId = this.initialSession.id || this.session.conversationId;
    }
    const resp = await this.session.sendUserMessage(text);
    if (resp.type === 'text') {
      process.stdout.write(resp.content + '\n');
    } else if (resp.type === 'error') {
      console.error(resp.content);
      process.exit(1);
    }
    process.exit(0);
  }

  async handleSlashCommand(cmd) {
    const parts = cmd.slice(1).split(/\s+/);
    const command = parts[0].toLowerCase();
    const args = parts.slice(1);

    switch (command) {
      case 'help':
        return this.cmdHelp();
      case 'init':
        return this.cmdInit();
      case 'memory':
        return this.cmdMemory();
      case 'connect':
        return this.cmdConnect(args);
      case 'auth':
        return this.cmdAuth(args);
      case 'model':
        return this.cmdModel(args);
      case 'models':
        return this.cmdModels();
      case 'status':
        return this.cmdStatus();
      case 'clear':
        return this.cmdClear();
      case 'compact':
        return this.cmdCompact();
      case 'undo':
        return this.cmdUndo();
      case 'checkpoint':
        return this.cmdCheckpoint(args);
      case 'checkpoints':
        return this.cmdCheckpoints();
      case 'rewind':
        return this.cmdRewind(args);
      case 'reset':
        return this.cmdReset();
      case 'doctor':
        return this.cmdDoctor();
      case 'skills':
        return this.cmdSkills(args);
      case 'mcp':
        return this.cmdMcp(args);
      case 'providers':
        return this.cmdProviders();
      case 'format':
        return this.cmdFormat(args);
      case 'lsp':
        return this.cmdLsp(args);
      case 'index':
        return this.cmdIndex(args);
      case 'github':
        return this.cmdGithub(args);
      case 'permissions':
        return this.cmdPermissions(args);
      case 'audit':
        return this.cmdAudit(args);
      case 'graph':
        return this.cmdGraph(args);
      case 'quit':
      case 'exit':
        return this.cmdExit();
      default:
        console.log(`Unknown command: /${command}. Type /help for commands.`);
    }
  }

  cmdHelp() {
    console.log(`
  ┌────────────────────────────────────────────────┐
  │              Loom Code Commands                  │
  ├────────────────────────────────────────────────┤
  │ /help        Show this help                    │
  │ /init        (Re)create LOOM.md memory file     │
  │ /memory      View/edit LOOM.md memory file     │
  │ /connect     Connect to an AI provider         │
  │ /auth        Manage OAuth/API credentials      │
  │ /model       Set the active model              │
  │ /models      List available models             │
  │ /status      Show connection status            │
  │ /clear       Clear conversation history        │
  │ /compact     Compact conversation              │
  │ /undo        Undo last change                  │
  │ /checkpoint  Save files + conversation state   │
  │ /checkpoints List saved checkpoints            │
  │ /rewind      Rewind files + conversation       │
  │ /reset       Reset entire session              │
  │ /doctor      Run diagnostics                   │
  │ /providers   List all supported providers      │
  │ /format      Manage formatters (file auto-fmt) │
  │ /lsp         Manage LSP servers + diagnostics  │
  │ /index       Semantic code search / rebuild    │
  │ /github      Issue→PR / PR review / CI fix     │
  │ /permissions  Permission profile + rules       │
  │ /audit        Audit log (tail/export/clear)    │
  │ /exit        Exit Loom Code                    │
  │                                                │
  │ ESC          Interrupt current operation       │
  │ Ctrl+C       Exit Loom Code                    │
  └────────────────────────────────────────────────┘
    `);
  }

  async cmdInit() {
    const cwd = process.cwd();
    const loomMdPath = path.join(cwd, 'LOOM.md');
    if (fs.existsSync(loomMdPath)) {
      console.log(`LOOM.md already exists at ${loomMdPath}`);
      return;
    }
    fs.writeFileSync(loomMdPath, MEMORY_TEMPLATE);
    console.log(`Created LOOM.md at ${loomMdPath}`);
    console.log('Edit this file with your project conventions and standards.');
  }

  async cmdMemory() {
    const locations = [
      path.join(process.cwd(), 'LOOM.md'),
      path.join(process.cwd(), '.loom', 'LOOM.md'),
      path.join(os.homedir(), '.loom', 'LOOM.md'),
    ];
    console.log('\nMemory file locations:');
    for (const loc of locations) {
      const exists = fs.existsSync(loc);
      console.log(`  ${exists ? '✓' : '✗'} ${loc}${exists ? ' (' + fs.statSync(loc).size + ' bytes)' : ''}`);
    }
    const target = locations[0];
    if (!fs.existsSync(target)) fs.writeFileSync(target, MEMORY_TEMPLATE);
    try {
      const { execSync } = require('child_process');
      if (process.platform === 'win32') execSync('start "" "' + target + '"', { stdio: 'ignore', windowsHide: true });
      else if (process.platform === 'darwin') execSync('open "' + target + '"', { stdio: 'ignore' });
      else execSync('xdg-open "' + target + '"', { stdio: 'ignore' });
      console.log(`Opened ${target} in your default editor.`);
    } catch (e) {
      console.log(`Edit it yourself: ${target}`);
    }
  }

  async cmdConnect(args) {
    const provider = args[0];
    if (!provider) {
      console.log('Usage: /connect <provider> [api-key]');
      console.log('Run /providers to list every supported provider (built-ins + models.dev registry).');
      return;
    }
    const key = args[1];
    const result = connect(provider, key);
    console.log(result);
    if (!key) {
      const { envNamesFor } = require('../providers/registry');
      const envHint = (envNamesFor(provider) || [])[0] || provider.toUpperCase() + '_API_KEY';
      console.log(`Set API key with environment variable: ${envHint}`);
    }
  }

  async cmdAuth(args) {
    if (!args.length || args[0] === 'login' || args[0] === 'add') {
      console.log('Run "loom auth" or "loom auth login" from your shell to use the interactive sign-in menu.');
      console.log('Inside this session, "loom auth list" and "loom auth status" work as read-only commands.');
      return;
    }
    await authCmd(args);
  }

  async cmdModel(args) {
    const provider = this.session?.provider?.active?.name || 'anthropic';
    const models = PROVIDERS[provider]?.models || [];
    if (!args.length) {
      console.log(`Available models for ${provider}:`);
      models.forEach(m => console.log(`  ${m.id} — ${m.name}`));
      return;
    }
    this.config.model = this.config.model || {};
    this.config.model[provider] = args[0];
    saveConfig(this.config);
    console.log(`Model set to: ${args[0]}`);
  }

  async cmdModels() {
    const provider = this.session?.provider?.active?.name || 'anthropic';
    const models = PROVIDERS[provider]?.models || [];
    console.log(`\nModels available for ${provider}:`);
    models.forEach(m => console.log(`  ${m.id} — ${m.name}`));
  }

  async cmdStatus() {
    const s = status();
    console.log(`\nProvider: ${s.provider}`);
    console.log(`Model: ${s.model}`);
    console.log(`API Key: ${s.hasKey ? 'configured' : 'NOT SET'}`);
  }

  async cmdClear() {
    this.session.reset();
    console.log('Conversation cleared.');
  }

  async cmdCompact() {
    // Real compaction: summarize the older messages with the model (falls
    // back to head-truncation when no provider/key is available).
    const res = await this.session.compact();
    if (res.compacted) {
      console.log(`Compacted (${res.method}): removed ${res.removed} messages, ~${res.tokensAfter} tokens remain.`);
    } else {
      console.log('Nothing to compact — the conversation is still short.');
    }
  }

  cmdUndo() {
    if (this.session.messages.length >= 2) {
      this.session.messages.pop();
      this.session.messages.pop();
      console.log('Last exchange undone.');
    } else {
      console.log('Nothing to undo.');
    }
  }

  cmdCheckpoint(args) {
    const { createCheckpoint } = require('./checkpoints');
    const label = args.join(' ').trim() || 'manual checkpoint';
    const cp = createCheckpoint({
      label,
      cwd: process.cwd(),
      conversationId: this.session.conversationId || null,
      messages: this.session.messages || [],
      todos: this.session.todos || [],
    });
    console.log('Checkpoint saved: ' + cp.id + ' — ' + (cp.label || '(no label)') + (cp.restoreId ? '' : ' (conversation only)'));
  }

  cmdCheckpoints() {
    const { listCheckpoints } = require('./checkpoints');
    const list = listCheckpoints();
    if (!list.length) {
      console.log('No checkpoints for this project yet. A checkpoint is saved before every prompt.');
      return;
    }
    console.log('Checkpoints (newest first):');
    list.forEach((cp, i) => {
      const when = new Date(cp.at).toISOString().replace('T', ' ').slice(0, 19);
      const files = cp.restoreId ? 'files+chat' : 'chat';
      console.log('  ' + (i + 1) + '. ' + cp.id + '  ' + when + '  [' + files + ']  ' + (cp.label || '(no label)'));
    });
    console.log('Use /rewind <number|id|last> to restore files and conversation.');
  }

  cmdRewind(args) {
    const { rewindCheckpoint } = require('./checkpoints');
    const ref = args[0] || 'last';
    const res = rewindCheckpoint(ref, { cwd: process.cwd() });
    if (!res.ok) {
      console.log('Rewind failed: ' + res.error);
      if (res.checkpoint) {
        console.log('Tip: use /rewind last, a checkpoint number from /checkpoints, or /rewind ' + res.checkpoint.id);
      }
      return;
    }
    const cp = res.checkpoint;
    if (!cp) {
      console.log('Rewind failed: checkpoint data missing.');
      return;
    }
    this.session.messages = Array.isArray(cp.messages) ? cp.messages.slice() : [];
    this.session.todos = Array.isArray(cp.todos) ? cp.todos.slice() : [];
    if (cp.conversationId) this.session.conversationId = cp.conversationId;
    let line = 'Rewound to checkpoint ' + cp.id + ' (' + (cp.label || 'no label') + ')';
    if (res.restore) {
      line += ': ' + res.restore.restored.length + ' files restored';
      if (res.restore.deleted.length) line += ', ' + res.restore.deleted.length + ' removed';
      if (res.restore.errors.length) line += ' (' + res.restore.errors.length + ' errors)';
    }
    line += '; ' + this.session.messages.length + ' messages restored.';
    console.log(line);
  }

  async cmdReset() {
    this.session = new Session();
    console.log('Session fully reset.');
  }

  async cmdDoctor() {
    console.log('\n=== Loom Code Diagnostics ===');
    console.log(`Node: ${process.version}`);
    console.log(`Platform: ${os.platform()} ${os.arch()}`);
    console.log(`Home: ${os.homedir()}`);
    console.log(`CWD: ${process.cwd()}`);
    console.log(`Config: ${path.join(os.homedir(), '.loom', 'config.json')}`);
    const config = loadConfig();
    console.log(`Provider: ${config.provider}`);
    const hasKeys = Object.keys(config.apiKeys || {}).length > 0;
    console.log(`Has API keys: ${hasKeys ? 'Yes (' + Object.keys(config.apiKeys).join(', ') + ')' : 'No'}`);
    const hasMemory = fs.existsSync(path.join(process.cwd(), 'LOOM.md'));
    console.log(`LOOM.md in project: ${hasMemory ? 'Yes' : 'No'}`);
    console.log('\nSupported providers:');
    for (const [name, mod] of Object.entries(PROVIDERS)) {
      const hasModels = (mod.models?.length || 0) > 0;
      console.log(`  ${name} — ${hasModels ? mod.models.length + ' models' : 'no models'}`);
    }
  }

  cmdProviders() {
    console.log('\nSupported AI Providers:');
    for (const [name, mod] of Object.entries(PROVIDERS)) {
      const count = mod.models?.length || 0;
      console.log(`  ${name}: ${count} models`);
      if (mod.models) {
        mod.models.slice(0, 5).forEach(m => console.log(`    - ${m.id}`));
      }
    }
    console.log('\nConnect with: /connect <provider>');
  }

  cmdFormat(args) {
    const plugin = require('./plugin-cmd');
    console.log(plugin.formatCmd(args));
  }

  async cmdLsp(args) {
    const plugin = require('./plugin-cmd');
    console.log(await plugin.lspCmd(args));
  }

  cmdIndex(args) {
    const plugin = require('./plugin-cmd');
    console.log(plugin.indexCmd(args));
  }

  cmdPermissions(args) {
    const sess = this.session;
    const perms = sess.permissions;
    const { profilesText } = require('./permissions');
    const sub = String(args[0] || '').toLowerCase();

    if (sub === 'profile') {
      if (!args[1]) {
        console.log(profilesText(perms.getProfile()));
        return;
      }
      const res = sess.setPermissionProfile(args[1]);
      if (!res.ok) {
        console.log('Error: ' + res.error);
        return;
      }
      console.log(res.changed
        ? 'Permission profile: ' + res.previous + ' -> ' + res.profile
        : 'Permission profile: ' + res.profile + ' (unchanged)');
      if (!res.persisted) {
        console.log('Warning: could not save permissionProfile to config; active for this session.');
      }
      return;
    }
    if (sub === 'auto') {
      const next = !perms.auto;
      perms.setAuto(next);
      console.log('Auto-approve permissions: ' + (next ? 'ON' : 'OFF') +
        (next ? ' (asks are auto-approved, denies still block)' : ''));
      return;
    }
    if (sub === 'reset') {
      for (const rk of Array.from(perms.sessionRules.keys())) perms.clearRule(rk);
      console.log('Permission rules cleared.');
      return;
    }
    if (sub && sub !== 'status' && sub !== 'help') {
      console.log('Usage: /permissions [status | profile <name> | auto | reset]');
      return;
    }

    console.log('Permission profile: ' + perms.getProfile() + '   auto-approve: ' + (perms.auto ? 'ON' : 'OFF'));
    console.log('Audit log: ' + (sess.auditEnabled() ? 'ON' : 'OFF'));
    console.log('');
    console.log(profilesText(perms.getProfile()));
    const rules = perms.sessionRules;
    if (rules.size) {
      console.log('\nSaved session rules:');
      for (const [k, v] of rules) console.log('  ' + k + ' -> ' + v);
    } else {
      console.log('\nNo saved session rules.');
    }
  }

  cmdAudit(args) {
    const audit = require('./audit-log');
    const sess = this.session;
    const cwd = sess.cwd || process.cwd();
    const sub = String(args[0] || '').toLowerCase();
    const status = () => audit.auditHelp(sess.auditEnabled(), audit.auditFile({ cwd }));

    if (!sub || sub === 'status' || sub === 'help') {
      console.log(status());
      if (sub !== 'help') {
        const recent = audit.readAudit({ cwd, limit: 10 });
        if (recent.length) console.log('\nRecent:\n' + audit.formatAudit(recent));
      }
      return;
    }
    if (sub === 'tail') {
      const raw = args[1] === undefined ? 20 : parseInt(args[1], 10);
      if (!Number.isFinite(raw) || raw <= 0) {
        console.log('Usage: /audit tail [n]   (default 20, max 200)');
        return;
      }
      const n = Math.min(raw, 200);
      const entries = audit.readAudit({ cwd, limit: n });
      console.log(entries.length ? audit.formatAudit(entries) : 'No audit entries yet.');
      return;
    }
    if (sub === 'on' || sub === 'off') {
      const res = sess.setAuditEnabled(sub === 'on');
      console.log('Audit logging: ' + (res.enabled ? 'ON' : 'OFF'));
      if (!res.persisted) console.log('Warning: could not save auditLog to config; active for this session.');
      return;
    }
    if (sub === 'clear') {
      const res = audit.clearAudit({ cwd });
      console.log(res.cleared ? 'Audit log cleared: ' + res.file : 'No audit log to clear.');
      return;
    }
    if (sub === 'export') {
      const res = audit.exportAudit({ cwd, out: args[1] });
      if (res.error) console.log('Audit export failed: ' + res.error);
      else console.log('Exported ' + res.exported + ' audit entr' + (res.exported === 1 ? 'y' : 'ies') + ' to ' + res.file);
      return;
    }
    console.log('Usage: /audit [status | tail [n] | on | off | clear | export [path]]');
  }

  async cmdGithub(args) {
    const gh = require('./github-workflows');
    if (!args.length || args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
      console.log(gh.githubHelp());
      return;
    }
    const workflow = gh.runGithubWorkflow(args, {
      cwd: process.cwd(),
      prepareBranch: args[0].toLowerCase() === 'issue',
    });
    if (!workflow.ok) {
      console.log('GitHub workflow failed: ' + workflow.error);
      return;
    }
    console.log('\n[GitHub] ' + (workflow.title || workflow.type) + (workflow.branch ? ' (branch ' + workflow.branch + ')' : ''));
    console.log('[Loom is thinking...]');
    const resp = await this.session.sendUserMessage(workflow.prompt || '');
    this.printResponse(resp);
  }

  async cmdGraph(args) {
    // /graph — rebuild the memory graph and display it as text.
    // Writes graph.json to .loom/graph/ for the TUI to consume.
    // Dynamic import avoids static analysis by tsc (graph.ts has loose types).
    const mod = await import('../core/graph.js');
    const { buildGraph, renderGraphText } = mod;
    const cwd = process.cwd();
    const graph = buildGraph(cwd);
    const outDir = path.join(cwd, '.loom', 'graph');
    fs.mkdirSync(outDir, { recursive: true });
    const jsonPath = path.join(outDir, 'graph.json');
    fs.writeFileSync(jsonPath, JSON.stringify(graph, null, 2));
    console.log(renderGraphText(graph));
    console.log('');
    console.log('Graph data written to ' + jsonPath);
    if (args[0] === 'open' || args[0] === '--open') {
      await this.openGraphBrowser(graph);
    } else {
      console.log('Run /graph in the TUI for the interactive view, or "loom graph open" for the browser graph.');
    }
  }

  /**
   * Serve the browser-based force-directed graph view (design doc: Loom
   * Graph View Design) and open it in the default browser.
   * @param {{ nodes: any[], edges: any[] }} graph
   * @returns {Promise<void>}
   */
  async openGraphBrowser(graph) {
    const http = require('http');
    let template;
    try {
      template = fs.readFileSync(path.join(__dirname, '..', 'web', 'graph-view.html'), 'utf8');
    } catch {
      console.log('Browser graph view is not available (the web UI has been removed).');
      return;
    }
    const html = template.replace('window.__GRAPH__ || { nodes: [], edges: [] }', JSON.stringify(graph).replace(/<\/script/gi, '<\\/script'));
    const server = http.createServer((req, res) => {
      const p = req.url || '/';
      if (p === '/' || p === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } else if (p === '/graph.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(graph));
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(undefined));
    });
    const port = /** @type {any} */ (server.address()).port;
    const url = 'http://127.0.0.1:' + port + '/';
    console.log('Graph view: ' + url + '  (Ctrl+C to stop the server)');
    try {
      const { execSync } = require('child_process');
      if (process.platform === 'win32') execSync('start "" "' + url + '"', { stdio: 'ignore', windowsHide: true });
      else if (process.platform === 'darwin') execSync('open "' + url + '"', { stdio: 'ignore' });
      else execSync('xdg-open "' + url + '"', { stdio: 'ignore' });
    } catch { /* browser open failed; the URL was printed above */ }
  }

  cmdSkills(args) {
    const plugin = require('./plugin-cmd');
    if (args[0] === 'install') console.log(plugin.installSkillCmd(args.slice(1)));
    else if (args[0] === 'remove') console.log(plugin.removeSkillCmd(args.slice(1)));
    else if (args[0] === 'help') console.log(plugin.skillHelp());
    else console.log(plugin.listSkillsText());
  }

  cmdMcp(args) {
    const plugin = require('./plugin-cmd');
    if (args[0] === 'add') console.log(plugin.mcpAddCmd(args.slice(1)));
    else if (args[0] === 'remove') console.log(plugin.mcpRemoveCmd(args.slice(1)));
    else if (args[0] === 'toggle') console.log(plugin.mcpToggleCmd(args.slice(1)));
    else if (args[0] === 'help') console.log(plugin.mcpHelp());
    else console.log(plugin.listMcpText());
  }

  cmdExit() {
    if (this.session) {
      const res = saveSession(this.session);
      if (res.file) {
        console.log('\nSession saved as: ' + res.id);
        console.log('Resume with: loom -s ' + res.id);
      }
    }
    console.log('\nGoodbye from Loom Code!');
    process.exit(0);
  }

  completer(line) {
    const commands = [
      '/help', '/init', '/memory', '/connect', '/auth', '/model', '/models',
      '/status', '/clear', '/compact', '/undo', '/checkpoint', '/checkpoints', '/rewind', '/reset', '/doctor',
      '/providers', '/skills', '/mcp', '/format', '/lsp', '/index', '/github', '/permissions', '/audit', '/exit'
    ];
    const hits = commands.filter(c => c.startsWith(line));
    return [hits.length ? hits : commands, line];
  }
}

function findBun() {
  // 1. The bundled bun binary shipped via @oven/bun-<platform> optional deps
  //    (npm i -g loom-agent brings its own bun — works with zero setup).
  try {
    const PKGS = {
      'win32-x64': 'bun-windows-x64',
      'win32-arm64': 'bun-windows-aarch64',
      'darwin-x64': 'bun-darwin-x64',
      'darwin-arm64': 'bun-darwin-aarch64',
      'linux-x64': 'bun-linux-x64',
      'linux-arm64': 'bun-linux-aarch64',
    };
    const short = PKGS[process.platform + '-' + process.arch];
    if (short) {
      const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
      const pkgRoot = path.join(__dirname, '..', '..');
      const candidates = [
        path.join(pkgRoot, 'node_modules', '@oven', short, 'bin', exe), // nested
        path.join(pkgRoot, '..', '@oven', short, 'bin', exe),           // hoisted
      ];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  } catch {}
  // 2. Common installation paths
  const paths = [
    path.join(os.homedir(), '.bun', 'bin', 'bun.exe'),
    path.join(os.homedir(), '.bun', 'bin', 'bun'),
    '/usr/local/bin/bun',
    '/opt/homebrew/bin/bun',
    '/usr/bin/bun',
  ];
  for (const p of paths) {
    if (fs.existsSync(p)) return p;
  }
  // 3. Search PATH (Windows: where.exe, POSIX: which)
  try {
    const { execSync } = require('child_process');
    const isWin = process.platform === 'win32';
    const result = execSync(isWin ? 'where.exe bun 2>nul' : 'which bun 2>/dev/null', { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
    if (result && fs.existsSync(result.split('\n')[0].trim())) return result.split('\n')[0].trim();
  } catch {}
  return null;
}

async function main() {
  const args = process.argv.slice(2);

  if (args[0] === 'web') {
    await require('../web/web-server').main(args.slice(1));
    return;
  }
  if (args[0] === 'attach') {
    await require('../web/attach').main(args.slice(1));
    return;
  }

  const cli = new LoomCLI();

  const printIdx = args.indexOf('-p');
  const printLongIdx = args.indexOf('--print');
  const printMode = printIdx !== -1 || printLongIdx !== -1;
  const autoMode = args.includes('--auto') || args.includes('-a');
  if (autoMode) cli.session.permissions.setAuto(true);

  if (args[0] === 'auth') {
    try {
      await authCmd(args.slice(1));
      process.exit(0);
    } catch (err) {
      console.error('Error: ' + (err && err.message ? err.message : String(err)));
      process.exit(1);
    }
  }

  if (args.includes('--version') || args.includes('-v')) {
    console.log(`loom-code v${VERSION}`);
    process.exit(0);
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log('loom - AI coding agent for the terminal');
    console.log('Usage: loom [options] [prompt...]');
    console.log('  loom                    Start interactive TUI session');
    console.log('  loom "prompt"           Start with initial prompt');
    console.log('  loom -p "query"         Run one-shot, print result, exit');
    console.log('  loom --basic            Use basic line-mode REPL (no TUI)');
    console.log('  loom --auto             Auto-approve permission prompts');
    console.log('  loom acp                ACP server (JSON-RPC over stdio, for editor plugins)');
    console.log('  loom web                Browser interface (HTTP server, opens the browser)');
    console.log('  loom attach <url>       Attach the terminal to a running `loom web` server');
    console.log('  loom auth               Sign in to a provider (OAuth or API key)');
    console.log('  loom auth list          List stored credentials');
    console.log('  loom add mcp <spec>     Add an MCP server (same syntax as /mcp add)');
    console.log('  loom add connector <spec>  Add a connector (preset like supabase, or one-liner)');
    console.log('  loom -s, --session <id> Resume a saved session');
    console.log('  loom -c, --continue     Continue the last session in this project');
    console.log('  loom --version           Show version');
    console.log('  loom --help              Show this help');
    process.exit(0);
  }

  const sIndex = args.findIndex((a) => a === '-s' || a === '--session');
  const continueMode = args.includes('-c') || args.includes('--continue');
  const sessionId = sIndex !== -1 ? args[sIndex + 1] : (continueMode ? (latestSession()?.id || null) : null);

  // loom graph [open] — memory graph subcommand.
  //   loom graph         rebuild + print the graph as text, exit
  //   loom graph open    serve the browser graph view and open it
  if (args[0] === 'graph') {
    const open = args[1] === 'open' || args[1] === '--open';
    await cli.cmdGraph(open ? ['open'] : []);
    if (!open) process.exit(0);
    return;
  }

  // loom add mcp <name> [--] <command> [args...] — register an MCP server from
  // the shell with the same one-liner syntax as /mcp add (quote paths with
  // spaces; -e KEY=V for env). Exits 0 on success.
  if (args[0] === 'add' && args[1] === 'mcp') {
    const spec = args.slice(2);
    if (!spec.length) {
      console.log('Usage: loom add mcp [-e KEY=V] <name> [--] <command> [args...]');
      console.log('Example: loom add mcp fetch -- npx -y mcp-server-fetch');
      process.exit(1);
    }
    const { mcpAddLineCmd } = require('./plugin-cmd');
    const msg = mcpAddLineCmd(spec.join(' '));
    const ok = typeof msg === 'string' && msg.startsWith('Added');
    console.log(ok ? msg : 'Error: ' + msg);
    process.exit(ok ? 0 : 1);
  }

  // loom add connector <spec> — same engine as /connectors add. A preset name
  // (supabase, nextjs, railway, vercel, netlify, cloudflare) expands with
  // -e KEY=V flags; anything else is the generic one-liner form. Exits 0 on
  // success.
  if (args[0] === 'add' && (args[1] === 'connector' || args[1] === 'connectors')) {
    const spec = args.slice(2);
    if (!spec.length) {
      const { CONNECTOR_PRESETS } = require('../mcp/connector-presets');
      console.log('Usage: loom add connector <preset> [-e KEY=V]...');
      console.log('   or: loom add connector [-e KEY=V] <name> [--] <command> [args...]');
      console.log('Presets: ' + CONNECTOR_PRESETS.map(p => p.id).join(', '));
      console.log('Example: loom add connector supabase -e SUPABASE_ACCESS_TOKEN=xxx');
      process.exit(1);
    }
    const { connectorAddLineCmd } = require('./plugin-cmd');
    const msg = connectorAddLineCmd(spec.join(' '));
    const ok = typeof msg === 'string' && msg.startsWith('Added');
    console.log(ok ? msg : 'Error: ' + msg);
    process.exit(ok ? 0 : 1);
  }

  if (sessionId) {
    const data = loadSession(sessionId);
    if (!data) {
      console.error('Session not found: ' + sessionId);
      process.exit(1);
    }
    if (!data.messages || !data.messages.length) {
      console.error('Session is empty: ' + (data.title || sessionId));
      process.exit(1);
    }
    console.log(`Resuming session ${sessionId} (${data.messages.length} messages)`);
    cli.initialSession = data;
  } else if (continueMode) {
    console.log('No saved sessions in this project yet - starting a new one.');
  }

  process.on('SIGINT', () => {
    if (cli.session) {
      const res = saveSession(cli.session);
      if (res.file) {
        console.log('\nSession saved: ' + res.id);
        console.log('Resume with: loom -s ' + res.id);
      }
    }
    process.exit(0);
  });
  defaultMcpInstall();

  const promptArgs = args.filter((a, i) => !a.startsWith('-') && (sIndex === -1 || i !== sIndex + 1));

  if (printMode) {
    await cli.headless(promptArgs.join(' '));
    return;
  }

  if ((args.includes('--tui') || (!args.includes('--basic') && process.stdin.isTTY))) {
    const canRaw = process.stdin.isTTY && typeof process.stdin.setRawMode === 'function';
    // Fast path: when this process is ALREADY bun (launched via bin/loom-bun.js),
    // import the TUI in-process — no spawn, no second console-mode negotiation.
    const underBun = typeof Bun !== 'undefined' && !!process.versions.bun;
    if (underBun && canRaw) {
      try {
        const tuiModule = '../tui-open.tsx';
        await import(tuiModule);
        return;
      } catch (err) {
        console.error('[loom] TUI failed: ' + (err && err.message ? err.message : err));
      }
    }
    if (canRaw) {
      // Launch new OpenTUI TUI via bun
      const bunPath = findBun();
      const tuiEntry = path.join(__dirname, '..', 'tui-open.tsx');
      if (bunPath && fs.existsSync(tuiEntry)) {
        const { spawnSync } = require('child_process');
        // The Solid JSX preloader is registered inside src/tui-preload.js
        // (passed as an ABSOLUTE --preload path), so bun starts directly in
        // the user's project directory. The old "start at the package root,
        // chdir to the project inside tui-open" dance froze the TUI after
        // the first frame (no repaints, no keyboard input) — see
        // bin/loom-bun.js.
        const pkgRoot = path.join(__dirname, '..', '..');
        const tuiPreload = path.join(pkgRoot, 'src', 'tui-preload.js');
        process.env.LOOM_START_CWD = process.cwd();
        process.env.LOOM_BIN_NAME = "loom";
        const tuiArgs = ['--preload', tuiPreload, tuiEntry];
        if (sessionId) tuiArgs.push('-s', sessionId);
        if (autoMode) tuiArgs.push('--auto');
        const prompt = promptArgs.join(' ');
        if (prompt) tuiArgs.push(...prompt.split(/\s+/));
        process.exit(spawnSync(bunPath, tuiArgs, { stdio: 'inherit', cwd: process.cwd(), env: process.env }).status ?? 0);
      }
      console.error('[loom] bun not found — full TUI requires bun (https://bun.sh/). Falling back to line-mode REPL.');
      console.error('[loom] Use --basic to skip this warning.\n');
    }
  }

  cli.initialPrompt = promptArgs.join(' ');
  await cli.start();
}

module.exports = { main, LoomCLI };