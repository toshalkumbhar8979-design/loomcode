// GitHub workflows: issue-to-PR, PR review, and failed-CI repair.
//
// Network/git work is delegated to a small injectable runner (spawnSync by
// default) so tests and the TUI can exercise the exact gh/git calls without a
// real repository or GitHub token.
const { spawnSync } = require('child_process');

/** @typedef {Object} CommandOptions
 *  @property {string} [cwd]
 *  @property {string} [input]
 *  @property {number} [timeoutMs]
 */

/** @typedef {Object} CommandResult
 *  @property {number|null} status
 *  @property {string} stdout
 *  @property {string} stderr
 */

/** @typedef {(command: string, args: string[], options?: CommandOptions) => CommandResult} Runner */

/** @typedef {Object} GithubOptions
 *  @property {Runner} [run]
 *  @property {string} [cwd]
 *  @property {string} [repo]
 *  @property {string} [branch]
 *  @property {string} [base]
 *  @property {number} [limit]
 *  @property {number} [maxLogChars]
 */

/** @typedef {Object} IssueInfo
 *  @property {number} number
 *  @property {string} title
 *  @property {string} body
 *  @property {string} url
 *  @property {string} author
 *  @property {string[]} labels
 *  @property {string} [repo]
 */

/** @typedef {Object} PrInfo
 *  @property {number} number
 *  @property {string} title
 *  @property {string} body
 *  @property {string} url
 *  @property {string} author
 *  @property {string} baseRefName
 *  @property {string} headRefName
 */

/** @typedef {Object} CiRun
 *  @property {string} id
 *  @property {string} name
 *  @property {string} workflow
 *  @property {string} branch
 *  @property {string} conclusion
 *  @property {string} url
 */

/** @typedef {Object} WorkflowResult
 *  @property {boolean} ok
 *  @property {string} [type]
 *  @property {string} [prompt]
 *  @property {string} [agent]
 *  @property {string} [title]
 *  @property {string} [branch]
 *  @property {IssueInfo} [issue]
 *  @property {PrInfo} [pr]
 *  @property {CiRun} [run]
 *  @property {string} [error]
 */

/**
 * Default command runner.
 * @param {string} command
 * @param {string[]} args
 * @param {CommandOptions} [options]
 * @returns {CommandResult}
 */
function defaultRunner(command, args, options) {
  const opts = options || {};
  const res = spawnSync(command, args, {
    cwd: opts.cwd || process.cwd(),
    encoding: 'utf8',
    timeout: opts.timeoutMs || 60000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    input: opts.input,
  });
  return {
    status: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || '') || (res.error ? String(res.error.message || res.error) : ''),
  };
}

/** @param {GithubOptions} [opts] @returns {Runner} */
function runnerOf(opts) {
  return (opts && typeof opts.run === 'function') ? opts.run : defaultRunner;
}

/** @param {string} s @param {number} max @returns {string} */
function clip(s, max) {
  const text = String(s || '');
  return text.length > max ? text.slice(0, max) + '\n… (truncated)' : text;
}

/** @param {string} out @returns {any|null} */
function parseJson(out) {
  try { return JSON.parse(String(out || '').trim()); } catch { return null; }
}

/** @param {GithubOptions} opts @param {string} repo @returns {string[]} */
function repoArgs(opts, repo) {
  const r = String(repo || opts.repo || '').trim();
  if (!r) return [];
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) return [];
  return ['--repo', r];
}

/**
 * @param {any} v
 * @param {string} fallback
 * @returns {string}
 */
function stringField(v, fallback) {
  return typeof v === 'string' ? v : fallback;
}

/**
 * @param {string|number} input
 * @param {string} [explicitRepo]
 * @returns {{number: number, repo: string}|null}
 */
function parseIssueRef(input, explicitRepo) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw || raw.startsWith('-')) return null;
  const url = raw.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)/i);
  if (url) return { number: Number(url[3]), repo: explicitRepo || (url[1] + '/' + url[2]) };
  const num = raw.match(/^#?(\d+)$/);
  if (num) return { number: Number(num[1]), repo: explicitRepo || '' };
  return null;
}

/**
 * @param {string|number} input
 * @param {string} [explicitRepo]
 * @returns {{number: number, repo: string}|null}
 */
