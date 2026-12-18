// Unit tests for the Session agent-loop core (src/core/session.js).
// Runs with:  bun test src/core/session.test.js
process.env.LOOM_MCP_NO_WARM = "1";
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, beforeAll, afterAll } from "bun:test";
import os from "os";
import fs from "fs";
import path from "path";

const USAGE_TMP = path.join(os.tmpdir(), "loom-session-" + process.pid + "-" + Date.now() + ".json");
process.env.LOOM_USAGE_FILE = USAGE_TMP;
const AUDIT_TMP = path.join(os.tmpdir(), "loom-session-audit-" + process.pid + "-" + Date.now() + ".jsonl");
process.env.LOOM_AUDIT_FILE = AUDIT_TMP;
// Hermetic config: never read the developer's real ~/.loom (its provider —
// possibly a dynamic models.dev one — isn't merged under the test process's
// registry state, which made every `new Session()` throw "Unknown provider").
const CFG_TMP = path.join(os.tmpdir(), "loom-session-cfg-" + process.pid + "-" + Date.now());
process.env.LOOM_CONFIG_DIR = CFG_TMP;

let Session, events;
let savedEnv = {};

beforeAll(() => {
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "TOKENROUTER_API_KEY"]) {
    savedEnv[k] = process.env[k];
  }
  ({ Session } = require("./session.js"));
  events = require("./events.js");
});

afterAll(() => {
  try { fs.rmSync(USAGE_TMP, { force: true }); } catch {}
  try { fs.rmSync(AUDIT_TMP, { force: true }); } catch {}
  try { fs.rmSync(CFG_TMP, { recursive: true, force: true }); } catch {}
  delete process.env.LOOM_CONFIG_DIR;
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function freshSession() {
  const s = new Session();
  s.config = { ...s.config, budgetLevel: "auto", apiKeys: {}, skillDisabled: [] };
  // estimateTokens counts the cached per-turn blocks; stub them to zero so
  // tests that assert an exact total only have to reason about messages +
  // systemPrompt + _toolSchemaChars.
  s._resolvedPrimary = "";
  s._resolvedSandbox = "";
  return s;
}

test("constructor: default build mode, empty messages, config loaded", () => {
  const s = freshSession();
  expect(s.mode).toBe("build");
  expect(s.messages).toEqual([]);
  expect(s.turnCount).toBe(0);
  expect(s.config).toBeTruthy();
});

test("addMessage tags turn rows with the active turnId, not system rows", () => {
  const s = freshSession();
  s._currentTurnId = 7;
  s.addMessage({ role: "assistant", content: "x" });
  s.addMessage({ role: "system", content: "notice" });
  s.addMessage({ role: "assistant", content: "y", turnId: 99 });
  expect(s.messages[0].turnId).toBe(7);
  expect(s.messages[1].turnId).toBeUndefined();
  expect(s.messages[2].turnId).toBe(99);
});

test("setMode validates and rebuilds system prompt", () => {
  const s = freshSession();
  expect(s.setMode("plan")).toBe("plan");
  expect(s.setMode("plan")).toBe("plan"); // unchanged -> no rebuild
  expect(s.setMode("nope")).toBe("plan");
  expect(s.setMode("chat")).toBe("chat");
  expect(s.systemPrompt).toContain("CHAT MODE");
});

test("setTodos normalizes statuses, priorities, dedupes by content", () => {
  const s = freshSession();
  const out = s.setTodos([
    { content: "  Fix the bug  ", status: "bogus", priority: "urgent" },
    { content: "Ship it", status: "in_progress", priority: "high" },
    { content: "Ship it", status: "completed" },
    { content: "  ", status: "pending" },
    { content: null, status: "pending" },
  ]);
  expect(out).toHaveLength(2);
  expect(out[0]).toEqual({ content: "Fix the bug", status: "pending", priority: "medium" });
  // later entry wins (upsert)
  expect(out[1]).toEqual({ content: "Ship it", status: "completed", priority: "medium" });
  expect(s.setTodos("nope")).toEqual([]);
});

test("estimateTokens: chars/4 incl. tool call inputs, system prompt and schema", () => {
  const s = freshSession();
  s.addMessage({ role: "user", content: "0123456789" }); // 10 chars
  s.addMessage({ role: "assistant", content: "0123456789", toolCalls: [{ input: { filePath: "abcd" } }] }); // 10 + ~18 JSON chars
  // Zero the system prompt / schema so the base assertion isolates messages.
  s.systemPrompt = "";
  s._toolSchemaChars = 0;
  const est = s.estimateTokens();
  const expected = Math.ceil((10 + 10 + JSON.stringify({ filePath: "abcd" }).length) / 4);
  expect(est).toBe(expected);
  // System prompt and tool schema size are included (parity with real
  // context accounting — a big system prompt is real context).
  s.systemPrompt = "0".repeat(400);
  s._toolSchemaChars = 200;
  expect(s.estimateTokens()).toBe(expected + 150);
});

test("estimateTokens: caches per-message chars but sees replaced rows", () => {
  const s = freshSession();
  s.systemPrompt = "";
  s._toolSchemaChars = 0;
  s.addMessage({ role: "tool", content: "aaaaaaaaaa", toolCalls: [{ input: { x: "y" } }] });
  const first = s.estimateTokens();
  s.messages[0] = { ...s.messages[0], content: "a".repeat(200) };
  expect(s.estimateTokens()).toBeGreaterThan(first);
});

test("ageHistory: elides old tool rows once and reuses cached aged objects", () => {
  const s = freshSession();
  const long = "x".repeat(4000);
  for (let i = 0; i < 14; i++) s.addMessage({ role: "tool", content: long });
  const first = s.ageHistory(s.messages);
  expect(first[0]._aged).toBe(true);
  expect(first[0].content.length).toBeLessThan(long.length);
  const second = s.ageHistory(s.messages);
  expect(second[0]).toBe(first[0]);
});

test("ageHistory: returns the original array when no row needs aging", () => {
  const s = freshSession();
  for (let i = 0; i < 13; i++) s.addMessage({ role: "tool", content: "short" });
  expect(s.ageHistory(s.messages)).toBe(s.messages);
});

test("shouldCompact: short conversations never compact", () => {
  const s = freshSession();
  s.addMessage({ role: "user", content: "hi" });
  expect(s.shouldCompact()).toBe(false);
});

test("shouldCompact: triggers over threshold", () => {
  const s = freshSession();
  // Pin the context window: getContextWindow falls back to 200k with no active
  // provider, but a 1M-context model (e.g. some OpenRouter entries) makes the
  // 0.0001 threshold unreachable for 8 short messages.
  s.provider.active = null;
  s.config.compactThreshold = 0.0001;
  for (let i = 0; i < 8; i++) {
    s.addMessage({ role: "user", content: "padding padding padding padding padding padding" });
  }
  expect(s.shouldCompact()).toBe(true);
});

test("compact: too short -> not compacted", async () => {
  const s = freshSession();
  s.addMessage({ role: "user", content: "a" });
  const res = await s.compact();
  expect(res.compacted).toBe(false);
  expect(res.reason).toBe("conversation too short");
});

test("compact: truncate fallback when no provider is active", async () => {
  const s = freshSession();
  for (let i = 0; i < 30; i++) {
    s.addMessage({ role: "user", content: "Message " + i + " some padding here" });
  }
  s.provider.active = null; // no summary call -> truncate fallback (no network)
  let reported = null;
  const res = await s.compact({ onCompact: (r) => { reported = r; } });
  expect(res.compacted).toBe(true);
  expect(res.method).toBe("truncate");
  expect(res.removed).toBeGreaterThan(0);
  expect(res.tokensAfter).toBeTypeOf("number");
  expect(reported?.tokensAfter).toBe(res.tokensAfter);
  expect(s.messages.length).toBeLessThanOrEqual(9);
  expect(s.messages[0].content).toContain("truncated");
});

test("interrupt: sets flag and aborts the controller", () => {
  const s = freshSession();
  s.abortController = new AbortController();
  s.interrupt();
  expect(s.interrupted).toBe(true);
  expect(s.abortController.signal.aborted).toBe(true);
});

test("runTurn: simple text response with no tools", async () => {
  const s = freshSession();
  s.getResponse = async () => ({ type: "assistant", content: "hello back", toolCalls: [] });
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toBe("hello back");
  expect(s.lastText).toBe("hello back");
});

test("runTurn: executes tool calls in order, then finishes", async () => {
  const s = freshSession();
  let calls = 0;
  const toolEvents = [];
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return {
        type: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "todowrite", input: { todos: [{ content: "task a", status: "pending" }] } }],
      };
    }
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  const res = await s.runTurn({
    onTool: (name) => toolEvents.push("call:" + name),
    onToolResult: (name, out) => toolEvents.push("result:" + name),
  });
  expect(res.type).toBe("text");
  expect(res.content).toBe("done");
  expect(s.todos).toEqual([{ content: "task a", status: "pending", priority: "medium" }]);
  expect(s.messages.some((m) => m.role === "tool" && String(m.content).includes("Todo List"))).toBe(true);
  expect(toolEvents).toEqual(["call:todowrite", "result:todowrite"]);
});

