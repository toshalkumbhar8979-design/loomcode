// Multi-agent orchestration: a coder/reviewer fix loop and parallel specialist
// reviews. Both accept an injectable runner (default: runSubagent) so the
// control flow is unit-testable without model calls.
const { runSubagent } = require('./agents');

/** @typedef {'critical'|'major'|'minor'} FindingSeverity */
/** @typedef {{severity: FindingSeverity, file: string|null, line: number|null, description: string, suggestion: string}} ReviewFinding */
/** @typedef {{approved: boolean, summary: string, issues: Array<ReviewFinding>}} ParsedReview */
/** @typedef {{agent: string, id?: string, content: string, tokensIn?: number, tokensOut?: number, costUsd?: number, durationMs?: number, interrupted?: boolean, error?: string, runId?: string}} AgentRunResult */
/** @typedef {(opts: object) => Promise<AgentRunResult>} AgentRunner */
/** @typedef {{tokensIn: number, tokensOut: number, costUsd: number, durationMs: number}} OrchestrationUsage */
/** @typedef {{iteration: number, agent: string, parsed: ParsedReview, raw: string, tokensIn: number, tokensOut: number, costUsd: number, durationMs: number}} ReviewAttempt */
/** @typedef {{action: string, prompt: string, agent: string, content: string, tokensIn: number, tokensOut: number, costUsd: number, durationMs: number}} OrchestrationStep */
/** @typedef {{ok: boolean, approved: boolean, iterations: number, implementation: OrchestrationStep|null, reviews: Array<ReviewAttempt>, unresolved: Array<ReviewFinding>, history: Array<OrchestrationStep>, usage: OrchestrationUsage, error?: string}} ReviewFixResult */
/** @typedef {{name: string, review: ParsedReview|null, raw: string, error: string|null, tokensIn: number, tokensOut: number, costUsd: number, durationMs: number}} ParallelReviewReport */
/** @typedef {{ok: boolean, approved: boolean, reports: Array<ParallelReviewReport>, issues: Array<ReviewFinding>, usage: OrchestrationUsage}} ParallelReviewResult */

const MAX_ITERATIONS = 5;
const MAX_PARALLEL_REVIEWERS = 4;
const SEVERITIES = new Set(['critical', 'major', 'minor']);

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * @param {AgentRunResult} run
 * @returns {string}
 */
function runError(run) {
  if (!run || typeof run !== 'object') return 'Subagent returned no result.';
  if (run.error) return String(run.error);
  if (run.interrupted) return 'Subagent run was interrupted.';
  return '';
}

/**
 * @param {unknown} issue
 * @returns {ReviewFinding}
 */
function normalizeFinding(issue) {
  if (typeof issue === 'string') {
    return { severity: 'minor', file: null, line: null, description: issue.trim(), suggestion: '' };
  }
  const obj = (issue && typeof issue === 'object') ? /** @type {Record<string, unknown>} */ (issue) : {};
  const rawSeverity = String(obj.severity || obj.level || 'minor').toLowerCase();
  const severity = /** @type {FindingSeverity} */ (SEVERITIES.has(rawSeverity) ? rawSeverity : 'minor');
  const rawLine = Number(obj.line);
  const description = String(obj.description ?? obj.message ?? obj.issue ?? obj.title ?? obj.finding ?? '').trim();
  return {
    severity,
    file: obj.file != null ? String(obj.file) : (obj.path != null ? String(obj.path) : null),
    line: Number.isFinite(rawLine) && rawLine > 0 ? Math.floor(rawLine) : null,
    description: description || 'Unspecified review finding.',
    suggestion: String(obj.suggestion ?? obj.fix ?? obj.recommendation ?? '').trim(),
  };
}

/**
 * Try to JSON.parse a candidate substring.
 * @param {string} text
 * @returns {Record<string, unknown>|null}
 */
function tryJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return /** @type {Record<string, unknown>} */ (parsed);
    }
  } catch {}
  return null;
}

/**
 * Extract the first JSON object containing review fields from a model reply.
 * Handles plain JSON, fenced ```json blocks, and JSON embedded in prose.
 * @param {string} raw
 * @returns {Record<string, unknown>|null}
 */
function extractReviewJson(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const direct = tryJsonObject(text);
  if (direct) return direct;

  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fence.exec(text)) !== null) {
    const obj = tryJsonObject(match[1].trim());
    if (obj) return obj;
  }

  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const obj = tryJsonObject(text.slice(start, i + 1));
          if (obj) return obj;
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Parse a reviewer reply into a structured verdict. Structured JSON is
 * preferred; plain-text fallbacks still recognize "LGTM / no issues" and
 * bulleted findings so a reviewer that ignores the JSON request cannot wedge
 * the loop.
 * @param {string} raw
 * @returns {ParsedReview}
 */
