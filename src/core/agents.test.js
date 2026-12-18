// Unit tests for the agent registry + delegation runner (src/core/agents.js).
// Runs with:  bun test src/core/agents.test.js
process.env.LOOM_MCP_NO_WARM = "1";
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import os from "os";
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

const CFG_TMP = path.join(os.tmpdir(), "loom-agents-cfg-" + process.pid + "-" + Date.now());
const AUDIT_TMP = path.join(os.tmpdir(), "loom-agents-audit-" + process.pid + "-" + Date.now() + ".jsonl");
process.env.LOOM_CONFIG_DIR = CFG_TMP;
process.env.LOOM_AUDIT_FILE = AUDIT_TMP;

setDefaultTimeout(30000);
let agents, Session;

beforeAll(() => {
  agents = require("./agents.js");
  Session = require("./session.js").Session;
});

afterAll(() => {
  try { fs.rmSync(CFG_TMP, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(AUDIT_TMP, { force: true }); } catch {}
  delete process.env.LOOM_CONFIG_DIR;
  delete process.env.LOOM_AUDIT_FILE;
});

test("registry: built-in primaries and subagents with tool filters", () => {
  const all = agents.loadAgents();
  expect(all.build.mode).toBe("primary");
  expect(all.plan.mode).toBe("primary");
  expect(all.chat.mode).toBe("primary");
  expect(all.general.mode).toBe("subagent");
  expect(all.explore.mode).toBe("subagent");
  expect(all.scout.mode).toBe("subagent");
  // subagent defaults: everything except delegation (no recursion)
  expect(all.general.tools).toContain("!task");
  expect(all.explore.tools).toEqual(["read", "glob", "grep", "repo_map", "semantic_search", "webfetch", "websearch", "todowrite", "todoread", "skill"]);
});

test("tool patterns: last-match-wins with wildcards and denies", () => {
  const { agentToolAllowed } = agents;
  // ['*','!task'] â†’ everything but task
  const general = agents.resolveAgent("general");
  expect(agentToolAllowed(general, "bash")).toBe(true);
  expect(agentToolAllowed(general, "read")).toBe(true);
  expect(agentToolAllowed(general, "task")).toBe(false);
  // explicit list â†’ only those
  const explore = agents.resolveAgent("explore");
  expect(agentToolAllowed(explore, "read")).toBe(true);
  expect(agentToolAllowed(explore, "grep")).toBe(true);
  expect(agentToolAllowed(explore, "bash")).toBe(false);
  expect(agentToolAllowed(explore, "write")).toBe(false);
  expect(agentToolAllowed(explore, "task")).toBe(false); // subagents never delegate
  // wildcard mcp denial
  const noMcp = { id: "x", mode: "subagent", tools: ["*", "!mcp__*"] };
  expect(agentToolAllowed(noMcp, "mcp__files__read")).toBe(false);
  expect(agentToolAllowed(noMcp, "bash")).toBe(true);
  // no tools list â†’ everything
  expect(agentToolAllowed({ id: "open", mode: "subagent", tools: null }, "bash")).toBe(true);
  // empty list â†’ also no restriction (same as null; mode gating covers chat)
  expect(agentToolAllowed({ id: "open2", mode: "subagent", tools: [] }, "bash")).toBe(true);
});

test("filterToolDefs: schema list is filtered per agent", async () => {
  const { getToolDefinitions } = require("../tools");
  const all = await getToolDefinitions("build");
  expect(all.length).toBeGreaterThan(5);
  const explore = agents.resolveAgent("explore");
  const filtered = agents.filterToolDefs(explore, all);
  const names = filtered.map((d) => d.name).sort();
  expect(names).toEqual(["glob", "grep", "read", "repo_map", "semantic_search", "skill", "todoread", "todowrite", "webfetch", "websearch"]);
  const general = agents.resolveAgent("general");
  const gNames = agents.filterToolDefs(general, all).map((d) => d.name);
  expect(gNames).toContain("bash");
  expect(gNames).not.toContain("task");
});

test("config merge: custom agents, overrides and disable", () => {
  const cfgDir = path.join(CFG_TMP, "merge");
  fs.mkdirSync(cfgDir, { recursive: true });
  process.env.LOOM_CONFIG_DIR = cfgDir;
  try {
    fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({
      agents: {
        explore: { disable: true },
        general: { model: "openai/gpt-5-fast", temperature: 0.1 },
        "code-reviewer": { mode: "subagent", description: "Reviews code without edits", tools: ["read", "glob", "grep", "bash"] },
      },
    }), "utf8");
    const all = agents.loadAgents();
    expect(all.explore).toBeUndefined();
    expect(all.general.model).toBe("openai/gpt-5-fast");
    expect(all.general.temperature).toBe(0.1);
    expect(all["code-reviewer"].mode).toBe("subagent");
    expect(all["code-reviewer"].tools).toEqual(["read", "glob", "grep", "bash"]);
    expect(agents.agentToolAllowed(all["code-reviewer"], "write")).toBe(false);
    expect(agents.agentToolAllowed(all["code-reviewer"], "read")).toBe(true);
  } finally {
    // Restore THIS file's temp config dir — deleting the var would leak the
    // developer's real ~/.loom config (with its provider/model/apiKeys) into
    // the remaining tests in this file and every file after it.
    process.env.LOOM_CONFIG_DIR = CFG_TMP;
  }
});

