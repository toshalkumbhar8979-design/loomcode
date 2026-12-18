// Unit tests for the third-party plugin system (src/core/plugins.js) and its
// hooks/tools/MCP integration points.
process.env.LOOM_MCP_NO_WARM = '1';
process.env.LOOM_MEM_AUTO = '0';
import { test, expect, afterAll } from 'bun:test';
import os from 'os';
import fs from 'fs';
import path from 'path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-plugins-'));
const CFG = path.join(ROOT, 'cfg');
const PROJ = path.join(ROOT, 'proj');
const PREV_CONFIG = process.env.LOOM_CONFIG_DIR;

function writePlugin(root, folder, manifest, files = {}) {
  const dir = path.join(root, folder);
  fs.mkdirSync(dir, { recursive: true });
  if (manifest != null) {
    fs.writeFileSync(path.join(dir, 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2));
  }
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

function globalPlugin(folder, manifest, files) {
  return writePlugin(path.join(CFG, 'plugins'), folder, manifest, files);
}

function projectPlugin(folder, manifest, files) {
  return writePlugin(path.join(PROJ, '.loom', 'plugins'), folder, manifest, files);
}

const plugins = require('./plugins');

afterAll(() => {
  plugins.clearPluginCache();
  if (PREV_CONFIG === undefined) delete process.env.LOOM_CONFIG_DIR;
  else process.env.LOOM_CONFIG_DIR = PREV_CONFIG;
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
});

test('loadPlugins: discovers global + project plugins, overrides by id, validates manifests', () => {
  globalPlugin('weather', {
    name: 'weather', version: '1.0.0', description: 'Global weather',
    mcpServers: { forecast: { command: 'node', args: ['srv.js'] } },
  }, {
    'index.js': `module.exports = { tools: { forecast: { description: 'Global forecast', parameters: { city: { type: 'string' } }, execute: (p) => 'g:' + p.city } } };`,
  });
  projectPlugin('weather-proj', {
    name: 'weather', version: '2.0.0', description: 'Project weather',
    hooks: { preToolUse: 'node hook.js' },
  }, {
    'index.js': `module.exports = { tools: [{ name: 'forecast', description: 'Project forecast', parameters: { type: 'object', properties: { city: { type: 'string', required: true } } }, execute: (p) => 'p:' + p.city }], hooks: { preToolUse: (payload) => payload.tool === 'bash' ? { decision: 'deny', reason: 'no shell' } : { additionalContext: 'saw ' + payload.tool } } };`,
  });
  globalPlugin('disabled', { name: 'disabled', enabled: false }, {
    'index.js': `module.exports = { tools: [{ name: 'nope', execute: () => 'no' }] };`,
  });
  globalPlugin('broken-json', '{ not valid json');
  globalPlugin('bad-tool', { name: 'bad-tool' }, {
    'index.js': `module.exports = { tools: [{ name: 'bad tool', execute: () => 'x' }, { name: 'noexec' }], mcpServers: { 'bad name': { command: 'x' }, nocmd: {} } };`,
  });
  globalPlugin('pkg-loom', null, {
    'package.json': JSON.stringify({ name: 'pkg-loom', version: '0.1.0', main: 'lib.js', loom: { description: 'from package', main: 'lib.js' } }),
    'lib.js': `module.exports = { tools: ['tool'].reduce((o, n) => { o[n] = { execute: () => 'ok' }; return o; }, {}) };`,
  });
  globalPlugin('bare-index', null, {
    'index.js': `module.exports = { hooks: { stop: () => {} } };`,
  });

  const res = plugins.loadPlugins({ cwd: PROJ, configDir: CFG });
  const byId = Object.fromEntries(res.plugins.map((p) => [p.id, p]));
  expect(byId.weather.scope).toBe('project');
  expect(byId.weather.version).toBe('2.0.0');
  expect(byId.weather.dir.replace(/\\/g, '/')).toContain('/.loom/plugins/weather-proj');
  expect(byId.disabled.enabled).toBe(false);
  expect(byId.disabled.tools).toEqual([]);
  expect('broken-json' in byId).toBe(false);
  expect(res.errors.some((e) => e.plugin === 'broken-json' && /JSON|json/.test(e.error))).toBe(true);
  expect(res.errors.some((e) => e.plugin === 'bad-tool' && /invalid tool name/.test(e.error))).toBe(true);
  expect(res.errors.some((e) => e.plugin === 'bad-tool' && /missing an execute/.test(e.error))).toBe(true);
  expect(res.errors.some((e) => e.plugin === 'bad-tool' && /invalid MCP server name/.test(e.error))).toBe(true);
  expect(res.errors.some((e) => e.plugin === 'bad-tool' && /missing command/.test(e.error))).toBe(true);
  expect(byId['pkg-loom'].description).toBe('from package');
  expect(byId['pkg-loom'].tools[0].name).toBe('plugin__pkg-loom__tool');
  expect(byId['bare-index'].commandHooks).toEqual({});
  // Project plugin with the same id replaces the global plugin entirely.
  expect(byId.weather.mcpServers).toEqual({});
  expect(byId.weather.commandHooks).toEqual({ preToolUse: ['node hook.js'] });
});

test('plugin tools: definitions, namespacing, execution results and error wrapping', async () => {
  const dir = globalPlugin('calc', { name: 'calc', version: '1.2.3', description: 'Math' }, {
    'index.js': `module.exports = { tools: {
      add: { description: 'Add numbers', parameters: { a: { type: 'number', required: true }, b: { type: 'number', required: true } }, async execute(p, ctx) { return String(p.a + p.b) + ':' + ctx.plugin.id + ':' + ctx.cwd; } },
      info: { execute: () => ({ answer: 42 }) },
      fail: { execute: () => ({ error: 'nope' }) },
      thrower: { execute: () => { throw new Error('kaput'); } },
      empty: { execute: () => null },
    } };`,
  });
  expect(dir).toBeTruthy();
  const opts = { cwd: PROJ, configDir: CFG };
  const defs = plugins.getPluginToolDefinitions(opts);
  const add = defs.find((d) => d.name === 'plugin__calc__add');
  expect(add.description).toContain('Add numbers');
  expect(add.description).toContain('plugin tool');
  expect(add.input_schema.type).toBe('object');
  expect(add.input_schema.properties.a.type).toBe('number');
  const info = defs.find((d) => d.name === 'plugin__calc__info');
  expect(info.input_schema.properties).toEqual({});

  process.env.LOOM_CONFIG_DIR = CFG;
  expect(await plugins.executePluginTool('plugin__calc__add', { a: 2, b: 3 }, { cwd: PROJ })).toBe('5:calc:' + PROJ);
  expect(await plugins.executePluginTool('plugin__calc__info', {}, {})).toContain('"answer": 42');
  expect(await plugins.executePluginTool('plugin__calc__fail', {}, {})).toEqual({ error: 'nope' });
  expect(await plugins.executePluginTool('plugin__calc__thrower', {}, {})).toEqual({ error: 'kaput' });
  expect(await plugins.executePluginTool('plugin__calc__empty', {}, {})).toBe('');
  expect(await plugins.executePluginTool('plugin__calc__missing', {}, {})).toEqual({ error: 'Unknown plugin tool: plugin__calc__missing' });
});

test('plugin functions hooks: deny, additionalContext, non-blockable and failure semantics', async () => {
  globalPlugin('hooky', {
    name: 'hooky',
    hooks: { postToolUse: ['node hook-cmd.js'] },
  }, {
    'hook-cmd.js': `console.log(JSON.stringify({ additionalContext: 'cmd-context' }));`,
    'index.js': `module.exports = { hooks: {
      preToolUse: (payload) => payload.tool === 'bash' ? { decision: 'deny', reason: 'plugin says no' } : { additionalContext: 'pre-' + payload.tool },
      userPromptSubmit: () => 'keep it short',
      stop: () => ({ decision: 'deny', reason: 'ignored on stop' }),
      postToolUse: (payload) => payload.tool === 'read' ? { hookSpecificOutput: { additionalContext: 'post-read' } } : null,
    } };`,
  });
  const opts = { cwd: PROJ, configDir: CFG };
  const denied = await plugins.runPluginHooks('preToolUse', { tool: 'bash', input: {} }, opts);
  expect(denied.blocked).toBe(true);
  expect(denied.reason).toBe('plugin says no');
  expect(denied.ran).toBe(true);

  const allowed = await plugins.runPluginHooks('preToolUse', { tool: 'grep' }, opts);
  expect(allowed.blocked).toBe(false);
  expect(allowed.ran).toBe(true);
  expect(allowed.additionalContext).toContain('pre-grep');
  expect(allowed.additionalContext).toContain('saw grep');

  const stop = await plugins.runPluginHooks('stop', { reason: 'end' }, opts);
  expect(stop.blocked).toBe(false);
  expect(stop.ran).toBe(true);

  const ctxPrompt = await plugins.runPluginHooks('userPromptSubmit', { prompt: 'x' }, opts);
  expect(ctxPrompt.blocked).toBe(false);
  expect(ctxPrompt.additionalContext).toBe('keep it short');

  const post = await plugins.runPluginHooks('postToolUse', { tool: 'read' }, opts);
  expect(post.additionalContext).toBe('post-read');

  // Failure and explicit-block behavior in an isolated plugin set.
  const errCfg = path.join(ROOT, 'error-cfg');
  const errProj = path.join(ROOT, 'error-proj');
  writePlugin(path.join(errCfg, 'plugins'), 'hookthrow', { name: 'hookthrow' }, {
    'index.js': `module.exports = { hooks: { preToolUse: () => { throw new Error('broken guard'); }, stop: () => { throw new Error('ignored'); } } };`,
  });
  writePlugin(path.join(errCfg, 'plugins'), 'hookblock2', { name: 'hookblock2' }, {
    'index.js': `module.exports = { hooks: { userPromptSubmit: () => ({ blocked: true, message: 'nope2' }) } };`,
  });
  const errOpts = { cwd: errProj, configDir: errCfg };
  const thrown = await plugins.runPluginHooks('preToolUse', { tool: 'read' }, errOpts);
  expect(thrown.blocked).toBe(true);
  expect(thrown.reason).toContain('broken guard');
  const errStop = await plugins.runPluginHooks('stop', { reason: 'end' }, errOpts);
  expect(errStop.blocked).toBe(false);
  expect(errStop.ran).toBe(true);
  const blocked2 = await plugins.runPluginHooks('userPromptSubmit', { prompt: 'x' }, errOpts);
  expect(blocked2.blocked).toBe(true);
  expect(blocked2.reason).toBe('nope2');

  const cmds = plugins.getPluginHookCommands('postToolUse', opts);
  expect(cmds).toEqual([{ command: 'node hook-cmd.js', cwd: expect.any(String), pluginId: 'hooky' }]);
});

test('plugin hooks integrate with hooks.runHook (in-process + manifest command)', async () => {
  const hookCfg = path.join(ROOT, 'run-hook-cfg');
  const hookProj = path.join(ROOT, 'run-hook-proj');
  fs.mkdirSync(hookProj, { recursive: true });
  writePlugin(path.join(hookCfg, 'plugins'), 'guard', {
    name: 'guard',
    hooks: { preToolUse: 'node guard.js', postToolUse: 'node post.js' },
  }, {
    'guard.js': `console.log(JSON.stringify({ decision: 'deny', reason: 'manifest guard' }));`,
    'post.js': `console.log(JSON.stringify({ additionalContext: 'manifest post' }));`,
    'index.js': `module.exports = { hooks: { postToolUse: () => ({ additionalContext: 'fn post' }) } };`,
  });
  process.env.LOOM_CONFIG_DIR = hookCfg;
  const prevCwd = process.cwd();
  process.chdir(hookProj);
  try {
    const hooks = require('./hooks');
    const denied = await hooks.runHook('preToolUse', { tool: 'bash', input: {} });
    expect(denied.blocked).toBe(true);
    expect(denied.reason).toBe('manifest guard');
    const allowed = await hooks.runHook('postToolUse', { tool: 'read', input: {} });
    expect(allowed.blocked).toBe(false);
    expect(allowed.ran).toBe(true);
    expect(allowed.additionalContext).toContain('fn post');
    expect(allowed.additionalContext).toContain('manifest post');
  } finally {
    process.chdir(prevCwd);
  }
});

test('plugin MCP servers merge with mcp.json and user config wins', () => {
  const mcpCfg = path.join(ROOT, 'mcp-cfg');
  writePlugin(path.join(mcpCfg, 'plugins'), 'mcp-plugin', {
    name: 'mcp-plugin',
    mcpServers: { plugin_srv: { command: 'node', args: ['plugin.js'], env: { A: 1 } }, shared: { command: 'plugin-shared' } },
  }, {
    'index.js': `module.exports = { mcp: { export_srv: { command: 'bun', args: ['x.js'], enabled: false }, shared: { command: 'export-shared' } } };`,
  });
  fs.writeFileSync(path.join(mcpCfg, 'mcp.json'), JSON.stringify({
    servers: { shared: { name: 'shared', command: 'user-shared', args: [], enabled: true } },
    seeded: true,
  }));
  process.env.LOOM_CONFIG_DIR = mcpCfg;
  const merged = plugins.getPluginMcpServers({ cwd: ROOT, configDir: mcpCfg });
  expect(merged.plugin_srv).toEqual({ command: 'node', args: ['plugin.js'], env: { A: '1' }, enabled: true });
  expect(merged.export_srv).toEqual({ command: 'bun', args: ['x.js'], enabled: false });
  expect(merged.shared.command).toBe('export-shared');

  const mgr = require('../mcp/mcp-manager');
  const loaded = mgr.loadServers();
  expect(loaded.seeded).toBe(true);
  expect(loaded.servers.shared.command).toBe('user-shared');
  expect(loaded.servers.plugin_srv.command).toBe('node');
  expect(loaded.servers.export_srv.command).toBe('bun');
  expect(mgr.listServers().some((s) => s.name === 'plugin_srv')).toBe(true);
});

test('tools + permissions integration: plugin tools are exposed, gated and namespaced', async () => {
  const tools = require('../tools');
  process.env.LOOM_CONFIG_DIR = CFG;
  const defs = tools.getToolDefinitions('build');
  expect(defs.some((d) => d.name === 'plugin__weather__forecast')).toBe(true);
  expect(tools.getToolDefinitions('plan').some((d) => d.name.startsWith('plugin__'))).toBe(false);
  const all = await tools.getAllToolDefinitions('build');
  expect(all.some((d) => d.name === 'plugin__weather__forecast')).toBe(true);
  const out = await tools.executeTool('plugin__weather__forecast', { city: 'Oslo' }, 'build', { cwd: PROJ });
  expect(out.result).toBe('p:Oslo');
  const blocked = await tools.executeTool('plugin__weather__forecast', { city: 'Oslo' }, 'plan', { cwd: PROJ });
  expect(blocked.error).toContain('Blocked in plan mode');
  const unknown = await tools.executeTool('plugin__weather__nope', {}, 'build', { cwd: PROJ });
  expect(unknown.error).toContain('Unknown plugin tool');

  const { PermissionManager, PERMISSION_KEYS } = require('./permissions');
  expect(PERMISSION_KEYS).toContain('plugin');
  const p = new PermissionManager();
  p.loadConfig({ permission: { plugin: { 'plugin__weather__forecast': 'allow' } } });
  expect(p.resolve('plugin__weather__forecast', 'plugin__weather__forecast')).toBe('allow');
  expect(p.resolve('plugin__weather__other', 'plugin__weather__other')).toBe('ask');
  expect(p.permissionArg('plugin__weather__forecast', {})).toBe('plugin__weather__forecast');
  const pDefault = new PermissionManager();
  expect(pDefault.resolve('plugin__weather__forecast', 'plugin__weather__forecast')).toBe('ask');
  const text = plugins.formatPluginsText({ cwd: PROJ, configDir: CFG });
  expect(text).toContain('weather');
  expect(text).toContain('Plugin errors');
});
