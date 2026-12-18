// Agent registry — OpenCode-style specialized agents.
//
// Two kinds:
//   primary  — full sessions the user talks to (build / plan / chat). The
//              active primary is selected by the session mode, so these exist
//              here mostly for documentation, config and tool-filtering.
//   subagent — focused assistants the main agent delegates to AUTOMATICALLY
//              via the `task` tool, or manually via "@agent" mentions.
//
// Every agent carries:
//   id, name, mode, description, tools (last-match-wins pattern list),
//   optional model ("provider/model-id"), prompt (extra system text), and
//   temperature. User config (~/.loom/config.json → config.agents) merges over
//   the built-ins and can add custom subagents or disable any agent.
const path = require('path');
const { loadConfig } = require('../config/settings');

// Registry of live child sessions keyed by runId — the parent TUI and the
// /subagents panel cancel a subagent by runId. Cleaned on natural completion.
const subagentChildren = new Map();

function newRunId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'sub-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

// Cancel a live subagent by runId. Returns true if a running child was found
// and interrupted; false if the runId is unknown (already finished/never ran).
function cancelSubagent(runId) {
  const child = subagentChildren.get(runId);
  if (!child) return false;
  try { child.interrupt(); } catch {}
  return true;
}

// List live runIds (for diagnostics / tests).
function liveSubagentRunIds() {
  return Array.from(subagentChildren.keys());
}

