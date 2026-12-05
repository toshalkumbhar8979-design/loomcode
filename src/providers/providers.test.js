// Unit tests for the provider layer: registry shape, message formatting,
// retry/backoff, and error wrapping. Never touches the network.
// Runs with:  bun test src/providers/providers.test.js
process.env.LOOM_MCP_NO_WARM = "1";
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, beforeAll, afterAll } from "bun:test";
import os from "os";
import fs from "fs";
import path from "path";

const USAGE_TMP = path.join(os.tmpdir(), "loom-prov-" + process.pid + "-" + Date.now() + ".json");
process.env.LOOM_USAGE_FILE = USAGE_TMP;

// Hermetic config dir: the index must load with ONLY the 7 built-in providers
// (no models.dev cache), so the count assertions stay deterministic.
const CFG_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "loom-prov-cfg-"));
process.env.LOOM_CONFIG_DIR = CFG_TMP;

let PROVIDERS, PROVIDER_ORDER, getModelMeta, ProviderRouter;
let anthropic, openaiCompat, codex;

beforeAll(() => {
  ({ PROVIDERS, PROVIDER_ORDER, getModelMeta, ProviderRouter } = require("./index.js"));
  anthropic = require("./anthropic.js");
  openaiCompat = require("./openai-compat.js");
  codex = require("./codex.js");
});

afterAll(() => {
  try { fs.rmSync(USAGE_TMP, { force: true }); } catch {}
  try { fs.rmSync(CFG_TMP, { recursive: true, force: true }); } catch {}
});

const SONNET = "claude-sonnet-5-5";

test("registry: 7 providers, each with chat/stream/models", () => {
  expect(Object.keys(PROVIDERS)).toHaveLength(7);
  for (const name of PROVIDER_ORDER) {
    const p = PROVIDERS[name];
    expect(typeof p.chat, name + ".chat").toBe("function");
    expect(typeof p.stream, name + ".stream").toBe("function");
    expect(Array.isArray(p.models), name + ".models").toBe(true);
    expect(p.models.length).toBeGreaterThan(0);
  }
});

test("registry: every model has an id, name, context and prices", () => {
  for (const name of PROVIDER_ORDER) {
    for (const m of PROVIDERS[name].models) {
      expect(typeof m.id).toBe("string");
      expect(typeof m.name).toBe("string");
      expect(typeof m.context).toBe("number");
      expect(typeof m.priceIn).toBe("number");
      expect(typeof m.priceOut).toBe("number");
    }
  }
});

test("getModelMeta: finds by id, null for unknown", () => {
  const meta = getModelMeta("anthropic", SONNET);
  expect(meta).toBeTruthy();
  expect(meta.context).toBe(1000000);
  expect(meta.priceIn).toBe(2);
  expect(getModelMeta("anthropic", "does-not-exist")).toBeNull();
  expect(getModelMeta(null, SONNET)).toBeNull();
  expect(getModelMeta("anthropic", null)).toBeNull();
});

test("ProviderRouter: init/use activate providers, unknown throws", () => {
  const r = new ProviderRouter();
  expect(() => r.init("nope")).toThrow(/Unknown provider/);
  expect(r.use("nope")).toBeNull();
  const active = r.use("anthropic");
  expect(active.name).toBe("anthropic");
  expect(r.getModels("openai").length).toBeGreaterThan(0);
});

