// Third-party plugin loader. Plugins are directories discovered in:
//   1. the global plugin directory (~/.loom/plugins or $LOOM_CONFIG_DIR/plugins)
//   2. the project plugin directory (<cwd>/.loom/plugins)
//
// Project plugins override global plugins with the same id. Each plugin folder
// may contain a `plugin.json` manifest (or a `package.json` with a `loom`
// section, or just an `index.js`). A manifest looks like:
//
//   {
//     "name": "my-plugin",
//     "version": "1.0.0",
//     "description": "...",
//     "main": "index.js",
//     "hooks": { "preToolUse": "node hooks/guard.js" },
//     "mcpServers": { "weather": { "command": "node", "args": ["server.js"] } }
//   }
//
// The entry module exports `tools` (array or object map), `hooks` (async
// functions keyed by hook event), and/or `mcpServers` (alias `mcp`). Tools are
// namespaced as `plugin__<pluginId>__<toolName>` and gated by the `plugin`
// permission key (ask by default).
const fs = require('fs');
const path = require('path');
const os = require('os');

const HOOK_NAMES = new Set(['preToolUse', 'postToolUse', 'stop', 'userPromptSubmit', 'subagentStop']);
const BLOCKABLE_HOOKS = new Set(['preToolUse', 'userPromptSubmit']);
const PLUGIN_HOOK_TIMEOUT_MS = 10000;
const PLUGIN_PREFIX = 'plugin__';

/** @type {Set<string>} */
const loadedEntryFiles = new Set();

/** @typedef {{name: string, description: string, parameters: Record<string, any>, execute: function(Record<string, any>, any): any}} PluginTool */
/** @typedef {{command: string, args: string[], env?: Record<string, string>, enabled: boolean}} PluginMcpServer */
/** @typedef {{id: string, name: string, version: string, description: string, dir: string, scope: string, enabled: boolean, entry: string|null, tools: Array<PluginTool>, hooks: Record<string, Array<function(any, any): any>>, commandHooks: Record<string, string[]>, mcpServers: Record<string, PluginMcpServer>}} LoadedPlugin */
/** @typedef {{plugins: Array<LoadedPlugin>, errors: Array<{plugin: string, error: string}>}} PluginLoadResult */

/**
 * @param {string} value
 * @returns {string}
 */
function cleanValue(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * @param {string} value
 * @param {RegExp} re
 * @returns {boolean}
 */
function validName(value, re) {
  return re.test(value);
}

/**
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {string} [opts.configDir]
 * @returns {Array<{dir: string, scope: string}>}
 */
function pluginRoots(opts) {
  const cwd = path.resolve((opts && opts.cwd) || process.cwd());
  const configDir = path.resolve((opts && opts.configDir) || process.env.LOOM_CONFIG_DIR || path.join(os.homedir(), '.loom'));
  const roots = [{ dir: path.join(configDir, 'plugins'), scope: 'global' }];
  const projectDir = path.join(cwd, '.loom', 'plugins');
  if (path.resolve(projectDir) !== path.resolve(roots[0].dir)) roots.push({ dir: projectDir, scope: 'project' });
  return roots;
}

/**
 * @param {string} dir
 * @returns {Record<string, any>|null}
 */
function readJsonFile(dir) {
  const file = path.join(dir, 'plugin.json');
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('plugin.json must contain a JSON object');
  }
  return /** @type {Record<string, any>} */ (parsed);
}

/**
 * @param {string} dir
 * @returns {{manifest: Record<string, any>, manifestFile: string|null}}
 */
function readManifest(dir) {
  const primary = readJsonFile(dir);
  if (primary) return { manifest: primary, manifestFile: 'plugin.json' };
  const pkgFile = path.join(dir, 'package.json');
  if (fs.existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      if (pkg && typeof pkg === 'object' && !Array.isArray(pkg) && pkg.loom && typeof pkg.loom === 'object') {
        return { manifest: { ...pkg, ...pkg.loom }, manifestFile: 'package.json' };
      }
    } catch {}
  }
  if (fs.existsSync(path.join(dir, 'index.js'))) return { manifest: {}, manifestFile: null };
  if (fs.existsSync(path.join(dir, 'index.cjs'))) return { manifest: {}, manifestFile: null };
  throw new Error('missing plugin.json, package.json loom manifest, or index.js');
}

