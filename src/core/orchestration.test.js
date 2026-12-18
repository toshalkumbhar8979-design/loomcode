const { test, expect } = require('bun:test');
const {
  parseReviewResult,
  extractReviewJson,
  buildImplementationPrompt,
  buildReviewPrompt,
  runReviewFixLoop,
  runParallelReview,
  formatOrchestrationResult,
  MAX_ITERATIONS,
  MAX_PARALLEL_REVIEWERS,
} = require('./orchestration');

function run(agent, content, extra = {}) {
  return {
    agent,
    content,
    tokensIn: 100,
    tokensOut: 20,
    costUsd: 0.01,
    durationMs: 50,
    ...extra,
  };
}

test('parseReviewResult: structured, fenced, prose and malformed replies', () => {
  const plain = parseReviewResult('{"approved": true, "summary": "clean", "issues": []}');
  expect(plain).toEqual({ approved: true, summary: 'clean', issues: [] });

  const fenced = parseReviewResult('Here is my verdict:\n```json\n{"approved": false, "summary": "bug", "issues": [{"severity": "critical", "file": "a.js", "line": 7, "description": "null deref", "suggestion": "guard it"}]}\n```');
  expect(fenced.approved).toBe(false);
  expect(fenced.issues).toEqual([{
    severity: 'critical', file: 'a.js', line: 7, description: 'null deref', suggestion: 'guard it',
  }]);

  const embedded = parseReviewResult('prefix {"findings": ["missing test"], "approved": false} suffix');
  expect(embedded.approved).toBe(false);
  expect(embedded.issues[0].description).toBe('missing test');

  const approvedCannotListIssues = parseReviewResult('{"approved": true, "issues": [{"description": "one"}]}');
  expect(approvedCannotListIssues.approved).toBe(false);

  const stringFlag = parseReviewResult('{"approved": "yes", "issues": "none"}');
  expect(stringFlag.approved).toBe(true);
  expect(stringFlag.issues).toEqual([]);

  expect(parseReviewResult('LGTM, no issues found.').approved).toBe(true);
  const bullets = parseReviewResult('Findings:\n- Missing null check\n- Race in cleanup');
  expect(bullets.approved).toBe(false);
  expect(bullets.issues.map((i) => i.description)).toEqual(['Missing null check', 'Race in cleanup']);

  expect(parseReviewResult('').approved).toBe(false);
  expect(parseReviewResult('').issues.length).toBe(1);

  expect(extractReviewJson('not json at all')).toBeNull();
  expect(extractReviewJson('{"approved": true}')).toEqual({ approved: true });
  expect(MAX_ITERATIONS).toBe(5);
});

test('buildImplementationPrompt/buildReviewPrompt include task, feedback and JSON contract', () => {
  const first = buildImplementationPrompt('Fix the parser', 1, null, null);
  expect(first).toContain('Fix the parser');
  expect(first).toContain('Implement the following task');

  const fix = buildImplementationPrompt('Fix the parser', 2, 'changed parser.js', [
    { severity: 'major', file: 'parser.js', line: 12, description: 'off-by-one', suggestion: 'use <=' },
  ]);
  expect(fix).toContain('changed parser.js');
  expect(fix).toContain('[major] parser.js:12 — off-by-one');
  expect(fix).toContain('use <=');

  const review = buildReviewPrompt('Fix the parser', 'changed parser.js', 2, 'Security only');
  expect(review).toContain('review iteration 2');
  expect(review).toContain('Security only');
  expect(review).toContain('"approved": boolean');
});

test('runReviewFixLoop: iterates coder -> reviewer -> fixer until approved', async () => {
  const calls = [];
  let coderCalls = 0;
  let reviewerCalls = 0;
  const runner = async (opts) => {
    calls.push(opts);
    if (opts.agentId === 'coder') {
      coderCalls++;
      return run('Coder', coderCalls === 1 ? 'initial implementation' : 'fixed the bug');
    }
    reviewerCalls++;
    if (reviewerCalls === 1) {
      return run('Reviewer', JSON.stringify({
        approved: false,
        summary: 'one issue',
        issues: [{ severity: 'major', file: 'src/a.js', line: 4, description: 'missing guard', suggestion: 'add check' }],
      }));
    }
    return run('Reviewer', JSON.stringify({ approved: true, summary: 'looks good', issues: [] }));
  };
  const result = await runReviewFixLoop({
    task: 'Add a guard',
    runner,
    cwd: '/work',
    model: 'p/m',
    maxIterations: 4,
  });
  expect(result.ok).toBe(true);
  expect(result.approved).toBe(true);
  expect(result.iterations).toBe(2);
  expect(coderCalls).toBe(2);
  expect(reviewerCalls).toBe(2);
  expect(calls.map((c) => c.agentId)).toEqual(['coder', 'reviewer', 'coder', 'reviewer']);
  expect(calls[0].prompt).toContain('Add a guard');
  expect(calls[2].prompt).toContain('missing guard');
  expect(calls[0].cwd).toBe('/work');
  expect(calls[0].model).toBe('p/m');
  expect(result.implementation.content).toBe('fixed the bug');
  expect(result.history.map((h) => h.action)).toEqual(['implement', 'review', 'fix', 'review']);
  expect(result.reviews.length).toBe(2);
  expect(result.usage.tokensIn).toBe(400);
  expect(result.usage.costUsd).toBeCloseTo(0.04, 5);
  const rendered = formatOrchestrationResult(result);
  expect(rendered).toContain('approved after 2 review iteration(s)');
  expect(rendered).toContain('fixed the bug');
});