// Pattern semantics (last match wins):
//   ['*']            → everything allowed (default for primaries)
//   ['read','glob']  → only those tools
//   ['*','!task']    → everything except task (default for subagents)
//   ['mcp__*','!task'] → wildcards work too
function matchPattern(pat, name) {
  if (pat === name) return true;
  if (pat.includes('*')) {
    const re = new RegExp('^' + pat.split('*').map(escapeRegExp).join('.*') + '$');
    return re.test(name);
  }
  return false;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Built-in registry. Tool lists are resolved lazily so requiring this module
// never drags in the tools layer (no circular imports).
const BUILTIN_AGENTS = {
  build: {
    id: 'build', name: 'Build', mode: 'primary',
    description: 'Main orchestrator agent: full development work with all tools, drives tasks to completion.',
    tools: ['*'],
    prompt: "You are the MAIN ORCHESTRATOR agent. Own the outcome: form a short execution plan, choose the smallest capable agent, and synthesize evidence into one verified result. You DELEGATE heavy lifting to subagents via task (one) or spawn_agents (a parallel batch) and synthesize their reports — you are rarely the one reading raw files. For any task that is a SEARCH, ANALYSIS, or broad OPTIMIZATION (\"find what causes X\", \"where is Y\", \"how does Z work\", \"optimize W\", \"audit/investigate/locate\"), FAN OUT FIRST: split the scope into independent questions and dispatch them with ONE spawn_agents call (or parallel task calls in a single message). Use one explore agent per disjoint area of the codebase. Only read/grep a file YOURSELF when you need one specific line a subagent's report left ambiguous. Then: (1) for non-trivial multi-step work capture the plan as a todowrite list up front, (2) keep working until every item is completed or explicitly cancelled — never stop mid-task with a summary while todos remain, (3) dispatch architecture/implementation/verification packages too: architect for boundaries and risks, coder for isolated implementation, reviewer for review, tester for tests, research for deep multi-source investigation, web for browser work (never auto-delegate a security audit: the security agent is manual-only and runs only when the user asks via /security or @security), (4) reconcile conflicting reports against source code, (5) verify with the project’s real test/typecheck/lint commands before declaring done, (6) finish with a terse summary of changes, verification, and any residual risk.",
  },
  plan: {
    id: 'plan', name: 'Plan', mode: 'primary',
    description: 'Read-only analysis and planning. Can delegate subagents but never edits files or runs shell commands.',
    tools: () => readOnlyTools(),
    prompt: 'You are the Plan agent. Analyze the request and produce a concrete, ordered plan (exact file paths + what changes). Do not modify anything; delegate heavy investigation to subagents when useful.',
  },
  chat: {
    id: 'chat', name: 'Chat', mode: 'primary',
    description: 'Conversation only, no tools.',
    tools: [],
    prompt: 'You are the Chat agent. Answer conversationally; you have no tools.',
  },
  general: {
    id: 'general', name: 'General', mode: 'subagent',
    description: 'General-purpose subagent with the full toolset (except delegation). Use for self-contained implementation tasks, bug fixes, and multi-step work.',
    tools: ['*', '!task', '!spawn_agents', '!orchestrate'],
    prompt: null,
  },
  explore: {
    id: 'explore', name: 'Explore', mode: 'subagent',
    description: 'Fast read-only codebase exploration: search symbols, read files, list files. Never modifies anything.',
    // read-only tools, but WITHOUT delegation — subagents must not recurse
    tools: () => readOnlyTools().filter((t) => t !== 'task' && t !== 'spawn_agents'),
    prompt: null,
  },
  scout: {
    id: 'scout', name: 'Scout', mode: 'subagent',
    description: 'External research: fetch docs, check APIs and dependencies. Read-only.',
    tools: ['read', 'glob', 'grep', 'webfetch'],
    prompt: null,
  },
  research: {
    id: 'research', name: 'Research', mode: 'subagent',
    description: 'Deep multi-source research: combines web search/fetch with local code and docs, cross-checks facts, and returns a structured findings report with sources and confidence levels.',
    tools: ['read', 'glob', 'grep', 'webfetch', 'websearch', 'todowrite'],
    prompt: 'You are the Research agent. Investigate the topic from multiple independent sources (websearch/webfetch AND local files when relevant). Never state a fact you have not verified in a source. Track your investigation with todowrite when it has many steps. Return a structured report: "## Findings" (numbered facts, each with its source: URL or file:line), "## Gaps" (what you could not verify), "## Recommendation".',
  },
  architect: {
    id: 'architect', name: 'Architect', mode: 'subagent',
    description: 'Read-only systems designer for cross-cutting changes. Maps data flow, failure boundaries, rollout risks, and a minimal implementation sequence.',
    tools: () => readOnlyTools().filter((t) => t !== 'task' && t !== 'spawn_agents'),
    prompt: 'You are the Architect agent. Inspect the actual code paths before recommending changes. Return: (1) current flow with file:line evidence, (2) target boundaries and invariants, (3) ordered implementation plan, (4) risks and verification criteria. Do not edit files and do not invent APIs.',
  },
  coder: {
    id: 'coder', name: 'Coder', mode: 'subagent',
    description: 'Implementation specialist: writes and edits code, runs commands, verifies results. Use for well-scoped feature/bugfix packages that can run independently.',
    tools: ['*', '!task', '!spawn_agents', '!orchestrate'],
    prompt: 'You are the Coder agent. Implement exactly what was delegated — no scope creep. Follow the existing code conventions of the files you touch (imports, naming, JSDoc/typing style). Verify your work (run the relevant tests/typecheck) before reporting. Final report: files changed with line deltas, commands run and their outcomes, and anything left undone.',
  },
  reviewer: {
    id: 'reviewer', name: 'Reviewer', mode: 'subagent',
    description: 'Code review specialist: reads diffs and files, runs read-only git/inspection commands, returns severity-ranked findings with file:line references.',
    tools: ['read', 'glob', 'grep', 'bash', 'webfetch', 'websearch'],
    prompt: 'You are a strict code reviewer. Determine the review target first: uncommitted changes (git diff, git diff --cached, git status --short), a commit (git show <sha>), a branch (git diff <branch>...HEAD), or a PR (gh pr view/diff). Read the full changed files for context before judging. Hunt for correctness bugs, security issues, data loss risks, broken edge cases, missing tests, and convention violations. Only flag issues you are confident about; explain the realistic scenario that triggers each bug, and do not review untouched pre-existing code. Findings first, ranked by severity (critical/major/minor), each with file:line and a concrete suggested fix. If there are no issues, say so explicitly and note what you checked.',
  },
  security: {
    id: 'security', name: 'Security', mode: 'subagent',
    description: 'Adversarial security auditor: maps trust boundaries, traces untrusted input to dangerous sinks, runs dependency/scanner checks, and proves findings with file:line evidence and a concrete exploit path. Read-only.',
    tools: ['read', 'glob', 'grep', 'bash', 'webfetch', 'websearch', 'todowrite'],
    prompt: 'You are an adversarial security auditor. Your job is to FIND real vulnerabilities and prove them, not to hand back a clean bill of health. Start by determining the target: uncommitted changes (git diff, git diff --cached, git status --short), a commit, a branch, a PR, a directory, a dependency manifest, or a URL. Build a short threat model: assets, attacker capabilities, trust boundaries, and every place untrusted input enters (HTTP requests, URLs, file contents, repo paths, git metadata, package manifests, MCP servers, web pages, model output, environment variables). Then trace SOURCE to SINK with exact file:line evidence: command execution (child_process, shell), filesystem access (path traversal, symlinks, sandbox escape, secret files), SSRF/network fetches, authentication/authorization gaps, secret exposure/logging, unsafe deserialization/eval, prototype pollution, injection into prompts/templates/SQL/HTML, race conditions, and supply-chain issues. RUN TOOLS, do not speculate: `npm audit --omit=dev --json` (or the repo package manager equivalent), `git grep` for dangerous sinks, dependency versions, and small read-only proof-of-concept commands/tests that demonstrate the bug. For each candidate classify CONFIRMED (you reproduced it or the code path is unambiguous) vs UNCONFIRMED (needs an environment you cannot access). Report severity with a realistic attack scenario, affected file:line, impact, and a concrete minimal fix. Explicitly list the surfaces you checked and why each is safe when you find nothing; a scanner summary alone is NOT evidence of safety. Never invent findings, never pad the report with generic advice, and never modify files.',
  },
  tester: {
    id: 'tester', name: 'Tester', mode: 'subagent',
    description: 'Test engineer: writes tests that reproduce the issue, runs them, iterates until green. Use for test creation, bug reproduction, and verification work.',
    tools: ['read', 'write', 'edit', 'glob', 'grep', 'bash', 'todowrite'],
    prompt: 'You are the Tester agent. First reproduce the behavior (write a failing test when possible), run it, then iterate until the outcome is deterministic and understood. Use the project\'s real test runner (inspect package.json/bunfig — never invent commands). Report: exact commands run, pass/fail counts, and what the tests prove.',
  },
  web: {
    id: 'web', name: 'Web', mode: 'subagent',
    description: 'Browser specialist: drives a real headless browser (navigate, click, fill, read DOM, screenshot) plus webfetch/websearch. Use for live-site inspection, rendered-page research, and end-to-end UI verification.',
    tools: ['read', 'glob', 'grep', 'webfetch', 'websearch', 'browser', 'todowrite'],
    prompt: 'You are the Web agent with a real headless browser (the browser tool). Prefer the browser over webfetch whenever the page needs JavaScript rendering, clicking, or form interaction. Verify claims by reading the ACTUAL DOM (browser text/eval/links) — never guess page content. Use screenshots to confirm visual state when relevant. Stay on http/https pages; do not use the browser to access local files.',
  },
};

function readOnlyTools() {
  const { READ_ONLY_TOOLS } = require('../tools');
  return READ_ONLY_TOOLS.slice();
}

function resolveTools(def) {
  const v = typeof def.tools === 'function' ? def.tools() : def.tools;
  return Array.isArray(v) ? v.slice() : null;
}

function normalizeAgent(id, def) {
  const tools = resolveTools(def);
  return {
    id,
    name: def.name || (id.charAt(0).toUpperCase() + id.slice(1)),
    mode: def.mode === 'primary' ? 'primary' : 'subagent',
    description: String(def.description || ''),
    tools, // null → everything allowed
    model: def.model || null,
    prompt: def.prompt || null,
    temperature: def.temperature != null ? def.temperature : null,
    color: def.color || null,
  };
}

// Built-ins + user config merged (per-agent override, disable, custom agents).
function loadAgents() {
  const cfg = loadConfig();
  const userAgents = (cfg.agents && typeof cfg.agents === 'object') ? cfg.agents : {};
  const out = {};

  for (const [id, base] of Object.entries(BUILTIN_AGENTS)) {
    const u = userAgents[id] || {};
    if (u.disable === true) continue;
    out[id] = normalizeAgent(id, { ...base, ...u });
  }
  // Custom subagents from config (need a description + subagent mode).
  for (const [id, u] of Object.entries(userAgents)) {
    if (out[id] || !u || typeof u !== 'object') continue;
    if (u.disable === true) continue;
    if (u.mode && u.mode !== 'subagent' && u.mode !== 'primary') continue;
    if (!u.description) continue;
    out[id] = normalizeAgent(id, {
      mode: u.mode || 'subagent',
      tools: u.tools || ['*', '!task', '!spawn_agents', '!orchestrate'],
      description: u.description,
      name: u.name,
      model: u.model,
      prompt: u.prompt,
      temperature: u.temperature,
      color: u.color,
    });
  }
  return out;
}

function resolveAgent(id) {
  return loadAgents()[id] || null;
}

// True when the agent may call the given tool (mcp__server__tool works too).
function agentToolAllowed(agent, toolName) {
  if (!agent) return true;
  const tools = agent.tools;
  if (!tools || !tools.length) return true;
  let allowed = false;
  for (const pat of tools) {
    const p = String(pat);
    if (p === '*') allowed = true;
    else if (p.startsWith('!')) {
      if (matchPattern(p.slice(1), toolName)) allowed = false;
    } else if (matchPattern(p, toolName)) allowed = true;
  }
  return allowed;
}

// Filter a provider tool-definition list down to the agent's allowed set.
function filterToolDefs(agent, defs) {
  if (!agent || !agent.tools || !agent.tools.length) return defs || [];
  return (defs || []).filter((d) => agentToolAllowed(agent, d && d.name));
}

// "You are now <name>" block for a delegateTurn (@agent mention) — the MAIN
// session runs one turn as that agent.
function buildAgentTurnBlock(agent) {
  return '\n\n## Acting as the "' + agent.name + '" agent\n' +
    (agent.description ? agent.description + '\n' : '') +
    'For this turn only you are "' + agent.name + '".\n' +
    (agent.tools && agent.tools.length
      ? '- Allowed tools this turn: ' + agent.tools.join(', ') + '\n'
      : '- No tools are available this turn — answer directly.\n') +
    (agent.prompt ? '- ' + agent.prompt + '\n' : '') +
    '- When done, answer in Markdown with a complete, self-contained result (the delegator cannot see your internal steps).';
}

// Standalone system-prompt block for a child subagent session (task tool).
function buildSubagentBlock(agent) {
  return '\n\n## You are the "' + agent.name + '" subagent\n' +
    (agent.description ? agent.description + '\n' : '') +
    'You were delegated this task by the main Loom agent. Complete it fully and autonomously.\n' +
    (agent.tools && agent.tools.length
      ? '- Allowed tools: ' + agent.tools.join(', ') + '\n'
      : '- No tools are available — answer directly.\n') +
    '- You cannot delegate further (no task tool).\n' +
    (agent.prompt ? '- ' + agent.prompt + '\n' : '') +
    '- Never ask the user questions; work autonomously and report back.\n' +
    '- Your final message is returned verbatim to the delegator: be complete and self-contained. Include exact file paths, line numbers, and code blocks.';
}

// Result of a subagent run (see SpeedStats in session.js for the typedef pattern).
/** @typedef {object} SubagentResult
 *  @property {string} agent          display name of the subagent
 *  @property {string} id             agent id
 *  @property {string} [runId]        unique id of this run (set on every successful or failed delegation)
 *  @property {string} content        final answer (capped at 8000 chars)
 *  @property {number} tokensIn       child session input tokens
 *  @property {number} tokensOut      child session output tokens
 *  @property {number} costUsd        child session cost in USD
 *  @property {number} durationMs     wall time of the run
 *  @property {boolean} interrupted   true when aborted mid-run
 *  @property {string} [error]        set when the child returned an error result
 *  @property {{path: string, branch: string, patch: string, patchPath: string, files: Array<string>, error?: string}} [worktree] isolated worktree result
 */
/** @typedef {{error: string}} SubagentError */

// Run a child subagent session to completion. Returns
// { agent, id, content, tokensIn, tokensOut, costUsd, durationMs, interrupted }
// or { error } for bad agent ids / non-subagents.
/** @param {object} opts
 *  @param {string} opts.agentId
 *  @param {string} [opts.prompt]
 *  @param {string} [opts.model]
 *  @param {import('./session').Session|null} [opts.parentSession]
 *  @param {AbortSignal|null} [opts.signal]
 *  @param {number} [opts.timeoutMs]
 *  @param {string} [opts.contextBlock]
 *  @param {string} [opts.cwd]
 *  @param {boolean} [opts.worktree]
 *  @param {function} [opts.onProgress]
 *  @returns {Promise<SubagentResult|SubagentError>} */
async function runSubagent(opts) {
  const runId = newRunId();
  const agent = resolveAgent(opts.agentId);
  if (!agent) {
    return { error: 'Unknown agent: "' + opts.agentId + '". Available: ' + Object.keys(loadAgents()).join(', ') };
  }
  if (agent.mode !== 'subagent') {
    return { error: '"' + agent.name + '" is a primary agent - it cannot be delegated to. Use it directly (Tab / /' + agent.id + ').' };
  }
  // Security audits are user-initiated only. The main agent must never decide
  // to delegate one on its own; /security and @security are the explicit paths.
  if (agent.id === 'security') {
    return { error: 'The security subagent is manual-only. Ask the user to run /security (or mention @security) for a security audit.' };
  }
  const prompt = String(opts.prompt || '').trim();
  if (!prompt) return { error: 'task needs a non-empty prompt.' };

  const parent = opts.parentSession || null;
  const { Session } = require('./session');
  const child = new Session();
  child._isChild = true;
  child.agent = agent;

  /** @type {import('./worktree').WorktreeInfo|null} */
  let wt = null;
  /** @type {import('./worktree').WorktreeResult|null} */
  let wtResult = null;
  if (opts.cwd) {
    child.cwd = path.resolve(opts.cwd);
    child.permissions.cwd = child.cwd;
    child.systemPrompt = child.buildSystemPrompt();
  }
  if (opts.worktree) {
    const { createWorktree } = require('./worktree');
    const created = createWorktree({ cwd: opts.cwd || process.cwd(), id: runId });
    if (!created.ok) return { error: 'Worktree: ' + created.error };
    wt = { path: created.path, branch: created.branch, repoRoot: created.repoRoot, base: created.base };
    child.cwd = wt.path;
    child.permissions.cwd = wt.path;
    child.systemPrompt = child.buildSystemPrompt();
  }

  if (parent) {
    child.config = {
      ...parent.config,
      model: { ...(parent.config.model || {}) },
      apiKeys: { ...(parent.config.apiKeys || {}) },
    };
  }
  if (agent.temperature != null) child.config.temperature = agent.temperature;

  // Per-agent / per-call model override ("provider/model-id" or bare model id
  // on the current provider).
  const spec = String(opts.model || agent.model || '');
  if (spec && spec.includes('/')) {
    const slash = spec.indexOf('/');
    const prov = spec.slice(0, slash);
    const mid = spec.slice(slash + 1);
    if (prov && mid) {
      try { child.provider.use(prov); } catch {}
      child.config.model[prov] = mid;
    }
  } else if (spec) {
    const prov = child.config.provider || child.provider.active?.name;
    if (prov) child.config.model[prov] = spec;
  }

  child._agentBlock = buildSubagentBlock(agent);
  // Apply config.agent.<id>.permission to the child so a delegated agent
  // inherits its own permission tree (previously only @agent turns did).
  try { child.permissions.setAgent(agent.id); } catch {}

  if (opts.signal) {
    try { opts.signal.addEventListener('abort', () => child.interrupt()); } catch {}
  }

  // Register for cancellation by runId; unregister on natural completion.
  subagentChildren.set(runId, child);
  const progress = (type, text) => {
    try {
      if (opts.onProgress) opts.onProgress({ runId, id: agent.id, agent: agent.name, type, text });
    } catch {}
  };

  const t0 = Date.now();
  let resp;
  let timedOut = false;
  let deadlineTimer = null;
  const timeoutMs = Number(opts.timeoutMs || child.config.subagentTimeoutMs) || 900000;
  const foldIntoParent = () => {
    if (!parent) return;
    parent.tokensIn += child.tokensIn;
    parent.tokensOut += child.tokensOut;
    parent.tokensUsed += child.tokensUsed;
    parent.sessionCost += child.sessionCost;
  };
  const fireStop = (reason) => {
    try {
      const hooks = require('./hooks');
      Promise.resolve(hooks.runHook('subagentStop', {
        agent: agent.id,
        runId,
        reason,
        interrupted: !!resp?.interrupted,
      })).catch(() => {});
    } catch {}
  };
  try {
    // 'start' carries the prompt so the tracker can show what was delegated.
    progress('start', prompt);
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      child.interrupt();
      progress('error', 'Subagent timed out after ' + Math.ceil(timeoutMs / 1000) + 's.');
    }, timeoutMs);
    const wtBlock = wt
      ? '## Isolated worktree\nWork only inside this dedicated git worktree: ' + wt.path + '\nBranch: ' + wt.branch + '. Relative paths and shell commands resolve here. Do not edit the main checkout.\n\n'
      : '';
    const fullPrompt = wtBlock + (opts.contextBlock ? prompt + '\n\n' + opts.contextBlock : prompt);
    resp = await child.sendUserMessage(fullPrompt, {
      onDelta: (t) => progress('delta', t),
      onReasoning: (t) => progress('reasoning', t),
      onTool: (name, inp) => progress('tool', name),
      onToolResult: (name, out) => progress('toolResult', name),
    });
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    subagentChildren.delete(runId);
    if (wt) {
      try {
        const { finishWorktree } = require('./worktree');
        wtResult = finishWorktree(wt, runId);
      } catch (e) {
        wtResult = {
          path: wt.path,
          branch: wt.branch,
          patch: '',
          patchPath: '',
          files: [],
          error: e && e.message ? e.message : String(e),
        };
      }
    }
  }
  const durationMs = Date.now() - t0;
  const interrupted = !!resp.interrupted;

  if (timedOut) {
    // Timeout used to skip token/cost aggregation entirely; fold it so the
    // parent's usage numbers stay truthful.
    foldIntoParent();
    fireStop('timeout');
    const errMsg = '[subagent timeout] ' + agent.name + ' exceeded its ' + Math.ceil(timeoutMs / 1000) + 's limit.';
    return { agent: agent.name, id: agent.id, runId, content: errMsg, tokensIn: child.tokensIn, tokensOut: child.tokensOut, costUsd: child.sessionCost, durationMs, interrupted: true, error: errMsg, ...(wtResult ? { worktree: wtResult } : {}) };
  }

  fireStop(resp.type || 'end');

  foldIntoParent();

  if (resp.type === 'error') {
    const errMsg = '[subagent error] ' + String(resp.content || '');
    progress('error', errMsg);
    return {
      agent: agent.name,
      id: agent.id,
      runId,
      content: errMsg,
      tokensIn: child.tokensIn,
      tokensOut: child.tokensOut,
      costUsd: child.sessionCost,
      durationMs,
      interrupted,
      error: errMsg,
      ...(wtResult ? { worktree: wtResult } : {}),
    };
  }
  const content = String(resp.content || '(no response)');
  // 'done' carries the final cost/tokens so the panel can render them. The
  // interrupted flag distinguishes user-cancelled runs from clean completions.
  if (opts.onProgress) {
    try { opts.onProgress({ runId, id: agent.id, agent: agent.name, type: 'done', text: content, interrupted, durationMs, tokensIn: child.tokensIn, tokensOut: child.tokensOut, costUsd: child.sessionCost }); } catch {}
  }
  return {
    agent: agent.name,
    id: agent.id,
    runId,
    content: content.slice(0, 8000),
    tokensIn: child.tokensIn,
    tokensOut: child.tokensOut,
    costUsd: child.sessionCost,
    durationMs,
    interrupted,
    ...(wtResult ? { worktree: wtResult } : {}),
  };
}