test("runTurn: awaits async tool observer callbacks", async () => {
  const s = freshSession();
  let calls = 0;
  const toolEvents = [];
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return {
        type: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "todowrite", input: { todos: [] } }],
      };
    }
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  const res = await s.runTurn({
    onTool: async (name) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      toolEvents.push("call:" + name);
    },
    onToolResult: async (name) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      toolEvents.push("result:" + name);
    },
  });
  expect(res.type).toBe("text");
  expect(toolEvents).toEqual(["call:todowrite", "result:todowrite"]);
});

test("runTurn: permission prompt denied blocks the bash call", async () => {
  const s = freshSession();
  // bash defaults to allow now (dangerous commands still ask) — pin an
  // explicit ask rule to exercise the prompt path.
  s.permissions.loadConfig({ permission: { bash: "ask" } });
  let asks = 0;
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "bash", input: { command: "echo hi" } }] };
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  const res = await s.runTurn({
    onPermissionRequest: async () => { asks++; return false; },
  });
  expect(res.type).toBe("text");
  expect(asks).toBe(1);
  const toolMsg = s.messages.find((m) => m.role === "tool");
  expect(String(toolMsg.content)).toContain("Permission denied");
});

test("runTurn: skill aliases resolve to the canonical ID before permission checks", async () => {
  const s = freshSession();
  const dir = path.join(CFG_TMP, "skills", "cad");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: CAD\ndescription: cad skill\n---\n\nbody\n", "utf8");
  s.config.skillDisabled = [];
  s.permissions.loadConfig({ permission: { skill: { "*": "allow", cad: "ask" } } });
  let asks = 0;
  let promptArg = "";
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) return { type: "assistant", content: "", toolCalls: [{ id: "s1", name: "skill", input: { id: "CAD" } }] };
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  try {
    const res = await s.runTurn({
      onPermissionRequest: async (_name, arg) => { asks++; promptArg = String(arg); return false; },
    });
    expect(res.type).toBe("text");
    expect(asks).toBe(1);
    expect(promptArg).toBe("cad");
    const toolMsg = s.messages.find((m) => m.role === "tool");
    expect(String(toolMsg.content)).toContain("Permission denied");
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("runTurn: skill approval executes the canonical ID instead of re-resolving the alias", async () => {
  const prevAgents = process.env.LOOM_AGENTS_DIR;
  process.env.LOOM_AGENTS_DIR = path.join(CFG_TMP, "no-agents");
  const s = freshSession();
  const dir = path.join(CFG_TMP, "skills", "cad");
  const other = path.join(CFG_TMP, "skills", "other");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: CAD\ndescription: cad skill\n---\n\napproved body\n", "utf8");
  s.config.skillDisabled = [];
  s.permissions.loadConfig({ permission: { skill: { "*": "allow", cad: "ask" } } });
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) return { type: "assistant", content: "", toolCalls: [{ id: "s1", name: "skill", input: { id: "CAD" } }] };
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  try {
    await s.runTurn({
      onPermissionRequest: async () => {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(other, { recursive: true });
        fs.writeFileSync(path.join(other, "SKILL.md"), "---\nname: CAD\ndescription: replacement\n---\n\nreplacement body\n", "utf8");
        return true;
      },
    });
    const toolMsg = s.messages.find((m) => m.role === "tool");
    expect(String(toolMsg.content)).toContain('Skill "cad" changed while approval was pending');
    expect(String(toolMsg.content)).not.toContain("replacement body");
  } finally {
    if (prevAgents === undefined) delete process.env.LOOM_AGENTS_DIR;
    else process.env.LOOM_AGENTS_DIR = prevAgents;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(other, { recursive: true, force: true }); } catch {}
  }
});

