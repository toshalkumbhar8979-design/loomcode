const AnthropicProvider = require('./anthropic');
const OpenAIProvider = require('./openai');
const NVIDIAProvider = require('./nvidia');
const GoogleProvider = require('./google');
const OpenRouterProvider = require('./openrouter');
const TokenRouterProvider = require('./tokenrouter');
const LocalProvider = require('./local');
const { createOpenAICompatProvider } = require('./openai-compat');
const { createCustomProvider, normalizeCustomProviders } = require('./custom');
const { loadRegistry, fetchRegistry, isRegistryFresh, envNamesFor, SDK_BASE_URLS } = require('./registry');
const { loadConfig, getApiKey } = require('../config/settings');
const { ensureFreshAuth, credentialFor, headersFor } = require('../auth');

const PROVIDERS = {
  anthropic: AnthropicProvider,
  openai: OpenAIProvider,
  nvidia: NVIDIAProvider,
  google: GoogleProvider,
  openrouter: OpenRouterProvider,
  tokenrouter: TokenRouterProvider,
  local: LocalProvider,
};

// Providers shipped in code (always available, always listed in /models even
// without a key). Everything else comes from the models.dev registry.
const BUILTIN_PROVIDERS = Object.keys(PROVIDERS);
const CUSTOM_PROVIDER_IDS = new Set();
const PROVIDER_ORDER = ['anthropic', 'openai', 'nvidia', 'google', 'openrouter', 'tokenrouter', 'local'];
const PROVIDER_LABELS = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI (GPT)',
  nvidia: 'NVIDIA NIM',
  google: 'Google Gemini',
  openrouter: 'OpenRouter',
  tokenrouter: 'Token Router',
  local: 'Local (Ollama/LM Studio)',
};

// ── models.dev registry providers ──
// Fetched once and cached at ~/.loom/models-dev.json (opencode uses the same
// dataset for its 75+ providers). Each provider becomes an OpenAI-compatible
// runtime provider with its real model list, prices, and context windows.
// Built-in providers always win the merge; registry entries without models
// are skipped.

/**
 * @param {import('./registry').RegistryProvider} rp
 * @returns {import('./openai-compat').Provider}
 */
function makeDynamicProvider(rp) {
  const isCopilot = rp.id === 'github-copilot';
  const provider = createOpenAICompatProvider({
    getKey: () => {
      if (isCopilot) {
        const cred = credentialFor(rp.id);
        if (cred && cred.type === 'oauth' && cred.accessToken) return cred.accessToken;
      }
      return getApiKey(rp.id);
    },
    providerId: rp.id,
    envKeyHint: rp.name,
    defaultBaseUrl: rp.baseURL || SDK_BASE_URLS[rp.npm] || undefined,
    getHeaders: isCopilot ? () => {
      const headers = headersFor(rp.id);
      delete headers.Authorization;
      return headers;
    } : undefined,
  });
  const chat = provider.chat;
  const stream = provider.stream;
  provider.chat = async (messages, options) => {
    await ensureFreshAuth(rp.id);
    return chat(messages, options);
  };
  provider.stream = async (messages, options, onDelta, onReasoning) => {
    await ensureFreshAuth(rp.id);
    return stream(messages, options, onDelta, onReasoning);
  };
  provider.models = rp.models.map((m) => ({
    id: m.id,
    name: m.name,
    provider: rp.id,
    context: m.context,
    priceIn: m.priceIn,
    priceOut: m.priceOut,
    tags: m.tags,
  }));
  return provider;
}

function sortProviderOrder() {
  PROVIDER_ORDER.sort((a, b) => {
    const ai = BUILTIN_PROVIDERS.indexOf(a);
    const bi = BUILTIN_PROVIDERS.indexOf(b);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    const ac = CUSTOM_PROVIDER_IDS.has(a);
    const bc = CUSTOM_PROVIDER_IDS.has(b);
    if (ac !== bc) return ac ? -1 : 1;
    return String(a).localeCompare(String(b));
  });
}

/**
 * Merge the cached registry into PROVIDERS/PROVIDER_ORDER/PROVIDER_LABELS
 * (in place, so existing imports keep working). Returns the number of
 * providers added.
 * @returns {number}
 */
function mergeRegistry() {
  const reg = loadRegistry();
  if (!reg) return 0;
  let added = 0;
  for (const [id, rp] of Object.entries(reg)) {
    if (PROVIDERS[id] || PROVIDER_LABELS[id]) continue;
    if (!rp.models.length) continue;
    PROVIDERS[id] = makeDynamicProvider(rp);
    PROVIDER_LABELS[id] = rp.name;
    PROVIDER_ORDER.push(id);
    added++;
  }
  sortProviderOrder();
  return added;
}