function parsePrRef(input, explicitRepo) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw || raw.startsWith('-')) return null;
  const url = raw.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i);
  if (url) return { number: Number(url[3]), repo: explicitRepo || (url[1] + '/' + url[2]) };
  const num = raw.match(/^#?(\d+)$/);
  if (num) return { number: Number(num[1]), repo: explicitRepo || '' };
  return null;
}

/**
 * @param {string} repo
 * @param {string} num
 * @returns {string[]}
 */
function targetRepoArgs(repo, num) {
  return repo ? ['--repo', repo, num] : [num];
}

/**
 * Fetch issue metadata through `gh issue view`.
 * @param {string|number} ref
 * @param {GithubOptions} [opts]
 * @returns {{ok: boolean, issue?: IssueInfo, error?: string}}
 */
function fetchIssue(ref, opts) {
  const options = opts || {};
  const parsed = parseIssueRef(ref, options.repo);
  if (!parsed) return { ok: false, error: 'Invalid issue reference: use a number, #number, or GitHub issue URL.' };
  const repo = parsed.repo || options.repo || '';
  const num = String(parsed.number);
  const args = ['issue', 'view'].concat(targetRepoArgs(repo, num), [
    '--json', 'number,title,body,author,labels,url,state',
  ]);
  const res = runnerOf(options)('gh', args, { cwd: options.cwd, timeoutMs: 30000 });
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || 'gh issue view failed').trim() };
  }
  const data = parseJson(res.stdout);
  if (!data || typeof data !== 'object') return { ok: false, error: 'Could not parse gh issue view output.' };
  const authorObj = data.author && typeof data.author === 'object' ? data.author : { login: data.author };
  const labels = Array.isArray(data.labels)
    ? data.labels.map((l) => typeof l === 'string' ? l : stringField(l && l.name, '')).filter(Boolean)
    : [];
  /** @type {IssueInfo} */
  const issue = {
    number: Number(data.number) || parsed.number,
    title: stringField(data.title, '(untitled issue)'),
    body: stringField(data.body, ''),
    url: stringField(data.url, ''),
    author: stringField(authorObj && authorObj.login, ''),
    labels,
    repo: repo || undefined,
  };
  return { ok: true, issue };
}

/**
 * Build the issue-to-PR prompt.
 * @param {IssueInfo} issue
 * @param {{branch?: string, base?: string}} [opts]
 * @returns {string}
 */
function buildIssuePrPrompt(issue, opts) {
  const o = opts || {};
  const branch = o.branch || ('loom/issue-' + issue.number);
  const base = o.base || 'the default branch';
  const labels = issue.labels && issue.labels.length ? issue.labels.join(', ') : '(none)';
  return [
    'Implement GitHub issue #' + issue.number + ' and open a pull request.',
    '',
    'Issue: ' + issue.title,
    issue.url ? 'URL: ' + issue.url : '',
    'Author: ' + (issue.author || '(unknown)'),
    'Labels: ' + labels,
    '',
    'Issue description:',
    '---',
    clip(issue.body || '(no description)', 24000),
    '---',
    '',
    'Workflow requirements:',
    '1. Work on branch `' + branch + '` (base: ' + base + '). Do not push directly to the default branch.',
    '2. Inspect the relevant files and existing conventions first. Implement the smallest complete fix.',
    '3. Add or update tests covering the issue, then run the relevant test suite.',
    '4. Commit the changes with a clear message that references #' + issue.number + '.',
    '5. Push the branch to origin and open a PR with `gh pr create --base <base> --head ' + branch + ' --title "<concise title>" --body "Closes #' + issue.number + ' ..."`.',
    '6. Report the PR URL, files changed, and test results. If something blocks completion, explain exactly what remains.',
  ].filter((line) => line !== '').join('\n');
}

/**
 * Create/switch to the issue branch. Refuses to discard dirty changes unless
 * allowDirty is explicitly true.
 * @param {IssueInfo} issue
 * @param {{branch?: string, base?: string, cwd?: string, run?: Runner, allowDirty?: boolean}} [opts]
 * @returns {{ok: boolean, branch?: string, error?: string}}
 */