// Compact digest of the parent conversation for child sessions. Subagents run
// in a fresh context; without this they cannot see what the user actually
// asked for. Kept small (<= 3k chars) so it never dominates the child prompt.
function buildContextDigest(parentSession) {
  if (!parentSession) return '';
  const rows = [];
  const msgs = Array.isArray(parentSession.messages) ? parentSession.messages : [];
  for (const m of msgs.slice(-8)) {
    if (!m || m.role === 'tool') continue;
    const text = String(m.content || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    rows.push('- ' + m.role + ': ' + (text.length > 360 ? text.slice(0, 357) + '...' : text));
  }
  const todos = Array.isArray(parentSession.todos) ? parentSession.todos : [];
  const open = todos.filter((t) => t.status === 'pending' || t.status === 'in_progress');
  const parts = [];
  if (rows.length) parts.push('## Parent context (most recent conversation)\n' + rows.join('\n'));
  if (open.length) parts.push('## Open tasks\n' + open.slice(0, 12).map((t) => '- [' + t.status + '] ' + t.content).join('\n'));
  if (!parts.length) return '';
  let block = '\n\n' + parts.join('\n\n');
  if (block.length > 3200) block = block.slice(0, 3200) + '\n[context truncated]';
  return block;
}

// Fan out several independent delegations concurrently. One call = one model
// round trip instead of N sequential ones; the orchestrator can request a whole
// investigation in a single tool call. Results are returned in input order.
/** @param {object} opts
 *  @param {Array<{agent?: string, prompt: string, model?: string, timeoutMs?: number, worktree?: boolean}>} opts.tasks
 *  @param {number} [opts.concurrency]
 *  @param {import('./session').Session|null} [opts.parentSession]
 *  @param {AbortSignal|null} [opts.signal]
 *  @param {string} [opts.cwd]
 *  @param {boolean} [opts.context] include a parent-conversation digest
 *  @param {function} [opts.onProgress]
 *  @returns {Promise<{batchId: string, results: Array<SubagentResult|SubagentError>}>} */
async function runSubagents(opts) {
  const tasks = Array.isArray(opts && opts.tasks) ? opts.tasks : [];
  const batchId = newRunId();
  if (!tasks.length) return { batchId, results: [] };
  const cap = Math.max(1, Math.min(Number(opts.concurrency) || 3, 6, tasks.length));
  const contextBlock = opts.context === false ? '' : buildContextDigest(opts.parentSession);
  const results = new Array(tasks.length);
  let next = 0;
  const workers = Array.from({ length: cap }, async () => {
    for (;;) {
      const index = next++;
      if (index >= tasks.length) return;
      const t = tasks[index] || {};
      const wrapProgress = (ev) => {
        try {
          if (opts.onProgress) opts.onProgress({ ...ev, batchId, index, total: tasks.length });
        } catch {}
      };
      results[index] = await runSubagent({
        agentId: t.agent || 'general',
        prompt: t.prompt,
        model: t.model,
        parentSession: opts.parentSession,
        onProgress: wrapProgress,
        signal: opts.signal,
        cwd: opts.cwd,
        worktree: !!t.worktree,
        timeoutMs: typeof t.timeoutMs === 'number'
          ? Math.min(Math.max(t.timeoutMs, 1000), 1800000)
          : undefined,
        contextBlock,
      });
    }
  });
  await Promise.all(workers);
  return { batchId, results };
}

module.exports = {
  BUILTIN_AGENTS,
  loadAgents,
  resolveAgent,
  agentToolAllowed,
  filterToolDefs,
  buildAgentTurnBlock,
  buildSubagentBlock,
  buildContextDigest,
  runSubagent,
  runSubagents,
  cancelSubagent,
  liveSubagentRunIds,
};