// ─── Anthropic message builder (pure) ───
test("anthropic buildBody: system prompt + history, tool blocks", () => {
  const body = anthropic.buildBody(
    [
      { role: "system", content: "from history" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello", toolCalls: [{ id: "t1", name: "read", input: { filePath: "a.ts" } }] },
      { role: "tool", toolCallId: "t1", content: "file contents" },
    ],
    { system: "system prompt", model: SONNET, maxTokens: 1000, temperature: 0.5 }
  );
  expect(body.model).toBe(SONNET);
  expect(body.max_tokens).toBe(1000);
  expect(body.temperature).toBe(0.5);
  // system is a cached content block array by default — flatten for asserts
  const sys = Array.isArray(body.system) ? body.system.map((b) => b.text).join("\n\n") : body.system;
  expect(sys).toContain("system prompt");
  expect(sys).toContain("from history");
  expect(body.messages).toHaveLength(3);
  // tool call -> tool_use block
  expect(body.messages[1].role).toBe("assistant");
  expect(body.messages[1].content[1]).toEqual({ type: "tool_use", id: "t1", name: "read", input: { filePath: "a.ts" } });
  // tool result -> tool_result with the call id; it is ALSO the last message,
  // so prompt caching stamps a breakpoint on it
  expect(body.messages[2].content[0]).toEqual({ type: "tool_result", tool_use_id: "t1", content: "file contents", cache_control: { type: "ephemeral" } });
});

test("anthropic buildBody: temperature omitted when undefined, tools mapped", () => {
  const body = anthropic.buildBody([{ role: "user", content: "x" }], { model: SONNET });
  expect(body.temperature).toBeUndefined();
  const withTools = anthropic.buildBody(
    [{ role: "user", content: "x" }],
    { model: SONNET, tools: [{ name: "read", description: "d", input_schema: { type: "object" } }] }
  );
  expect(withTools.tools[0].name).toBe("read");
  expect(withTools.tools[0].input_schema).toEqual({ type: "object" });
});

test("anthropic buildBody: extended thinking enabled for reasoning models", () => {
  const body = anthropic.buildBody([{ role: "user", content: "x" }], {
    model: SONNET,
    reasoning: true,
    maxTokens: 8192,
    temperature: 0.7,
  });
  expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  // Extended thinking requires temperature unset.
  expect(body.temperature).toBeUndefined();
  // Budget stays below max_tokens so output tokens remain.
  expect(body.thinking.budget_tokens).toBeLessThan(body.max_tokens);
  // No thinking block without the flag.
  const plain = anthropic.buildBody([{ role: "user", content: "x" }], { model: SONNET });
  expect(plain.thinking).toBeUndefined();
});

test("anthropic buildBody: forced tool choice maps to any and drops thinking", () => {
  const body = anthropic.buildBody(
    [{ role: "user", content: "x" }],
    {
      model: SONNET,
      reasoning: true,
      toolChoice: "required",
      tools: [{ name: "read", description: "d", input_schema: { type: "object" } }],
    }
  );
  expect(body.tool_choice).toEqual({ type: "any" });
  expect(body.thinking).toBeUndefined();
});

test("openai-compat buildRequest: passes forced tool choice only with tools", () => {
  const build = openaiCompat.buildRequest;
  const tools = [{ name: "read", description: "d", input_schema: { type: "object" } }];
  const withTools = build([{ role: "user", content: "x" }], { model: "gpt-5", tools, toolChoice: "required" });
  expect(withTools.tool_choice).toBe("required");
  const withoutTools = build([{ role: "user", content: "x" }], { model: "gpt-5", toolChoice: "required" });
  expect(withoutTools.tool_choice).toBeUndefined();
});

test("openai-compat buildRequest: reasoning effort high for o-series", () => {
  const build = openaiCompat.buildRequest;
  const o = build([{ role: "user", content: "x" }], { model: "o3-mini", reasoning: true });
  expect(o.reasoning_effort).toBe("high");
  expect(o.temperature).toBeUndefined();
  // Non-effort reasoning models (DeepSeek R1) don't get the param.
  const r1 = build([{ role: "user", content: "x" }], { model: "deepseek-reasoner", reasoning: true });
  expect(r1.reasoning_effort).toBeUndefined();
  expect(r1.temperature).toBe(0.7);
  // Without the flag, no effort.
  const plain = build([{ role: "user", content: "x" }], { model: "o3-mini" });
  expect(plain.reasoning_effort).toBeUndefined();
});

test("anthropic normalizeBlocks: text + tool_use, ignores unknown", () => {
  const { content, toolCalls } = anthropic.normalizeBlocks([
    { type: "text", text: "one" },
    { type: "tool_use", id: "x1", name: "bash", input: { command: "ls" } },
    { type: "text", text: "two" },
    { type: "weird", something: true },
  ]);
  expect(content).toBe("onetwo");
  expect(toolCalls).toEqual([{ id: "x1", name: "bash", input: { command: "ls" } }]);
});

// ─── OpenAI-compat message builder (pure) ───
test("formatMessages: system first, tool/assistant calls mapped", () => {
  const msgs = openaiCompat.formatMessages(
    [
      { role: "system", content: "skip me" },
      { role: "user", content: "u" },
      { role: "assistant", content: "a", toolCalls: [{ id: "t1", name: "read", input: { filePath: "x.ts" } }] },
      { role: "tool", toolCallId: "t1", content: "result" },
    ],
    { system: "SYSTEM" }
  );
  expect(msgs[0]).toEqual({ role: "system", content: "SYSTEM" });
  expect(msgs[1]).toEqual({ role: "user", content: "u" });
  expect(msgs[2].role).toBe("assistant");
  expect(msgs[2].tool_calls[0].function).toEqual({ name: "read", arguments: JSON.stringify({ filePath: "x.ts" }) });
  expect(msgs[3]).toEqual({ role: "tool", tool_call_id: "t1", content: "result" });
});

test("attachments: user images + text files serialize for OpenAI/Anthropic/Codex", () => {
  const imgPath = path.join(CFG_TMP, "tiny.png");
  const txtPath = path.join(CFG_TMP, "note.txt");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=", "base64");
  fs.writeFileSync(imgPath, png);
  fs.writeFileSync(txtPath, "attached hello");
  const atts = [
    { kind: "image", name: "tiny.png", mimeType: "image/png", size: png.length, path: imgPath },
    { kind: "file", name: "note.txt", mimeType: "text/plain", size: 14, path: txtPath, text: "attached hello" },
  ];
  const msgs = openaiCompat.formatMessages([{ role: "user", content: "look", attachments: atts }], {});
  expect(Array.isArray(msgs[0].content)).toBe(true);
  expect(msgs[0].content[0]).toEqual({ type: "text", text: "look" });
  expect(msgs[0].content[1].type).toBe("image_url");
  expect(msgs[0].content[1].image_url.url.startsWith("data:image/png;base64,")).toBe(true);
  expect(msgs[0].content[2].text).toContain("attached hello");

  const an = anthropic.buildBody([{ role: "user", content: "look", attachments: atts }], { model: SONNET });
  const blocks = an.messages[0].content;
  expect(blocks[1].type).toBe("image");
  expect(blocks[1].source.media_type).toBe("image/png");
  expect(blocks[1].source.data.length).toBeGreaterThan(10);
  expect(blocks[2].text).toContain("attached hello");
  expect(blocks.some((b) => b.cache_control)).toBe(true);

  const input = codex.formatInput([{ role: "user", content: "look", attachments: atts }]);
  expect(input[0].content[1]).toEqual({ type: "input_image", image_url: msgs[0].content[1].image_url.url });
  expect(input[0].content[2].text).toContain("attached hello");
});

test("parseToolCalls: valid args parsed, invalid args become {}", () => {
  const out = openaiCompat.parseToolCalls({
    tool_calls: [
      { id: "1", function: { name: "read", arguments: '{"filePath":"a"}' } },
      { id: "2", function: { name: "edit", arguments: "not json" } },
    ],
  });
  expect(out[0]).toEqual({ id: "1", name: "read", input: { filePath: "a" } });
  expect(out[1]).toEqual({ id: "2", name: "edit", input: {} });
});

test("formatTools: undefined when empty, maps input_schema", () => {
  expect(openaiCompat.formatTools([])).toBeUndefined();
  expect(openaiCompat.formatTools(null)).toBeUndefined();
  const out = openaiCompat.formatTools([{ name: "read", description: "d", input_schema: { type: "object", properties: {} } }]);
  expect(out[0].type).toBe("function");
  expect(out[0].function.name).toBe("read");
});

test("normalize: content, toolCalls and usage extracted", () => {
  const resp = openaiCompat.normalize({
    choices: [{ message: { content: "hi", tool_calls: [{ id: "1", function: { name: "read", arguments: "{}" } }] } }],
    usage: { total_tokens: 5 },
  });
  expect(resp.content).toBe("hi");
  expect(resp.toolCalls).toHaveLength(1);
  expect(resp.usage.total_tokens).toBe(5);
});

test("retryWithBackoff: retries 429/503/502, throws others immediately", async () => {
  let attempts = 0;
  const flaky = async () => {
    attempts++;
    if (attempts < 3) { const e = new Error("rate limited"); e.status = 429; throw e; }
    return "ok";
  };
  const res = await openaiCompat.retryWithBackoff(flaky, 4, "test");
  expect(res).toBe("ok");
  expect(attempts).toBe(3);

  let bad = 0;
  const hard = async () => { bad++; const e = new Error("server error"); e.status = 500; throw e; };
  await expect(openaiCompat.retryWithBackoff(hard, 4, "test")).rejects.toThrow("server error");
  expect(bad).toBe(1); // 500 is not retried
});

test("retryWithBackoff: abort errors are never retried", async () => {
  let calls = 0;
  const fn = async () => { calls++; const e = new Error("aborted"); e.name = "AbortError"; throw e; };
  await expect(openaiCompat.retryWithBackoff(fn, 4, "test")).rejects.toThrow("aborted");
  expect(calls).toBe(1);
});

test("retryWithBackoff: transport timeouts get one bounded retry", async () => {
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls < 2) throw new Error("Request timed out");
    return "recovered";
  };
  const result = await openaiCompat.retryWithBackoff(flaky, 4, "NVIDIA", true);
  expect(result).toBe("recovered");
  expect(calls).toBe(2);
});