function parseReviewResult(raw) {
  const text = String(raw || '').trim();
  const obj = extractReviewJson(text);
  if (obj) {
    const hasIssues = Array.isArray(obj.issues) || Array.isArray(obj.findings);
    const list = Array.isArray(obj.issues) ? obj.issues : (Array.isArray(obj.findings) ? obj.findings : []);
    const issues = list.map(normalizeFinding).filter((f) => f.description);
    let approved = false;
    if (typeof obj.approved === 'boolean') approved = obj.approved;
    else if (typeof obj.approved === 'string') approved = /^(true|yes|1)$/i.test(obj.approved.trim());
    else if (hasIssues) approved = issues.length === 0;
    const summary = String(obj.summary ?? obj.verdict ?? obj.reason ?? '').trim();
    if (approved && issues.length) approved = false;
    return { approved, summary, issues };
  }

  if (!text) {
    return {
      approved: false,
      summary: 'Reviewer returned an empty response.',
      issues: [{ severity: 'major', file: null, line: null, description: 'Reviewer returned an empty response; the change is not verified.', suggestion: 'Re-run the review with a non-empty report.' }],
    };
  }

  const lines = text.split(/\r?\n/);
  const bullets = [];
  for (const line of lines) {
    const m = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)/);
    if (m && !/^no (?:issues|findings|problems)\b/i.test(m[1].trim())) bullets.push(m[1].trim());
  }
  const cleanVerdict = /\b(no (?:issues|findings|problems)(?: found)?|nothing to (?:fix|flag)|looks good|lgtm|approved)\b/i.test(text);
  if (cleanVerdict && !bullets.length) {
    return { approved: true, summary: text.slice(0, 500), issues: [] };
  }
  if (bullets.length) {
    const issues = bullets.slice(0, 30).map((description) => normalizeFinding(description));
    return { approved: false, summary: text.slice(0, 500), issues };
  }
  return {
    approved: false,
    summary: text.slice(0, 500),
    issues: [normalizeFinding(text.slice(0, 1200))],
  };
}

/**
 * @param {string} task
 * @param {number} iteration
 * @param {string|null} previousReport
 * @param {Array<ReviewFinding>|null} findings
 * @returns {string}
 */
function buildImplementationPrompt(task, iteration, previousReport, findings) {
  const goal = String(task || '').trim();
  if (iteration <= 1) {
    return 'Implement the following task end-to-end in the working tree. Follow the project conventions, ' +
      'run the relevant tests/typecheck/lint, and report the files changed, commands run, and any residual risk.\n\n' +
      '## Task\n' + goal;
  }
  const list = (findings || []).map((f, i) => {
    const loc = (f.file ? f.file : '(no file)') + (f.line ? ':' + f.line : '');
    return (i + 1) + '. [' + f.severity + '] ' + loc + ' — ' + f.description +
      (f.suggestion ? '\n   Suggested fix: ' + f.suggestion : '');
  }).join('\n');
  return 'Continue the implementation from the previous attempt. A reviewer examined the changes and ' +
    'reported the findings below. Resolve every valid finding without breaking previously working behavior. ' +
    'If a finding is incorrect, state why with evidence instead of making a harmful change. Re-run verification, then report what changed.\n\n' +
    '## Original task\n' + goal + '\n\n' +
    '## Previous implementation report\n' + (previousReport || '(none)') + '\n\n' +
    '## Reviewer findings\n' + (list || '(none provided)');
}

/**
 * @param {string} task
 * @param {string} implementationReport
 * @param {number} iteration
 * @param {string} focus
 * @returns {string}
 */
function buildReviewPrompt(task, implementationReport, iteration, focus) {
  const extra = focus ? '\n\n## Review focus\n' + focus : '';
  return 'Review the changes made for the task below. Inspect the actual working tree diff and the changed ' +
    'files (do not rely only on the implementation report). Look for correctness bugs, regressions, security ' +
    'issues, missing edge cases, and missing tests. Only report issues you are confident about, tied to a ' +
    'concrete failure scenario. This is review iteration ' + iteration + '.\n\n' +
    '## Task\n' + String(task || '').trim() + '\n\n' +
    '## Implementation report\n' + (implementationReport || '(none)') + extra + '\n\n' +
    'Return ONLY a JSON object in this shape:\n' +
    '{"approved": boolean, "summary": "one-line verdict", "issues": [{"severity": "critical|major|minor", "file": "relative/path", "line": 123, "description": "concrete problem and trigger", "suggestion": "minimal fix"}]}\n' +
    'Set approved=true only when issues is empty. If there are no issues, use {"approved": true, "summary": "...", "issues": []}.';
}

