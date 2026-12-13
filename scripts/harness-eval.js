#!/usr/bin/env node
// Offline harness evaluation for Loom's agent loop.
//
// Runs deterministic, scripted model turns against real tools in throwaway
// workspaces. No provider key or network access is required: the fake provider
// emits the same tool-call/response shape a real model would.
//
//   node scripts/harness-eval.js
//   node scripts/harness-eval.js --scenario read-edit
//   node scripts/harness-eval.js --json
//   node scripts/harness-eval.js --keep
//
// Exit code is 0 only when every scenario passes.
'use strict';

process.env.LOOM_MCP_NO_WARM = '1';
process.env.LOOM_MEM_AUTO = '0';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-harness-eval-'));
process.env.LOOM_CONFIG_DIR = path.join(TMP, 'config');
process.env.LOOM_USAGE_FILE = path.join(TMP, 'usage.json');

const { Session } = require('../src/core/session.js');

const args = process.argv.slice(2);
const json = args.includes('--json');
const keep = args.includes('--keep');
const scenarioArg = args.indexOf('--scenario');
const scenarioFilter = scenarioArg !== -1 ? args[scenarioArg + 1] : null;

function write(workspace, rel, content) {
  const file = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function read(workspace, rel) {
  return fs.readFileSync(path.join(workspace, rel), 'utf8');
}

function tool(id, name, input) {
  return { id, name, input };
}

function makeSession(workspace, scenario) {
  const session = new Session();
  session.cwd = workspace;
  session.mode = scenario.mode || 'build';
  session.config = {
    ...session.config,
    budgetLevel: 'auto',
    compactThreshold: 0.99,
    compactBackgroundThreshold: 0,
    maxParallelTools: 8,
    ...(scenario.config || {}),
  };
  session.systemPrompt = session.buildSystemPrompt();
  session.permissions.loadConfig(session.config);
  session.permissions.setAuto(true);
  return session;
}

function makeProvider(script) {
  let next = 0;
  const calls = [];
  const provider = {
    async chat(messages, opts = {}) {
      const call = {
        tools: (opts.tools || []).map((d) => d.name),
        messages: messages.map((m) => ({ role: m.role, content: String(m.content || '') })),
      };
      calls.push(call);
      const step = script[next++];
      if (!step) {
        return { content: 'Eval complete.', toolCalls: [], usage: { totalTokens: 0 }, finishReason: 'stop' };
      }
      const out = typeof step === 'function' ? await step({ messages, opts, calls, call }) : step;
      return {
        content: '',
        toolCalls: [],
        usage: { totalTokens: 0 },
        finishReason: 'stop',
        ...out,
      };
    },
    async stream(messages, opts, onDelta) {
      const res = await provider.chat(messages, opts);
      if (res.content && typeof onDelta === 'function') onDelta(res.content);
      return res;
    },
  };
  return { provider, calls };
}

const scenarios = [
  {
    id: 'read-edit',
    title: 'Read then edit a file through the real tool loop',
    setup(workspace) {
      write(workspace, 'src/math.js', 'function add(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add };\n');
    },
    script: [
      { toolCalls: [tool('read-1', 'read', { filePath: 'src/math.js' })] },
      { toolCalls: [tool('edit-1', 'edit', {
        filePath: 'src/math.js',
        oldString: 'return a - b;',
        newString: 'return a + b;',
      })] },
      { content: 'Fixed add().' },
    ],
    check({ workspace, result, toolResults }) {
      assert.strictEqual(result.type, 'text');
      assert.match(read(workspace, 'src/math.js'), /return a \+ b;/);
      assert.deepStrictEqual(toolResults.map((r) => r.name), ['read', 'edit']);
      assert.match(toolResults[0].text, /1: function add/);
    },
  },
  {
    id: 'repo-map',
    title: 'repo_map finds the right file before reading it',
    setup(workspace) {
      write(workspace, 'src/core/session.js', 'function createSession() {}\nmodule.exports = { createSession };\n');
      write(workspace, 'src/unrelated.js', 'function unrelatedThing() {}\nmodule.exports = { unrelatedThing };\n');
    },
    script: [
      { toolCalls: [tool('map-1', 'repo_map', { query: 'createSession' })] },
      { toolCalls: [tool('read-1', 'read', { filePath: 'src/core/session.js' })] },
      { content: 'Found createSession.' },
    ],
    check({ toolResults }) {
      assert.match(toolResults[0].text, /src\/core\/session\.js/);
      assert.match(toolResults[0].text, /createSession/);
      assert.match(toolResults[1].text, /createSession/);
    },
  },
  {
    id: 'skill-load',
    title: 'The model loads one exact skill through the skill tool',
    setup() {
      const dir = path.join(process.env.LOOM_CONFIG_DIR, 'skills', 'eval-skill');
      fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: Eval Skill\ndescription: eval skill\n---\n\n# Eval instructions\nFollow the skill.\n');
      fs.writeFileSync(path.join(dir, 'references', 'notes.md'), 'notes\n');
    },
    script: [
      { toolCalls: [tool('skill-1', 'skill', { id: 'eval-skill' })] },
      { content: 'Loaded the eval skill.' },
    ],
    check({ session, toolResults, providerCalls }) {
      assert.ok(providerCalls[0].tools.includes('skill'));
      assert.match(session.systemPrompt, /- eval-skill \(Eval Skill\): eval skill/);
      assert.match(toolResults[0].text, /\[Skill: eval-skill\]/);
      assert.match(toolResults[0].text, /# Eval instructions/);
      assert.match(toolResults[0].text, /references\/notes\.md/);
      assert.doesNotMatch(toolResults[0].text, /description: eval skill/);
      assert.deepStrictEqual(session._activeSkill, ['eval-skill']);
    },
  },
  {
    id: 'adaptive-schema',
    title: 'tool_search loads a deferred tool into the next model call',
    config: { toolSchemaMode: 'search' },
    script: [
      { toolCalls: [tool('search-1', 'tool_search', { query: 'tasks' })] },
      { toolCalls: [tool('tasks-1', 'tasks', { action: 'list' })] },
      { content: 'Background tasks checked.' },
    ],
    check({ providerCalls, toolResults }) {
      assert.ok(providerCalls.length >= 3);
      assert.ok(providerCalls[0].tools.includes('tool_search'));
      assert.ok(!providerCalls[0].tools.includes('tasks'));
      assert.ok(providerCalls[1].tools.includes('tasks'));
      assert.match(toolResults[0].text, /tasks/);
      assert.match(toolResults[1].text, /No background tasks/);
    },
  },
  {
    id: 'todo-drive',
    title: 'Drive-to-completion keeps working while a todo is open',
    script: [
      { toolCalls: [tool('todo-1', 'todowrite', { todos: [{ content: 'Fix add()', status: 'pending', priority: 'high' }] })] },
      { content: 'Working on it.' },
      { toolCalls: [tool('todo-2', 'todowrite', { todos: [{ content: 'Fix add()', status: 'completed', priority: 'high' }] })] },
      { content: 'All done.' },
    ],
    check({ session, result, providerCalls }) {
      assert.strictEqual(session.todos[0].status, 'completed');
      assert.strictEqual(result.openTodos, undefined);
      assert.ok(providerCalls.length >= 4);
      assert.ok(session.messages.some((m) => String(m.content || '').includes('unfinished work detected')));
    },
  },
  {
    id: 'plan-guard',
    title: 'Plan mode blocks write tools even when the model calls them',
    mode: 'plan',
    script: [
      { toolCalls: [tool('write-1', 'write', { filePath: 'blocked.txt', content: 'nope' })] },
      { content: 'Write blocked in plan mode.' },
    ],
    check({ workspace, toolResults }) {
      assert.strictEqual(fs.existsSync(path.join(workspace, 'blocked.txt')), false);
      assert.strictEqual(toolResults[0].error, true);
      assert.match(toolResults[0].text, /not read-only/i);
    },
  },
  {
    id: 'permission-deny',
    title: 'Explicit deny rules stop a tool before execution',
    config: { permission: { bash: 'deny' } },
    script: [
      { toolCalls: [tool('bash-1', 'bash', { command: 'echo should-not-run' })] },
      { content: 'Command was denied.' },
    ],
    check({ toolResults }) {
      assert.strictEqual(toolResults[0].error, true);
      assert.match(toolResults[0].text, /Permission denied/i);
      assert.doesNotMatch(toolResults[0].text, /should-not-run/);
    },
  },
  {
    id: 'tool-dedupe',
    title: 'Identical read results are deduped instead of replayed',
    setup(workspace) {
      write(workspace, 'notes.txt', 'alpha\nbeta\ngamma\n');
    },
    script: [
      { toolCalls: [tool('read-1', 'read', { filePath: 'notes.txt' })] },
      { toolCalls: [tool('read-2', 'read', { filePath: 'notes.txt' })] },
      { content: 'Read the notes.' },
    ],
    check({ toolResults }) {
      assert.doesNotMatch(toolResults[0].text, /\[unchanged:/);
      assert.match(toolResults[1].text, /\[unchanged:/);
    },
  },
  {
    id: 'background-compaction',
    title: 'Background compaction applies a structured summary at a safe boundary',
    async run({ session }) {
      for (let i = 0; i < 12; i++) {
        session.addMessage({ role: 'user', content: 'Question ' + i });
        session.addMessage({ role: 'assistant', content: 'Answer ' + i });
      }
      session.config.compactBackgroundThreshold = 0.000001;
      let reported = null;
      const task = session._scheduleBackgroundCompact({ onAutoCompact: (r) => { reported = r; } });
      await task;
      return { reported };
    },
    script: [
      { content: '## Next steps\n- test it\n## Goal\n- build it\n## Files\n- src/core/session.js' },
    ],
    check({ session, result }) {
      assert.strictEqual(session.lastCompact?.background, true);
      assert.strictEqual(session.compactCount, 1);
      assert.strictEqual(result.reported?.background, true);
      assert.match(session.messages[0].content, /## Goal/);
      assert.match(session.messages[0].content, /## Next steps/);
      assert.ok(session.messages[0].content.indexOf('## Goal') < session.messages[0].content.indexOf('## Next steps'));
      assert.strictEqual(session._pendingCompact, null);
    },
  },
];

async function runScenario(scenario, opts) {
  const workspace = path.join(TMP, scenario.id);
  fs.mkdirSync(workspace, { recursive: true });
  if (scenario.setup) scenario.setup(workspace);

  const session = makeSession(workspace, scenario);
  const { provider, calls } = makeProvider(scenario.script || []);
  session.provider.active = { name: 'eval' };
  session.provider.providers.eval = provider;
  session.config.model = { ...(session.config.model || {}), eval: 'eval-model' };

  const toolCalls = [];
  const toolResults = [];
  let autoCompact = null;
  const callbacks = {
    onTool(name, input, id) { toolCalls.push({ name, input, id }); },
    onToolResult(name, outcome, input, id) {
      toolResults.push({
        name,
        input,
        id,
        error: !!outcome.error,
        text: outcome.error ? 'Error: ' + outcome.error : String(outcome.result ?? ''),
      });
    },
    onAutoCompact(res) { autoCompact = res; },
    onPermissionRequest() { return Promise.resolve(false); },
  };

  const ctx = {
    session,
    workspace,
    callbacks,
    providerCalls: calls,
    toolCalls,
    toolResults,
    result: null,
    autoCompact: null,
  };

  let error = null;
  try {
    ctx.result = scenario.run
      ? await scenario.run(ctx)
      : await session.sendUserMessage(scenario.prompt || 'Run the harness eval task.', callbacks);
    ctx.autoCompact = autoCompact;
    await scenario.check(ctx);
  } catch (err) {
    error = err;
  } finally {
    if (!opts.keep) {
      try { fs.rmSync(workspace, { recursive: true, force: true }); } catch {}
    }
  }
  if (error) throw error;
}

function parseOptions() {
  if (scenarioFilter && !scenarios.some((s) => s.id === scenarioFilter)) {
    throw new Error('Unknown scenario: ' + scenarioFilter + ' (choose from ' + scenarios.map((s) => s.id).join(', ') + ')');
  }
  return { json, keep, scenarioFilter };
}

async function main() {
  const opts = parseOptions();
  const selected = opts.scenarioFilter
    ? scenarios.filter((s) => s.id === opts.scenarioFilter)
    : scenarios;
  const results = [];

  for (const scenario of selected) {
    const started = Date.now();
    let error = null;
    try {
      await runScenario(scenario, opts);
    } catch (err) {
      error = err;
    }
    results.push({
      id: scenario.id,
      title: scenario.title,
      pass: !error,
      durationMs: Date.now() - started,
      error: error ? String(error.message || error) : null,
    });
  }

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  const score = results.length ? passed / results.length : 0;

  if (opts.json) {
    console.log(JSON.stringify({ scenarios: results, passed, failed, score }, null, 2));
  } else {
    console.log('Loom harness eval');
    console.log('');
    for (const r of results) {
      const mark = r.pass ? 'PASS' : 'FAIL';
      console.log('[' + mark + '] ' + r.id + ' (' + r.durationMs + 'ms) - ' + r.title);
      if (r.error) console.log('       ' + r.error);
    }
    console.log('');
    console.log(passed + ' passed, ' + failed + ' failed, score ' + Math.round(score * 100) + '%');
    if (opts.keep) console.log('Workspaces kept under ' + TMP);
  }

  if (!opts.keep) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  }
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