test("retryWithBackoff: a dead endpoint fails after one retry, not four", async () => {
  let calls = 0;
  const dead = async () => { calls++; throw new Error("Request timed out"); };
  await expect(openaiCompat.retryWithBackoff(dead, 4, "NVIDIA", true)).rejects.toThrow("timed out");
  expect(calls).toBe(2);
});

test("wrapErr: friendly 401/403/402 messages, status passthrough", () => {
  const e401 = openaiCompat.wrapErr({ status: 401, message: "invalid" }, "m1", "OpenAI", "http://x");
  expect(e401.message).toContain("401");
  expect(e401.message).toContain("key is invalid");
  const e403 = openaiCompat.wrapErr({ status: 403, message: "no" }, "m1", "OpenAI", "http://x");
  expect(e403.message).toContain("not authorized");
  const e402 = openaiCompat.wrapErr({ status: 402, message: "billing" }, "m1", "OpenAI", "http://x");
  expect(e402.message).toContain("quota");
  const e500 = openaiCompat.wrapErr({ status: 500, message: "boom" }, "m1", "OpenAI", "http://x");
  expect(e500.message).toContain("500");
  const eBody = openaiCompat.wrapErr({ status: 400, error: { message: "bad request body" } }, "m1", "OpenAI", "http://x");
  expect(eBody.message).toContain("bad request body");
});