/**
 * @param {unknown} raw
 * @param {string} pluginId
 * @returns {{tools: Array<PluginTool>, errors: Array<string>}}
 */
function normalizeTools(raw, pluginId) {
  /** @type {Array<PluginTool>} */
  const tools = [];
  /** @type {Array<string>} */
  const errors = [];
  if (!raw) return { tools, errors };
  /** @type {Array<[string, any]>} */
  let entries = [];
  if (Array.isArray(raw)) {
    entries = raw.map((t) => [t && typeof t === 'object' ? cleanValue(t.name) : '', t]);
  } else if (raw && typeof raw === 'object') {
    entries = Object.entries(raw).map(([name, def]) => [name, def]);
  } else {
    errors.push('exports.tools must be an array or object map');
    return { tools, errors };
  }
  for (const [keyName, rawDef] of entries) {
    const def = rawDef && typeof rawDef === 'object' ? /** @type {Record<string, any>} */ (rawDef) : {};
    const localName = cleanValue(def.name || keyName);
    if (!validName(localName, /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/) || localName.includes('__')) {
      errors.push('invalid tool name "' + localName + '" (use letters, digits, - and single _; no __)');
      continue;
    }
    const execute = def.execute || def.handler || def.run;
    if (typeof execute !== 'function') {
      errors.push('tool "' + localName + '" is missing an execute(params, ctx) function');
      continue;
    }
    const rawParams = def.parameters || def.inputSchema || def.input_schema || { type: 'object', properties: {} };
    const parameters = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
      ? /** @type {Record<string, any>} */ (rawParams)
      : { type: 'object', properties: {} };
    tools.push({
      name: PLUGIN_PREFIX + pluginId + '__' + localName,
      description: cleanValue(def.description) || ('Plugin tool ' + pluginId + ':' + localName),
      parameters,
      execute,
    });
  }
  return { tools, errors };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, Array<function(any, any): any>>}
 */
function normalizeHookFunctions(raw) {
  /** @type {Record<string, Array<function(any, any): any>>} */
  const hooks = {};
  if (!raw || typeof raw !== 'object') return hooks;
  for (const [name, value] of Object.entries(raw)) {
    if (!HOOK_NAMES.has(name)) continue;
    const list = Array.isArray(value) ? value : [value];
    for (const fn of list) {
      if (typeof fn !== 'function') continue;
      (hooks[name] || (hooks[name] = [])).push(fn);
    }
  }
  return hooks;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, string[]>}
 */
function normalizeCommandHooks(raw) {
  /** @type {Record<string, string[]>} */
  const hooks = {};
  if (!raw || typeof raw !== 'object') return hooks;
  for (const [name, value] of Object.entries(raw)) {
    if (!HOOK_NAMES.has(name)) continue;
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      const command = typeof item === 'string'
        ? cleanValue(item)
        : (item && typeof item === 'object' && typeof item.command === 'string' ? cleanValue(item.command) : '');
      if (!command) continue;
      (hooks[name] || (hooks[name] = [])).push(command);
    }
  }
  return hooks;
}

/**
 * @param {unknown} raw
 * @param {Array<{plugin: string, error: string}>} errors
 * @param {string} pluginId
 * @returns {Record<string, PluginMcpServer>}
 */
function normalizeMcpServers(raw, errors, pluginId) {
  /** @type {Record<string, PluginMcpServer>} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [name, rawCfg] of Object.entries(raw)) {
    if (!validName(name, /^[A-Za-z0-9_-]+$/) || name.includes('__')) {
      errors.push({ plugin: pluginId, error: 'invalid MCP server name "' + name + '"' });
      continue;
    }
    if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
      errors.push({ plugin: pluginId, error: 'MCP server "' + name + '" must be an object' });
      continue;
    }
    const cfg = /** @type {Record<string, any>} */ (rawCfg);
    if (cfg.enabled === false) {
      out[name] = { command: cleanValue(cfg.command), args: Array.isArray(cfg.args) ? cfg.args.map(String) : [], enabled: false };
      continue;
    }
    const command = cleanValue(cfg.command);
    if (!command) {
      errors.push({ plugin: pluginId, error: 'MCP server "' + name + '" is missing command' });
      continue;
    }
    /** @type {PluginMcpServer} */
    const server = {
      command,
      args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
      enabled: cfg.enabled !== false,
    };
    if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) {
      /** @type {Record<string, string>} */
      const env = {};
      for (const [k, v] of Object.entries(cfg.env)) env[k] = String(v == null ? '' : v);
      if (Object.keys(env).length) server.env = env;
    }
    out[name] = server;
  }
  return out;
}

