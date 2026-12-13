const { createOpenAICompatProvider } = require('./openai-compat');
const { getApiKey } = require('../config/settings');

/**
 * @typedef {Object} CustomProviderDef
 * @property {string} name
 * @property {string} baseUrl
 * @property {Array<string>} models
 */

const DEFAULT_CONTEXT = 131072;

/**
 * @param {string} name
 * @returns {string}
 */
function customProviderId(name) {
  return String(name || 'custom')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'custom';
}

/**
 * @param {string} value
 * @returns {string | null}
 */
function normalizeBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.search = '';
  url.hash = '';
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = pathname || '/v1';
  return url.toString().replace(/\/$/, '');
}

/**
 * @param {any} raw
 * @returns {Record<string, CustomProviderDef>}
 */
function normalizeCustomProviders(raw) {
  /** @type {Record<string, CustomProviderDef>} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const id = String(key || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) continue;
    if (!value || typeof value !== 'object') continue;
    const baseUrl = normalizeBaseUrl(/** @type {any} */ (value).baseUrl);
    if (!baseUrl) continue;
    const name = String(/** @type {any} */ (value).name || id).trim() || id;
    const models = Array.isArray(/** @type {any} */ (value).models)
      ? /** @type {any} */ (value).models.map((m) => String(m || '').trim()).filter(Boolean)
      : [];
    out[id] = { name, baseUrl, models: Array.from(new Set(models)) };
  }
  return out;
}

/**
 * @param {string} id
 * @returns {string}
 */
function customProviderEnv(id) {
  return String(id).toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_API_KEY';
}

/**
 * @param {string} id
 * @param {CustomProviderDef} def
 * @returns {{ chat: Function, stream: Function, models: Array<Object> }}
 */
function createCustomProvider(id, def) {
  const provider = createOpenAICompatProvider({
    getKey: () => {
      const key = getApiKey(id) || process.env[customProviderEnv(id)];
      return key || 'local';
    },
    providerId: id,
    envKeyHint: def.name,
    defaultBaseUrl: def.baseUrl,
  });
  return {
    ...provider,
    models: def.models.map((modelId) => ({
      id: modelId,
      name: modelId,
      provider: id,
      tags: ['custom'],
      context: DEFAULT_CONTEXT,
      priceIn: 0,
      priceOut: 0,
    })),
  };
}

module.exports = {
  customProviderId,
  customProviderEnv,
  normalizeBaseUrl,
  normalizeCustomProviders,
  createCustomProvider,
};