function streamingClient() {
  return {
    chat: {
      completions: {
        create: async () => ({
          [Symbol.asyncIterator]: async function* () {
            yield { choices: [{ delta: { content: "Hel" } }], usage: null };
            yield { choices: [{ delta: { content: "lo" } }] };
            yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "read", arguments: '{"fileP' } }] } }] };
            yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ath": "x"}' } }] } }] };
            yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } };
          },
        }),
      },
    },
  };
}

test("stream: accumulates content, tool calls and usage across deltas", async () => {
  const p = openaiCompat.createOpenAICompatProvider({ getKey: () => "k", providerId: "openai", envKeyHint: "OPENAI", clientFactory: streamingClient });
  const deltas = [];
  const res = await p.stream([{ role: "user", content: "hi" }], { model: "gpt-5" }, (t) => deltas.push(t));
  expect(res.content).toBe("Hello");
  expect(deltas).toEqual(["Hel", "lo"]);
  expect(res.toolCalls).toEqual([{ id: "call_1", name: "read", input: { filePath: "x" } }]);
  expect(res.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5 });
});

test("stream: works for every openai-compat provider factory", async () => {
  for (const id of ["openai", "nvidia", "google", "openrouter", "tokenrouter", "local"]) {
    const p = openaiCompat.createOpenAICompatProvider({ getKey: () => "k", providerId: id, envKeyHint: id.toUpperCase(), clientFactory: streamingClient });
    const res = await p.stream([{ role: "user", content: "hi" }], { model: "x" });
    expect(res.content).toBe("Hello");
    expect(res.toolCalls).toHaveLength(1);
    expect(p.models).toEqual([]);
  }
});

