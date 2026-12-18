const fs = require('fs');
const path = require('path');
const os = require('os');

const LOOM_DIR = path.join(os.homedir(), '.loom');
const CONFIG_FILE = path.join(LOOM_DIR, 'config.json');
const GLOBAL_LOOM_MD = path.join(LOOM_DIR, 'LOOM.md');

// Re-evaluated on every call so tests/CI can point config elsewhere with
// LOOM_CONFIG_DIR; the exported LOOM_DIR/CONFIG_FILE constants keep the
// default for display purposes.
function loomDir() {
  return process.env.LOOM_CONFIG_DIR || LOOM_DIR;
}

function configFile() {
  return path.join(loomDir(), 'config.json');
}

const DEFAULTS = {
  provider: 'anthropic',
  model: {
    // claude-sonnet-4-20250514 was retired 2026-06-15 (404); Anthropic's
    // recommended replacement is claude-sonnet-5-5.
    anthropic: 'claude-sonnet-5-5',
    // Defaults must be IDs that exist on the LIVE provider APIs (verified
    // 2026-10-17): gpt-5-fast and meta/llama-3.1-8b-instruct returned 404,
    // anthropic/claude-sonnet-4 and moonshotai/kimi-k3-free are gone too.
    openai: 'gpt-5',
    nvidia: 'nvidia/nemotron-3-super-120b-a12b',
    google: 'gemini-2.5-flash',
    openrouter: 'anthropic/claude-sonnet-5.5',
    tokenrouter: 'z-ai/glm-5.3-free',
    local: 'llama3.2',
  },
  maxTokens: 16384,
  temperature: 0.3,
  // Reasoning effort: default | low | medium | high | xhigh | max | ultra.
  // Each provider clamps it to the active model's supported levels; default
  // leaves the provider/model effort unspecified.
  effortLevel: 'default',
  // Hard service-level limits. A stuck provider, tool, or child cannot hold a
  // production turn indefinitely.
  requestTimeoutMs: 600000,
  // Streaming watchdogs. Generous by default: reasoning models and cold local
  // servers routinely need minutes before the first token. The outer
  // requestTimeoutMs remains the hard ceiling.
  firstChunkTimeoutMs: 180000,
  idleTimeoutMs: 180000,
  toolTimeoutMs: 180000,
  subagentTimeoutMs: 900000,
  maxParallelTools: 8,
  // auto: hide optional/MCP tool schemas only when the full schema exceeds the
  // budget; search: always hide them behind tool_search; all: never hide.
  toolSchemaMode: 'auto',
  compactThreshold: 0.75,
  // Warm a structured summary in the background at this fraction of the
  // context window; 0/false disables it.
  compactBackgroundThreshold: 0.6,
  budgetLevel: 'auto', // free | cheap | best | auto (explicit picks)
  apiKeys: {},
  customEndpoints: {},
  customProviders: {},
  recentModels: [],
  skillDisabled: [],
  // OpenCode-style formatters / LSP. false = disabled (default). true = enable
  // all built-ins. object = built-ins + per-id overrides/customs.
  formatter: false,
  lsp: false,
  // Named OpenCode-style permission preset; custom config.permission rules
  // and saved session rules still take precedence over the profile.
  permissionProfile: 'balanced',
  // Append redacted tool-call and permission-policy events to
  // <cwd>/.loom/audit.jsonl. Set false (or /audit off) to disable.
  auditLog: true,
  baseUrls: {
    anthropic: 'https://api.anthropic.com',
    openai: 'https://api.openai.com/v1',
    nvidia: 'https://integrate.api.nvidia.com/v1',
    google: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    openrouter: 'https://openrouter.ai/api/v1',
    tokenrouter: 'https://api.tokenrouter.com/v1',
    local: 'http://localhost:11434/v1',
  },
};