/**
 * @param {AgentRunResult} run
 * @returns {OrchestrationUsage}
 */
function usageOf(run) {
  return {
    tokensIn: Number(run && run.tokensIn) || 0,
    tokensOut: Number(run && run.tokensOut) || 0,
    costUsd: Number(run && run.costUsd) || 0,
    durationMs: Number(run && run.durationMs) || 0,
  };
}

/**
 * @param {OrchestrationUsage} target
 * @param {AgentRunResult} run
 * @returns {void}
 */
function addUsage(target, run) {
  const u = usageOf(run);
  target.tokensIn += u.tokensIn;
  target.tokensOut += u.tokensOut;
  target.costUsd += u.costUsd;
  target.durationMs += u.durationMs;
}

/**
 * @param {string} task
 * @param {string} agent
 * @param {string} content
 * @param {AgentRunResult} run
 * @returns {OrchestrationStep}
 */
function stepOf(task, agent, content, run) {
  const u = usageOf(run);
  return {
    action: task,
    prompt: task,
    agent,
    content,
    tokensIn: u.tokensIn,
    tokensOut: u.tokensOut,
    costUsd: u.costUsd,
    durationMs: u.durationMs,
  };
}

/**
 * Run an implement → review → fix loop until the reviewer approves or the
 * iteration budget is exhausted. `maxIterations` counts reviewer passes (one
 * implementation + up to N reviewers/fixers).
 * @param {object} opts
 * @param {string} opts.task
 * @param {number} [opts.maxIterations]
 * @param {string} [opts.implementationAgent]
 * @param {string} [opts.reviewerAgent]
 * @param {string} [opts.model]
 * @param {string} [opts.cwd]
 * @param {import('./session').Session|null} [opts.parentSession]
 * @param {AbortSignal|null} [opts.signal]
 * @param {function} [opts.onProgress]
 * @param {AgentRunner} [opts.runner]
 * @returns {Promise<ReviewFixResult>}
 */