test("runTurn: auto-approve still prompts for the ask tool (questions are not permissions)", async () => {
  const s = freshSession();
  s.permissions.setAuto(true);
  let asks = 0;
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) return { type: "assistant", content: "", toolCalls: [{ id: "a1", name: "ask", input: { question: "Color?", options: ["Red", "Blue"] } }] };
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  const res = await s.runTurn({
    onPermissionRequest: async () => { asks++; return { approved: true, note: "Blue" }; },
  });
  expect(res.type).toBe("text");
  expect(asks).toBe(1);
  const toolMsg = s.messages.find((m) => m.role === "tool");
  expect(String(toolMsg.content)).toContain("Blue");
  expect(s.permissions.auto).toBe(true);
});

test("runTurn: abort preserves partial streamed text", async () => {
  const s = freshSession();
  const deltas = [];
  s.getResponse = async () => {
    const err = new Error("stream aborted by user");
    err.name = "AbortError";
    throw err;
  };
  const res = await s.runTurn({
    onDelta: (t) => deltas.push(t),
  });
  expect(res.interrupted).toBe(true);
  expect(s.interrupted).toBe(false); // flag reset by finishInterrupted
  expect(res.content).toBe("(interrupted before any text was streamed)");
  expect(deltas.length).toBe(0);
  const s2 = freshSession();
  s2.getResponse = async () => {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  };
  const res2 = await s2.runTurn({ onDelta: (t) => { s2._streamed = (s2._streamed || "") + t; } });
  // No streamed text before abort in this variant either.
  expect(res2.interrupted).toBe(true);
});

test("runTurn: no tool-use cap — long tool chains run until the model stops", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls <= 60) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t" + calls, name: "todowrite", input: { todos: [{ text: "step " + calls, status: "pending" }] } }] };
    }
    // Mark the tracked work done before the final reply — otherwise the
    // drive-to-completion guard would (correctly) keep nudging.
    if (calls === 61) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t61", name: "todowrite", input: { todos: [{ content: "step 60", status: "completed" }] } }] };
    }
    return { type: "assistant", content: "finally done", toolCalls: [] };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toContain("finally done");
  expect(calls).toBe(62);
});

test("runTurn: drive-to-completion — premature summary with open todos continues", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "todowrite", input: { todos: [
        { content: "item one", status: "pending" },
        { content: "item two", status: "pending" },
      ] } }] };
    }
    if (calls === 2) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t2", name: "todowrite", input: { todos: [
        { content: "item one", status: "completed" },
        { content: "item two", status: "pending" },
      ] } }] };
    }
    if (calls === 3) {
      // Premature wrap-up while "item two" is still open.
      return { type: "assistant", content: "Done so far — item one is finished.", toolCalls: [] };
    }
    if (calls === 4) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t4", name: "todowrite", input: { todos: [
        { content: "item one", status: "completed" },
        { content: "item two", status: "completed" },
      ] } }] };
    }
    return { type: "assistant", content: "All done.", toolCalls: [] };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toBe("All done.");
  expect(calls).toBe(5);
  const nudges = s.messages.filter((m) => m.role === "user" && String(m.content).includes("unfinished work detected"));
  expect(nudges.length).toBe(1);
  expect(String(nudges[0].content)).toContain("item two");
  // The nudge quotes the model's ACTUAL last message, not a canned line.
  expect(String(nudges[0].content)).toContain("Your last message was:");
  expect(String(nudges[0].content)).toContain("Done so far");
  // Everything completed -> no leftovers surfaced to the UI.
  expect(res.openTodos).toBeUndefined();
});

test("runTurn: drive-to-completion nudges are capped", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "todowrite", input: { todos: [{ content: "stuck item", status: "pending" }] } }] };
    }
    return { type: "assistant", content: "premature stop", toolCalls: [] };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  // 1 tool call + 8 nudged continuations; the 9th premature reply returns.
  expect(calls).toBe(10);
  const nudges = s.messages.filter((m) => m.role === "user" && String(m.content).includes("unfinished work detected"));
  expect(nudges.length).toBe(8);
  // Every nudge carries the actual last reply and the open todo list.
  expect(String(nudges[0].content)).toContain("premature stop");
  expect(String(nudges[0].content)).toContain("stuck item");
  // The turn reports the REAL leftovers so the UI can show them.
  expect(res.openTodos.map((t) => t.content)).toEqual(["stuck item"]);
});

test("runTurn: transient provider errors are retried before surfacing", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls <= 2) throw new Error("socket hang up");
    return { type: "assistant", content: "recovered", toolCalls: [] };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toBe("recovered");
  expect(calls).toBe(3);
});

test("runTurn: empty reply after tools is nudged with the real tool-call count", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", input: { filePath: __filename } }] };
    }
    if (calls === 2) return { type: "assistant", content: "", toolCalls: [] }; // silent stop
    return { type: "assistant", content: "recovered with actual text", toolCalls: [] };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toBe("recovered with actual text");
  expect(calls).toBe(3);
  const nudge = s.messages.find((m) => m.role === "user" && String(m.content).includes("empty reply"));
  expect(nudge).toBeTruthy();
  expect(String(nudge.content)).toContain("1 tool call");
});

test("runTurn: finish_reason=length auto-continues instead of dead-ending (empty content)", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    // Two truncated replies (thinking ate the whole output budget), then a
    // normal one.
    if (calls <= 2) return { type: "assistant", content: "", toolCalls: [], finishReason: "length" };
    return { type: "assistant", content: "the actual answer", toolCalls: [], finishReason: "stop" };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toBe("the actual answer");
  expect(calls).toBe(3);
  const truncs = s.messages.filter((m) => m.role === "user" && String(m.content).includes("cut off by the output-token limit"));
  expect(truncs.length).toBe(2);
  // The empty truncated assistant rows are dropped — Anthropic 400s on them.
  const empties = s.messages.filter((m) => m.role === "assistant" && !String(m.content || "").trim() && !(m.toolCalls || []).length);
  expect(empties.length).toBe(0);
});

test("runTurn: finish_reason=length with partial text continues from the cut point", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "The fix has two parts. Part one is done,", toolCalls: [], finishReason: "length" };
    }
    return { type: "assistant", content: " and part two is the parser update.", toolCalls: [], finishReason: "stop" };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toContain("part two");
  const trunc = s.messages.find((m) => m.role === "user" && String(m.content).includes("cut off by the output-token limit"));
  expect(trunc).toBeTruthy();
  // The nudge quotes the actual cut point so the model can resume mid-sentence.
  expect(String(trunc.content)).toContain("Part one is done");
});