function prepareIssueBranch(issue, opts) {
  const o = opts || {};
  const run = runnerOf(o);
  const cwd = o.cwd || process.cwd();
  const branch = o.branch || ('loom/issue-' + issue.number);
  const status = run('git', ['status', '--porcelain'], { cwd });
  if (status.status !== 0) return { ok: false, error: (status.stderr || status.stdout || 'git status failed').trim() };
  if (status.stdout.trim() && !o.allowDirty) {
    return { ok: false, error: 'Working tree has uncommitted changes. Commit/stash them or pass allowDirty.' };
  }
  let created = run('git', ['checkout', '-b', branch], { cwd });
  if (created.status !== 0) {
    const existing = run('git', ['checkout', branch], { cwd });
    if (existing.status !== 0) {
      return { ok: false, error: (created.stderr || created.stdout || 'git checkout failed').trim() };
    }
  }
  return { ok: true, branch };
}

/**
 * Stage all changes, commit, and push a branch.
 * @param {{branch: string, message: string, cwd?: string, run?: Runner}} opts
 * @returns {{ok: boolean, commit?: string, error?: string}}
 */
function commitAndPush(opts) {
  const o = opts || {};
  const run = runnerOf(o);
  const cwd = o.cwd || process.cwd();
  const branch = String(o.branch || '').trim();
  const message = String(o.message || '').trim();
  if (!branch || !message) return { ok: false, error: 'branch and message are required.' };
  if (branch.startsWith('-')) return { ok: false, error: 'Invalid branch name.' };
  const add = run('git', ['add', '-A'], { cwd });
  if (add.status !== 0) return { ok: false, error: (add.stderr || add.stdout || 'git add failed').trim() };
  const staged = run('git', ['diff', '--cached', '--quiet'], { cwd });
  if (staged.status === 0) return { ok: false, error: 'Nothing to commit.' };
  const commit = run('git', ['commit', '-m', message], { cwd });
  if (commit.status !== 0) return { ok: false, error: (commit.stderr || commit.stdout || 'git commit failed').trim() };
  const shaRes = run('git', ['rev-parse', '--short', 'HEAD'], { cwd });
  const sha = shaRes.status === 0 ? shaRes.stdout.trim() : '';
  const push = run('git', ['push', '-u', 'origin', branch], { cwd });
  if (push.status !== 0) return { ok: false, error: (push.stderr || push.stdout || 'git push failed').trim(), commit: sha };
  return { ok: true, commit: sha };
}

/**
 * Open a PR with gh and return its URL when gh prints one.
 * @param {IssueInfo} issue
 * @param {{branch?: string, base?: string, title?: string, body?: string, cwd?: string, repo?: string, run?: Runner}} [opts]
 * @returns {{ok: boolean, url?: string, error?: string}}
 */
function createPullRequest(issue, opts) {
  const o = opts || {};
  const run = runnerOf(o);
  const branch = o.branch || ('loom/issue-' + issue.number);
  const title = o.title || ('Fix #' + issue.number + ': ' + issue.title);
  const body = o.body || ('Closes #' + issue.number + '\n\n' + (issue.url || ''));
  const args = ['pr', 'create', '--head', branch, '--title', title, '--body', body];
  if (o.base) args.push('--base', o.base);
  if (o.repo) args.push('--repo', o.repo);
  const res = run('gh', args, { cwd: o.cwd, timeoutMs: 30000 });
  if (res.status !== 0) return { ok: false, error: (res.stderr || res.stdout || 'gh pr create failed').trim() };
  const match = res.stdout.match(/https?:\/\/github\.com\/[^\s]+\/pull\/\d+/);
  return { ok: true, url: match ? match[0] : res.stdout.trim() };
}

/**
 * Fetch PR metadata and diff.
 * @param {string|number} ref
 * @param {GithubOptions} [opts]
 * @returns {{ok: boolean, pr?: PrInfo, diff?: string, error?: string}}
 */