async function runReviewFixLoop(opts) {
  const task = String((opts && opts.task) || '').trim();
  const maxIterations = clampInt(opts && opts.maxIterations, 3, 1, MAX_ITERATIONS);
  const implementationAgent = String((opts && opts.implementationAgent) || 'coder');
  const reviewerAgent = String((opts && opts.reviewerAgent) || 'reviewer');
  const runner = /** @type {AgentRunner} */ ((opts && opts.runner) || runSubagent);
  const usage = { tokensIn: 0, tokensOut: 0, costUsd: 0, durationMs: 0 };
  /** @type {Array<OrchestrationStep>} */
  const history = [];
  /** @type {Array<ReviewAttempt>} */
  const reviews = [];
  /** @type {OrchestrationStep|null} */
  let implementation = null;
  /** @type {Array<ReviewFinding>} */
  let unresolved = [];

  /** @param {string} action @param {string} prompt @param {string} agent @returns {Promise<{run: AgentRunResult, error: string}>} */
  const invoke = async (action, prompt, agent) => {
    let run;
    try {
      run = await runner({
        agentId: agent,
        prompt,
        model: (opts && opts.model) || undefined,
        parentSession: (opts && opts.parentSession) || null,
        signal: (opts && opts.signal) || null,
        cwd: (opts && opts.cwd) || undefined,
        onProgress: opts && opts.onProgress,
      });
    } catch (e) {
      run = { agent, content: '', error: e && e.message ? e.message : String(e) };
    }
    addUsage(usage, run);
    const error = runError(run);
    if (!error) {
      const content = String(run.content || '');
      const step = stepOf(action, agent, content, run);
      history.push(step);
      return { run, error: '' };
    }
    return { run, error };
  };

  const aborted = () => !!(opts && opts.signal && opts.signal.aborted);
  if (!task) {
    return { ok: false, approved: false, iterations: 0, implementation: null, reviews, unresolved, history, usage, error: 'Orchestration needs a non-empty task.' };
  }
  if (aborted()) {
    return { ok: false, approved: false, iterations: 0, implementation: null, reviews, unresolved, history, usage, error: 'Orchestration aborted.' };
  }

  // Initial implementation pass.
  {
    const prompt = buildImplementationPrompt(task, 1, null, null);
    const { run, error } = await invoke('implement', prompt, implementationAgent);
    if (error) {
      return { ok: false, approved: false, iterations: 0, implementation, reviews, unresolved, history, usage, error: implementationAgent + ' failed: ' + error };
    }
    implementation = stepOf('implement', implementationAgent, String(run.content || ''), run);
  }

  let lastReport = implementation.content;
  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (aborted()) {
      return { ok: false, approved: false, iterations: iteration - 1, implementation, reviews, unresolved, history, usage, error: 'Orchestration aborted.' };
    }
    const reviewPrompt = buildReviewPrompt(task, lastReport, iteration, '');
    const reviewRun = await invoke('review', reviewPrompt, reviewerAgent);
    if (reviewRun.error) {
      return { ok: false, approved: false, iterations: iteration, implementation, reviews, unresolved, history, usage, error: reviewerAgent + ' failed: ' + reviewRun.error };
    }
    const reviewRaw = String(reviewRun.run.content || '');
    const parsed = parseReviewResult(reviewRaw);
    const reviewUsage = usageOf(reviewRun.run);
    reviews.push({
      iteration,
      agent: reviewerAgent,
      parsed,
      raw: reviewRaw,
      tokensIn: reviewUsage.tokensIn,
      tokensOut: reviewUsage.tokensOut,
      costUsd: reviewUsage.costUsd,
      durationMs: reviewUsage.durationMs,
    });
    unresolved = parsed.issues;
    if (parsed.approved) {
      return { ok: true, approved: true, iterations: iteration, implementation, reviews, unresolved: [], history, usage };
    }
    if (iteration >= maxIterations) break;

    if (aborted()) {
      return { ok: false, approved: false, iterations: iteration, implementation, reviews, unresolved, history, usage, error: 'Orchestration aborted.' };
    }
    const fixPrompt = buildImplementationPrompt(task, iteration + 1, lastReport, parsed.issues);
    const fixRun = await invoke('fix', fixPrompt, implementationAgent);
    if (fixRun.error) {
      return { ok: false, approved: false, iterations: iteration, implementation, reviews, unresolved, history, usage, error: implementationAgent + ' failed: ' + fixRun.error };
    }
    implementation = stepOf('fix', implementationAgent, String(fixRun.run.content || ''), fixRun.run);
    lastReport = implementation.content;
  }

  return { ok: true, approved: false, iterations: maxIterations, implementation, reviews, unresolved, history, usage };
}

/**
 * Run several independent specialist reviewers concurrently over the same target.
 * @param {object} opts
 * @param {string} opts.target
 * @param {Array<{name?: string, focus?: string}>} [opts.reviewers]
 * @param {number} [opts.concurrency]
 * @param {string} [opts.reviewerAgent]
 * @param {string} [opts.model]
 * @param {string} [opts.cwd]
 * @param {import('./session').Session|null} [opts.parentSession]
 * @param {AbortSignal|null} [opts.signal]
 * @param {function} [opts.onProgress]
 * @param {AgentRunner} [opts.runner]
 * @returns {Promise<ParallelReviewResult>}
 */