test("chat: non-streaming response normalized (content, tool calls, usage)", async () => {
  const client = {
    chat: {
      completions: {
        create: async () => ({
          choices: [{ message: { content: "done", tool_calls: [{ id: "t1", function: { name: "read", arguments: "{\"filePath\": \"a\"}" } }] } }],
          usage: { total_tokens: 7 },
        }),
      },
    },
  };
  const p = openaiCompat.createOpenAICompatProvider({ getKey: () => "k", providerId: "openai", envKeyHint: "OPENAI", clientFactory: () => client });
  const res = await p.chat([{ role: "user", content: "hi" }], { model: "gpt-5" });
  expect(res.content).toBe("done");
  expect(res.toolCalls[0].input.filePath).toBe("a");
  expect(res.usage.total_tokens).toBe(7);
});

test("stream: 429 then success is retried and succeeds", async () => {
  let calls = 0;
  const client = {
    chat: {
      completions: {
        create: async () => {
          calls++;
          if (calls === 1) { const e = new Error("rate limited"); e.status = 429; throw e; }
          return { [Symbol.asyncIterator]: async function* () { yield { choices: [{ delta: { content: "ok" } }] }; } };
        },
      },
    },
  };
  const p = openaiCompat.createOpenAICompatProvider({ getKey: () => "k", providerId: "openai", envKeyHint: "OPENAI", clientFactory: () => client });
  const res = await p.stream([{ role: "user", content: "hi" }], { model: "gpt-5" });
  expect(calls).toBe(2);
  expect(res.content).toBe("ok");
});

test("stream: provider errors surface wrapped messages", async () => {
  const client = {
    chat: {
      completions: {
        create: async () => { const e = new Error("nope"); e.status = 401; throw e; },
      },
    },
  };
  const p = openaiCompat.createOpenAICompatProvider({ getKey: () => "k", providerId: "openai", envKeyHint: "OPENAI", clientFactory: () => client });
  await expect(p.stream([{ role: "user", content: "hi" }], { model: "gpt-5" })).rejects.toThrow("401");
});

// ─── v1.5.0 harness-parity additions ───

test("anthropic buildBody: isError tool rows carry is_error; orphans still skipped", () => {
  const body = anthropic.buildBody([
    { role: "user", content: "go" },
    { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "bash", input: { command: "ls" } }] },
    { role: "tool", toolCallId: "t1", content: "Error: boom", isError: true },
    { role: "tool", content: "lost result" }, // no tool_use_id — skipped
  ], { model: "claude-sonnet-5-5" });
  const toolResults = [];
  for (const m of body.messages) {
    if (Array.isArray(m.content)) {
      for (const b of m.content) if (b.type === "tool_result") toolResults.push(b);
    }
  }
  expect(toolResults).toHaveLength(1);
  expect(toolResults[0].tool_use_id).toBe("t1");
  expect(toolResults[0].is_error).toBe(true);
  // Successful tool rows carry no is_error flag.
  const body2 = anthropic.buildBody([
    { role: "tool", toolCallId: "t2", content: "ok" },
  ], { model: "claude-sonnet-5-5" });
  const tr2 = body2.messages[0].content[0];
  expect(tr2.is_error).toBeUndefined();
});