function fetchPullRequest(ref, opts) {
  const options = opts || {};
  const parsed = parsePrRef(ref, options.repo);
  if (!parsed) return { ok: false, error: 'Invalid PR reference: use a number, #number, or GitHub PR URL.' };
  const repo = parsed.repo || options.repo || '';
  const num = String(parsed.number);
  const run = runnerOf(options);
  const view = run('gh', ['pr', 'view'].concat(targetRepoArgs(repo, num), [
    '--json', 'number,title,body,author,baseRefName,headRefName,url,state,additions,deletions,files',
  ]), { cwd: options.cwd, timeoutMs: 30000 });
  if (view.status !== 0) {
    return { ok: false, error: (view.stderr || view.stdout || 'gh pr view failed').trim() };
  }
  const data = parseJson(view.stdout);
  if (!data || typeof data !== 'object') return { ok: false, error: 'Could not parse gh pr view output.' };
  const authorObj = data.author && typeof data.author === 'object' ? data.author : { login: data.author };
  /** @type {PrInfo} */
  const pr = {
    number: Number(data.number) || parsed.number,
    title: stringField(data.title, '(untitled PR)'),
    body: stringField(data.body, ''),
    url: stringField(data.url, ''),
    author: stringField(authorObj && authorObj.login, ''),
    baseRefName: stringField(data.baseRefName, ''),
    headRefName: stringField(data.headRefName, ''),
  };
  const diffRes = run('gh', ['pr', 'diff'].concat(targetRepoArgs(repo, num)), {
    cwd: options.cwd,
    timeoutMs: 30000,
  });
  if (diffRes.status !== 0) {
    return { ok: false, error: (diffRes.stderr || diffRes.stdout || 'gh pr diff failed').trim() };
  }
  return { ok: true, pr, diff: diffRes.stdout };
}

/**
 * Build a PR review prompt.
 * @param {PrInfo} pr
 * @param {string} diff
 * @param {{labels?: string[]}} [opts]
 * @returns {string}
 */
function buildPrReviewPrompt(pr, diff, opts) {
  const o = opts || {};
  return [
    'Review pull request #' + pr.number + ': ' + pr.title,
    '',
    'Author: ' + (pr.author || '(unknown)'),
    'Branch: ' + (pr.headRefName || '?') + ' → ' + (pr.baseRefName || '?'),
    pr.url ? 'URL: ' + pr.url : '',
    '',
    'PR description:',
    '---',
    clip(pr.body || '(no description)', 8000),
    '---',
    '',
    'Diff:',
    '```diff',
    clip(diff || '(empty diff)', 120000),
    '```',
    '',
    'Review the diff for bugs, security issues, regressions, missing tests, and violations of repository conventions.',
    'Read the full changed files when context is needed. Report findings first, ordered by severity, with file:line references and concrete fixes.',
    'If there are no issues, say so explicitly and list what you checked.',
  ].filter((line) => line !== '').join('\n');
}

/**
 * Post a PR review comment body through gh.
 * @param {number|string} number
 * @param {string} body
 * @param {{cwd?: string, repo?: string, run?: Runner, event?: string}} [opts]
 * @returns {{ok: boolean, error?: string}}
 */
function postPrReview(number, body, opts) {
  const o = opts || {};
  const run = runnerOf(o);
  const num = String(number == null ? '' : number);
  if (!/^\d+$/.test(num)) return { ok: false, error: 'Invalid PR number.' };
  const args = ['pr', 'review', num];
  const event = String(o.event || 'COMMENT').toUpperCase();
  if (/^(COMMENT|APPROVE|REQUEST_CHANGES)$/.test(event)) args.push('--' + event.toLowerCase().replace('_', '-'));
  if (o.repo) args.push('--repo', o.repo);
  args.push('--body-file', '-');
  const res = run('gh', args, { cwd: o.cwd, input: String(body || ''), timeoutMs: 30000 });
  if (res.status !== 0) return { ok: false, error: (res.stderr || res.stdout || 'gh pr review failed').trim() };
  return { ok: true };
}

/**
 * List recent failed workflow runs.
 * @param {GithubOptions} [opts]
 * @returns {{ok: boolean, runs?: CiRun[], error?: string}}
 */
function listFailedRuns(opts) {
  const options = opts || {};
  const run = runnerOf(options);
  const limit = Math.max(1, Math.min(50, Number(options.limit) || 10));
  const args = ['run', 'list', '--limit', String(limit), '--json',
    'databaseId,name,workflowName,headBranch,headSha,status,conclusion,url,createdAt'];
  if (options.repo) args.push('--repo', options.repo);
  const res = run('gh', args, { cwd: options.cwd, timeoutMs: 30000 });
  if (res.status !== 0) return { ok: false, error: (res.stderr || res.stdout || 'gh run list failed').trim() };
  const list = parseJson(res.stdout);
  if (!Array.isArray(list)) return { ok: false, error: 'Could not parse gh run list output.' };
  const bad = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'cancelled']);
  /** @type {CiRun[]} */
  const runs = list
    .filter((r) => r && typeof r === 'object' && bad.has(String(r.conclusion || '')))
    .map((r) => ({
      id: String(r.databaseId || r.id || ''),
      name: stringField(r.name, ''),
      workflow: stringField(r.workflowName, ''),
      branch: stringField(r.headBranch, ''),
      conclusion: stringField(r.conclusion, ''),
      url: stringField(r.url, ''),
    }));
  return { ok: true, runs };
}