test("runTurn: truncation continuation is capped — no infinite loop", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    return { type: "assistant", content: "", toolCalls: [], finishReason: "length" };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  // 1 initial + 5 truncation continuations, then the placeholder returns.
  expect(calls).toBe(6);
  expect(res.content).toContain("max-tokens limit");
});

test("runTurn: premature short reply with stale todos + tools run is nudged (no todowrite needed)", async () => {
  const s = freshSession();
  s.setTodos([{ content: "stale but open item", status: "pending" }]);
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", input: { filePath: __filename } }] };
    }
    if (calls === 2) {
      // Short promise-style stop WITHOUT calling todowrite this turn.
      return { type: "assistant", content: "Now I will implement the parser.", toolCalls: [] };
    }
    // Finish: mark the item done, then close out.
    if (calls === 3) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t3", name: "todowrite", input: { todos: [{ content: "stale but open item", status: "completed" }] } }] };
    }
    return { type: "assistant", content: "Parser implemented and item closed.", toolCalls: [] };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toContain("Parser implemented");
  expect(calls).toBe(4);
  const nudges = s.messages.filter((m) => m.role === "user" && String(m.content).includes("unfinished work detected"));
  expect(nudges.length).toBe(1);
  expect(String(nudges[0].content)).toContain("stale but open item");
});

test("runTurn: a complete-looking final answer is NOT nudged despite stale todos", async () => {
  const s = freshSession();
  s.setTodos([{ content: "old leftover", status: "pending" }]);
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", input: { filePath: __filename } }] };
    }
    // Long, closed-out explanation — not a mid-work stop.
    return {
      type: "assistant",
      content: "Here is the full explanation of how the caching layer works, why it was introduced, " +
        "which call sites benefit from it, what the invalidation strategy is, and how the tests cover " +
        "the eviction paths. The answer includes every detail a reviewer would ask about, with references " +
        "to the relevant files and line numbers throughout the discussion.",
      toolCalls: [],
    };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(calls).toBe(2);
  const nudges = s.messages.filter((m) => m.role === "user" && String(m.content).includes("unfinished work detected"));
  expect(nudges.length).toBe(0);
  expect(res.openTodos).toBeUndefined();
});

test("runTurn: reasoning-only stop quotes the plan and forces a tool on retry", async () => {
  const s = freshSession();
  let calls = 0;
  let forced = null;
  s.getResponse = async (_cb, opts = {}) => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", input: { filePath: __filename } }] };
    }
    if (calls === 2) {
      return { type: "assistant", content: "", toolCalls: [], reasoning: "Now let me create the requirements.txt and core modules." };
    }
    forced = opts.forceToolChoice;
    return { type: "assistant", content: "created", toolCalls: [] };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toBe("created");
  expect(forced).toBe("required");
  const nudge = s.messages.find((m) => m.role === "user" && String(m.content).includes("empty reply"));
  expect(nudge).toBeTruthy();
  expect(String(nudge.content)).toContain("Now let me create the requirements.txt");
  expect(String(nudge.content)).toContain("Do not stop after thinking");
});

test("runTurn: empty-reply nudges escalate, coalesce, and are capped (3 per turn)", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls <= 3) return { type: "assistant", content: "", toolCalls: [] };
    return { type: "assistant", content: "finally text", toolCalls: [] };
  };
  const res = await s.runTurn({});
  expect(res.type).toBe("text");
  expect(res.content).toBe("finally text");
  expect(calls).toBe(4);
  const nudges = s.messages.filter((m) => m.role === "user" && String(m.content).includes("was empty"));
  // Retries replace the previous nudge instead of stacking duplicate user rows.
  expect(nudges.length).toBe(1);
  expect(String(nudges[0].content)).toContain("3 time(s)");
  expect(String(nudges[0].content)).toContain("Do not stop after thinking");
});

test("primary agents: role prompt reaches the system prompt; children are exempt", () => {
  const s = freshSession();
  s.setMode("build");
  expect(s._primaryBlock()).toContain("MAIN ORCHESTRATOR");
  s.setMode("plan");
  expect(s._primaryBlock()).toContain("Plan agent");
  // Child sessions and @agent turns use _agentBlock, never the primary block.
  const child = freshSession();
  child._isChild = true;
  expect(child._primaryBlock()).toBe("");
  const agentTurn = freshSession();
  agentTurn.agent = { id: "explore", name: "Explore", mode: "subagent", tools: ["read"] };
  expect(agentTurn._primaryBlock()).toBe("");
});

test("runTurn: model errors surface as error responses", async () => {
  const s = freshSession();
  s.getResponse = async () => { throw new Error("boom"); };
  const res = await s.runTurn({});
  expect(res.type).toBe("error");
  expect(res.content).toContain("boom");
});

test("runTurn: permanent provider errors are not retried and surface", async () => {
  const s = freshSession();
  // No other model available: the error surfaces immediately, zero retries.
  s.autoSwitchModel = () => null;
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    const e = new Error("NVIDIA error: the model produced no output for 90s (the first token never arrived)");
    /** @type {any} */ (e).permanent = true;
    throw e;
  };
  const res = await s.runTurn({ onDelta: () => {} });
  expect(calls).toBe(1);
  expect(res.type).toBe("error");
  expect(res.content).toMatch(/no output for 90s/);
});

test("runTurn: permanent error auto-switches once, then surfaces on the new model", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    const e = new Error("dead endpoint");
    /** @type {any} */ (e).permanent = true;
    throw e;
  };
  const switches = [];
  const res = await s.runTurn({ onDelta: () => {}, onModelSwitch: (d) => switches.push(d) });
  // One switch attempt, one try on the replacement, then the error surfaces.
  expect(calls).toBe(2);
  expect(res.type).toBe("error");
  expect(switches).toHaveLength(1);
  expect(switches[0].reason).toBe("timeout");
});