test("openai-compat formatMessages: user-role compaction summaries survive", () => {
  // openai-compat DROPS history rows with role 'system' — the session stores
  // compaction summaries as user rows precisely so they reach the model.
  const msgs = openaiCompat.formatMessages([
    { role: "system", content: "old-style summary (dropped)" },
    { role: "user", content: "[Conversation so far, summarized.]\n- did things" },
    { role: "assistant", content: "ok" },
  ], { system: "the real system prompt" });
  const roles = msgs.map((m) => m.role);
  expect(roles).toEqual(["system", "user", "assistant"]);
  expect(msgs[0].content).toBe("the real system prompt");
  expect(msgs[1].content).toContain("summarized");
});

test("wrapErr: attaches status and Retry-After-derived retryAfterMs", () => {
  const err = Object.assign(new Error("slow down"), {
    status: 429,
    headers: { get: (h) => (h === "retry-after" ? "2" : null) },
  });
  const wrapped = openaiCompat.wrapErr(err, "gpt-5", "OPENAI", "http://x");
  expect(wrapped.status).toBe(429);
  expect(wrapped.retryAfterMs).toBe(2000);
  // No headers -> status only.
  const plain = openaiCompat.wrapErr(Object.assign(new Error("x"), { status: 500 }), "m", "OPENAI", "http://x");
  expect(plain.status).toBe(500);
  expect(plain.retryAfterMs).toBeUndefined();
});

// ─── v1.6.1 hang-watchdog additions ───

// Iterator that never yields (the observed NIM hang: 200, then silence).
function hangingStream() {
  return {
    [Symbol.asyncIterator]() { return this; },
    next: () => new Promise(() => {}),
  };
}

test("stream watchdog: no first token within budget rejects with a permanent error", async () => {
  const client = { chat: { completions: { create: async () => hangingStream() } } };
  const p = openaiCompat.createOpenAICompatProvider({ getKey: () => "k", providerId: "nvidia", envKeyHint: "NVIDIA", clientFactory: () => client });
  let caught;
  try {
    await p.stream([{ role: "user", content: "hi" }], { model: "dead-model", firstChunkTimeoutMs: 50 });
  } catch (e) { caught = e; }
  expect(caught).toBeDefined();
  expect(String(caught.message)).toMatch(/timed out after 0s \(the first token never arrived\)/);
  expect(caught.permanent).toBe(true);
});

test("stream watchdog: idle stall mid-response rejects with a permanent error", async () => {
  let n = 0;
  const client = {
    chat: {
      completions: {
        create: async () => ({
          [Symbol.asyncIterator]() { return this; },
          next: () => (++n === 1
            ? Promise.resolve({ done: false, value: { choices: [{ delta: { content: "partial" } }] } })
            : new Promise(() => {})),
        }),
      },
    },
  };
  const p = openaiCompat.createOpenAICompatProvider({ getKey: () => "k", providerId: "nvidia", envKeyHint: "NVIDIA", clientFactory: () => client });
  let caught;
  try {
    await p.stream([{ role: "user", content: "hi" }], { model: "dead-model", firstChunkTimeoutMs: 50, idleTimeoutMs: 50 });
  } catch (e) { caught = e; }
  expect(caught).toBeDefined();
  expect(String(caught.message)).toMatch(/timed out after 0s \(the stream stalled mid-response\)/);
  expect(caught.permanent).toBe(true);
});
