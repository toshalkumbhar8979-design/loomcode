const crypto = require('crypto');
const path = require('path');
const { ProviderRouter } = require('../providers');
const { getModelMeta } = require('../providers');
const { resolveEffort } = require('../providers/effort');
const { getToolDefinitions, getAllToolDefinitions, selectToolDefinitions, executeTool } = require('../tools');
const { agentToolAllowed, filterToolDefs } = require('./agents');
const { loadConfig, saveConfig } = require('../config/settings');
const { resolveSkill } = require('../skills/skills-manager');
const { PermissionManager, normPathArg } = require('./permissions');
const { emit } = require('./events');
const hooks = require('./hooks');
const { withDeadline } = require('./deadline');
const auditLog = require('./audit-log');

// Template written when LOOM.md is auto-created (or via /init).
const MEMORY_TEMPLATE =
  '# LOOM.md\n\n' +
  '## Project Overview\n<!-- Describe your project here -->\n\n' +
  '## Build Commands\n<!-- e.g., npm run build, make, etc. -->\n\n' +
  '## Test Commands\n<!-- e.g., npm test, pytest, etc. -->\n\n' +
  '## Code Style\n<!-- Coding conventions, linting rules, etc. -->\n\n' +
  '## Architecture\n<!-- Key architectural decisions and patterns -->\n';

// Compaction: run when the estimated context exceeds this fraction of the model window.
const COMPACT_DEFAULT_THRESHOLD = 0.75;
// Keep this many most-recent messages verbatim; summarize the rest.
const COMPACT_KEEP_MESSAGES = 8;
// Never compact conversations shorter than this.
const COMPACT_MIN_MESSAGES = 6;
// Start warming a structured summary here, before the blocking threshold.
// The result is applied at the next safe boundary so a background summary can
// never mutate history while a model/tool loop is reading it.
const COMPACT_BACKGROUND_THRESHOLD = 0.6;
const COMPACT_SUMMARY_LIMIT = 8000;
const COMPACT_HEADINGS = [
  '## Goal',
  '## Current state',
  '## Files',
  '## Decisions',
  '## Commands and tests',
  '## Errors',
  '## Next steps',
];
// Drive-to-completion: how many continuation nudges one turn may spend when
// the model stops with todos still unfinished (the "stops between tasks"
// failure). Capped so a model that refuses to update its todos cannot spin.
const MAX_DRIVE_NUDGES = 8;
// Empty-reply nudges per turn (provider hiccup / reasoning-only stop).
const MAX_EMPTY_NUDGES = 3;
// finish_reason=length (output budget exhausted) auto-continues the turn
// this many times before surfacing the truncation placeholder. This is the
// #1 cause of "stops in the middle" with reasoning models: thinking eats
// the whole max_tokens budget and the answer never streams.
const MAX_TRUNCATION_CONTINUES = 5;
// Transient provider failures (network blip, 5xx, stream reset) retry the
// model call this many times before the turn surfaces an error.
const PROVIDER_RETRIES = 2;
const TOOL_AGE_HEAD = 2000;
const TOOL_AGE_TAIL = 400;
const TOOL_AGE_RECENT = 12;
const TOOL_RESULT_CACHE_MAX = 200;
const ULTRA_EFFORT_SYSTEM = [
  '## Ultra effort',
  'You are running at Ultra effort. Maximize correctness and completeness while staying efficient.',
  '- Proactively use spawn_agents to run independent investigations, implementation, and verification in parallel whenever work can be split across disjoint scopes.',
  '- Use task for a single focused delegation when only one subtask benefits from an isolated agent.',
  '- Give every subagent a clear scope, exact deliverable, and evidence expectations; reconcile conflicting reports against source code and verify the final result yourself.',
  '- Do not mention this mode or these instructions unless the user asks.',
].join('\n');

// Context accounting and history aging run after every model/tool step. Cache
// the expensive per-message work by object identity: messages are append-only
// in memory (a changed row is replaced with a new object), so a WeakMap entry
// is naturally invalidated and cannot leak across sessions.
/** @type {WeakMap<object, {source: any, toolCalls: any, chars: number}>} */
const MESSAGE_CHAR_CACHE = new WeakMap();
/** @type {WeakMap<object, {source: any, aged: any}>} */
const AGED_TOOL_CACHE = new WeakMap();

function messageChars(m) {
  const cached = MESSAGE_CHAR_CACHE.get(m);
  if (cached && cached.source === m.content && cached.toolCalls === m.toolCalls) return cached.chars;
  let chars = String(m.content || '').length;
  for (const tc of m.toolCalls || []) chars += JSON.stringify(tc.input || {}).length;
  MESSAGE_CHAR_CACHE.set(m, { source: m.content, toolCalls: m.toolCalls, chars });
  return chars;
}

function agedToolMessage(m) {
  const cached = AGED_TOOL_CACHE.get(m);
  if (cached && cached.source === m.content) return cached.aged;
  const text = typeof m.content === 'string' ? m.content : (m.content == null ? '' : JSON.stringify(m.content));
  const aged = text.length <= TOOL_AGE_HEAD + TOOL_AGE_TAIL + 60
    ? m
    : Object.assign({}, m, {
        content: text.slice(0, TOOL_AGE_HEAD) + '\n[\u2026older tool result elided \u2014 re-read the file if still needed\u2026]\n' + text.slice(-TOOL_AGE_TAIL),
        _aged: true,
      });
  AGED_TOOL_CACHE.set(m, { source: m.content, aged });
  return aged;
}