/**
 * Merge user-defined OpenAI-compatible providers from config.
 * @returns {number}
 */
function mergeCustomProviders() {
  const defs = normalizeCustomProviders(loadConfig().customProviders || {});
  for (const id of [...CUSTOM_PROVIDER_IDS]) {
    if (defs[id]) continue;
    CUSTOM_PROVIDER_IDS.delete(id);
    const registry = loadRegistry();
    const original = registry && registry[id];
    if (original && original.models.length) {
      const restored = makeDynamicProvider(original);
      if (PROVIDERS[id]) Object.assign(PROVIDERS[id], restored);
      else PROVIDERS[id] = restored;
      PROVIDER_LABELS[id] = original.name;
    } else {
      delete PROVIDERS[id];
      delete PROVIDER_LABELS[id];
      const index = PROVIDER_ORDER.indexOf(id);
      if (index >= 0) PROVIDER_ORDER.splice(index, 1);
    }
  }
  let added = 0;
  for (const [id, def] of Object.entries(defs)) {
    if (!CUSTOM_PROVIDER_IDS.has(id) && BUILTIN_PROVIDERS.includes(id)) continue;
    const exists = CUSTOM_PROVIDER_IDS.has(id);
    const provider = createCustomProvider(id, def);
    if (PROVIDERS[id]) Object.assign(PROVIDERS[id], provider);
    else PROVIDERS[id] = provider;
    if (!exists) added++;
    PROVIDER_LABELS[id] = def.name;
    CUSTOM_PROVIDER_IDS.add(id);
    if (!PROVIDER_ORDER.includes(id)) PROVIDER_ORDER.push(id);
  }
  sortProviderOrder();
  return added;
}

/**
 * @param {string} id
 * @returns {boolean}
 */
function isCustomProvider(id) {
  return CUSTOM_PROVIDER_IDS.has(id);
}

let registryPromise = null;

/**
 * Make sure the models.dev registry is available: reuse a fresh cache, else
 * fetch once (background-friendly, never throws). Returns the number of
 * providers currently merged.
 * @param {boolean=} force  bypass the freshness check
 * @param {number=} timeoutMs  abort the network fetch after this long
 * @returns {Promise<number>}
 */
function ensureRegistry(force = false, timeoutMs = 30000) {
  if (!force && isRegistryFresh()) return Promise.resolve(mergeRegistry());
  if (!registryPromise) {
    registryPromise = fetchRegistry(timeoutMs).then((count) => {
      registryPromise = null;
      if (count) mergeRegistry();
      return count;
    });
  }
  return registryPromise;
}

// Merge whatever cache exists at boot (first run has none — ensureRegistry()
// fetches it the first time the provider picker opens).
mergeRegistry();
mergeCustomProviders();

class ProviderRouter {
  constructor() {
    this.providers = {};
    this.active = null;
  }

  init(providerName) {
    const config = loadConfig();
    const name = providerName || config.provider || 'anthropic';
    if (!PROVIDERS[name]) {
      throw new Error(`Unknown provider: ${name}. Available: ${PROVIDER_ORDER.join(', ')}`);
    }
    return this.use(name);
  }

  // Transient switch: activate a provider without persisting anything to the
  // config (the budget router swaps providers per turn; setModel() persists).
  use(providerName) {
    if (!PROVIDERS[providerName]) return null;
    this.providers[providerName] = PROVIDERS[providerName];
    this.active = { name: providerName, key: getApiKey(providerName) };
    return this.active;
  }

  getChatFn() {
    if (!this.active) this.init();
    const active = this.active;
    if (!active) throw new Error('No active provider');
    return this.providers[active.name].chat;
  }

  getStreamFn() {
    if (!this.active) this.init();
    const active = this.active;
    if (!active) throw new Error('No active provider');
    return this.providers[active.name].stream;
  }

  getModels(providerName) {
    const name = providerName || this.active?.name || 'anthropic';
    if (!PROVIDERS[name]) return [];
    return PROVIDERS[name].models || [];
  }
}

// Look up model metadata (context window, $/1M token prices) for pricing/billing display.
function getModelMeta(providerName, modelId) {
  if (!providerName || !modelId) return null;
  const list = (PROVIDERS[providerName] && PROVIDERS[providerName].models) || [];
  return list.find((m) => m.id === modelId) || null;
}

module.exports = {
  ProviderRouter, PROVIDERS, PROVIDER_ORDER, PROVIDER_LABELS, BUILTIN_PROVIDERS,
  getModelMeta, ensureRegistry, mergeRegistry, mergeCustomProviders, isCustomProvider, envNamesFor,
};