test("runSubagent: unknown id and primary id produce errors", async () => {
  const bad = await agents.runSubagent({ agentId: "zzz", prompt: "x" });
  expect(bad.error).toContain("Unknown agent");
  const primary = await agents.runSubagent({ agentId: "build", prompt: "x" });
  expect(primary.error).toContain("primary agent");
  const noPrompt = await agents.runSubagent({ agentId: "explore" });
  expect(noPrompt.error).toContain("non-empty prompt");
  // Security audits are user-initiated only: the main agent cannot auto-delegate.
  const manual = await agents.runSubagent({ agentId: "security", prompt: "audit the repo" });
  expect(manual.error).toContain("manual-only");
  expect(manual.error).toContain("/security");
});

test("runSubagent: child session runs the delegated prompt with agent gating and streams progress", async () => {
  const origRunTurn = Session.prototype.runTurn;
  let captured = null;
  Session.prototype.runTurn = async function (callbacks) {
    captured = { agent: this.agent, block: this._agentBlock };
    if (callbacks.onDelta) callbacks.onDelta("delta text");
    if (callbacks.onReasoning) callbacks.onReasoning("reasoning text");
    if (callbacks.onTool) callbacks.onTool("grep", { pattern: "x" });
    if (callbacks.onToolResult) callbacks.onToolResult("grep", { result: "hit" });
    this.tokensIn = 40;
    this.tokensOut = 10;
    this.tokensUsed = 50;
    this.sessionCost = 0.002;
    return { type: "text", content: "subagent answer" };
  };
  try {
    const parent = new Session();
    parent.tokensIn = 100; parent.tokensOut = 100; parent.tokensUsed = 200; parent.sessionCost = 0.01;
    const progress = [];
    const res = await agents.runSubagent({
      agentId: "explore",
      prompt: "find the bug",
      parentSession: parent,
      onProgress: (ev) => progress.push(ev),
    });
    expect(res.error).toBeUndefined();
    expect(res.content).toBe("subagent answer");
    expect(typeof res.runId).toBe("string");
    expect(res.tokensIn).toBe(40);
    expect(res.costUsd).toBe(0.002);
    // usage flows into the parent
    expect(parent.tokensIn).toBe(140);
    expect(parent.tokensOut).toBe(110);
    expect(parent.tokensUsed).toBe(250);
    expect(parent.sessionCost).toBe(0.012);
    // child ran as the explore agent with its system block
    expect(captured.agent.id).toBe("explore");
    expect(captured.agent.mode).toBe("subagent");
    expect(captured.block).toContain("Explore");
    expect(captured.block).toContain("delegated");
    // progress events: start (with prompt) + streamed deltas + tools + done
    const types = progress.map((p) => p.type);
    expect(types).toContain("start");
    expect(types).toContain("delta");
    expect(types).toContain("tool");
    expect(progress[0].type).toBe("start");
    expect(progress[0].text).toBe("find the bug");
    expect(progress[progress.length - 1].type).toBe("done");
    // every event carries a unique runId so the panel can track this run
    expect(progress.every((p) => typeof p.runId === "string" && p.runId.length > 0)).toBe(true);
    expect(new Set(progress.map((p) => p.runId)).size).toBe(1);
    // delegation is not recursive: the explore agent cannot call task
    expect(agents.agentToolAllowed(captured.agent, "task")).toBe(false);
  } finally {
    Session.prototype.runTurn = origRunTurn;
  }
});