test("_sandboxBlock: empty until sandbox enabled, then routes via docker exec", () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-cfg-"));
  const prevCfg = process.env.LOOM_CONFIG_DIR;
  const prevKill = process.env.LOOM_SANDBOX;
  process.env.LOOM_CONFIG_DIR = cfgDir;
  delete process.env.LOOM_SANDBOX;
  try {
    const s = freshSession();
    // Fresh config (no sandbox) → no docker line, no config read of note.
    expect(s._sandboxBlock()).toBe("");
    // Enabled in config → the block names the exact docker exec shape.
    fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ sandbox: { enabled: true } }), "utf8");
    const blk = s._sandboxBlock();
    expect(blk).toContain("docker exec loom-sandbox");
    expect(blk).toContain("/workspace");
    // Kill-switch wins even when enabled.
    process.env.LOOM_SANDBOX = "0";
    expect(s._sandboxBlock()).toBe("");
    process.env.LOOM_SANDBOX = "";
    delete process.env.LOOM_SANDBOX;
    // Non-build modes never get it.
    s.setMode("plan");
    expect(s._sandboxBlock()).toBe("");
    s.setMode("build");
    expect(s._sandboxBlock()).toContain("docker exec loom-sandbox");
  } finally {
    if (prevCfg === undefined) delete process.env.LOOM_CONFIG_DIR;
    else process.env.LOOM_CONFIG_DIR = prevCfg;
    if (prevKill === undefined) delete process.env.LOOM_SANDBOX;
    else process.env.LOOM_SANDBOX = prevKill;
    try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch {}
  }
});

test("build system prompt documents sandbox routing via docker exec", () => {
  const s = freshSession();
  s.setMode("build");
  expect(s.systemPrompt).toContain("docker exec loom-sandbox");
  expect(s.systemPrompt).toContain("sandbox:true");
});

test("sendUserMessage: appends user message, emits turn events", async () => {
  const s = freshSession();
  s.runTurn = async () => ({ type: "text", content: "ok" });
  const seen = [];
  const offStart = events.on("turn:start", (d) => seen.push("start:" + d.text));
  const offEnd = events.on("turn:end", (d) => seen.push("end:" + (d.type || "")));
  const res = await s.sendUserMessage("hello", {});
  offStart(); offEnd();
  expect(res.type).toBe("text");
  expect(s.turnCount).toBe(1);
  expect(s.messages.some((m) => m.role === "user" && m.content === "hello")).toBe(true);
  expect(seen).toEqual(["start:hello", "end:text"]);
});

test("sendUserMessage: attachments stay on the user row", async () => {
  const s = freshSession();
  s.runTurn = async () => ({ type: "text", content: "ok" });
  const attachments = [{ id: "img1", kind: "image", name: "x.png", mimeType: "image/png", path: "/tmp/x.png", size: 12 }];
  await s.sendUserMessage("look", {}, { attachments });
  const row = s.messages.find((m) => m.role === "user" && m.content === "look");
  expect(row.attachments).toEqual(attachments);
});

test("sendUserMessage: skills are model-driven, not keyword-triggered", async () => {
  const s = freshSession();
  s.runTurn = async () => ({ type: "text", content: "ok" });
  const seen = [];
  const off = events.on("trigger:skill", (d) => seen.push(d.skills));
  const res = await s.sendUserMessage("slice this to gcode and update the CAD model", {});
  off();
  expect(res.type).toBe("text");
  expect(s._activeSkill).toEqual([]);
  expect(seen).toEqual([]);
});

test("loadSkills: lists enabled IDs and hides disabled or model-hidden skills", () => {
  const s = freshSession();
  const root = path.join(CFG_TMP, "skills");
  const write = (id, content) => {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), content, "utf8");
  };
  write("demo-skill", "---\nname: demo-skill\ndescription: demo instructions\n---\n\nbody\n");
  write("display-skill", "---\nname: Nice Name\ndescription: display name test\n---\n\nbody\n");
  write("hidden-skill", "---\nname: hidden-skill\ndescription: hidden from model\ndisable-model-invocation: true\n---\n\nbody\n");
  try {
    s.config.skillDisabled = [];
    const text = s.loadSkills();
    expect(text).toContain("- demo-skill: demo instructions");
    expect(text).toContain("- display-skill (Nice Name): display name test");
    expect(text).not.toContain("hidden-skill");
    s.config.skillDisabled = ["demo-skill"];
    const off = s.loadSkills();
    expect(off).not.toContain("- demo-skill:");
    expect(off).toContain("- display-skill (Nice Name):");
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  }
});

test("recordUsage: openai-style usage accrues tokens + cost", () => {
  const s = freshSession();
  s.recordUsage({ prompt_tokens: 500000, completion_tokens: 100000 }, "claude-sonnet-5-5", "anthropic");
  expect(s.tokensIn).toBe(500000);
  expect(s.tokensOut).toBe(100000);
  expect(s.tokensUsed).toBe(600000);
  // sonnet-5-5 $2/$10 per 1M: 0.5*2 + 0.1*10 = $2.00
  expect(s.sessionCost).toBeCloseTo(2.0, 5);
});

test("recordUsage: anthropic-style usage + null usage no-ops", () => {
  const s = freshSession();
  s.recordUsage({ input_tokens: 10, output_tokens: 20 }, "claude-sonnet-5-5", "anthropic");
  expect(s.tokensIn).toBe(10);
  expect(s.tokensOut).toBe(20);
  const before = { in: s.tokensIn, out: s.tokensOut, cost: s.sessionCost };
  s.recordUsage(null, "claude-sonnet-5-5", "anthropic");
  expect(s.tokensIn).toBe(before.in);
  expect(s.tokensOut).toBe(before.out);
  expect(s.sessionCost).toBe(before.cost);
});

test("isQuotaError / isRateLimitError: quota switches models, rate limits wait", () => {
  const { isQuotaError, isRateLimitError, isContextOverflowError } = require("./session.js");
  // Quota/billing: switch triggers.
  expect(isQuotaError({ status: 402 })).toBe(true);
  expect(isQuotaError({ message: "You have insufficient balance. Please add a payment method." })).toBe(true);
  expect(isQuotaError({ message: "quota exceeded for the month" })).toBe(true);
  // Rate limits are NOT quota errors anymore — they wait+retry instead.
  expect(isQuotaError({ status: 429 })).toBe(false);
  expect(isQuotaError({ message: "rate limit exceeded, retry later" })).toBe(false);
  expect(isQuotaError({ status: 500 })).toBe(false);
  expect(isQuotaError({ message: "model not found" })).toBe(false);
  expect(isQuotaError(null)).toBe(false);
  // Rate-limit detection: 429/529 + wording.
  expect(isRateLimitError({ status: 429 })).toBe(true);
  expect(isRateLimitError({ status: 529 })).toBe(true);
  expect(isRateLimitError({ message: "Too many requests, slow down" })).toBe(true);
  expect(isRateLimitError({ status: 400, message: "bad request" })).toBe(false);
  expect(isRateLimitError(null)).toBe(false);
  // Context overflow: compact-and-retry triggers.
  expect(isContextOverflowError({ status: 400, message: "prompt is too long: 250000 tokens > 200000 maximum" })).toBe(true);
  expect(isContextOverflowError({ status: 400, message: "This model's maximum context length is 128000 tokens" })).toBe(true);
  expect(isContextOverflowError({ message: '{"error":{"type":"context_length_exceeded"}}' })).toBe(true);
  expect(isContextOverflowError({ status: 400, message: "invalid tool input" })).toBe(false);
  expect(isContextOverflowError(null)).toBe(false);
});