/**
 * @param {string} dir
 * @param {string} main
 * @returns {string}
 */
function resolveEntry(dir, main) {
  const entry = path.resolve(dir, main);
  const rel = path.relative(dir, entry);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('main entry must stay inside the plugin directory');
  }
  return entry;
}

/**
 * Load all discovered plugins from global and project plugin directories.
 * Broken plugins are reported in `errors` instead of aborting discovery.
 * @param {{cwd?: string, configDir?: string}} [opts]
 * @returns {PluginLoadResult}
 */
function loadPlugins(opts) {
  const roots = pluginRoots(opts);
  /** @type {Array<LoadedPlugin>} */
  let plugins = [];
  /** @type {Array<{plugin: string, error: string}>} */
  const errors = [];
  const byId = new Map();

  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
      const dir = path.join(root.dir, dirent.name);
      let manifest = {};
      try {
        const read = readManifest(dir);
        manifest = read.manifest;
      } catch (e) {
        errors.push({ plugin: dirent.name, error: e && e.message ? e.message : String(e) });
        continue;
      }
      const rawId = cleanValue(manifest.id || manifest.name || dirent.name);
      if (!validName(rawId, /^[A-Za-z0-9][A-Za-z0-9_-]*$/) || rawId.includes('__')) {
        errors.push({ plugin: dirent.name, error: 'invalid plugin id "' + rawId + '"' });
        continue;
      }
      const enabled = manifest.enabled !== false;
      /** @type {LoadedPlugin} */
      const plugin = {
        id: rawId,
        name: cleanValue(manifest.name) || rawId,
        version: cleanValue(manifest.version),
        description: cleanValue(manifest.description),
        dir,
        scope: root.scope,
        enabled,
        entry: null,
        tools: [],
        hooks: {},
        commandHooks: normalizeCommandHooks(manifest.hooks),
        mcpServers: {},
      };
      let exported = {};
      if (enabled) {
        const main = cleanValue(manifest.main) || (fs.existsSync(path.join(dir, 'index.js')) ? 'index.js' : (fs.existsSync(path.join(dir, 'index.cjs')) ? 'index.cjs' : ''));
        if (main) {
          try {
            const entry = resolveEntry(dir, main);
            if (!fs.existsSync(entry)) throw new Error('main entry not found: ' + main);
            plugin.entry = entry;
            loadedEntryFiles.add(entry);
            let mod = require(entry);
            if (mod && typeof mod === 'object' && mod.__esModule && mod.default) mod = mod.default;
            if (typeof mod === 'function') mod = mod({ pluginId: rawId, dir, scope: root.scope });
            if (mod && typeof mod.then === 'function') throw new Error('async plugin entry modules are not supported');
            if (mod && typeof mod === 'object') exported = /** @type {Record<string, any>} */ (mod);
          } catch (e) {
            errors.push({ plugin: rawId, error: e && e.message ? e.message : String(e) });
          }
        }
        const normalized = normalizeTools(exported.tools, rawId);
        plugin.tools = normalized.tools;
        for (const err of normalized.errors) errors.push({ plugin: rawId, error: err });
        plugin.hooks = normalizeHookFunctions(exported.hooks);
        plugin.mcpServers = normalizeMcpServers(exported.mcpServers || exported.mcp, errors, rawId);
      }
      for (const [name, cfg] of Object.entries(normalizeMcpServers(manifest.mcpServers || manifest.mcp, errors, rawId))) {
        if (!plugin.mcpServers[name]) plugin.mcpServers[name] = cfg;
      }
      if (byId.has(rawId)) {
        const oldIndex = plugins.findIndex((p) => p.id === rawId);
        if (oldIndex >= 0) plugins.splice(oldIndex, 1);
      }
      byId.set(rawId, plugin);
      plugins.push(plugin);
    }
  }
  return { plugins, errors };
}