/**
 * Fetch a run's metadata and failed-job log.
 * @param {string|number} runId
 * @param {GithubOptions} [opts]
 * @returns {{ok: boolean, run?: CiRun, log?: string, jobs?: any[], error?: string}}
 */
function fetchRunFailure(runId, opts) {
  const options = opts || {};
  const id = String(runId == null ? '' : runId).replace(/^#/, '').trim();
  if (!/^\d+$/.test(id)) return { ok: false, error: 'Invalid workflow run id.' };
  const run = runnerOf(options);
  const repo = options.repo ? ['--repo', options.repo] : [];
  const view = run('gh', ['run', 'view', id].concat(repo, [
    '--json', 'databaseId,name,workflowName,headBranch,headSha,conclusion,url,jobs',
  ]), { cwd: options.cwd, timeoutMs: 30000 });
  if (view.status !== 0) {
    return { ok: false, error: (view.stderr || view.stdout || 'gh run view failed').trim() };
  }
  const data = parseJson(view.stdout);
  if (!data || typeof data !== 'object') return { ok: false, error: 'Could not parse gh run view output.' };
  /** @type {CiRun} */
  const info = {
    id: String(data.databaseId || id),
    name: stringField(data.name, ''),
    workflow: stringField(data.workflowName, ''),
    branch: stringField(data.headBranch, ''),
    conclusion: stringField(data.conclusion, 'failure'),
    url: stringField(data.url, ''),
  };
  const logs = run('gh', ['run', 'view', id].concat(repo, ['--log-failed']), {
    cwd: options.cwd,
    timeoutMs: 60000,
  });
  const maxLog = Number(options.maxLogChars) || 80000;
  const log = logs.status === 0
    ? clip(logs.stdout, maxLog)
    : '(failed to fetch logs: ' + (logs.stderr || logs.stdout || 'unknown error').trim() + ')';
  return { ok: true, run: info, log, jobs: Array.isArray(data.jobs) ? data.jobs : [] };
}

/**
 * Build a failed-CI repair prompt.
 * @param {CiRun} run
 * @param {string} log
 * @param {{branch?: string}} [opts]
 * @returns {string}
 */
function buildCiFixPrompt(run, log, opts) {
  const o = opts || {};
  return [
    'Fix the failed GitHub Actions workflow run.',
    '',
    'Workflow: ' + (run.workflow || run.name || '(unknown)'),
    'Run: ' + run.id + (run.url ? ' — ' + run.url : ''),
    'Branch: ' + (run.branch || o.branch || '(unknown)'),
    'Conclusion: ' + (run.conclusion || 'failure'),
    '',
    'Failed log excerpt:',
    '```',
    clip(log || '(no log available)', 60000),
    '```',
    '',
    'Workflow requirements:',
    '1. Identify the root cause from the failure log; do not merely suppress the failing check.',
    '2. Reproduce the failure locally, apply the minimal fix, and add/update a regression test.',
    '3. Run the relevant tests locally and confirm they pass.',
    '4. Commit with a clear message and push to the failing branch' + (run.branch ? ' `' + run.branch + '`' : '') + '.',
    '5. Report the root cause, the fix, and test results.',
  ].join('\n');
}

/**
 * Parse `/github` arguments into a workflow descriptor.
 * @param {string[]} args
 * @returns {{type: 'help'|'issue'|'pr'|'ci'|'unknown', target?: string}}
 */
function parseGithubCommand(args) {
  const list = Array.isArray(args) ? args.filter((a) => typeof a === 'string' && a.trim()) : [];
  if (!list.length) return { type: 'help' };
  const sub = list[0].toLowerCase();
  if (sub === 'help' || sub === '--help' || sub === '-h') return { type: 'help' };
  if (sub === 'issue') return list[1] ? { type: 'issue', target: list[1] } : { type: 'help' };
  if (sub === 'pr' || sub === 'review') return list[1] ? { type: 'pr', target: list[1] } : { type: 'help' };
  if (sub === 'ci' || sub === 'fix') return { type: 'ci', target: list[1] || '' };
  if (/^https?:\/\/github\.com\/.+\/issues\/\d+/.test(list[0])) return { type: 'issue', target: list[0] };
  if (/^https?:\/\/github\.com\/.+\/pull\/\d+/.test(list[0])) return { type: 'pr', target: list[0] };
  return { type: 'unknown' };
}

/**
 * Human-readable /github usage.
 * @returns {string}
 */
function githubHelp() {
  return [
    'GitHub workflow commands:',
    '  /github issue <number|url>   Implement an issue on a branch and prepare a PR',
    '  /github pr <number|url>      Review a pull request diff',
    '  /github ci [run-id]          Diagnose and fix the latest failed CI run',
    '',
    'Uses the GitHub CLI (`gh`) authenticated on this machine; repository defaults to the current git remote.',
    'Examples: /github issue 42   /github pr 17   /github ci 123456789',
  ].join('\n');
}

/**
 * Resolve a `/github` command into a ready-to-run prompt. Issue workflows can
 * optionally create the branch before returning; CI without a run id picks the
 * newest failed run.
 * @param {string[]} args
 * @param {GithubOptions & {prepareBranch?: boolean}} [opts]
 * @returns {WorkflowResult}
 */
function runGithubWorkflow(args, opts) {
  const options = opts || {};
  const parsed = parseGithubCommand(args);
  if (parsed.type === 'help') return { ok: false, type: 'help', error: githubHelp() };
  if (parsed.type === 'unknown') return { ok: false, type: 'unknown', error: 'Unknown /github workflow. Use: issue, pr, or ci.' };
  if (parsed.type === 'issue') {
    const got = fetchIssue(parsed.target || '', options);
    if (!got.ok || !got.issue) return { ok: false, type: 'issue', error: got.error || 'Issue not found.' };
    const issue = got.issue;
    const branch = options.branch || ('loom/issue-' + issue.number);
    if (options.prepareBranch) {
      const prep = prepareIssueBranch(issue, {
        branch,
        cwd: options.cwd,
        run: options.run,
        allowDirty: false,
      });
      if (!prep.ok) return { ok: false, type: 'issue', issue, error: prep.error || 'Could not prepare branch.' };
    }
    return {
      ok: true,
      type: 'issue',
      agent: 'coder',
      title: 'Issue #' + issue.number + ': ' + issue.title,
      branch,
      issue,
      prompt: buildIssuePrPrompt(issue, { branch, base: options.base }),
    };
  }
  if (parsed.type === 'pr') {
    const got = fetchPullRequest(parsed.target || '', options);
    if (!got.ok || !got.pr) return { ok: false, type: 'pr', error: got.error || 'PR not found.' };
    return {
      ok: true,
      type: 'pr',
      agent: 'reviewer',
      title: 'PR #' + got.pr.number + ': ' + got.pr.title,
      pr: got.pr,
      prompt: buildPrReviewPrompt(got.pr, got.diff || ''),
    };
  }
  let runTarget = parsed.target || '';
  if (!runTarget) {
    const listed = listFailedRuns(options);
    if (!listed.ok || !listed.runs) return { ok: false, type: 'ci', error: listed.error || 'Could not list workflow runs.' };
    if (!listed.runs.length) return { ok: false, type: 'ci', error: 'No failed workflow runs found.' };
    runTarget = listed.runs[0].id;
  }
  const got = fetchRunFailure(runTarget, options);
  if (!got.ok || !got.run) return { ok: false, type: 'ci', error: got.error || 'Workflow run not found.' };
  return {
    ok: true,
    type: 'ci',
    agent: 'coder',
    title: 'CI run ' + got.run.id + (got.run.workflow ? ': ' + got.run.workflow : ''),
    run: got.run,
    prompt: buildCiFixPrompt(got.run, got.log || '', { branch: got.run.branch }),
  };
}

module.exports = {
  defaultRunner,
  parseIssueRef,
  parsePrRef,
  fetchIssue,
  buildIssuePrPrompt,
  prepareIssueBranch,
  commitAndPush,
  createPullRequest,
  fetchPullRequest,
  buildPrReviewPrompt,
  postPrReview,
  listFailedRuns,
  fetchRunFailure,
  buildCiFixPrompt,
  parseGithubCommand,
  githubHelp,
  runGithubWorkflow,
};