test("isAbortError: AbortError / APIUserAbortError / cancel messages", () => {
  const { isAbortError } = require("./session.js");
  const a = new Error("x"); a.name = "AbortError";
  expect(isAbortError(a)).toBe(true);
  const b = new Error("x"); b.name = "APIUserAbortError";
  expect(isAbortError(b)).toBe(true);
  expect(isAbortError(new Error("Request was aborted."))).toBe(true);
  expect(isAbortError(new Error("rate limited"))).toBe(false);
  expect(isAbortError(null)).toBe(false);
});

test("reset: clears session state and rotates conversation id", () => {
  const s = freshSession();
  s.addMessage({ role: "user", content: "x" });
  s.turnCount = 3;
  s.tokensUsed = 100;
  const oldId = s.conversationId;
  s.reset();
  expect(s.messages).toEqual([]);
  expect(s.turnCount).toBe(0);
  expect(s.tokensUsed).toBe(0);
  expect(s.conversationId).not.toBe(oldId);
});

// ─── v1.5.0 harness-parity additions ───

test("_normalizeHistory: leading assistant/tool rows are dropped (Anthropic-safe shape)", () => {
  const s = freshSession();
  s.messages = [
    { role: "assistant", content: "orphan from a restored session" },
    { role: "tool", toolCallId: "t1", content: "orphan result" },
    { role: "user", content: "real question" },
    { role: "assistant", content: "answer" },
  ];
  s._normalizeHistory();
  expect(s.messages[0].role).toBe("user");
  expect(s.messages[0].content).toBe("real question");
  expect(s.messages.length).toBe(2);
  // Already-normalized histories are untouched.
  const before = s.messages.slice();
  s._normalizeHistory();
  expect(s.messages).toEqual(before);
});

test("compact: summary is stored as a USER-role row (survives openai-compat)", async () => {
  const s = freshSession();
  for (let i = 0; i < 12; i++) {
    s.addMessage({ role: "user", content: "Question " + i });
    s.addMessage({ role: "assistant", content: "Answer " + i });
  }
  // Mock the active provider's chat() to return a summary without network.
  s.provider.active = { name: "mock" };
  s.provider.providers["mock"] = { chat: async () => ({ content: "## Summary\n- did things" }) };
  const res = await s.compact();
  expect(res.compacted).toBe(true);
  expect(res.method).toBe("summary");
  // The summary row must be role 'user': openai-compat drops history rows
  // with role 'system', which used to silently discard it.
  expect(s.messages[0].role).toBe("user");
  expect(s.messages[0].content).toContain("## Summary");
  // And the kept tail follows it.
  expect(s.messages.length).toBeGreaterThan(1);
});

test("compact: structured sections are normalized into canonical order", async () => {
  const s = freshSession();
  for (let i = 0; i < 12; i++) {
    s.addMessage({ role: "user", content: "Question " + i });
    s.addMessage({ role: "assistant", content: "Answer " + i });
  }
  s.provider.active = { name: "mock" };
  s.provider.providers["mock"] = {
    chat: async () => ({ content: "Preamble\n## Next steps\n- ship it\n## Goal\n- build it\n" }),
  };
  const res = await s.compact();
  expect(res.method).toBe("summary");
  expect(res.summary).toContain("## Goal");
  expect(res.summary).toContain("## Next steps");
  expect(res.summary.indexOf("## Goal")).toBeLessThan(res.summary.indexOf("## Next steps"));
  expect(res.summary).not.toContain("Preamble");
});

test("compact: background summary applies immediately when idle", async () => {
  const s = freshSession();
  for (let i = 0; i < 12; i++) {
    s.addMessage({ role: "user", content: "Question " + i });
    s.addMessage({ role: "assistant", content: "Answer " + i });
  }
  s.config.compactBackgroundThreshold = 0.000001;
  s.provider.active = { name: "mock" };
  s.provider.providers["mock"] = {
    chat: async () => ({ content: "## Goal\n- build it\n## Next steps\n- test it" }),
  };
  let reported = null;
  const task = s._scheduleBackgroundCompact({ onAutoCompact: (r) => { reported = r; } });
  expect(task).toBeTruthy();
  await task;
  expect(s.lastCompact?.background).toBe(true);
  expect(s.messages[0].content).toContain("## Goal");
  expect(reported?.background).toBe(true);
  expect(s._pendingCompact).toBeNull();
});

test("compact: background summary waits for an active turn", async () => {
  const s = freshSession();
  for (let i = 0; i < 12; i++) {
    s.addMessage({ role: "user", content: "Question " + i });
    s.addMessage({ role: "assistant", content: "Answer " + i });
  }
  s.config.compactBackgroundThreshold = 0.000001;
  s.provider.active = { name: "mock" };
  s.provider.providers["mock"] = {
    chat: async () => ({ content: "## Goal\n- build it\n## Next steps\n- test it" }),
  };
  s._turnActive = true;
  const task = s._scheduleBackgroundCompact({});
  await task;
  expect(s.lastCompact).toBeNull();
  expect(s._pendingCompact).toBeTruthy();
  let reported = null;
  const res = await s._flushPendingCompact({ onAutoCompact: (r) => { reported = r; } });
  expect(res?.compacted).toBe(true);
  expect(reported?.background).toBe(true);
  expect(s._pendingCompact).toBeNull();
});

test("contextEstimate: tokens/window/pct reflect the live conversation", () => {
  const s = freshSession();
  s.systemPrompt = "";
  s._toolSchemaChars = 0;
  // Pin the window (same trick as the shouldCompact test above): with no
  // active provider getContextWindow() falls back to 200k, so the assertion
  // doesn't shift whenever the default model's context length changes.
  s.provider.active = null;
  s.addMessage({ role: "user", content: "0".repeat(4000) }); // ~1000 tokens
  // Cumulative spend is NOT live context: the TUI gauge used to read
  // tokensUsed, which made long sessions look permanently near the limit.
  s.tokensUsed = 10_000_000;
  const ce = s.contextEstimate();
  expect(ce.window).toBe(200000);
  expect(ce.tokens).toBeGreaterThanOrEqual(1000);
  expect(ce.tokens).toBeLessThan(10000);
  expect(ce.pct).toBe(Math.min(100, Math.round((ce.tokens / ce.window) * 100)));
});