/** Reload plugin entry files on the next load (development/CLI reload). */
function clearPluginCache() {
  for (const file of loadedEntryFiles) {
    try { delete require.cache[require.resolve(file)]; } catch {}
  }
  loadedEntryFiles.clear();
}

/**
 * @returns {Array<PluginTool>}
 */
function listPluginTools(opts) {
  /** @type {Array<PluginTool>} */
  const out = [];
  const seen = new Set();
  for (const p of loadPlugins(opts).plugins) {
    if (!p.enabled) continue;
    for (const t of p.tools) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      out.push(t);
    }
  }
  return out;
}

/**
 * Provider-ready tool definitions for all enabled plugins (build mode).
 * @param {{cwd?: string, configDir?: string}} [opts]
 * @returns {Array<{name: string, description: string, input_schema: Record<string, any>}>}
 */
function getPluginToolDefinitions(opts) {
  return listPluginTools(opts).map((t) => ({
    name: t.name,
    description: t.description + ' (plugin tool)',
    input_schema: { type: 'object', ...(t.parameters && t.parameters.type === 'object' ? t.parameters : { properties: t.parameters || {} }) },
  }));
}

/**
 * Execute a namespaced plugin tool by full name.
 * @param {string} fullName
 * @param {Record<string, any>} params
 * @param {any} ctx
 * @returns {Promise<string|{result?: any, error?: string}>}
 */
async function executePluginTool(fullName, params, ctx) {
  if (typeof fullName !== 'string' || !fullName.startsWith(PLUGIN_PREFIX)) return { error: 'Malformed plugin tool name: ' + fullName };
  const rest = fullName.slice(PLUGIN_PREFIX.length);
  const pluginId = rest.split('__')[0];
  const opts = { cwd: (ctx && ctx.cwd) || process.cwd(), configDir: process.env.LOOM_CONFIG_DIR };
  const tool = listPluginTools(opts).find((t) => t.name === fullName);
  if (!tool || !pluginId) return { error: 'Unknown plugin tool: ' + fullName };
  const plugins = loadPlugins(opts).plugins;
  const plugin = plugins.find((p) => p.id === pluginId);
  try {
    const value = await tool.execute(params || {}, {
      ...(ctx && typeof ctx === 'object' ? ctx : {}),
      plugin: plugin ? { id: plugin.id, name: plugin.name, dir: plugin.dir } : { id: pluginId },
    });
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object') {
      if (value.error != null && !Array.isArray(value.error)) return { error: String(value.error) };
      if (Object.prototype.hasOwnProperty.call(value, 'result')) {
        const r = value.result;
        return typeof r === 'string' ? r : JSON.stringify(r, null, 2);
      }
      try { return JSON.stringify(value, null, 2); } catch { return String(value); }
    }
    return String(value);
  } catch (e) {
    return { error: e && e.message ? e.message : String(e) };
  }
}

/**
 * All enabled plugin-provided MCP server configs (global then project; later
 * plugin definitions win among plugins, user mcp.json still wins overall).
 * @param {{cwd?: string, configDir?: string}} [opts]
 * @returns {Record<string, PluginMcpServer>}
 */
function getPluginMcpServers(opts) {
  /** @type {Record<string, PluginMcpServer>} */
  const out = {};
  for (const p of loadPlugins(opts).plugins) {
    if (!p.enabled) continue;
    for (const [name, cfg] of Object.entries(p.mcpServers)) out[name] = { ...cfg };
  }
  return out;
}

/**
 * Manifest shell-command hooks for one event (executed by hooks.runHook).
 * @param {string} name
 * @param {{cwd?: string, configDir?: string}} [opts]
 * @returns {Array<{command: string, cwd: string, pluginId: string}>}
 */
function getPluginHookCommands(name, opts) {
  const out = [];
  if (!HOOK_NAMES.has(name)) return out;
  for (const p of loadPlugins(opts).plugins) {
    if (!p.enabled) continue;
    for (const command of p.commandHooks[name] || []) {
      out.push({ command, cwd: p.dir, pluginId: p.id });
    }
  }
  return out;
}

