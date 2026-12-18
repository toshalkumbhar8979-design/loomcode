// Shared reasoning-effort capability table. Every provider that accepts an
// effort knob exposes a model-specific subset of the canonical levels; the
// TUI offers only that subset and request builders clamp anything else to the
// highest supported level at or below the requested one.
//
// Wire quirks:
// - Anthropic: `output_config.effort`; adaptive-thinking models use
//   `thinking: { type: 'adaptive' }` instead of a legacy budget.
// - OpenAI / Codex: `reasoning_effort` / `reasoning.effort`; `ultra` is a
//   client-facing mode that maps to the upstream `max` effort.
// - DeepSeek: API supports `low|high|max`; `xhigh` is offered as a
//   compatibility level and maps to `high` (the documented alias).

/** @typedef {'default'|'low'|'medium'|'high'|'xhigh'|'max'|'ultra'} EffortLevel */

/** @type {Array<EffortLevel>} */
const EFFORT_LEVELS = ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** @type {Object<string, number>} */
const LEVEL_RANK = {
  default: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
};

/**
 * @typedef {Object} EffortCapability
 * @property {'anthropic'|'openai'|'deepseek'} family
 * @property {Array<EffortLevel>} levels  Includes `default` first.
 * @property {Object<string, string>} wire  Explicit level -> provider wire value.
 * @property {boolean} adaptiveThinking  Claude adaptive thinking support.
 * @property {EffortLevel|null} defaultLevel  Known model default when omitted.
 */

/**
 * @typedef {Object} ResolvedEffort
 * @property {boolean} supported
 * @property {EffortLevel} requested
 * @property {EffortLevel} effective
 * @property {string|null} wire
 * @property {EffortCapability['family']|null} family
 * @property {boolean} ultra  Effective level is the proactive `ultra` mode.
 * @property {EffortLevel|null} defaultLevel
 */

/**
 * @param {*} value
 * @returns {EffortLevel}
 */
function normalizeEffort(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  if (!raw || raw === 'auto') return 'default';
  const alias = raw === 'extra-high' || raw === 'extra_high' ? 'xhigh' : raw;
  return /** @type {EffortLevel} */ (EFFORT_LEVELS.includes(/** @type {EffortLevel} */ (alias)) ? alias : 'default');
}

/**
 * @param {*} value
 * @returns {boolean}
 */
function isEffortLevel(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  return EFFORT_LEVELS.includes(/** @type {EffortLevel} */ (raw));
}

/**
 * @param {'anthropic'|'openai'|'deepseek'} family
 * @param {Array<string>} supported  Levels without `default`.
 * @param {{ wire?: Object<string, string>, adaptiveThinking?: boolean, defaultLevel?: EffortLevel|null }=} opts
 * @returns {EffortCapability}
 */
function makeCapability(family, supported, opts = {}) {
  /** @type {Object<string, string>} */
  const wire = {};
  for (const level of supported) wire[level] = level === 'ultra' ? 'max' : level;
  if (opts.wire) Object.assign(wire, opts.wire);
  return {
    family,
    levels: /** @type {Array<EffortLevel>} */ (['default', ...supported]),
    wire,
    adaptiveThinking: opts.adaptiveThinking === true,
    defaultLevel: opts.defaultLevel || null,
  };
}

/**
 * @param {string} model
 * @returns {EffortCapability|null}
 */
function claudeCapability(model) {
  const id = String(model || '').trim().toLowerCase().replace(/^.*\//, '').replace(/[._]/g, '-');
  const match = id.match(/^claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d+))?/);
  if (!match) return null;
  const family = match[1];
  const major = Number(match[2]);
  const minor = match[3] === undefined ? 0 : Number(match[3]);
  const gen = major * 100 + minor;
  const five = ['low', 'medium', 'high', 'xhigh', 'max'];
  const four = ['low', 'medium', 'high', 'max'];
  const three = ['low', 'medium', 'high'];
  const apiDefault = (major === 5 && minor === 5 && (family === 'opus' || family === 'haiku')) ? 'medium' : 'high';

  if (family === 'fable' || family === 'mythos') {
    if (major < 5) return null;
    return makeCapability('anthropic', five, { adaptiveThinking: true, defaultLevel: apiDefault });
  }
  if (family === 'opus') {
    if (major >= 5 || gen >= 407) {
      return makeCapability('anthropic', five, { adaptiveThinking: true, defaultLevel: apiDefault });
    }
    if (gen === 406) {
      return makeCapability('anthropic', four, { adaptiveThinking: true, defaultLevel: apiDefault });
    }
    if (gen === 405) {
      return makeCapability('anthropic', three, { adaptiveThinking: false, defaultLevel: apiDefault });
    }
    return null;
  }
  if (family === 'sonnet') {
    if (major >= 5) {
      return makeCapability('anthropic', five, { adaptiveThinking: true, defaultLevel: apiDefault });
    }
    if (gen === 406) {
      return makeCapability('anthropic', four, { adaptiveThinking: true, defaultLevel: apiDefault });
    }
    return null;
  }
  if (family === 'haiku') {
    if (major >= 5 && minor >= 5) {
      return makeCapability('anthropic', five, { adaptiveThinking: true, defaultLevel: apiDefault });
    }
    return null;
  }
  return null;
}