test("contextEstimate: a pristine session starts at zero used context", () => {
  const s = freshSession();
  const fresh = s.contextEstimate();
  expect(fresh.active).toBe(false);
  expect(fresh.tokens).toBe(0);
  expect(fresh.pct).toBe(0);
  expect(fresh.totalTokens).toBeGreaterThan(0); // fixed system/tool prompt is still real
  s.addMessage({ role: "user", content: "hello" });
  const active = s.contextEstimate();
  expect(active.active).toBe(true);
  expect(active.tokens).toBe(active.totalTokens);
  expect(active.tokens).toBeGreaterThan(0);
});

test("speed telemetry: thinking tokens count as first token and in totals", async () => {
  const s = freshSession();
  s.getResponse = async (cbs) => {
    if (cbs && cbs.onReasoning) cbs.onReasoning("y".repeat(400)); // ~100 tok of thought
    await new Promise((r) => setTimeout(r, 250));
    if (cbs && cbs.onDelta) cbs.onDelta("answer");
    return { content: "answer" };
  };
  // The telemetry wrapper only activates when a callback is present (the TUI
  // always passes onDelta).
  await s.runTurn({ onDelta: () => {} });
  const sp = s.getSpeed();
  // First-token latency must land on the THINKING token (t≈0), not on the
  // content that streams 250ms later — otherwise the sidebar reads
  // "waiting…" through the whole thinking phase of a reasoning model.
  expect(sp.last.latencyMs).not.toBeNull();
  expect(sp.last.latencyMs).toBeLessThan(150);
  expect(sp.last.durationMs).toBeGreaterThanOrEqual(240);
  // Finalized token count includes the reasoning tokens (400 chars ≈ 100).
  expect(sp.last.tokens).toBeGreaterThanOrEqual(100);
});

test("runTurn: failed tool outcomes are marked isError on the history row", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", input: { filePath: "/nope-missing.txt" } }] };
    }
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  await s.runTurn({});
  const toolRow = s.messages.find((m) => m.role === "tool" && m.toolCallId === "t1");
  expect(toolRow).toBeTruthy();
  expect(toolRow.isError).toBe(true);
  expect(toolRow.content).toContain("Error:");
});

test("runTurn: isError is false for successful tool outcomes", async () => {
  const s = freshSession();
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "t2", name: "todowrite", input: { todos: [{ content: "ok", status: "completed" }] } }] };
    }
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  await s.runTurn({});
  const toolRow = s.messages.find((m) => m.role === "tool" && m.toolCallId === "t2");
  expect(toolRow.isError).toBe(false);
});

test("runTurn: identical read results are replaced with an unchanged marker", async () => {
  const s = freshSession();
  const target = __filename;
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "r1", name: "read", input: { filePath: target } }] };
    }
    if (calls === 2) {
      return { type: "assistant", content: "", toolCalls: [{ id: "r2", name: "read", input: { filePath: target } }] };
    }
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  await s.runTurn({});
  const rows = s.messages.filter((m) => m.role === "tool");
  expect(rows).toHaveLength(2);
  expect(String(rows[0].content)).toContain("Unit tests for the Session");
  expect(String(rows[1].content)).toContain("unchanged");
  expect(String(rows[1].content)).not.toContain("Unit tests for the Session");
});

test("runTurn: changed files are not deduped", async () => {
  const s = freshSession();
  const dir = path.join(process.cwd(), "node_modules", ".loom-test");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "dedupe-" + process.pid + "-" + Date.now() + ".txt");
  fs.writeFileSync(target, "alpha\n", "utf8");
  let calls = 0;
  s.getResponse = async () => {
    calls++;
    if (calls === 1) {
      return { type: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", input: { filePath: target } }] };
    }
    if (calls === 2) {
      fs.writeFileSync(target, "beta\n", "utf8");
      return { type: "assistant", content: "", toolCalls: [{ id: "c2", name: "read", input: { filePath: target } }] };
    }
    return { type: "assistant", content: "done", toolCalls: [] };
  };
  try {
    await s.runTurn({});
    const rows = s.messages.filter((m) => m.role === "tool");
    expect(rows).toHaveLength(2);
    expect(String(rows[0].content)).toContain("1: alpha");
    expect(String(rows[1].content)).toContain("1: beta");
    expect(String(rows[1].content)).not.toContain("unchanged");
  } finally {
    fs.rmSync(target, { force: true });
  }
});

// Permission profiles + audit logging

test("permission profiles: setPermissionProfile persists, gates tools, and audits the change", () => {
  const audit = require("./audit-log.js");
  const { loadConfig } = require("../config/settings");
  const s = freshSession();
  s.config = { ...s.config, auditLog: true };
  audit.clearAudit({ file: process.env.LOOM_AUDIT_FILE });
  const original = s.permissions.getProfile();
  try {
    expect(original).toBe("balanced");
    const res = s.setPermissionProfile("read-only");
    expect(res).toMatchObject({ ok: true, profile: "read-only", previous: "balanced", changed: true, persisted: true });
    expect(s.permissions.getProfile()).toBe("read-only");
    expect(s.permissions.resolve("bash", "ls")).toBe("deny");
    expect(s.permissions.resolve("read", "src/app.js")).toBe("allow");
    expect(loadConfig().permissionProfile).toBe("read-only");

    const again = s.setPermissionProfile("readonly");
    expect(again).toMatchObject({ ok: true, profile: "read-only", changed: false });
    const bad = s.setPermissionProfile("nope");
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("Unknown permission profile");
    expect(s.permissions.getProfile()).toBe("read-only");

    const entries = audit.readAudit({ file: process.env.LOOM_AUDIT_FILE })
      .filter((e) => e.type === "profile" && e.sessionId === s.conversationId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ from: "balanced", to: "read-only" });
  } finally {
    s.setPermissionProfile(original);
    audit.clearAudit({ file: process.env.LOOM_AUDIT_FILE });
  }
});