/**
 * @param {any} promise
 * @param {number} ms
 * @returns {Promise<any>}
 */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('plugin hook timed out after ' + Math.round(ms / 1000) + 's')), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/**
 * Run in-process plugin hook functions for one lifecycle event. Blockable
 * hooks (preToolUse/userPromptSubmit) fail closed on a thrown error/timeout.
 * @param {string} name
 * @param {Record<string, any>} payload
 * @param {{cwd?: string, configDir?: string}} [opts]
 * @returns {Promise<{blocked: boolean, reason?: string, ran: boolean, additionalContext?: string}>}
 */
async function runPluginHooks(name, payload, opts) {
  const result = { blocked: false, ran: false };
  if (!HOOK_NAMES.has(name)) return result;
  const blockable = BLOCKABLE_HOOKS.has(name);
  /** @type {string[]} */
  const contexts = [];
  let ran = false;
  let loaded;
  try { loaded = loadPlugins(opts); } catch { return result; }
  for (const plugin of loaded.plugins) {
    if (!plugin.enabled) continue;
    const handlers = plugin.hooks[name] || [];
    for (const handler of handlers) {
      ran = true;
      let value;
      try {
        value = await withTimeout(Promise.resolve().then(() => handler(payload, {
          plugin: { id: plugin.id, name: plugin.name, dir: plugin.dir },
          hook: name,
        })), PLUGIN_HOOK_TIMEOUT_MS);
      } catch (e) {
        const msg = 'Plugin hook "' + plugin.id + '" failed: ' + (e && e.message ? e.message : String(e));
        if (blockable) return { blocked: true, reason: msg, ran: true };
        continue;
      }
      if (value == null || typeof value === 'boolean') continue;
      if (typeof value === 'string') {
        if (value.trim()) contexts.push(value.trim());
        continue;
      }
      if (typeof value !== 'object') continue;
      const obj = /** @type {Record<string, any>} */ (value);
      const denied = obj.decision === 'deny' || obj.decision === 'block' || obj.blocked === true || obj.block === true;
      if (denied) {
        if (blockable) {
          return { blocked: true, reason: String(obj.reason || obj.message || ('Blocked by plugin "' + plugin.id + '"')), ran: true };
        }
        continue;
      }
      const ctxText = obj.additionalContext || (obj.hookSpecificOutput && obj.hookSpecificOutput.additionalContext);
      if (typeof ctxText === 'string' && ctxText.trim()) contexts.push(ctxText.trim());
    }
  }
  if (ran) result.ran = true;
  if (contexts.length) result.additionalContext = contexts.join('\n');
  return result;
}

/**
 * @param {object} [opts]
 * @returns {string}
 */
function formatPluginsText(opts) {
  const { plugins, errors } = loadPlugins(opts);
  const lines = [];
  if (!plugins.length) {
    lines.push('No plugins installed.');
  } else {
    lines.push('Plugins (' + plugins.length + '):');
    for (const p of plugins) {
      const state = p.enabled ? '' : ' [disabled]';
      const meta = [p.version ? 'v' + p.version : '', p.scope, p.dir].filter(Boolean).join(' · ');
      lines.push('- ' + p.id + state + (p.description ? ' — ' + p.description : '') + '\n  ' + meta);
      if (p.tools.length) lines.push('  tools: ' + p.tools.map((t) => t.name).join(', '));
      const hookNames = Array.from(new Set([...Object.keys(p.hooks), ...Object.keys(p.commandHooks)]));
      if (hookNames.length) lines.push('  hooks: ' + hookNames.join(', '));
      const mcpNames = Object.keys(p.mcpServers);
      if (mcpNames.length) lines.push('  mcp: ' + mcpNames.join(', '));
    }
  }
  if (errors.length) {
    lines.push('', 'Plugin errors (' + errors.length + '):');
    for (const err of errors) lines.push('- ' + err.plugin + ': ' + err.error);
  }
  return lines.join('\n');
}

module.exports = {
  PLUGIN_PREFIX,
  HOOK_NAMES,
  pluginRoots,
  loadPlugins,
  clearPluginCache,
  listPluginTools,
  getPluginToolDefinitions,
  executePluginTool,
  getPluginMcpServers,
  getPluginHookCommands,
  runPluginHooks,
  formatPluginsText,
};