test("runSubagent: worktree option isolates edits and returns a patch", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-agents-wt-"));
  const run = (args) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    if (res.status !== 0) throw new Error("git " + args.join(" ") + ": " + (res.stderr || res.stdout));
  };
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Loom Test"]);
  run(["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "base\n");
  run(["add", "a.txt"]);
  run(["commit", "-m", "init"]);

  const origRunTurn = Session.prototype.runTurn;
  Session.prototype.runTurn = async function () {
    fs.writeFileSync(path.join(this.cwd, "a.txt"), "worktree\n");
    return { type: "text", content: "changed" };
  };
  try {
    const res = await agents.runSubagent({
      agentId: "general",
      prompt: "edit a.txt",
      cwd: dir,
      worktree: true,
    });
    expect(res.error).toBeUndefined();
    expect(res.worktree).toBeDefined();
    expect(res.worktree.branch).toContain("loom/wt-");
    expect(res.worktree.patch).toContain("+worktree");
    expect(res.worktree.files.some((f) => f.includes("a.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("base\n");
  } finally {
    Session.prototype.runTurn = origRunTurn;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("session: agent turn (opts.agentId) scopes tools, blocks disallowed calls, and restores after", async () => {
  const s = new Session();
  let asks = 0;
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [
        { id: "t1", name: "bash", input: { command: "echo hi" } },
      ] };
    }
    return { type: "assistant", content: "explored", toolCalls: [] };
  };
  const res = await s.sendUserMessage("find the bug", {
    onPermissionRequest: async () => { asks++; return true; },
  }, { agentId: "explore" });
  expect(res.content).toBe("explored");
  // bash is NOT in explore's list â†’ never asked, blocked by the agent gate
  expect(asks).toBe(0);
  const toolMsg = s.messages.find((m) => m.role === "tool");
  expect(String(toolMsg.content)).toContain("not available to the Explore agent");
  // agent scope restored after the turn
  expect(s.agent).toBeNull();
  expect(s._agentBlock).toBeNull();
});

test("runSubagent: cancelSubagent aborts a live child and the run resolves interrupted", async () => {
  let capturedRunId = null;
  const origRunTurn = Session.prototype.runTurn;
  Session.prototype.runTurn = async function (callbacks) {
    // Simulate a long-running child: park until interrupted, then report it.
    // interrupt() sets this.interrupted synchronously before any abort wiring.
    return await new Promise((resolve) => {
      const check = setInterval(() => {
        if (this.interrupted) {
          clearInterval(check);
          resolve({ type: "text", content: "partial", interrupted: true });
        }
      }, 10);
    });
  };
  try {
    const progress = [];
    const done = agents.runSubagent({
      agentId: "general",
      prompt: "long task",
      onProgress: (ev) => {
        progress.push(ev);
        if (ev.type === "start") capturedRunId = ev.runId;
      },
    });
    // Wait for the start event so the child is registered.
    for (let i = 0; i < 50 && !capturedRunId; i++) await new Promise(r => setTimeout(r, 10));
    expect(capturedRunId).toBeTruthy();
    expect(agents.liveSubagentRunIds()).toContain(capturedRunId);
    expect(agents.cancelSubagent(capturedRunId)).toBe(true);
    const res = await done;
    expect(res.interrupted).toBe(true);
    expect(res.runId).toBe(capturedRunId);
    // registry cleaned up after completion
    expect(agents.liveSubagentRunIds()).not.toContain(capturedRunId);
    // second cancel is a no-op (already unregistered)
    expect(agents.cancelSubagent(capturedRunId)).toBe(false);
    // final progress event marks the interruption via the done event flag
    const last = progress[progress.length - 1];
    expect(last.type).toBe("done");
    expect(last.interrupted).toBe(true);
  } finally {
    Session.prototype.runTurn = origRunTurn;
  }
});

test("runSubagent: deadline interrupts a child and reports an actionable timeout", async () => {
  const origRunTurn = Session.prototype.runTurn;
  Session.prototype.runTurn = async function () {
    return await new Promise((resolve) => {
      const check = setInterval(() => {
        if (this.interrupted) {
          clearInterval(check);
          resolve({ type: "text", content: "partial", interrupted: true });
        }
      }, 5);
    });
  };
  try {
    const res = await agents.runSubagent({ agentId: "general", prompt: "long task", timeoutMs: 20 });
    expect(res.error).toContain("subagent timeout");
    expect(res.interrupted).toBe(true);
  } finally {
    Session.prototype.runTurn = origRunTurn;
  }
}, 5000);

test("registry: specialist subagents (research/coder/reviewer/security/tester/web) + build orchestrator prompt", () => {
  const all = agents.loadAgents();
  for (const id of ["research", "coder", "reviewer", "security", "tester", "web"]) {
    expect(all[id]).toBeTruthy();
    expect(all[id].mode).toBe("subagent");
    expect(all[id].prompt).toBeTruthy();
    expect(all[id].description).toBeTruthy();
    // no recursion: subagents can never delegate further
    expect(agents.agentToolAllowed(all[id], "task")).toBe(false);
  }
  // the main agent carries the orchestrator role prompt
  expect(all.build.prompt).toContain("MAIN ORCHESTRATOR");
  // Orchestrator DELEGATES: broad search/analysis/optimization requests fan
  // out to explore subagents in parallel rather than reading files serially
  // itself. This is the behavior that makes "find what causes X" fast.
  expect(all.build.prompt).toContain("FAN OUT");
  expect(all.build.prompt).toContain("explore");
  expect(all.build.prompt).toMatch(/parallel task calls/i);
  // tool scoping per specialist
  expect(agents.agentToolAllowed(all.web, "browser")).toBe(true);
  expect(agents.agentToolAllowed(all.web, "websearch")).toBe(true);
  expect(agents.agentToolAllowed(all.research, "websearch")).toBe(true);
  expect(agents.agentToolAllowed(all.research, "write")).toBe(false);
  expect(agents.agentToolAllowed(all.reviewer, "bash")).toBe(true);
  expect(agents.agentToolAllowed(all.reviewer, "websearch")).toBe(true);
  expect(agents.agentToolAllowed(all.reviewer, "edit")).toBe(false);
  expect(all.reviewer.prompt).toContain("Determine the review target");
  expect(agents.agentToolAllowed(all.security, "bash")).toBe(true);
  expect(agents.agentToolAllowed(all.security, "write")).toBe(false);
  expect(agents.agentToolAllowed(all.security, "edit")).toBe(false);
  expect(all.security.prompt).toContain("SOURCE to SINK");
  expect(all.security.prompt).toContain("CONFIRMED");
  expect(all.security.prompt).toContain("npm audit --omit=dev --json");
  expect(agents.agentToolAllowed(all.tester, "bash")).toBe(true);
  expect(agents.agentToolAllowed(all.tester, "write")).toBe(true);
  expect(agents.agentToolAllowed(all.coder, "write")).toBe(true);
});

test("browser tool: registered with actions, rejects bad input without launching", async () => {
  const tools = require("../tools");
  const defs = tools.getToolDefinitions("build");
  const browser = defs.find((d) => d.name === "browser");
  expect(browser).toBeTruthy();
  expect(browser.description).toContain("headless");
  expect(browser.input_schema.required).toContain("action");
  // Unknown action / bad url fail fast (no engine needed).
  const badAction = await tools.executeTool("browser", { action: "explode" });
  expect(badAction.error).toContain("Unknown action");
  const badUrl = await tools.executeTool("browser", { action: "goto", url: "file:///etc/passwd" });
  expect(badUrl.error).toContain("http/https");
  const noSel = await tools.executeTool("browser", { action: "click" });
  expect(noSel.error).toContain("CSS selector");
});