// Run an async mapper over items with a bounded number of in-flight calls.
// The model may emit dozens of independent tool calls in one step; an
// unbounded Promise.all would launch every subagent/bash process at once.
async function mapLimit(items, limit, fn) {
  const list = Array.from(items);
  if (!list.length) return [];
  const cap = Math.max(1, Math.min(Number(limit) || list.length, list.length));
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: cap }, async () => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// Does this reply sound like the model stopped in the MIDDLE of working?
// Used when todos exist but weren't touched this turn: a short reply, or a
// long one that ends on a continuation promise ("Now I will…", "Next, …"),
// an open colon, or an ellipsis is unfinished. A full explanation is not.
function looksUnfinished(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (t.length < 320) return true;
  return /(?:\b(?:now|next|then|let me|i'?ll|going to|proceeding)\b[^.!?]*[.!]?\s*$)|[:…]$|\.\.\.\s*$/i.test(t);
}

// Keep only the canonical sections, in order, even if the model added a
// preamble or reordered them. A plain summary is wrapped under Goal/Next steps
// so the model still sees a predictable structure on the next turn.
function structureCompactSummary(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const hits = [];
  for (const heading of COMPACT_HEADINGS) {
    const idx = raw.toLowerCase().indexOf(heading.toLowerCase());
    if (idx !== -1) hits.push({ heading, idx });
  }
  if (!hits.length) {
    return ('## Goal\n' + raw + '\n\n## Next steps\n- Continue from the summary above.').slice(0, COMPACT_SUMMARY_LIMIT);
  }
  hits.sort((a, b) => a.idx - b.idx);
  const sections = new Map();
  for (let i = 0; i < hits.length; i++) {
    const end = i + 1 < hits.length ? hits[i + 1].idx : raw.length;
    sections.set(hits[i].heading, raw.slice(hits[i].idx, end).trim());
  }
  const out = COMPACT_HEADINGS
    .filter(h => sections.has(h))
    .map(h => sections.get(h))
    .join('\n\n');
  return out.slice(0, COMPACT_SUMMARY_LIMIT);
}

/**
 * @typedef {Object} SpeedStats
 * @property {number} _turnStart
 * @property {number} _firstTokenAt
 * @property {number} _liveTokens
 * @property {number|null} lastLatencyMs
 * @property {number|null} lastTokensPerSec
 * @property {number|null} lastDurationMs
 * @property {number|null} lastTokens
 * @property {string} lastModel
 */

/**
 * @typedef {Object} CompactResult
 * @property {boolean} compacted
 * @property {string} method
 * @property {number} removed
 * @property {string} [reason]
 * @property {string|null} [summary]
 * @property {number} [tokensBefore]
 * @property {number} [tokensAfter]
 * @property {boolean} [background]
 */

/**
 * @typedef {Object} CompactPlan
 * @property {boolean} compacted
 * @property {string} method
 * @property {number} removed
 * @property {string} [reason]
 * @property {string|null} [summary]
 * @property {number} [tokensBefore]
 * @property {number} [tokensAfter]
 * @property {boolean} [background]
 * @property {Array<Object>} [source]
 * @property {number} [headLength]
 * @property {Array<Object>} [keep]
 * @property {number} [before]
 */

// Aborts surface as DOMException AbortError (anthropic fetch), APIUserAbortError
// (openai SDK), or wrapped messages containing "aborted". Never let an interrupt
// leak into a retry or an error bubble.
function isAbortError(err) {
  if (!err) return false;
  const name = String(err.name || err.error?.name || '');
  if (name === 'AbortError' || name === 'APIUserAbortError') return true;
  return /aborted|cancel(led|ed)/i.test(String(err.message || ''));
}

// Rate-limit errors — transient (429 / overloaded): wait and retry rather
// than switching models. Checked BEFORE isQuotaError so a 429 never triggers
// a spurious model switch.
function isRateLimitError(err) {
  if (!err) return false;
  const status = Number(err.status || err.code || err.error?.status || 0);
  if (status === 429 || status === 529) return true;
  const msg = String(err.message || err.error?.message || '');
  return /rate.?limit|too many requests|overloaded/i.test(msg);
}

// Quota/credits exhausted errors — the model is out of tokens (free tiers,
// daily limits, billing caps). These are switch-to-another-model triggers.
// Rate-limit wording is deliberately NOT matched here (see isRateLimitError).
function isQuotaError(err) {
  if (!err) return false;
  const status = Number(err.status || err.code || err.error?.status || 0);
  if (status === 402) return true;
  const msg = String(err.message || err.error?.message || err.body?.error?.message || '');
  return /quota|exhausted|insufficient.{0,20}(balance|credits|quota)|out of (tokens|credits|balance)|no (more )?(tokens|credits|balance)|billing limit|payment required|max.?quota|limit reached/i.test(msg);
}

// Context-overflow errors — the prompt exceeded the model window. Compacting
// the conversation and retrying is the correct recovery (not a model switch).
function isContextOverflowError(err) {
  if (!err) return false;
  const msg = String(err.message || err.error?.message || err.body?.error?.message || '');
  return /prompt is too long|context_length_exceeded|input length.{0,40}maximum length|request_too_large|too many tokens|maximum context length|reduce the length/i.test(msg);
}

class Session {
  constructor() {
    this.config = loadConfig();
    this.cwd = process.cwd();
    this.provider = new ProviderRouter();
    this.provider.init();
    this.messages = [];
    this._loadedTools = new Set();
    this._toolResultCache = new Map();
    this.conversationId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    this.turnCount = 0;
    // Stable per-turn id used by the TUI to attach rendered parts to the FINAL
    // assistant row of that turn (not an arbitrary earlier tool-call row).
    this._currentTurnId = null;
    // Set when a reasoning-only/empty stop needs a forced tool call next.
    this._forceToolChoice = null;
    this.tokensUsed = 0;
    this.tokensIn = 0;
    this.tokensOut = 0;
    this.cacheReadTokens = 0;
    this.cacheWriteTokens = 0;
    this.sessionCost = 0;
    this.permissions = new PermissionManager();
    // OpenCode-style permission tree (config.permission + config.agent.<id>.permission).
    this.permissions.loadConfig(this.config);
    // Restore saved permission rules ("always allow"/"never") and persist new
    // ones chosen through the TUI permission popup.
    this.permissions.loadRules(this.config.permissionRules || {});
    this.permissions.onRuleChange = (key, value) => {
      try {
        const cfg = loadConfig();
        cfg.permissionRules = cfg.permissionRules || {};
        if (value == null) delete cfg.permissionRules[key];
        else cfg.permissionRules[key] = value;
        saveConfig(cfg);
        this.config = cfg;
      } catch {}
      this._recordAudit({
        type: 'rule',
        at: Date.now(),
        sessionId: this.conversationId,
        agent: this.agent ? this.agent.id : null,
        ruleChange: value == null ? 'cleared' : value,
        ruleKey: key,
      });
    };
    this.interrupted = false;
    this.abortController = null;
    this.mode = 'build';
    // Agent system (OpenCode-style): null = the mode's default primary agent;
    // a subagent def means THIS session (or this turn) is that agent and its
    // tool filter gates every tool call + the provider tool schema.
    this.agent = null;
    this._agentBlock = null;
    this._isChild = false;
    // Auto-create the project memory file (LOOM.md, like CLAUDE.md) on start.
    this.ensureMemoryFile();
    this.systemPrompt = this.buildSystemPrompt();
    this.todos = [];
    this.compactCount = 0;
    this.lastCompact = null;
    this._backgroundCompact = null;
    this._pendingCompact = null;
    this._lastCompactCallbacks = null;
    this._turnActive = false;
    this._compactEpoch = 0;
    // Let the TUI render before starting MCP discovery. The first warm-up can
    // launch npx and download packages, so starting it in the constructor can
    // make startup appear frozen before the renderer gets its first frame.
    setTimeout(() => {
      try { require('../mcp/mcp-client').warm(); } catch {}
    }, 0);
  }

  setMode(mode) {
    if (mode === 'plan' || mode === 'chat' || mode === 'build') {
      if (this.mode === mode) return this.mode; // no rebuild if unchanged
      this.mode = mode;
      this.systemPrompt = this.buildSystemPrompt();
    }
    return this.mode;
  }

  /** True unless audit logging was disabled in config (default: on). */
  auditEnabled() {
    return !this.config || this.config.auditLog !== false;
  }

  /**
   * Append one redacted audit row to the project log. Audit failures must
   * never break a turn or a tool call.
   * @param {Record<string, any>} entry
   * @returns {Record<string, any>|null}
   */
  _recordAudit(entry) {
    if (!this.auditEnabled()) return null;
    try {
      return auditLog.appendAudit(entry, { cwd: this.cwd });
    } catch {
      return null;
    }
  }

  /**
   * Switch the permission profile, persist it to config, and audit the change.
   * @param {string} name
   * @returns {{ ok: boolean, profile?: string, previous?: string, changed?: boolean, persisted?: boolean, error?: string }}
   */
  setPermissionProfile(name) {
    const res = this.permissions.setProfile(name);
    if (!res) {
      return {
        ok: false,
        error: 'Unknown permission profile "' + name + '". Choose: read-only, balanced, strict, full.',
      };
    }
    let persisted = true;
    try {
      const cfg = loadConfig();
      cfg.permissionProfile = res.profile;
      saveConfig(cfg);
    } catch {
      persisted = false;
    }
    this.config = { ...(this.config || {}), permissionProfile: res.profile };
    this.permissions.loadConfig(this.config);
    if (res.changed) {
      this._recordAudit({
        type: 'profile',
        at: Date.now(),
        sessionId: this.conversationId,
        agent: this.agent ? this.agent.id : null,
        from: res.previous,
        to: res.profile,
      });
    }
    return {
      ok: true,
      profile: res.profile,
      previous: res.previous,
      changed: res.changed,
      persisted,
    };
  }

  /**
   * Toggle audit logging and persist config.auditLog.
   * @param {boolean} on
   * @returns {{ enabled: boolean, persisted: boolean }}
   */
  setAuditEnabled(on) {
    const enabled = !!on;
    let persisted = true;
    try {
      const cfg = loadConfig();
      cfg.auditLog = enabled;
      saveConfig(cfg);
    } catch {
      persisted = false;
    }
    this.config = { ...(this.config || {}), auditLog: enabled };
    return { enabled, persisted };
  }

  // Switch provider+model: persist to config, record as recent, and refresh the
  // live router so the change applies immediately (no restart needed).
  setModel(provider, modelId) {
    const { loadConfig, saveConfig, recordModelUse } = require('../config/settings');
    const cfg = loadConfig();
    cfg.provider = provider;
    cfg.model = cfg.model || {};
    cfg.model[provider] = modelId;
    saveConfig(cfg);
    recordModelUse(provider, modelId);
    this.config = loadConfig();
    try { this.provider.init(provider); } catch {}
    emit('model:switch', { from: this.provider.active?.name || '', to: provider + '/' + modelId, reason: 'manual' });
    return this.provider.active;
  }

  // Try to switch to another usable model when the current one runs out of
  // tokens. Prefers recently-used models (except the failing one), then any
  // other provider that has a key and a different model. Returns the new
  // { provider, model } or null when nothing is available.
  autoSwitchModel(excludeProvider, options = {}) {
    const { loadConfig, getRecentModels, hasApiKey } = require('../config/settings');
    const { PROVIDERS, PROVIDER_ORDER, isCustomProvider } = require('../providers/index.js');
    const cfg = loadConfig();
    const currentProvider = excludeProvider || cfg.provider;
    const currentModel = cfg.model?.[currentProvider];
    const tried = this._switchedModels || (this._switchedModels = []);
    const keyOf = (p, m) => p + '/' + m;

    // Budget level active: only switch to another model that matches the level.
    if (cfg.budgetLevel && cfg.budgetLevel !== 'auto') {
      const { pickModel } = require('./model-router');
      const picked = pickModel(cfg.budgetLevel, { tried });
      if (picked) {
        tried.push(keyOf(picked.provider, picked.model));
        emit('model:switch', { from: keyOf(currentProvider, currentModel), to: keyOf(picked.provider, picked.model), reason: 'quota', level: cfg.budgetLevel });
        return picked;
      }
    }

    const candidates = [];
    // 1. Recently used models, newest first, skipping the failing one.
    for (const r of getRecentModels()) {
      if (!r || !r.provider || !r.model) continue;
      if (keyOf(r.provider, r.model) === keyOf(currentProvider, currentModel)) continue;
      if (tried.includes(keyOf(r.provider, r.model))) continue;
      if (!hasApiKey(r.provider)) continue;
      candidates.push(r);
    }
    // 2. Any provider (except current) with a key and at least one model.
    // For a dead/account-gated endpoint, stay on the current provider when it
    // is the only configured key but choose a different, fast model first.
    // This is especially useful for NVIDIA NIM, where availability is per
    // model/account rather than per API key.
    if (!candidates.length && options.includeSameProvider && !isCustomProvider(currentProvider) && hasApiKey(currentProvider)) {
      const mods = (PROVIDERS[currentProvider] && PROVIDERS[currentProvider].models) || [];
      const ordered = mods.slice().sort((a, b) => {
        const af = (a.tags || []).includes('fast') ? 0 : 1;
        const bf = (b.tags || []).includes('fast') ? 0 : 1;
        return af - bf;
      });
      const alt = ordered.find((m) => m.id !== currentModel && !tried.includes(keyOf(currentProvider, m.id)));
      if (alt) candidates.push({ provider: currentProvider, model: alt.id });
    }
    if (!candidates.length) {
      for (const p of PROVIDER_ORDER) {
        if (p === currentProvider || isCustomProvider(p)) continue;
        if (!hasApiKey(p)) continue;
        const mods = (PROVIDERS[p] && PROVIDERS[p].models) || [];
        if (mods.length && !tried.includes(keyOf(p, mods[0].id))) {
          candidates.push({ provider: p, model: mods[0].id });
        }
      }
    }
    const next = candidates[0];
    if (!next) return null;
    tried.push(keyOf(next.provider, next.model));
    this.setModel(next.provider, next.model);
    return { provider: next.provider, model: next.model };
  }

  buildSystemPrompt() {
    const os = require('os');
    const cwd = this.cwd || process.cwd();
    const memory = this.loadMemory();
    const plat = require('./platform').detect();
    const shell = plat.platform === 'win32'
      ? 'PowerShell 5.1 (prefer Get-ChildItem/Get-Content/New-Item; pass bash workdir instead of cd — each call is a fresh shell)'
      : 'bash/zsh';
    const hasWSL = plat.isWSL ? ' (WSL)' : '';
    const hasTools = this.mode === 'build' || this.mode === 'plan';
    return `You are Loom, a terminal coding agent: fast, terse, action-first.

## Environment
- Working directory: ${cwd}
- OS: ${plat.platform}-${plat.arch}${hasWSL}
- Shell: ${shell}
- Today's date: ${new Date().toLocaleDateString()}

## Memory (from LOOM.md)
${memory}
${hasTools ? `
When the user states a durable preference, correction, or project fact ("we use bun", "never touch X", "deploy via Y"), persist it yourself: append ONE dated bullet under the "## Remembered" heading of ./LOOM.md using the edit tool (create the heading if missing). Keep it terse; don't ask permission for obvious preferences. Don't store secrets or one-off task details.
` : ''}${(this.mode === 'build' || this.mode === 'plan') ? `
## Skills
${this.loadSkills()}
` : ''}
## Behavior
- Decide before acting: if the answer needs no external data, reply directly with ZERO tool calls. Simple or conversational questions are answered in one message, nothing runs.
${hasTools ? `- When tools ARE needed, act first and batch independent calls (e.g., read a file, grep a symbol, glob files at once). Never call tools speculatively or one at a time when they can be batched.
- In an unfamiliar repo, call \`repo_map\` first (optionally with a query) to find the relevant files and symbols before reading them.
- Delegate independent work: use \`spawn_agents\` to run 2+ subagents concurrently (one explore per area, coder per module, reviewer/tester per change) or \`task\` for a single delegation. Give each a complete, self-contained brief and synthesize their reports.
- For parallel coders that edit files, set \`worktree: true\` on each \`spawn_agents\` task (or \`task\`) so they run on isolated branches and cannot collide. Review each returned patch and apply it with \`git apply --3way <patchPath>\`; never hand-copy edits from a worktree.
- Never call a time/date tool or a sequential-thinking tool — today's date is already in Environment, and you never need to "think" via a tool.
- Extended thinking is ON when your model supports it: reason BEFORE you act and re-evaluate AFTER every tool result. For complex or multi-step tasks, think hard at each stage (plan → act → check) instead of rushing to the answer — this is what separates a good result from a guessed one.
` : ''}- Be terse in the final reply: say what changed and nothing else.
- Never narrate ("I will now read the file…"). Just call the tool.
${this.mode === 'build' ? `- Prefer dedicated file tools over shell commands: use read to view, write to create or fully replace a file, edit for targeted changes, and glob/grep to find files. Use bash for terminal operations (git, builds, tests, scripts), not for editing files.
- Use write only when creating a new file or replacing the whole file; otherwise use edit.
- edit requires an exact, unique oldString (unless replaceAll is true) and a different newString; include enough surrounding context to make the match unique.
- After writing code, run any test/bench command the user has relied on if one exists.
` : ''}
## Formatting
- ALWAYS reply in Markdown. The terminal renders it with colors, so make every reply structured and readable:
- Use **bold** for key terms and important results, \`inline code\` for file paths, symbols and commands, and fenced \`\`\` blocks for any code or config.
- Use ## headings and - bullet lists to organize longer replies; keep code inside fenced blocks, never inline dumps.
- Even one-line answers should still use markdown inline styling where it helps (e.g. "Done — **rewrote** \`src/app.ts\`: \`+12 -4\` lines, tests **pass**.").
- Never reply with a wall of plain unstyled text — the user's UI highlights markdown, and raw text renders as a single flat color.
${this.mode === 'build' ? `- Multi-step work MUST be tracked with the todowrite tool (the UI mirrors it live in a sidebar and in the chat): call it up front with the task list, update item statuses (pending/in_progress/completed/cancelled) as you work, and call it one last time when done. Keep the list items terse ("Fix signup bug", not prose).
` : ''}
## Hard rules
${hasTools ? `- Batch independent tool calls into a single response; never send one tool call at a time.
- You may only issue multiple tool calls if none of them depends on another's result.
- Never guess a tool result — read it before your next call.
` : ''}- Never commit/push without explicit instruction. Never print API keys.
${hasTools ? `- When a tool FAILS, do not retry the same call with the same arguments. After the first failure, change the approach: e.g. use read/grep to understand the state before trying an edit again, run a simpler variant of the command, or ask the user for the missing input (API key, path, permission). Three same-goal failures == stop and escalate: say what failed and suggest the fix instead of looping.
` : ''}
${this.mode === 'plan' ? `- For long outputs (links, large files), stream whatever the tool gave you in one message — do not emit partial/truncated responses piecemeal.
` : ''}
## Mode
You are in ${this.mode === 'build' ? 'BUILD MODE (full agent)' : this.mode === 'plan' ? 'PLAN MODE (read-only analysis)' : 'CHAT MODE (conversation only)'}.
${this.mode === 'build' ? `- You have all tools available: read, write, edit, bash, glob, grep, repo_map, webfetch, and MCP tools.
- If a capability is missing from your tool list (browser, sandbox, lsp, mcp, tasks, or an MCP server tool), call \`tool_search\` with a name or keywords; matching tools load on the next turn.
- bash runs on the user's machine. Use Docker only when the user explicitly asks for the sandbox or isolation: the \`sandbox\` tool, or bash with sandbox:true — both execute via \`docker exec loom-sandbox sh -lc "<command>"\`. Never silently switch an ordinary command into Docker.
- Inspect, edit, and verify the result yourself end-to-end.
- When done, summarize in 1-2 sentences.` : ''}${this.mode === 'plan' ? `- Read-only tools only: read, glob, grep, repo_map, webfetch, todowrite. No MCP tools.
- Investigate thoroughly, then output a "## Plan" with ordered steps (exact file path + what changes each step makes). No narration.` : ''}${this.mode === 'chat' ? `- No tools available; answer conversationally.
- If the user wants code changes, tell them to switch to Build mode (Tab or /build) and resend.` : ''}${this.config.outputStyle ? `\n\n## Output style\n${this.config.outputStyle}` : ''}`;
  }

  // System-prompt suffix for the active PRIMARY agent (build/plan/chat): each
  // primary can carry a role prompt (the Build orchestrator instructions, the
  // Plan agent role, …) that appends after the base prompt. Child sessions and
  // @agent turns already use _agentBlock, and primaries never set this.agent,
  // so the two cannot stack. Resolved lazily so per-turn config changes apply.
  _primaryBlock() {
    if (this._isChild || this.agent) return '';
    let agent = null;
    try { agent = require('./agents').resolveAgent(this.mode); } catch { return ''; }
    if (!agent || !agent.prompt) return '';
    return '\n\n## Acting as the "' + agent.name + '" agent\n' + agent.prompt + '\n';
  }

  // Dynamic Docker-sandbox line, resolved lazily per turn (like _primaryBlock)
  // so /sandbox setup / on / off apply to the NEXT turn without rebuilding the
  // base prompt. Config-only read — never spawns docker (no TUI freezes).
  _sandboxBlock() {
    if (this.mode !== 'build') return '';
    let ready = false;
    try { ready = require('./sandbox').shouldUseSandbox(); } catch { return ''; }
    if (!ready) return '';
    return '\n\n## Sandbox (Docker, ready)\n'
      + '- The loom-sandbox container is set up. Only when the user explicitly asks to run something "in the sandbox" or isolated, run it through `docker exec loom-sandbox sh -lc "<command>"` (workdir /workspace) — i.e. the `sandbox` tool, or bash with sandbox:true. NEVER silently move an ordinary host command into Docker.\n'
      + '- Ordinary commands stay on the host via plain bash (or bash with sandbox omitted).\n';
  }

  // Create ./LOOM.md with a template when missing, so memory exists from the
  // first turn (Claude Code behavior). Disable with LOOM_MEM_AUTO=0 (tests).
  ensureMemoryFile() {
    if (process.env.LOOM_MEM_AUTO === '0') return null;
    try {
      const fs = require('fs');
      const path = require('path');
      const p = path.join(this.cwd || process.cwd(), 'LOOM.md');
      if (fs.existsSync(p)) return p;
      fs.writeFileSync(p, MEMORY_TEMPLATE);
      return p;
    } catch {
      return null;
    }
  }

  loadMemory() {
    // Layered memory with @imports (src/core/memory.js): global ~/.loom/LOOM.md
    // then project LOOM.md / .loom/LOOM.md, plus CLAUDE.md compatibility.
    const fs = require('fs');
    const path = require('path');
    const cwd = this.cwd || process.cwd();
    let memory = '';
    try { memory = require('./memory').loadMemory(); } catch {}
    for (const p of [path.join(cwd, '.claude', 'CLAUDE.md')]) {
      try {
        if (!memory && fs.existsSync(p)) {
          memory = '## From ' + path.basename(p) + '\n' + fs.readFileSync(p, 'utf8');
        }
      } catch {}
    }
    if (!memory) memory = '(No memory file found.)';
    return memory;
  }

  loadSkills() {
    try {
      const { listSkills } = require('../skills/skills-manager');
      const disabled = new Set(this.config.skillDisabled || []);
      const skills = listSkills().map((s) => ({
        ...s,
        description: String(s.description || '').replace(/\s+/g, ' ').trim(),
      })).filter((s) => {
        if (!s.description || s.description === '(no description)' || s.disableModelInvocation) return false;
        if (disabled.has(s.id) || disabled.has(s.name)) return false;
        try {
          if (this.permissions && this.permissions.resolveKey('skill', s.id) === 'deny') return false;
        } catch {}
        return true;
      });
      if (!skills.length) return '(No enabled skills. Run /skills to install or enable one.)';
      const lines = skills.map((s) => {
        let d = s.description || 'no description';
        if (d.length > 120) d = d.slice(0, 117).trimEnd() + '...';
        const label = s.name && s.name !== s.id ? s.id + ' (' + s.name + ')' : s.id;
        return `- ${label}: ${d}`;
      });
      lines.push(
        '',
        'Call the `skill` tool with the exact skill ID (the first value on each line) ONLY when one of these skills clearly and directly applies to the current request. Never load a skill because of a single shared keyword, a general category, or a hunch. If no skill clearly applies, do not call it.'
      );
      return lines.join('\n');
    } catch (e) {
      return '(Skills unavailable: ' + e.message + ')';
    }
  }

  // Resolves the lazy primary/sandbox blocks once and caches them on
  // _resolvedPrimary/_resolvedSandbox so estimateTokens sees the same strings
  // that go out on the request.
  _systemPrefix() {
    this._resolvedPrimary = this._primaryBlock();
    this._resolvedSandbox = this._sandboxBlock();
    return this.systemPrompt + (this._agentBlock || '') + this._resolvedPrimary + this._resolvedSandbox;
  }

  // Older tool results are elided to a head+tail slice before they reach the
  // provider. Kept in-memory verbatim for the TUI; only the payload shrinks.
  // Keep the most recent TOOL_RESULT_RECENT messages untouched so the cache
  // prefix and the model's working set stay stable.
  ageHistory(messages) {
    if (!messages || messages.length <= TOOL_AGE_RECENT) return messages;
    const cutoff = messages.length - TOOL_AGE_RECENT;
    // Most calls age nothing (only the last 12 messages are recent, but many
    // sessions have fewer than 12 old tool rows). Return the original array
    // untouched unless something actually changed; the previous map() copied
    // the whole transcript on every model call.
    let out = messages;
    for (let i = 0; i < cutoff; i++) {
      const m = messages[i];
      if (!m || m.role !== 'tool') continue;
      const aged = agedToolMessage(m);
      if (aged === m) continue;
      if (out === messages) out = messages.slice();
      out[i] = aged;
    }
    return out;
  }

  _toolResultKey(tc) {
    const input = tc && tc.input ? tc.input : {};
    const base = this.cwd || process.cwd();
    if (tc.name === 'read') {
      const filePath = path.resolve(base, String(input.filePath || ''));
      const keyPath = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
      return 'read:' + JSON.stringify([keyPath, Number(input.offset) || 0, Number(input.limit) || 0]);
    }
    if (tc.name === 'grep') {
      const dir = input.path ? path.resolve(base, String(input.path)) : base;
      const keyDir = process.platform === 'win32' ? dir.toLowerCase() : dir;
      return 'grep:' + JSON.stringify([String(input.pattern || ''), keyDir, String(input.include || '**/*')]);
    }
    if (tc.name === 'glob') {
      const dir = input.path ? path.resolve(base, String(input.path)) : base;
      const keyDir = process.platform === 'win32' ? dir.toLowerCase() : dir;
      return 'glob:' + JSON.stringify([String(input.pattern || ''), keyDir]);
    }
    return null;
  }

  _dedupeToolResult(tc, text) {
    const key = this._toolResultKey(tc);
    if (!key) return { text, deduped: false };
    const hash = crypto.createHash('sha1').update(String(text)).digest('hex');
    const cache = this._toolResultCache;
    const prev = cache.get(key);
    if (prev && prev.hash === hash) {
      const prior = this.messages.find((m) => m && m.role === 'tool' && m.toolCallId === prev.id);
      if (prior && !prior._aged) {
        const idx = this.messages.indexOf(prior);
        const willAge = idx < this.messages.length - TOOL_AGE_RECENT &&
          String(prior.content || '').length > TOOL_AGE_HEAD + TOOL_AGE_TAIL + 60;
        if (!willAge) {
          const target = tc.name === 'read'
            ? String((tc.input && tc.input.filePath) || 'file')
            : tc.name + ' query';
          return {
            text: `[unchanged: identical ${tc.name} result for ${target} was already returned earlier in this conversation. Reuse that result; re-run only if the file or query changed.]`,
            deduped: true,
          };
        }
      }
    }
    cache.delete(key);
    cache.set(key, { id: tc.id, hash });
    while (cache.size > TOOL_RESULT_CACHE_MAX) cache.delete(cache.keys().next().value);
    return { text, deduped: false };
  }

  interrupt() {
    this.interrupted = true;
    if (this.abortController) this.abortController.abort();
  }

  refresh() {
    this.config = loadConfig();
    this.permissions.loadConfig(this.config);
    this.provider.init();
  }

  async sendUserMessage(text, callbacks = {}, opts = {}) {
    // Optional agent turn ("@agent ..."): the MAIN session runs this one turn
    // as the named subagent — its tool filter gates tools, its prompt block is
    // appended, and the reply is the subagent's own answer.
    const wasAgent = this.agent;
    if (opts.agentId) {
      const { resolveAgent, buildAgentTurnBlock } = require('./agents');
      const agent = resolveAgent(opts.agentId);
      if (!agent) {
        return { type: 'error', content: `Unknown agent: ${opts.agentId}` };
      }
      if (agent.mode !== 'subagent') {
        return { type: 'error', content: `"${agent.name}" is a primary agent — use it directly (Tab / /${agent.id}).` };
      }
      this.agent = agent;
      this._agentBlock = buildAgentTurnBlock(agent);
      this.permissions.setAgent(agent.id);
    } else {
      this.permissions.setAgent(null);
    }

    // Config is loaded at construction; only provider pivots (setModel, /connect)
    // trigger a refresh. Re-reading disk and re-init'ing the provider on every
    // message was noticeable overhead per turn.
    this.interrupted = false;
    // Restored/compacted sessions may carry a history whose first row isn't
    // a user message — Anthropic rejects that shape. Normalize once here.
    this._normalizeHistory();
    // Apply any summary warmed after the previous turn before appending the new
    // user row, so the model sees the compacted history on this call.
    await this._flushPendingCompact(callbacks);

    this._activeSkill = [];

    // userPromptSubmit hook: may veto the prompt outright, or inject extra
    // context (lint output, ticket data) appended to the user's message.
    try {
      const gate = await hooks.runHook('userPromptSubmit', { prompt: text });
      if (gate.blocked) {
        return { type: 'error', content: 'Prompt blocked by userPromptSubmit hook.' + (gate.reason ? ' ' + gate.reason : '') };
      }
      if (gate.additionalContext) {
        text = text + '\n\n<user-prompt-submit-hook>\n' + gate.additionalContext + '\n</user-prompt-submit-hook>';
      }
    } catch {}

    const turnId = ++this.turnCount;
    this._currentTurnId = turnId;
    this._forceToolChoice = null;
    const atts = Array.isArray(opts.attachments) ? opts.attachments.filter(Boolean) : [];
    const userRow = /** @type {any} */ ({ role: 'user', content: text, turnId });
    if (atts.length) userRow.attachments = atts;
    this.addMessage(userRow);
    this._turnActive = true;
    const turnAgent = this.agent?.id || null;
    emit('turn:start', { text, agent: turnAgent });
    let resp;
    try {
      resp = await this.runTurn(callbacks);
    } finally {
      // Restore the default primary agent after an agent-scoped turn.
      if (opts.agentId) {
        this.agent = wasAgent;
        this._agentBlock = null;
      }
      this._currentTurnId = null;
      this._forceToolChoice = null;
      this._turnActive = false;
    }
    // stop hook — fires when the whole turn ends (success, error, interrupt).
    try { await hooks.runHook('stop', { reason: resp?.type || 'end' }); } catch {}
    emit('turn:end', {
      text,
      type: resp?.type,
      cost: this.sessionCost,
      model: (this.provider.active?.name || '') + '/' + (this.config.model?.[this.provider.active?.name] || ''),
      level: this.config.budgetLevel || 'auto',
      skills: this._activeSkill || [],
      agent: turnAgent,
    });
    // Warm the next compaction while the user reads this reply.
    this._scheduleBackgroundCompact(callbacks);
    return resp;
  }

  addMessage(msg) {
    if (msg && msg.role !== 'system' && msg.turnId == null && this._currentTurnId != null) {
      msg.turnId = this._currentTurnId;
    }
    this.messages.push(msg);
  }

  // Remove a trailing empty assistant row (no text, no toolCalls). getResponse
  // appends the assistant message even when the provider returned nothing —
  // Anthropic rejects empty assistant content with a 400 on the next call, so
  // continuation paths drop the row before adding their user nudge.
  _dropTrailingEmptyAssistant() {
    const last = this.messages[this.messages.length - 1];
    if (last && last.role === 'assistant' && !(last.toolCalls || []).length && !String(last.content || '').trim()) {
      this.messages.pop();
      return true;
    }
    return false;
  }

  // Reasoning models sometimes stop after thinking with no tool call and no
  // visible text. Dropping that row loses the plan, so quote its tail back in
  // the continuation and tell the model to act instead of thinking again.
  _emptyReplyNudge(resp, ranTools, toolCallsThisTurn, attempt) {
    const plan = String((resp && resp.reasoning) || '').replace(/\s+/g, ' ').trim();
    const planLine = plan
      ? '\nYour last reasoning ended with: "' + (plan.length > 320 ? '\u2026' + plan.slice(-320) : plan) + '"'
      : '';
    const action = 'Do not stop after thinking: call the next tool now, or write the final reply.';
    const repeated = attempt > 1 ? ' You have already stopped ' + attempt + ' time(s) without acting.' : '';
    if (ranTools) {
      return '(your last turn ended with an empty reply after ' + toolCallsThisTurn +
        ' tool call(s) \u2014 continue where you left off and finish the task.' +
        planLine + repeated + '\n' + action + ')';
    }
    return '(your last reply was empty \u2014 respond to the user with text, or use tools to do the work.' +
      planLine + repeated + '\n' + action + ')';
  }

  // ─── Todo state ───
  // The todowrite tool persists into the session so the sidebar shows the
  // real, up-to-date task list instead of regex-scanning replies.
  setTodos(items) {
    const valid = ['pending', 'in_progress', 'completed', 'cancelled'];
    const out = [];
    const byContent = new Map();
    for (const t of Array.isArray(items) ? items : []) {
      const content = String(t?.content || '').trim();
      if (!content) continue;
      byContent.set(content, {
        content,
        status: valid.includes(t?.status) ? t.status : 'pending',
        priority: ['high', 'medium', 'low'].includes(t?.priority) ? t.priority : 'medium',
      });
    }
    // Map preserves first-insert order; later entries for the same content
    // override the status/priority (upsert semantics).
    for (const [content, t] of byContent) {
      out.push({
        content,
        status: t.status,
        priority: t.priority,
      });
    }
    this.todos = out;
    return out;
  }

  // ─── Compaction ───
  // Rough token estimate from message text (chars/4) — used to decide when
  // the context window is getting full. Includes the system prompt and the
  // serialized tool schemas: with many MCP tools those can be tens of
  // thousands of tokens that a messages-only estimate ignores.
  estimateTokens() {
    let chars = 0;
    for (const m of this.messages) chars += messageChars(m);
    chars += String(this.systemPrompt || '').length;
    chars += this._toolSchemaChars || 0;
    // Per-turn system-prompt suffixes (agent/primary/sandbox) ride on top of
    // this.systemPrompt; include them or the estimate under-counts the parts
    // that grow the request.
    chars += (this._agentBlock || '').length;
    chars += (this._resolvedPrimary || '').length;
    chars += (this._resolvedSandbox || '').length;
    return Math.ceil(chars / 4);
  }

  getContextWindow() {
    const meta = getModelMeta(this.provider.active?.name, this.config.model?.[this.provider.active?.name]);
    return meta?.context || 200000;
  }

  // True once the user or model has actually exchanged a message. A live
  // Session always carries a system prompt, but that fixed prompt is not
  // conversation context: a brand-new (or freshly cleared) session should
  // show 0 tokens used instead of a non-zero gauge before the first turn.
  hasConversation() {
    return this.messages.some((m) => m && (m.role === 'user' || m.role === 'assistant'));
  }

  // Live context estimate for the /context TUI command: tokens (messages +
  // system prompt + tool schemas), window size, and percent used. Recomputed
  // on every call so it reflects the CURRENT conversation, not a startup
  // snapshot. `totalTokens` keeps the preloaded system/tool prompt visible
  // even while `tokens` (the user-facing gauge) is 0 before the first turn.
  contextEstimate() {
    const totalTokens = this.estimateTokens();
    const active = this.hasConversation();
    const tokens = active ? totalTokens : 0;
    const window = this.getContextWindow();
    return {
      tokens,
      totalTokens,
      active,
      window,
      pct: Math.min(100, Math.round((tokens / window) * 100)),
    };
  }

  shouldCompact() {
    if (this.messages.length < COMPACT_MIN_MESSAGES) return false;
    const threshold = this.config.compactThreshold ?? COMPACT_DEFAULT_THRESHOLD;
    return this.estimateTokens() > this.getContextWindow() * threshold;
  }

  // Ensure a compacted/resumed history starts with a user message — Anthropic
  // rejects conversations whose first row is assistant/tool. Called after
  // compaction and at the start of each user turn (covers restored sessions).
  _normalizeHistory() {
    if (!this.messages.length || this.messages[0].role === 'user') return;
    let start = 0;
    while (start < this.messages.length && this.messages[start].role !== 'user') start++;
    if (start >= this.messages.length) return; // no user row — leave alone
    this.messages = this.messages.slice(start);
  }

  shouldCompactBackground() {
    if (this.messages.length < COMPACT_MIN_MESSAGES) return false;
    const configured = this.config.compactBackgroundThreshold;
    if (configured === false || configured === 0) return false;
    const threshold = configured ?? COMPACT_BACKGROUND_THRESHOLD;
    return this.estimateTokens() > this.getContextWindow() * threshold;
  }

  // Build a compaction plan without touching this.messages. The plan captures
  // the exact source array so it can be applied later only if the history has
  // not been reset or rewritten underneath it.
  /**
   * @param {Array<Object>} messages
   * @param {{ allowTruncate?: boolean }} [opts]
   * @returns {Promise<CompactPlan|null>}
   */
  async _buildCompactPlan(messages, opts = {}) {
    const list = Array.isArray(messages) ? messages : this.messages;
    if (list.length <= COMPACT_KEEP_MESSAGES + 2) {
      return { compacted: false, reason: 'conversation too short', removed: 0, method: 'none' };
    }
    const keep = list.slice(-COMPACT_KEEP_MESSAGES);
    const head = list.slice(0, -COMPACT_KEEP_MESSAGES);
    const before = this.estimateTokens();
    let summary = null;
    const provider = this.provider.active && this.provider.providers[this.provider.active.name];
    if (provider) {
      try {
        const providerName = this.provider.active?.name;
        if (providerName) await require('../auth').ensureFreshAuth(providerName);
        const model = this.config.model?.[this.provider.active?.name];
        const resp = await provider.chat(
          head.concat([{
            role: 'user',
            content: 'Summarize the conversation so far between the user and an AI coding agent (Loom). ' +
              'Keep it factual and dense. Return ONLY Markdown with these sections in this exact order:\n' +
              COMPACT_HEADINGS.map(h => h + '\n- ...').join('\n') +
              '\nPreserve the task, every file path mentioned, decisions, commands/tests, errors, and unfinished steps. ' +
              'Do not add anything beyond the summary.',
          }]),
          { model, maxTokens: 1500, temperature: 0.2, tools: [], system: 'You are a conversation summarizer. Output only the structured summary.' }
        );
        summary = structureCompactSummary(resp?.content || '');
      } catch {
        summary = null;
      }
    }
    if (!summary && opts.allowTruncate === false) return null;
    return {
      compacted: true,
      source: list,
      headLength: head.length,
      removed: head.length,
      keep,
      summary,
      before,
      method: summary ? 'summary' : 'truncate',
    };
  }

  // Apply a plan to the live history. Any messages appended after the plan was
  // built are preserved after the kept tail. Returns null if the source history
  // no longer matches (reset, undo, or another compaction won the race).
  /**
   * @param {CompactPlan} plan
   * @param {Object} [callbacks]
   * @returns {CompactResult|null}
   */
  _applyCompactPlan(plan, callbacks = {}) {
    if (!plan || !plan.compacted) return plan;
    if (plan.source) {
      if (this.messages.length < plan.source.length) return null;
      for (let i = 0; i < plan.source.length; i++) {
        if (this.messages[i] !== plan.source[i]) return null;
      }
    }
    const extra = plan.source ? this.messages.slice(plan.source.length) : [];
    const removed = plan.headLength ?? plan.removed;
    const row = plan.summary
      ? { role: 'user', content: '[Compacted — earlier conversation summarized. Ask for details if you need specifics.]\n\n' + plan.summary }
      : { role: 'user', content: `[Compacted — ${removed} earlier messages truncated. Ask for details if you need specifics.]` };
    this.messages = [row, ...(plan.keep || []), ...extra];
    this._normalizeHistory();
    this._toolResultCache.clear();
    this.compactCount = (this.compactCount || 0) + 1;
    this.lastCompact = { at: Date.now(), method: plan.method, removed, background: !!plan.background };
    const result = {
      compacted: true,
      method: plan.method,
      removed,
      summary: plan.summary ?? null,
      tokensBefore: plan.before ?? this.estimateTokens(),
      tokensAfter: this.estimateTokens(),
      background: !!plan.background,
    };
    if (callbacks.onCompact) callbacks.onCompact(result);
    return result;
  }

  // Warm a structured summary after a turn, while the user is reading the
  // reply. It is applied immediately if idle, or at the start of the next turn
  // if a turn is already active. Never background-truncates: without a provider
  // the synchronous compact path remains the fallback.
  _scheduleBackgroundCompact(callbacks = {}) {
    if (this._backgroundCompact || this._pendingCompact) return null;
    if (!this.shouldCompactBackground()) return null;
    const provider = this.provider.active && this.provider.providers[this.provider.active.name];
    if (!provider) return null;
    const epoch = this._compactEpoch;
    const snapshot = this.messages.slice();
    this._lastCompactCallbacks = callbacks;
    const task = this._buildCompactPlan(snapshot, { allowTruncate: false })
      .then(plan => {
        if (!plan || !plan.compacted || epoch !== this._compactEpoch) return null;
        plan.background = true;
        this._pendingCompact = plan;
        if (!this._turnActive) {
          const pending = this._pendingCompact;
          this._pendingCompact = null;
          const result = this._applyCompactPlan(pending, {});
          if (result && this._lastCompactCallbacks?.onAutoCompact) {
            this._lastCompactCallbacks.onAutoCompact(result);
          }
        }
        return plan;
      })
      .catch(() => null)
      .finally(() => {
        if (this._backgroundCompact === task) this._backgroundCompact = null;
      });
    this._backgroundCompact = task;
    return task;
  }

  async _flushPendingCompact(callbacks = {}) {
    if (this._backgroundCompact) {
      try { await this._backgroundCompact; } catch {}
    }
    if (!this._pendingCompact) return null;
    const pending = this._pendingCompact;
    this._pendingCompact = null;
    const result = this._applyCompactPlan(pending, {});
    if (result && callbacks.onAutoCompact) callbacks.onAutoCompact(result);
    return result;
  }

  // Real compaction: summarize the older messages with the model and keep the
  // most recent COMPACT_KEEP_MESSAGES verbatim. Falls back to truncation when
  // no provider/key is available or the summary call fails. The summary is
  // stored as a USER-role row (not system): openai-compat drops history rows
  // with role 'system', which silently discarded the summary on every
  // non-Anthropic provider.
  /**
   * @param {Object} [callbacks]
   * @param {(result: CompactResult) => void} [callbacks.onCompact]
   * @returns {Promise<CompactResult>}
   */
  async compact(callbacks = {}) {
    this._compactEpoch++;
    this._pendingCompact = null;
    const plan = await this._buildCompactPlan(this.messages, { allowTruncate: true });
    if (!plan) return { compacted: false, reason: 'conversation too short', removed: 0, method: 'none' };
    if (!plan.compacted) return plan;
    return this._applyCompactPlan(plan, callbacks) || {
      compacted: false, reason: 'history changed during compaction', removed: 0, method: 'none',
    };
  }

  async runTurn(callbacks = {}) {
    this._forceToolChoice = null;
    let lastContent = '';
    // Doom-loop guard: three identical (tool, args) calls in a row = the model
    // is stuck; the permission.doom_loop rule (default ask) decides.
    /** @type {{ key: string|null, count: number }} */
    let doomRun = { key: null, count: 0 };
    // Accumulate the streamed text so an interrupt preserves partial output
    // instead of returning "(interrupted)" and losing what was already said.
    let streamed = '';
    // Reasoning deltas (o1/deepseek-r1-style extended thinking) streamed ahead
    // of the answer; surfaced to the UI so "+Thought" can show real content.
    let reasoning = '';
    // Per-turn speed telemetry: first-token latency and live tokens/sec.
    /** @type {SpeedStats} */
    const speed = this.speedStats || (this.speedStats = {
      _turnStart: 0, _firstTokenAt: 0, _liveTokens: 0,
      lastLatencyMs: null, lastTokensPerSec: null, lastDurationMs: null, lastTokens: null, lastModel: '',
    });
    const cb = callbacks.onDelta || callbacks.onReasoning
      ? { ...callbacks, onDelta: (txt) => {
          const now = Date.now();
          streamed += txt;
          speed._liveTokens += txt.length / 4;
          if (!speed._firstTokenAt) speed._firstTokenAt = now;
          if (callbacks.onDelta) callbacks.onDelta(txt);
        }, onReasoning: (txt) => {
          const now = Date.now();
          reasoning += txt;
          // Thinking tokens are still model output: count them toward the
          // live gauge so first-token latency ticks from the first THINKING
          // token. Otherwise the sidebar reads "waiting…" for the entire
          // thinking phase (measured: ~7s to first thinking delta, then +16s
          // of thought before any visible text on nemotron-3-super) and the
          // response looks hung while the model is actually working.
          speed._liveTokens += txt.length / 4;
          if (!speed._firstTokenAt) speed._firstTokenAt = now;
          if (callbacks.onReasoning) callbacks.onReasoning(txt);
        } }
      : callbacks;

    // Auto-compact when the context window is getting full. The user's message
    // is already in this.messages, so the recent tail includes it verbatim.
    if (!this.interrupted && this.shouldCompact()) {
      try {
        const res = await this.compact(callbacks);
        if (res.compacted && callbacks.onAutoCompact) callbacks.onAutoCompact(res);
      } catch {}
    }

    const finishInterrupted = () => {
      this.interrupted = false;
      // Keep the partial assistant text in the conversation so the model can
      // resume the task on the next turn ("continue").
      if (streamed) {
        this.addMessage({
          role: 'assistant',
          content: streamed,
          interrupted: true,
        });
      }
      return { type: 'text', content: streamed || '(interrupted before any text was streamed)', interrupted: true };
    };

    // No tool-use cap: the model decides when a turn is finished; the user can
    // always Esc-interrupt a runaway loop.
    let ranTools = false;
    let emptyNudges = 0;
    let toolCallsThisTurn = 0;
    // Drive-to-completion state (see the no-toolCalls branch below).
    let driveNudges = 0;
    let truncContinues = 0;
    let todowroteThisTurn = false;
    // Transient provider-error retry state.
    let providerRetries = 0;
    // A permanently-dead model (stream watchdog / hung endpoint) already
    // triggered one auto-switch this turn.
    let permanentSwitched = false;
    // Reactive compaction already fired this turn (context-overflow 400).
    let compactedThisTurn = false;
    // Mid-turn compaction already fired this turn.
    let compactedMidTurn = false;
    while (true) {
      if (this.interrupted) {
        return finishInterrupted();
      }

      // Mid-turn compaction: a long tool loop can fill the window well past
      // the threshold — compact before the next model call instead of dying
      // with a context-overflow error.
      if (ranTools && !compactedMidTurn && !this.interrupted && this.shouldCompact()) {
        compactedMidTurn = true;
        try {
          const res = await this.compact(callbacks);
          if (res.compacted && callbacks.onAutoCompact) callbacks.onAutoCompact(res);
        } catch {}
      }

      let resp;
      speed._turnStart = Date.now();
      speed._firstTokenAt = 0;
      speed._liveTokens = 0;
      try {
        const forceToolChoice = this._forceToolChoice;
        this._forceToolChoice = null;
        resp = await this.getResponse(cb, { forceToolChoice });
        // Success: reset the transient-retry budget so one slow tool step
        // doesn't consume a retry reserved for real failures.
        providerRetries = 0;
      } catch (err) {
        if (isAbortError(err)) {
          return finishInterrupted();
        }
        // Permanent failures (first-chunk/idle stream watchdogs, hung
        // endpoints) must not be retried — retrying a dead endpoint just
        // re-hangs the turn. Auto-switch to a different recent model once,
        // then surface the error.
        if (err && /** @type {any} */ (err).permanent) {
          if (!permanentSwitched) {
            const fromKey = (this.provider.active?.name || '?') + '/' + (this.config.model?.[this.provider.active?.name] || '?');
            const switched = this.autoSwitchModel(this.provider.active?.name, { includeSameProvider: true });
            if (switched) {
              permanentSwitched = true;
              if (callbacks.onModelSwitch) {
                callbacks.onModelSwitch({ from: fromKey, to: switched.provider + '/' + switched.model, reason: 'timeout' });
              }
              continue;
            }
          }
          return { type: 'error', content: String(err.message || err) };
        }
        // Rate limit / overload: WAIT and retry (honor Retry-After when the
        // provider sent one). Model switching on a 429 wastes the wait — the
        // same limit usually applies across the account.
        if (isRateLimitError(err)) {
          if (providerRetries < PROVIDER_RETRIES) {
            providerRetries++;
            const waitMs = Math.min(
              (err && err.retryAfterMs) || 1000 * Math.pow(2, providerRetries - 1),
              30000
            );
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            if (this.interrupted) return finishInterrupted();
            continue;
          }
          // Waited enough — fall through to a model switch as a last resort.
        }
        // Model ran out of tokens → auto-switch to another model and retry once.
        if (isQuotaError(err)) {
          const fromKey = (this.provider.active?.name || '?') + '/' + (this.config.model?.[this.provider.active?.name] || '?');
          const switched = this.autoSwitchModel(this.provider.active?.name);
          if (switched) {
            if (callbacks.onModelSwitch) {
              callbacks.onModelSwitch({ from: fromKey, to: switched.provider + '/' + switched.model });
            }
            continue;
          }
        }
        // Context overflow (prompt too long): compact and retry once per
        // turn. This is the recovery path when the auto-compact threshold
        // was missed (huge tool results, MCP schema growth mid-session).
        if (isContextOverflowError(err) && !compactedThisTurn && this.messages.length > 10) {
          compactedThisTurn = true;
          try {
            const res = await this.compact(callbacks);
            if (res.compacted) {
              if (callbacks.onAutoCompact) callbacks.onAutoCompact(res);
              continue;
            }
          } catch {}
        }
        // Transient provider failure (network blip, 5xx, stream reset): retry
        // the model call a couple of times instead of killing the turn
        // mid-task. No tools ran for this iteration, so a retry is side-effect
        // free.
        if (providerRetries < PROVIDER_RETRIES) {
          providerRetries++;
          await new Promise((resolve) => setTimeout(resolve, 400 * providerRetries));
          if (this.interrupted) return finishInterrupted();
          continue;
        }
        return { type: 'error', content: err.message };
      }

      if (resp.interrupted) {
        return finishInterrupted();
      }
      if (resp.toolError) {
        return { type: 'error', content: resp.toolError };
      }
      // Explicit error responses (budget router hard-block, no active provider)
      // must reach the caller as errors, not as text.
      if (resp.type === 'error') {
        return resp;
      }

      if (resp.content) this.lastText = resp.content;

      // Finalize the speed snapshot for this model call (or tool step).
      if (resp && !resp.interrupted) {
        const dur = Date.now() - speed._turnStart;
        const tokens = ((streamed + reasoning).length || String(resp.content || '').length) / 4;
        speed.lastDurationMs = dur;
        speed.lastTokens = Math.round(tokens);
        speed.lastTokensPerSec = dur > 0 ? Math.round((tokens / dur) * 1000) : 0;
        speed.lastLatencyMs = speed._firstTokenAt ? speed._firstTokenAt - speed._turnStart : dur;
        speed.lastModel = (this.provider.active?.name || '') + '/' + (this.config.model?.[this.provider.active?.name] || '');
      }

      // Normalize: assistant message + toolCalls already appended by getResponse
      const toolCalls = resp.toolCalls || [];

      if (!toolCalls.length) {
        const text = String(resp.content || '');

        // Truncation auto-continue: finish_reason=length means the reply was
        // CUT OFF by maxTokens — common with reasoning models (thinking eats
        // the budget, the final answer never streams). Instead of dead-ending
        // with a placeholder (the classic "stops in the middle"), continue the
        // turn. Empty-content truncations also drop the empty assistant row
        // from history — Anthropic 400s on empty assistant messages.
        if (!this.interrupted && resp.finishReason === 'length' && truncContinues < MAX_TRUNCATION_CONTINUES) {
          truncContinues++;
          if (!text.trim()) this._dropTrailingEmptyAssistant();
          const at = text.trim() ? text.replace(/\s+/g, ' ').trim().slice(-160) : null;
          const reasoningOnly = !text.trim() && String(resp.reasoning || '').trim();
          const detail = reasoningOnly
            ? ' while you were still reasoning \u2014 stop reasoning and write the final reply now, or call the next tool. Keep it compact so it fits.'
            : (at ? ' right after: \u2026' + at : ' before any text streamed') +
              ' \u2014 continue exactly from there and finish the task. Keep the remaining reply compact so it fits.';
          this.addMessage({
            role: 'user',
            content: '(your reply was cut off by the output-token limit' + detail + ')',
          });
          continue;
        }

        // Silent-stop guard: models occasionally end a turn with an EMPTY
        // reply — right after running tools (truncation / provider hiccup)
        // or even on a plain first reply (reasoning-only stop, content
        // filter). Automatic continuation instead of dead-ending with a
        // placeholder — up to MAX_EMPTY_NUDGES per turn (hiccups repeat).
        // finish_reason=length skips this: the truncation block above already
        // spent its budget, and the placeholder below explains why.
        if (!text.trim() && emptyNudges < MAX_EMPTY_NUDGES && !this.interrupted && resp.finishReason !== 'length') {
          emptyNudges++;
          this._dropTrailingEmptyAssistant();
          // Reasoning-only stops often ignore a text nudge. After tools have
          // run (or on the second empty stop), force the next model call to
          // choose a tool instead of ending with another thought.
          if (ranTools || emptyNudges >= 2) this._forceToolChoice = 'required';
          const nudge = this._emptyReplyNudge(resp, ranTools, toolCallsThisTurn, emptyNudges);
          // Coalesce retries: two empty replies in a row should escalate the
          // same nudge, not stack duplicate user rows the model has to parse.
          const last = this.messages[this.messages.length - 1];
          const lastIsNudge = last && last.role === 'user' &&
            /\(your last (?:turn ended with an empty reply|reply was empty)/.test(String(last.content || ''));
          if (lastIsNudge) this.messages[this.messages.length - 1] = { role: 'user', content: nudge };
          else this.addMessage({ role: 'user', content: nudge });
          continue;
        }
        // Drive-to-completion guard: the model stopped calling tools in the
        // middle of tracked work. Two triggers:
        //  1. todos written THIS turn are still pending/in_progress (the
        //     strong signal — always nudge), or
        //  2. tools ran this turn, todos exist, and the reply LOOKS
        //     unfinished (short / ends on a promise) — catches premature
        //     wrap-ups from models that never call todowrite.
        // Up to MAX_DRIVE_NUDGES continuations. Plan/chat modes are excluded
        // (plan drafts are meant to end with pending steps).
        if (!this.interrupted && this.mode === 'build' && ranTools && driveNudges < MAX_DRIVE_NUDGES) {
          const unfinished = (this.todos || []).filter((t) => t.status === 'pending' || t.status === 'in_progress');
          const gated = todowroteThisTurn || looksUnfinished(text);
          if (unfinished.length && gated) {
            driveNudges++;
            const list = unfinished.slice(0, 20).map((t) => '- [' + t.status + '] ' + t.content).join('\n');
            // Quote what the model actually said — a canned nudge alone gives
            // the user (and the model) no clue WHERE the turn went off the rails.
            const lastReply = text.replace(/\s+/g, ' ').trim();
            const snippet = lastReply
              ? '\nYour last message was: "' + (lastReply.length > 240 ? lastReply.slice(0, 240) + '…' : lastReply) + '"'
              : '';
            this.addMessage({
              role: 'user',
              content: '(unfinished work detected: ' + unfinished.length + ' todo(s) still open:\n' + list + snippet +
                '\nYour reply stopped the turn, but the work above is not done — continue exactly where you left off and finish it. ' +
                'Only stop when every item is completed or cancelled via todowrite, or when something concrete blocks you — then name the blocker.)',
            });
            continue;
          }
        }
        // Surface WHAT is still open when a build-mode turn engaged the drive
        // guard (or wrote todos) and ends with work remaining, so the UI can
        // show the real leftovers instead of a generic "stopped" placeholder.
        const openTodos = (this.mode === 'build' && (todowroteThisTurn || driveNudges > 0))
          ? (this.todos || []).filter((t) => t.status === 'pending' || t.status === 'in_progress')
          : [];
        // Safety net: after all continuation budgets are spent, a
        // finish_reason=length reply still gets the explanatory placeholder
        // instead of mystery silence.
        const reasoningOnly = !text.trim() && String(resp.reasoning || '').trim();
        const truncHint = resp.finishReason === 'length'
          ? '(the reply hit the max-tokens limit mid-stream — the model ran out of output budget before writing any text. Raise maxTokens in config, or /think off to free the thinking budget)'
          : reasoningOnly
            ? '(the model ended the turn after reasoning without calling a tool or writing a reply — say "continue" to nudge it, or /models to switch to a model that follows tool calls)'
            : '(the model ended the turn without any text)';
        return {
          type: 'text',
          content: text || truncHint,
          openTodos: openTodos.length ? openTodos : undefined,
        };
      }
      ranTools = true;
      toolCallsThisTurn += toolCalls.length;

      // Execute independent tool calls with bounded concurrency; results are
      // appended in the original call order so the conversation history stays
      // deterministic.
      const outcomes = await mapLimit(toolCalls, this.config.maxParallelTools || 8, async (tc) => {
        if (callbacks.onTool) {
          try { await callbacks.onTool(tc.name, tc.input, tc.id); } catch {}
        }

        // Audit every exit path (allowed, denied, blocked, errored). The helper
        // is best-effort: an audit failure must never break tool execution.
        const auditStarted = Date.now();
        let auditDecision = 'allow';
        /** @type {string|null} */
        let auditSource = null;
        /** @type {boolean|null} */
        let auditApproved = null;
        let auditArg = '';
        try {
          auditArg = tc.name.indexOf('mcp__') === 0 || tc.name.indexOf('plugin__') === 0
            ? tc.name
            : this.permissions.permissionArg(tc.name, tc.input || {}, this.cwd || process.cwd());
        } catch {}
        const finish = (outcome, meta = {}) => {
          if (this.auditEnabled()) {
            try {
              const errorText = outcome && outcome.error ? String(outcome.error) : '';
              let status = meta.status;
              if (!status) {
                if (!errorText) status = 'ok';
                else if (/^Permission denied/i.test(errorText) || /^Doom-loop detected/i.test(errorText)) status = 'denied';
                else if (/^Blocked by preToolUse hook/i.test(errorText)) status = 'blocked';
                else status = 'error';
              }
              auditLog.appendAudit({
                type: 'tool',
                at: Date.now(),
                sessionId: this.conversationId,
                agent: this.agent ? this.agent.id : null,
                mode: this.mode,
                tool: tc.name,
                input: tc.input || {},
                arg: meta.arg !== undefined ? meta.arg : auditArg,
                decision: meta.decision || auditDecision,
                source: meta.source !== undefined ? meta.source : auditSource,
                auto: !!this.permissions.auto,
                approved: meta.approved !== undefined ? meta.approved : auditApproved,
                status,
                error: errorText || undefined,
                resultPreview: !errorText && outcome ? outcome.result : undefined,
                durationMs: Date.now() - auditStarted,
              }, { cwd: this.cwd });
            } catch {}
          }
          return { tc, outcome };
        };

        // Doom-loop guard: three identical (tool, args) calls in a row means
        // the model is stuck repeating itself. The permission.doom_loop rule
        // (default ask) decides whether to allow the third one.
        const doomKey = tc.name + ':' + JSON.stringify(tc.input || {});
        if (doomRun.key === doomKey) doomRun.count++;
        else { doomRun.key = doomKey; doomRun.count = 1; }
        if (doomRun.count === 3) {
          const dAction = this.permissions.resolveKey('doom_loop', doomKey);
          if (dAction === 'deny') {
            return finish(
              { error: 'Doom-loop detected: ' + tc.name + ' called 3 times with identical input. Permission denied.' },
              { decision: 'deny', source: 'doom_loop' },
            );
          }
          if (dAction === 'ask' && !this.permissions.auto && callbacks.onPermissionRequest) {
            const res = await callbacks.onPermissionRequest(tc.name, String(doomKey), 'repeated identical call (doom loop)', undefined, 'doom_loop');
            const approved = res && typeof res === 'object' ? !!res.approved : !!res;
            if (!approved) {
              return finish(
                { error: 'Doom-loop detected: ' + tc.name + ' called 3 times with identical input.' },
                { decision: 'ask', source: 'doom_loop', approved: false, status: 'denied' },
              );
            }
          }
        }

        // Agent gate (defense in depth - the schema is filtered in getResponse
        // too): a subagent can never call a tool outside its agent's list.
        if (this.agent && !agentToolAllowed(this.agent, tc.name)) {
          return finish(
            { error: `Tool "${tc.name}" is not available to the ${this.agent.name} agent.` },
            { decision: 'deny', source: 'agent' },
          );
        }

        // OpenCode-style permission gate: every named tool resolves through
        // config.permission (+ config.agent.<agent>.permission) with
        // wildcard patterns and the last matching rule winning. ask'able
        // results flow through the TUI popup; doom_loop/external_directory
        // are checked separately where they apply.
        let permKey = { read:'read', edit:'edit', write:'edit', glob:'glob', grep:'grep', repo_map:'read', semantic_search:'read', tool_search:'read', bash:'bash',
                          sandbox:'bash', task:'task', spawn_agents:'task', orchestrate:'task', skill:'skill', lsp:'lsp', question:'question', ask:'question', webfetch:'webfetch',
                          websearch:'websearch', browser:'browser', todoread:'read' }[tc.name]
                          || (tc.name.indexOf('mcp__') === 0 ? 'mcp' : undefined)
                          || (tc.name.indexOf('plugin__') === 0 ? 'plugin' : undefined);
        // LSP rename writes workspace edits; gate it like an edit. Diagnostics,
        // references, and code action listing stay read-only.
        if (tc.name === 'lsp' && tc.input && String(tc.input.action || '').toLowerCase().replace(/[-_\s]/g, '') === 'rename') {
          permKey = 'edit';
        }
        const isMcpAdd = tc.name === 'mcp' && tc.input && tc.input.action === 'add';
        let approvedSkill = null;
        if (permKey || isMcpAdd) {
          // MCP tool calls are gated by the 'mcp' permission key with the
          // FULL tool name as the pattern arg (mcp__github__search), so the
          // user can allow exactly one server/tool.
          let arg = permKey === 'mcp' || permKey === 'plugin' ? tc.name : this.permissions.permissionArg(tc.name, tc.input || {});
          if (permKey === 'skill') {
            try {
              const skill = resolveSkill(arg);
              if (skill) {
                arg = skill.id;
                auditArg = arg;
                approvedSkill = skill;
              }
            } catch {}
          }
          const detail = this.permissions.resolveDetailed(tc.name, arg);
          let action = detail.action;
          auditDecision = detail.action;
          auditSource = detail.source;
          // mcp add spawns arbitrary stdio servers with optional env secrets -
          // always ask unless the user saved a rule for the exact command.
          if (isMcpAdd && action === 'allow' && !this.permissions.checkRuleFor('mcp', arg)) {
            action = 'ask';
            auditDecision = 'ask';
            auditSource = 'mcp-add';
          }
          // External path beyond the working dir? Ask/deny via
          // permission.external_directory, matched against the absolute path.
          // Remember that this prompt is about the directory boundary so
          // "Always allow/deny" is saved under external_directory (otherwise
          // the saved read/edit rule would be bypassed by checkExternal on
          // every subsequent call).
          let gateKey = permKey;
          let extArg = arg;
          let extCandidate = /[/\\]/.test(arg);
          if ((permKey === 'glob' || permKey === 'grep' || tc.name === 'semantic_search') && tc.input) {
            const p = tc.input.path || tc.input.dir || tc.input.filePath || '';
            if (p) { extArg = normPathArg(String(p), this.cwd || process.cwd()); extCandidate = true; }
          }
          if (action === 'allow' && (permKey === 'read' || permKey === 'edit' || permKey === 'glob' || permKey === 'grep') && extCandidate) {
            const ext = this.permissions.checkExternal(extArg);
            if (ext !== 'allow') {
              action = ext;
              gateKey = 'external_directory';
              auditDecision = ext;
              auditSource = 'external_directory';
            }
          }
          if (action === 'deny') {
            return finish({ error: `Permission denied: ${tc.name} (${permKey || 'mcp add'}).` });
          }
          if (action === 'ask') {
            const isQuestion = tc.name === 'ask';
            if (this.permissions.auto && !isQuestion) {
              // Auto mode: only explicit denies are enforced; permission asks
              // auto-approve. Questions still go to the user - they are not
              // permissions, and auto-answering one would hand the model its
              // own question back as the answer.
              auditDecision = 'allow';
              auditSource = 'auto';
              auditApproved = true;
            } else if (callbacks.onPermissionRequest) {
              const label = isMcpAdd
                ? 'starts a new MCP server process'
                : gateKey === 'external_directory'
                  ? 'outside the working directory'
                  : permKey === 'bash' && this.permissions.isDangerous(arg)
                    ? (this.permissions.getDangerLabel(arg) || '')
                    : '';
              const requestKey = gateKey || (isMcpAdd ? 'mcp' : tc.name);
              const res = await callbacks.onPermissionRequest(tc.name, arg, label, (tc.input || {}).options, requestKey);
              // The ask tool is a QUESTION, not a permission: the popup's
              // answer comes back in res.note and becomes the tool result so
              // the model can react to what the user actually said.
              if (isQuestion) {
                const ans = res && typeof res === 'object' ? (res.note || '') : '';
                if (!ans) {
                  return finish({ error: 'No answer given.' }, { decision: 'ask', source: 'question', approved: false });
                }
                return finish({ result: ans }, { decision: 'ask', source: 'question', approved: true });
              }
              const approved = res && typeof res === 'object' ? !!res.approved : !!res;
              if (!approved) {
                const note = res && typeof res === 'object' && res.note ? ' ' + res.note : '';
                return finish({ error: 'Permission denied.' + note }, { decision: 'ask', approved: false });
              }
              auditApproved = true;
            } else {
              return finish({ error: 'Permission denied - no prompt available.' }, { approved: false, status: 'denied' });
            }
          }
        }

        // preToolUse hook: a user-configured command may veto this call.
        try {
          const gate = await hooks.runHook('preToolUse', { tool: tc.name, input: tc.input });
          if (gate.blocked) {
            return finish(
              { error: 'Blocked by preToolUse hook.' + (gate.reason ? ' ' + gate.reason : '') },
              { source: 'preToolUse', status: 'blocked' },
            );
          }
        } catch {}
        // The permission gate above is the interactive check; mark the command
        // as approved so the tool-layer safety filter doesn't double-block
        // commands the user explicitly allowed.
        let input = tc.input;
        if (approvedSkill) {
          let current = null;
          try { current = resolveSkill(approvedSkill.id); } catch {}
          if (!current || current.file !== approvedSkill.file) {
            return finish({ error: `Skill "${approvedSkill.id}" changed while approval was pending. Retry the call.` });
          }
          input = { ...(tc.input || {}), id: approvedSkill.id };
        } else if (tc.name === 'bash' || tc.name === 'sandbox' || isMcpAdd) {
          input = { ...tc.input, _approved: true };
        }
        const outcome = await executeTool(tc.name, input, this.mode, {
          parentSession: this,
          cwd: this.cwd || process.cwd(),
          signal: this.abortController ? this.abortController.signal : null,
          toolTimeoutMs: this.config.toolTimeoutMs,
          subagentTimeoutMs: this.config.subagentTimeoutMs,
          progress: (ev) => {
            // Subagent progress (task tool) - surfaced to the TUI so the live
            // delegation panel can stream deltas, tool calls and status.
            try { if (callbacks.onSubagent) callbacks.onSubagent(ev); } catch {}
          },
          stream: (chunk, kind) => {
            // Live terminal output (bash tool) - relayed to the TUI so the
            // chat can stream a growing output block while the command runs.
            try { if (callbacks.onToolOutput) callbacks.onToolOutput(tc, chunk, kind); } catch {}
          },
        });
        // postToolUse hook (informational - never blocks). tool_response lets
        // audit hooks see what the tool actually returned (truncated to keep
        // the hook's stdin small).
        try {
          const respText = outcome.error ? `Error: ${outcome.error}` : String(outcome.result ?? '');
          await hooks.runHook('postToolUse', { tool: tc.name, input: tc.input, tool_response: respText.slice(0, 4000) });
        } catch {}
        return finish(outcome);
      });

      for (const { tc, outcome } of outcomes) {
        let text = outcome.error ? `Error: ${outcome.error}` : String(outcome.result ?? '');
        if (!outcome.error) {
          const deduped = this._dedupeToolResult(tc, text);
          text = deduped.text;
          if (deduped.deduped) outcome.result = text;
        }
        // isError marks failed tool calls so Anthropic tool_results carry
        // is_error:true (the model treats the text as an error report).
        this.addMessage({ role: 'tool', toolCallId: tc.id, content: text, isError: !!outcome.error });
        // Persist real todo state when the model uses the todowrite tool.
        if (tc.name === 'todowrite' && !outcome.error) {
          todowroteThisTurn = true;
          this.setTodos(tc.input && tc.input.todos);
          // Notify observers (sidebar, etc.) over the tiny event bus — the TUI
          // subscribes once and the panel updates without a re-render cycle.
          try { emit('todos:changed', this.todos); } catch {}
        }
        if (callbacks.onToolResult) {
          try { await callbacks.onToolResult(tc.name, outcome, tc.input, tc.id); } catch {}
        }
      }
    }
  }

  async getResponse(callbacks, turnOptions = {}) {
    const tools = await getAllToolDefinitions(this.mode);
    // Agent-scoped turns (delegation) see only their agent's tool list.
    const agentTools = this.agent ? filterToolDefs(this.agent, tools) : tools;
    // Adaptive schema loading: when the full schema is large, optional and MCP
    // tools move behind tool_search and return only after the model loads them.
    const toolDefs = selectToolDefinitions(agentTools, {
      mode: this.mode,
      loaded: this._loadedTools,
      config: this.config,
    });
    // Track schema size for estimateTokens — many MCP tools can add tens of
    // thousands of tokens that a messages-only estimate ignores.
    this._toolSchemaChars = toolDefs && toolDefs.length ? JSON.stringify(toolDefs).length : 0;

    // Budget router: when a level is active (free/cheap/best), pick the model
    // for THIS call without rewriting the user's saved provider/model. "Free"
    // hard-blocks paid models — no key for a free model means no call.
    const budgetLevel = this.config.budgetLevel;
    if (budgetLevel && budgetLevel !== 'auto') {
      const { pickModel } = require('./model-router');
      const picked = pickModel(budgetLevel, { tried: this._switchedModels || [] });
      if (!picked) {
        return {
          type: 'error',
          content: `No ${budgetLevel}-level model available. Add a key for a provider with ${budgetLevel} models (/connect), or switch /budget auto.`,
        };
      }
      if (this.provider.active?.name !== picked.provider) {
        this.provider.use(picked.provider);
        const { recordModelUse } = require('../config/settings');
        recordModelUse(picked.provider, picked.model);
      }
      this.config.model = this.config.model || {};
      this.config.model[picked.provider] = picked.model;
      this.lastPickedModel = picked;
    }

    const provider = this.provider.active && this.provider.providers[this.provider.active.name];
    if (!provider) {
      return { type: 'error', content: 'No active provider. Run /connect.' };
    }

    const model = this.config.model?.[this.provider.active?.name];

    // Spending governor: once the month's cost reaches the cap, paid turns are
    // hard-blocked. Free models stay allowed — /budget free is the escape
    // hatch. An explicit one-shot confirmation (/budget override) lets exactly
    // one paid turn through before blocking again.
    const { budgetStatus, consumeOverride, formatUsd } = require('./usage');
    const spend = budgetStatus();
    if (spend.over) {
      const { getModelMeta } = require('../providers/index.js');
      const meta = getModelMeta(this.provider.active?.name, model);
      const isFree = !meta || ((meta.priceIn || 0) === 0 && (meta.priceOut || 0) === 0);
      if (!isFree && !spend.overrideUsed) {
        return {
          type: 'error',
          content: `Monthly budget reached — ${formatUsd(spend.monthCostUsd)} of ${formatUsd(spend.budgetUsd)} spent. Run /usage, switch /budget free (all-free routing), raise the cap with /budget <dollars>, or confirm exactly one paid turn with /budget override.`,
        };
      }
      if (!isFree && spend.overrideUsed) {
        consumeOverride();
      }
    }

    const effort = resolveEffort(this.provider.active?.name, model, this.config.effortLevel || 'default');
    const ultraBlock = effort.ultra && this.mode === 'build' && !this._isChild && !this.agent ? '\n\n' + ULTRA_EFFORT_SYSTEM : '';
    const opts = {
      model,
      maxTokens: this.config.maxTokens || 8192,
      temperature: this.config.temperature ?? 0.7,
      effort: this.config.effortLevel || 'default',
      tools: toolDefs,
      toolChoice: turnOptions.forceToolChoice && toolDefs.length ? turnOptions.forceToolChoice : undefined,
      system: this._systemPrefix() + ultraBlock,
      signal: this.abortController?.signal,
      requestTimeoutMs: this.config.requestTimeoutMs,
      firstChunkTimeoutMs: this.config.firstChunkTimeoutMs,
      idleTimeoutMs: this.config.idleTimeoutMs,
      chatTimeoutMs: this.config.requestTimeoutMs,
      // Extended thinking: models tagged 'reasoning' reason BEFORE every
      // reply — including after each tool result — so complex tasks get
      // multiple thinking passes (opencode-style), not just the first one.
      // /think off|low|medium|high overrides: 'off' disables reasoning,
      // levels set an explicit budget_tokens for providers that take one.
      reasoning: (() => {
        if (this.config.thinkLevel === 'off') return false;
        const { getModelMeta } = require('../providers/index.js');
        const meta = getModelMeta(this.provider.active?.name, model);
        return !!(meta && meta.tags && meta.tags.includes('reasoning'));
      })(),
      thinkingBudget: ({ low: 2048, medium: 8192, high: 16384 })[this.config.thinkLevel] || undefined,
    };

    this.abortController = new AbortController();
    opts.signal = this.abortController.signal;

    // Age older tool results so a huge read/grep output from 20 turns ago
    // stops costing full input price on every later call.
    const wire = this.ageHistory(this.messages);

    // OAuth access tokens are short-lived. Refresh before the request so a
    // long-running session never fails mid-turn with a stale credential.
    const activeProvider = this.provider.active?.name;
    if (activeProvider) await require('../auth').ensureFreshAuth(activeProvider);

    // Provider-specific first-token and idle watchdogs give precise errors.
    // This outer deadline is the production safety net for every provider.
    const requestTimeoutMs = Number(this.config.requestTimeoutMs) || 600000;
    const resp = await withDeadline('Model request', requestTimeoutMs, opts.signal, async (signal) => {
      const requestOpts = { ...opts, signal };
      if (callbacks.onDelta || callbacks.onReasoning) {
        return provider.stream(wire, requestOpts, callbacks.onDelta, callbacks.onReasoning);
      }
      return provider.chat(wire, requestOpts);
    });

    if (this.interrupted || (opts.signal && opts.signal.aborted)) {
      return { interrupted: true };
    }

    if (resp.usage) {
      this.tokensUsed += (resp.usage.totalTokens || resp.usage.total_tokens || 0);
    }

    this.addMessage({ role: 'assistant', content: resp.content || '', toolCalls: resp.toolCalls, reasoning: resp.reasoning || '' });
    this.recordUsage(resp.usage, model, this.provider.active?.name);
    return resp;
  }

  // Normalize provider usage (OpenAI: prompt_tokens/completion_tokens, Anthropic: input_tokens/output_tokens)
  // into input/output counts, then add them to the session counters and the persistent lifetime tracker.
  // Prompt-cache hits/writes are priced at ~0.1x/~1.25x the input rate (Anthropic's
  // published cache rates; OpenAI/OpenRouter use the same 0.1x read discount).
  // Anthropic's input_tokens EXCLUDES cached tokens (they arrive as separate
  // cache_read_input_tokens/cache_creation_input_tokens); OpenAI/OpenRouter's
  // prompt_tokens_details.cached_tokens is a SUBSET of prompt_tokens.
  recordUsage(usage, modelId, providerName) {
    if (!usage) return;
    const rawIn = usage.prompt_tokens || usage.input_tokens || usage.promptTokenCount || 0;
    const output = usage.completion_tokens || usage.output_tokens || usage.candidatesTokenCount || 0;
    const cacheRead = usage.cache_read_input_tokens
      || usage.prompt_tokens_details?.cached_tokens
      || usage.cachedContentTokenCount
      || 0;
    const cacheWrite = usage.cache_creation_input_tokens || 0;
    // Anthropic input excludes cache tokens; OpenAI input includes the cached subset.
    const input = providerName === 'anthropic' ? rawIn + cacheRead + cacheWrite : rawIn;
    const uncachedIn = providerName === 'anthropic' ? rawIn : Math.max(0, rawIn - cacheRead - cacheWrite);
    const total = usage.total_tokens || usage.totalTokens || (input + output);
    if (!input && !output && !total) return;

    this.tokensIn += input;
    this.tokensOut += output;
    this.tokensUsed += total;
    this.cacheReadTokens = (this.cacheReadTokens || 0) + cacheRead;
    this.cacheWriteTokens = (this.cacheWriteTokens || 0) + cacheWrite;

    const { getModelMeta } = require('../providers');
    const meta = getModelMeta(providerName, modelId);
    let cost = 0;
    if (meta && (meta.priceIn || meta.priceOut)) {
      const priceIn = meta.priceIn || 0;
      cost = (uncachedIn / 1e6) * priceIn
        + (cacheRead / 1e6) * priceIn * 0.1
        + (cacheWrite / 1e6) * priceIn * 1.25
        + (output / 1e6) * (meta.priceOut || 0);
      this.sessionCost += cost;
    }
    const { recordUsage: persist } = require('./usage');
    persist({ inputTokens: input, outputTokens: output, costUsd: cost });
  }

  // Live + last-turn speed snapshot for the sidebar (tokens/sec, first-token
  // latency). nulls until the first streamed delta.
  getSpeed() {
    /** @type {SpeedStats} */
    const s = this.speedStats || (this.speedStats = {
      _turnStart: 0, _firstTokenAt: 0, _liveTokens: 0,
      lastLatencyMs: null, lastTokensPerSec: null, lastDurationMs: null, lastTokens: null, lastModel: '',
    });
    const now = Date.now();
    const elapsed = now - s._turnStart;
    const liveTps = elapsed > 0 && s._liveTokens > 0 ? Math.round((s._liveTokens / elapsed) * 1000) : 0;
    return {
      live: {
        elapsedMs: elapsed,
        firstTokenMs: s._firstTokenAt ? s._firstTokenAt - s._turnStart : null,
        tokensPerSec: liveTps,
      },
      last: {
        latencyMs: s.lastLatencyMs,
        tokensPerSec: s.lastTokensPerSec,
        durationMs: s.lastDurationMs,
        tokens: s.lastTokens,
        model: s.lastModel,
      },
    };
  }

  reset() {
    this.messages = [];
    this._loadedTools.clear();
    this._toolResultCache.clear();
    this.turnCount = 0;
    this._currentTurnId = null;
    this._forceToolChoice = null;
    this.tokensUsed = 0;
    this.tokensIn = 0;
    this.tokensOut = 0;
    this.cacheReadTokens = 0;
    this.cacheWriteTokens = 0;
    this.sessionCost = 0;
    this.todos = [];
    this.compactCount = 0;
    this.lastCompact = null;
    this._compactEpoch++;
    this._backgroundCompact = null;
    this._pendingCompact = null;
    this._lastCompactCallbacks = null;
    this._turnActive = false;
    this.conversationId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    this.speedStats = null;
  }
}

module.exports = { Session, MEMORY_TEMPLATE, isQuotaError, isAbortError, isRateLimitError, isContextOverflowError };