test("setAuditEnabled persists and suppresses tool audit rows when off", async () => {
  const audit = require("./audit-log.js");
  const { loadConfig } = require("../config/settings");
  const s = freshSession();
  s.config = { ...s.config, auditLog: true };
  audit.clearAudit({ file: process.env.LOOM_AUDIT_FILE });
  try {
    const off = s.setAuditEnabled(false);
    expect(off).toEqual({ enabled: false, persisted: true });
    expect(s.auditEnabled()).toBe(false);
    expect(loadConfig().auditLog).toBe(false);

    let calls = 0;
    s.getResponse = async () => {
      calls++;
      if (calls === 1) return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "todowrite", input: { todos: [{ content: "quiet", status: "pending" }] } }] };
      return { type: "assistant", content: "done", toolCalls: [] };
    };
    await s.runTurn({});
    expect(audit.readAudit({ file: process.env.LOOM_AUDIT_FILE, sessionId: s.conversationId })).toEqual([]);

    const on = s.setAuditEnabled(true);
    expect(on).toEqual({ enabled: true, persisted: true });
    expect(s.auditEnabled()).toBe(true);
    expect(loadConfig().auditLog).toBe(true);
  } finally {
    s.setAuditEnabled(true);
    audit.clearAudit({ file: process.env.LOOM_AUDIT_FILE });
  }
});

test("runTurn records audit rows for allowed and denied tools", async () => {
  const audit = require("./audit-log.js");
  audit.clearAudit({ file: process.env.LOOM_AUDIT_FILE });
  try {
    const s = freshSession();
    s.config = { ...s.config, auditLog: true };
    let calls = 0;
    s.getResponse = async () => {
      calls++;
      if (calls === 1) return { type: "assistant", content: "", toolCalls: [{ id: "t1", name: "todowrite", input: { todos: [{ content: "audit task", status: "pending" }] } }] };
      return { type: "assistant", content: "done", toolCalls: [] };
    };
    const res = await s.runTurn({});
    expect(res.type).toBe("text");
    const allowed = audit.readAudit({ file: process.env.LOOM_AUDIT_FILE, sessionId: s.conversationId })
      .filter((e) => e.type === "tool" && e.tool === "todowrite");
    expect(allowed).toHaveLength(1);
    expect(allowed[0]).toMatchObject({ decision: "allow", status: "ok", mode: "build", auto: false, tool: "todowrite" });
    expect(allowed[0].sessionId).toBe(s.conversationId);
    expect(allowed[0].input.todos[0].content).toBe("audit task");
    expect(typeof allowed[0].durationMs).toBe("number");

    const s2 = freshSession();
    s2.config = { ...s2.config, auditLog: true };
    s2.permissions.loadConfig({ ...s2.config, permission: { bash: "ask" } });
    calls = 0;
    s2.getResponse = async () => {
      calls++;
      if (calls === 1) return { type: "assistant", content: "", toolCalls: [{ id: "b1", name: "bash", input: { command: "echo hi" } }] };
      return { type: "assistant", content: "done", toolCalls: [] };
    };
    const res2 = await s2.runTurn({ onPermissionRequest: async () => false });
    expect(res2.type).toBe("text");
    const denied = audit.readAudit({ file: process.env.LOOM_AUDIT_FILE, sessionId: s2.conversationId })
      .filter((e) => e.type === "tool" && e.tool === "bash");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({
      decision: "ask",
      approved: false,
      status: "denied",
      source: "config",
      tool: "bash",
    });
    expect(denied[0].error).toContain("Permission denied");
    expect(denied[0].input.command).toBe("echo hi");
  } finally {
    audit.clearAudit({ file: process.env.LOOM_AUDIT_FILE });
  }
});

test("saved-rule changes are persisted and audited as rule events", () => {
  const audit = require("./audit-log.js");
  const { loadConfig } = require("../config/settings");
  const s = freshSession();
  s.config = { ...s.config, auditLog: true };
  audit.clearAudit({ file: process.env.LOOM_AUDIT_FILE });
  const key = s.permissions.setRuleFor("bash", "echo audit-rule", "allow", true);
  try {
    const entries = audit.readAudit({ file: process.env.LOOM_AUDIT_FILE, sessionId: s.conversationId })
      .filter((e) => e.type === "rule");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ ruleKey: key, ruleChange: "allow" });
    expect(audit.formatAudit([entries[0]])).toContain("allow  " + key);
    expect(loadConfig().permissionRules[key]).toBe("allow");
  } finally {
    s.permissions.clearRule(key);
    audit.clearAudit({ file: process.env.LOOM_AUDIT_FILE });
  }
});

test("getResponse: passes effort and adds ultra guidance only for build parents", async () => {
  const s = freshSession();
  const providerName = "openai";
  const prevProvider = s.provider.providers[providerName];
  const prevActive = s.provider.active;
  const seen = [];
  s.provider.active = { name: providerName };
  s.provider.providers[providerName] = {
    chat: async (_wire, opts) => {
      seen.push(opts);
      return { content: "ok", toolCalls: [], usage: {} };
    },
  };
  s.config = {
    ...s.config,
    provider: providerName,
    model: { ...(s.config.model || {}), [providerName]: "gpt-6-sol" },
    effortLevel: "ultra",
    thinkLevel: "off",
    budgetLevel: "auto",
  };
  try {
    s.setMode("build");
    await s.getResponse({}, {});
    expect(seen[0].effort).toBe("ultra");
    expect(seen[0].system).toContain("## Ultra effort");
    expect(seen[0].system).toContain("spawn_agents");

    s.setMode("plan");
    await s.getResponse({}, {});
    expect(seen[1].effort).toBe("ultra");
    expect(seen[1].system).not.toContain("## Ultra effort");

    s.setMode("build");
    s._isChild = true;
    await s.getResponse({}, {});
    expect(seen[2].effort).toBe("ultra");
    expect(seen[2].system).not.toContain("## Ultra effort");
    s._isChild = false;

    s.agent = { id: "explore", name: "Explore", mode: "subagent", tools: ["read"] };
    await s.getResponse({}, {});
    expect(seen[3].effort).toBe("ultra");
    expect(seen[3].system).not.toContain("## Ultra effort");
    s.agent = null;

    s.config = { ...s.config, effortLevel: "default" };
    await s.getResponse({}, {});
    expect(seen[4].effort).toBe("default");
    expect(seen[4].system).not.toContain("## Ultra effort");
  } finally {
    s._isChild = false;
    s.agent = null;
    if (prevActive) s.provider.active = prevActive;
    else s.provider.active = null;
    if (prevProvider) s.provider.providers[providerName] = prevProvider;
    else delete s.provider.providers[providerName];
  }
});