test('runReviewFixLoop: stops unapproved after maxIterations and reports unresolved findings', async () => {
  let coderCalls = 0;
  let reviewerCalls = 0;
  const runner = async (opts) => {
    if (opts.agentId === 'coder') {
      coderCalls++;
      return run('Coder', 'attempt ' + coderCalls);
    }
    reviewerCalls++;
    return run('Reviewer', `{"approved": false, "summary": "still broken", "issues": ["defect ${reviewerCalls}"]}`);
  };
  const result = await runReviewFixLoop({ task: 'Hard task', maxIterations: 2, runner });
  expect(result.ok).toBe(true);
  expect(result.approved).toBe(false);
  expect(result.iterations).toBe(2);
  expect(coderCalls).toBe(2);
  expect(reviewerCalls).toBe(2);
  expect(result.unresolved.length).toBe(1);
  expect(formatOrchestrationResult(result)).toContain('unresolved findings');
});

test('runReviewFixLoop: empty task, aborts and runner errors are reported', async () => {
  const empty = await runReviewFixLoop({ task: '   ', runner: async () => run('Coder', 'x') });
  expect(empty.ok).toBe(false);
  expect(empty.error).toContain('non-empty task');

  const controller = new AbortController();
  controller.abort();
  const aborted = await runReviewFixLoop({ task: 'x', signal: controller.signal, runner: async () => run('Coder', 'x') });
  expect(aborted.ok).toBe(false);
  expect(aborted.error).toContain('aborted');

  const coderFail = await runReviewFixLoop({
    task: 'x',
    runner: async () => run('Coder', '', { error: 'model down' }),
  });
  expect(coderFail.ok).toBe(false);
  expect(coderFail.error).toContain('model down');

  const reviewerFail = await runReviewFixLoop({
    task: 'x',
    runner: async (opts) => opts.agentId === 'coder' ? run('Coder', 'done') : run('Reviewer', '', { error: 'review crash' }),
  });
  expect(reviewerFail.ok).toBe(false);
  expect(reviewerFail.error).toContain('review crash');

  const thrown = await runReviewFixLoop({
    task: 'x',
    runner: async () => { throw new Error('network down'); },
  });
  expect(thrown.ok).toBe(false);
  expect(thrown.error).toContain('network down');
});

test('runParallelReview: runs specialists concurrently, preserves order and collects findings', async () => {
  let active = 0;
  let peak = 0;
  const seen = [];
  const runner = async (opts) => {
    active++;
    peak = Math.max(peak, active);
    seen.push(opts.prompt);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    if (opts.prompt.includes('FOCUS_SEC')) {
      return run('Reviewer', '{"approved": false, "summary": "vuln", "issues": [{"severity":"critical","description":"xss"}]}');
    }
    if (opts.prompt.includes('FOCUS_TEST')) {
      return run('Reviewer', 'LGTM, no issues found.');
    }
    return run('Reviewer', '{"approved": true, "summary": "ok", "issues": []}');
  };
  const result = await runParallelReview({
    target: 'Review the new API',
    reviewers: [
      { name: 'correctness', focus: 'FOCUS_LOGIC' },
      { name: 'security', focus: 'FOCUS_SEC' },
      { name: 'tests', focus: 'FOCUS_TEST' },
    ],
    concurrency: 3,
    runner,
  });
  expect(peak).toBe(3);
  expect(result.reports.map((r) => r.name)).toEqual(['correctness', 'security', 'tests']);
  expect(result.ok).toBe(true);
  expect(result.approved).toBe(false);
  expect(result.issues.length).toBe(1);
  expect(result.issues[0].description).toBe('xss');
  expect(seen.join('\n')).toContain('Review the new API');
  expect(seen.join('\n')).toContain('FOCUS_SEC');
  expect(result.usage.tokensIn).toBe(300);
  expect(formatOrchestrationResult(result)).toContain('Parallel review (3 reviewers)');

  const defaults = await runParallelReview({
    target: 'target',
    runner: async () => run('Reviewer', '{"approved": true, "issues": []}'),
  });
  expect(defaults.reports.length).toBe(3);
  expect(defaults.approved).toBe(true);
  expect(MAX_PARALLEL_REVIEWERS).toBe(4);

  const bad = await runParallelReview({
    target: 'target',
    reviewers: [{ name: 'first', focus: 'FAIL_ME' }, { name: 'second', focus: 'PASS_ME' }],
    runner: async (opts) => opts.prompt.includes('FAIL_ME') ? run('Reviewer', '', { error: 'boom' }) : run('Reviewer', '{"approved": true, "issues": []}'),
  });
  expect(bad.ok).toBe(false);
  expect(bad.approved).toBe(false);
  expect(bad.reports.some((r) => r.error && r.error.includes('boom'))).toBe(true);

  const noTarget = await runParallelReview({ target: '', runner: async () => run('Reviewer', 'ok') });
  expect(noTarget.ok).toBe(false);
});