async function runParallelReview(opts) {
  const target = String((opts && opts.target) || '').trim();
  const reviewerAgent = String((opts && opts.reviewerAgent) || 'reviewer');
  const runner = /** @type {AgentRunner} */ ((opts && opts.runner) || runSubagent);
  const usage = { tokensIn: 0, tokensOut: 0, costUsd: 0, durationMs: 0 };
  /** @type {Array<{name?: string, focus?: string}|string>} */
  const requested = opts && Array.isArray(opts.reviewers) ? opts.reviewers : [];
  const input = requested.length ? requested : [
    { name: 'correctness', focus: 'Correctness, regressions, edge cases, and data loss.' },
    { name: 'security', focus: 'Security, input validation, secrets, and unsafe execution.' },
    { name: 'tests', focus: 'Test coverage, reproducibility, and verification gaps.' },
  ];
  const specs = input.slice(0, MAX_PARALLEL_REVIEWERS).map((r, i) => {
    if (typeof r === 'string') return { name: 'review' + (i + 1), focus: r };
    const name = String((r && r.name) || ('review' + (i + 1)));
    return { name, focus: String((r && r.focus) || '') };
  });

  if (!target) {
    return { ok: false, approved: false, reports: [], issues: [], usage };
  }
  if (opts && opts.signal && opts.signal.aborted) {
    return { ok: false, approved: false, reports: [], issues: [], usage };
  }

  const reports = new Array(specs.length);
  let next = 0;
  const cap = clampInt(opts && opts.concurrency, 3, 1, MAX_PARALLEL_REVIEWERS);
  const workers = Array.from({ length: Math.min(cap, specs.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= specs.length) return;
      const spec = specs[index];
      const prompt = buildReviewPrompt(target, '(none — this is a direct review of the current working tree/target)', 1, spec.focus);
      let run;
      try {
        run = await runner({
          agentId: reviewerAgent,
          prompt,
          model: (opts && opts.model) || undefined,
          parentSession: (opts && opts.parentSession) || null,
          signal: (opts && opts.signal) || null,
          cwd: (opts && opts.cwd) || undefined,
          onProgress: opts && opts.onProgress,
        });
      } catch (e) {
        run = { agent: reviewerAgent, content: '', error: e && e.message ? e.message : String(e) };
      }
      addUsage(usage, run);
      const error = runError(run);
      if (error) {
        reports[index] = { name: spec.name, review: null, raw: String(run.content || ''), error, ...usageOf(run) };
      } else {
        const raw = String(run.content || '');
        reports[index] = { name: spec.name, review: parseReviewResult(raw), raw, error: null, ...usageOf(run) };
      }
    }
  });
  await Promise.all(workers);

  const ok = reports.every((r) => r && !r.error);
  const issues = [];
  for (const r of reports) {
    if (r && r.review) issues.push(...r.review.issues);
  }
  const approved = ok && reports.every((r) => r.review && r.review.approved);
  return { ok, approved, reports, issues, usage };
}

/**
 * Human/LLM-readable rendering of an orchestration result.
 * @param {ReviewFixResult|ParallelReviewResult} result
 * @returns {string}
 */
function formatOrchestrationResult(result) {
  const usage = result.usage || { tokensIn: 0, tokensOut: 0, costUsd: 0, durationMs: 0 };
  const tail = 'Tokens: ' + (usage.tokensIn + usage.tokensOut) + ' · Cost: $' + usage.costUsd.toFixed(4) + ' · Time: ' + (usage.durationMs / 1000).toFixed(1) + 's';
  if ('reports' in result) {
    const sections = result.reports.map((r) => {
      const verdict = r.error ? 'ERROR: ' + r.error
        : (r.review && r.review.approved ? 'APPROVED' : 'CHANGES REQUESTED');
      const lines = ['### ' + r.name + ' — ' + verdict];
      if (r.error) return lines.join('\n');
      if (r.review) {
        if (r.review.summary) lines.push(r.review.summary);
        for (const f of r.review.issues) {
          const loc = (f.file || '(no file)') + (f.line ? ':' + f.line : '');
          lines.push('- [' + f.severity + '] ' + loc + ' — ' + f.description + (f.suggestion ? ' Fix: ' + f.suggestion : ''));
        }
      }
      return lines.join('\n');
    });
    return 'Parallel review (' + result.reports.length + ' reviewers) — ' +
      (result.approved ? 'all approved' : 'changes requested / failed') + '\n\n' +
      sections.join('\n\n') + '\n\n' + tail;
  }
  const lines = [];
  if (!result.ok) {
    lines.push('Orchestration failed: ' + (result.error || 'unknown error'));
  } else if (result.approved) {
    lines.push('Orchestration approved after ' + result.iterations + ' review iteration(s).');
  } else {
    lines.push('Orchestration stopped after ' + result.iterations + ' review iteration(s) with unresolved findings.');
  }
  if (result.implementation) {
    lines.push('', '## Final implementation report (' + result.implementation.agent + ')', result.implementation.content || '(empty)');
  }
  const last = result.reviews[result.reviews.length - 1];
  if (last) {
    lines.push('', '## Last review (' + last.agent + ', iteration ' + last.iteration + ')');
    if (last.parsed.summary) lines.push(last.parsed.summary);
    for (const f of last.parsed.issues) {
      const loc = (f.file || '(no file)') + (f.line ? ':' + f.line : '');
      lines.push('- [' + f.severity + '] ' + loc + ' — ' + f.description + (f.suggestion ? ' Fix: ' + f.suggestion : ''));
    }
  }
  lines.push('', tail);
  return lines.join('\n');
}

module.exports = {
  MAX_ITERATIONS,
  MAX_PARALLEL_REVIEWERS,
  parseReviewResult,
  extractReviewJson,
  buildImplementationPrompt,
  buildReviewPrompt,
  runReviewFixLoop,
  runParallelReview,
  formatOrchestrationResult,
};