/**
 * @param {string} model
 * @returns {EffortCapability|null}
 */
function openaiCapability(model) {
  const id = String(model || '').trim().toLowerCase().replace(/^openai\//, '').replace(/\./g, '-');
  if (!id) return null;
  const luna = /(?:^|-)luna(?:-|$)/.test(id);
  const withMax = ['low', 'medium', 'high', 'xhigh', 'max'];
  if (/^gpt-6(?:-\d+)?(?:-|$)/.test(id)) {
    return makeCapability('openai', luna ? withMax : [...withMax, 'ultra']);
  }
  if (/^gpt-5-6(?:-|$)/.test(id)) {
    return makeCapability('openai', luna ? withMax : [...withMax, 'ultra']);
  }
  if (/^gpt-5-[2-5](?:-|$)/.test(id)) {
    return makeCapability('openai', ['low', 'medium', 'high', 'xhigh']);
  }
  if (/^gpt-5(?:-\d+)?(?:-|$)/.test(id)) {
    return makeCapability('openai', ['low', 'medium', 'high']);
  }
  if (/^o[134](?:-|$)/.test(id)) {
    return makeCapability('openai', ['low', 'medium', 'high']);
  }
  return null;
}

/**
 * @param {string} model
 * @returns {EffortCapability|null}
 */
function deepseekCapability(model) {
  const id = String(model || '').trim().toLowerCase().replace(/^.*\//, '').replace(/\./g, '-');
  if (!/^deepseek-(?:flash|v4)(?:-|$)/.test(id)) return null;
  return makeCapability('deepseek', ['low', 'high', 'xhigh', 'max'], { wire: { xhigh: 'high' } });
}

/**
 * @param {string|null|undefined} provider
 * @param {string|null|undefined} model
 * @returns {EffortCapability|null}
 */
function getEffortCapability(provider, model) {
  const p = String(provider || '').trim().toLowerCase();
  const id = String(model || '').trim().toLowerCase();
  if (!id) return null;
  if (p === 'anthropic') return claudeCapability(id);
  if (p === 'openai') return openaiCapability(id);
  if (p === 'deepseek') return deepseekCapability(id);
  if (!p) {
    return claudeCapability(id) || openaiCapability(id) || deepseekCapability(id);
  }
  return null;
}

/**
 * @param {string|null|undefined} provider
 * @param {string|null|undefined} model
 * @returns {Array<EffortLevel>}
 */
function getEffortLevels(provider, model) {
  const cap = getEffortCapability(provider, model);
  return cap ? cap.levels.slice() : [];
}

/**
 * @param {string|null|undefined} provider
 * @param {string|null|undefined} model
 * @param {*} level
 * @returns {ResolvedEffort}
 */
function resolveEffort(provider, model, level) {
  const cap = getEffortCapability(provider, model);
  const requested = normalizeEffort(level);
  if (!cap) {
    return {
      supported: false,
      requested,
      effective: 'default',
      wire: null,
      family: null,
      ultra: false,
      defaultLevel: null,
    };
  }
  let effective = requested;
  if (effective !== 'default' && !cap.levels.includes(effective)) {
    // Claude-style fallback: highest supported level at or below the request.
    /** @type {EffortLevel} */
    let best = 'default';
    for (const candidate of cap.levels) {
      if (candidate === 'default') continue;
      if ((LEVEL_RANK[candidate] || 0) <= (LEVEL_RANK[effective] || 0)
        && (LEVEL_RANK[candidate] || 0) > (LEVEL_RANK[best] || 0)) {
        best = candidate;
      }
    }
    effective = best;
  }
  const wire = effective === 'default' ? null : (cap.wire[effective] || effective);
  return {
    supported: true,
    requested,
    effective,
    wire,
    family: cap.family,
    ultra: effective === 'ultra',
    defaultLevel: cap.defaultLevel,
  };
}

module.exports = {
  EFFORT_LEVELS,
  normalizeEffort,
  isEffortLevel,
  getEffortCapability,
  getEffortLevels,
  resolveEffort,
};