function ensureLoomDir() {
  const dir = loomDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

// Deep-merge the nested maps (model/baseUrls/apiKeys/customEndpoints) so a
// config that customizes one provider keeps the defaults for every other one.
function mergeConfig(raw) {
  const out = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  for (const key of ['model', 'baseUrls', 'apiKeys', 'customEndpoints', 'customProviders']) {
    const base = DEFAULTS[key];
    const over = raw && typeof raw === 'object' ? raw[key] : null;
    if (base && typeof base === 'object' && !Array.isArray(base)) {
      out[key] = { ...base, ...(over && typeof over === 'object' ? over : {}) };
    }
  }
  return out;
}

function loadConfig() {
  ensureLoomDir();
  const file = configFile();
  if (fs.existsSync(file)) {
    try { fs.chmodSync(file, 0o600); } catch {}
    try {
      const raw = fs.readFileSync(file, 'utf8');
      return mergeConfig(JSON.parse(raw));
    } catch {
      return { ...DEFAULTS };
    }
  }
  return { ...DEFAULTS };
}

function saveConfig(config) {
  ensureLoomDir();
  const file = configFile();
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  try { fs.chmodSync(file, 0o600); } catch {}
}

// Explicitly configured keys win over ambient env vars. Otherwise a stale
// environment key silently shadows a freshly connected key and every request
// fails with a 401 even though the UI says the provider is connected.
function getApiKey(provider) {
  const config = loadConfig();
  const saved = config.apiKeys?.[provider];
  if (saved) return saved;
  try {
    const stored = require('../auth').getApiKey(provider);
    if (stored) return stored;
  } catch {}
  const { envNamesFor } = require('../providers/registry');
  for (const key of (envNamesFor(provider) || [])) {
    if (process.env[key]) return process.env[key];
  }
  return null;
}

function setApiKey(provider, key) {
  const config = loadConfig();
  config.apiKeys = config.apiKeys || {};
  config.apiKeys[provider] = key;
  saveConfig(config);
}

function resolveApiKey(provider) {
  const key = getApiKey(provider);
  if (!key) {
    throw new Error(
      `No API key found for ${provider}. Set the env variable or run: loom connect ${provider} <key>`
    );
  }
  return key;
}

/**
 * Resolve an accepted custom-provider definition. IDs use the same canonical
 * lowercase form as normalizeCustomProviders(), and built-in IDs are never
 * eligible to be shadowed by custom definitions.
 * @param {string} provider
 * @param {any=} config
 * @returns {{ baseUrl: string }|null}
 */
function customProviderConfig(provider, config) {
  const id = String(provider || '').trim().toLowerCase();
  if (!id) return null;
  let builtins = Object.keys(DEFAULTS.baseUrls || {});
  try {
    const providers = require('../providers');
    if (Array.isArray(providers.BUILTIN_PROVIDERS)) builtins = providers.BUILTIN_PROVIDERS;
  } catch {}
  if (builtins.includes(id)) return null;
  const { normalizeCustomProviders } = require('../providers/custom');
  const defs = normalizeCustomProviders((config || loadConfig()).customProviders || {});
  const def = defs[id];
  return def ? { baseUrl: def.baseUrl } : null;
}

function getBaseUrl(provider) {
  const envMap = {
    anthropic: ['ANTHROPIC_BASE_URL'],
    openai: ['OPENAI_BASE_URL'],
    nvidia: ['NVIDIA_BASE_URL'],
    google: ['GOOGLE_BASE_URL'],
    openrouter: ['OPENROUTER_BASE_URL'],
    tokenrouter: ['TOKENROUTER_BASE_URL'],
    local: ['LOCAL_BASE_URL'],
  };
  for (const env of (envMap[provider] || [])) {
    if (process.env[env]) return process.env[env];
  }
  const cfg = loadConfig();
  return customProviderConfig(provider, cfg)?.baseUrl
    || cfg.baseUrls?.[provider]
    || cfg.customEndpoints?.[provider]
    || DEFAULTS.baseUrls?.[provider]
    || null;
}

function setBaseUrl(provider, url) {
  const config = loadConfig();
  const id = String(provider || '').trim().toLowerCase();
  let customKey = null;
  if (customProviderConfig(provider, config)) {
    for (const key of Object.keys(config.customProviders || {})) {
      if (String(key).trim().toLowerCase() === id) customKey = key;
    }
  }
  if (customKey) {
    config.customProviders[customKey].baseUrl = url;
    if (config.baseUrls) {
      delete config.baseUrls[customKey];
      delete config.baseUrls[id];
    }
  } else {
    config.baseUrls = config.baseUrls || {};
    config.baseUrls[provider] = url;
  }
  saveConfig(config);
}

// Remember which provider+model was used, most recent first (deduped, capped).
function recordModelUse(provider, modelId) {
  if (!provider || !modelId) return;
  const config = loadConfig();
  const list = (config.recentModels || []).filter(r => !(r.provider === provider && r.model === modelId));
  list.unshift({ provider, model: modelId, at: Date.now() });
  config.recentModels = list.slice(0, 8);
  saveConfig(config);
}

function getRecentModels() {
  const cfg = loadConfig();
  return (cfg.recentModels || []).slice(0, 8);
}

// Whether a usable key exists for a provider (or it's a keyless local backend).
function hasApiKey(provider) {
  if (provider === 'local') return true;
  const { envNamesFor } = require('../providers/registry');
  const cfg = loadConfig();
  if (customProviderConfig(provider, cfg)) return true;
  if (cfg.apiKeys?.[provider]) return true;
  try {
    if (require('../auth').hasAuth(provider)) return true;
  } catch {}
  return (envNamesFor(provider) || []).some(n => !!process.env[n]);
}

module.exports = {
  LOOM_DIR, CONFIG_FILE, GLOBAL_LOOM_MD, DEFAULTS,
  loadConfig, saveConfig,
  getApiKey, setApiKey, resolveApiKey,
  ensureLoomDir, getBaseUrl, setBaseUrl,
  recordModelUse, getRecentModels, hasApiKey
};
