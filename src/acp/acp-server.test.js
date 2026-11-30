// Smoke tests for the ACP server (src/acp/acp-server.js) — protocol methods
// that don't require a live model turn. The server is exercised the way an
// editor would: as a real child process talking newline-delimited JSON over
// stdio. Runs with: bun test src/acp/acp-server.test.js
process.env.LOOM_MEM_AUTO = "0";
process.env.LOOM_MCP_NO_WARM = "1";
import { test, expect, afterAll } from "bun:test";
import { spawn } from "child_process";
import os from "os";
import fs from "fs";
import path from "path";

const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-acp-cfg-"));
fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ provider: "nvidia" }), "utf8");
process.env.LOOM_CONFIG_DIR = cfgDir;

const HARNESS =
  'const { AcpServer } = require(' + JSON.stringify(path.join(__dirname, "acp-server.js")) + ');\n' +
  'const sessions = [];\n' +
  'const sessionFactory = () => { const s = { mode: "build", messages: [], setMode(mode) { this.mode = mode; }, addMessage(message) { this.messages.push(message); }, interrupt() { if (this.cancelPrompt) this.cancelPrompt({ interrupted: true }); }, async sendUserMessage(text, callbacks) { if (text === "permission") { this.permission = await callbacks.onPermissionRequest("bash", "echo safe", "", undefined, "bash"); return { type: "text", content: "permission checked" }; } if (text === "wait") return new Promise(resolve => { this.cancelPrompt = resolve; }); callbacks.onDelta("hello "); callbacks.onTool("read", { path: "README.md" }, "tool-1"); callbacks.onToolResult("read", { result: "read complete" }, { path: "README.md" }, "tool-1"); return { type: "text", content: "hello world" }; } }; sessions.push(s); return s; };\n' +
  'const s = new AcpServer({ sessionFactory }); s.start(); process.stdin.resume();';

function spawnServer() {
  const child = spawn(process.execPath, ["-e", HARNESS], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
  const pending = new Map();
  const received = [];
  let buf = "";
  let errBuf = "";
  child.stderr.on("data", (d) => { errBuf += d.toString(); });
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      else received.push(msg);
    }
  });
  let seq = 0;
  function send(method, params) {
    const rid = ++seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(rid); reject(new Error("timeout waiting for " + method + " (id " + rid + ")")); }, 5000);
      pending.set(rid, (msg) => { clearTimeout(t); resolve(msg); });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: rid, method, params: params || {} }) + "\n");
    });
  }
  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params: params || {} }) + "\n");
  }
  function sendRaw(text) {
    child.stdin.write(text + "\n");
  }
  function respond(id, result) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }
  async function waitForMessage(predicate) {
    const started = Date.now();
    while (Date.now() - started < 5000) {
      const index = received.findIndex(predicate);
      if (index >= 0) return received.splice(index, 1)[0];
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("timeout waiting for protocol message");
  }
  function close() { try { child.kill(); } catch {} }
  return { child, send, notify, sendRaw, respond, waitForMessage, close, stderr: () => errBuf };
}

let server;
function serverManager() {
  if (!server) server = spawnServer();
  return server;
}
afterAll(() => {
  if (server) server.close();
  try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch {}
});

test("initialize returns protocolVersion + tool schemas", async () => {
  const s = serverManager();
  const resp = await s.send("initialize");
  if (resp.error) throw new Error("initialize error: " + JSON.stringify(resp.error) + "\nchild stderr: " + s.stderr().slice(0, 500));
  expect(resp.result.protocolVersion).toBe(1);
  expect(resp.result.agentCapabilities.promptCapabilities).toEqual({
    image: false,
    audio: false,
    embeddedContext: false,
  });
  expect(resp.result.capabilities.openai).toBe(true);
  expect(resp.result.toolSchemas.length).toBeGreaterThan(0);
});

test("ACP validates initialization order and reports JSON-RPC parse errors", async () => {
  const s = spawnServer();
  try {
    const early = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
    expect(early.error.code).toBe(-32600);
    s.sendRaw("{not-json");
    const parseError = await s.waitForMessage((message) => message.error?.code === -32700);
    expect(parseError.id).toBeNull();
  } finally {
    s.close();
  }
});

test("official session/new returns a session ID and supported modes", async () => {
  const s = serverManager();
  const response = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
  expect(response.error).toBeUndefined();
  expect(response.result.sessionId).toMatch(/^sess_/);
  expect(response.result.modes.availableModes.map((mode) => mode.id)).toEqual(["build", "plan", "chat"]);
});

test("session/set_mode updates session state and notifies the client", async () => {
  const s = serverManager();
  const created = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
  const response = await s.send("session/set_mode", {
    sessionId: created.result.sessionId,
    modeId: "plan",
  });
  expect(response.error).toBeUndefined();
  expect(response.result).toEqual({});
  const update = await s.waitForMessage((message) =>
    message.method === "session/update" &&
    message.params.update.sessionUpdate === "current_mode_update"
  );
  expect(update.params.update.currentModeId).toBe("plan");
});

test("official session/prompt streams ACP updates and returns a stop reason", async () => {
  const s = serverManager();
  const created = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
  const responsePromise = s.send("session/prompt", {
    sessionId: created.result.sessionId,
    prompt: [{ type: "text", text: "hello" }],
  });
  const message = await s.waitForMessage((item) =>
    item.method === "session/update" &&
    item.params.sessionId === created.result.sessionId &&
    item.params.update.sessionUpdate === "agent_message_chunk"
  );
  expect(message.params.update.content).toEqual({ type: "text", text: "hello " });
  const toolCall = await s.waitForMessage((item) =>
    item.method === "session/update" && item.params.update.sessionUpdate === "tool_call"
  );
  expect(toolCall.params.update).toMatchObject({
    toolCallId: "tool-1",
    name: "read",
    kind: "read",
    status: "pending",
  });
  const toolResult = await s.waitForMessage((item) =>
    item.method === "session/update" && item.params.update.sessionUpdate === "tool_call_update"
  );
  expect(toolResult.params.update.status).toBe("completed");
  const response = await responsePromise;
  expect(response.error).toBeUndefined();
  expect(response.result.stopReason).toBe("end_turn");
});

test("ACP tool permission requests are correlated with client responses", async () => {
  const s = serverManager();
  const created = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
  const responsePromise = s.send("session/prompt", {
    sessionId: created.result.sessionId,
    prompt: [{ type: "text", text: "permission" }],
  });
  const permission = await s.waitForMessage((item) => item.method === "session/request_permission");
  expect(permission.params.sessionId).toBe(created.result.sessionId);
  expect(permission.params.options[0].kind).toBe("allow_once");
  s.respond(permission.id, { outcome: { outcome: "selected", optionId: "allow-once" } });
  const response = await responsePromise;
  expect(response.error).toBeUndefined();
  expect(response.result.stopReason).toBe("end_turn");
});

test("session/cancel notification aborts a live prompt", async () => {
  const s = serverManager();
  const created = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
  const responsePromise = s.send("session/prompt", {
    sessionId: created.result.sessionId,
    prompt: [{ type: "text", text: "wait" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  s.notify("session/cancel", { sessionId: created.result.sessionId });
  const response = await responsePromise;
  expect(response.error).toBeUndefined();
  expect(response.result.stopReason).toBe("cancelled");
});

test("cancellation is honored while a session waits for its workspace turn", async () => {
  const s = serverManager();
  const first = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
  const second = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
  const firstPrompt = s.send("session/prompt", {
    sessionId: first.result.sessionId,
    prompt: [{ type: "text", text: "wait" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const secondPrompt = s.send("session/prompt", {
    sessionId: second.result.sessionId,
    prompt: [{ type: "text", text: "hello" }],
  });
  s.notify("session/cancel", { sessionId: second.result.sessionId });
  s.notify("session/cancel", { sessionId: first.result.sessionId });
  const results = await Promise.all([firstPrompt, secondPrompt]);
  expect(results.map((result) => result.result.stopReason)).toEqual(["cancelled", "cancelled"]);
});

test("ACP rejects unsupported prompt blocks and per-session MCP servers", async () => {
  const s = serverManager();
  const mcp = await s.send("session/new", {
    cwd: process.cwd(),
    mcpServers: [{ name: "unconfigured", command: "missing-server" }],
  });
  expect(mcp.error.code).toBe(-32602);
  const created = await s.send("session/new", { cwd: process.cwd(), mcpServers: [] });
  const prompt = await s.send("session/prompt", {
    sessionId: created.result.sessionId,
    prompt: [{ type: "image", data: "AA==", mimeType: "image/png" }],
  });
  expect(prompt.error.code).toBe(-32602);
});

test("connect creates a task and emits session.updated created", async () => {
  const s = serverManager();
  const conn = await s.send("connect", {});
  expect(conn.error).toBeUndefined();
  const taskId = conn.result.taskId;
  expect(taskId).toBeTruthy();
  const ev = await s.send("fetchAgentEvent", { taskId, cursor: 0 });
  expect(ev.result.cursor).toBeGreaterThan(0);
  expect(ev.result.events.some((e) => e.event === "session.updated" && e.type === "created")).toBe(true);
});

test("storeMessage stores into the task session", async () => {
  const s = serverManager();
  const conn = await s.send("connect", {});
  const taskId = conn.result.taskId;
  const res = await s.send("storeMessage", { taskId, message: { role: "user", content: "hello acp" } });
  expect(res.error).toBeUndefined();
  expect(res.result).toBeNull();
});

test("fetchAgentEvent on an unknown task errors", async () => {
  const s = serverManager();
  const resp = await s.send("fetchAgentEvent", { taskId: "nope", cursor: 0 });
  expect(resp.error).toBeTruthy();
  expect(resp.error.message).toMatch(/Unknown task/);
});

test("unknown method returns JSON-RPC -32601", async () => {
  const s = serverManager();
  const resp = await s.send("not.a.real.method");
  expect(resp.error.code).toBe(-32601);
});

test("cancelCurrentTask does not error on a valid task", async () => {
  const s = serverManager();
  const conn = await s.send("connect", {});
  const taskId = conn.result.taskId;
  const res = await s.send("cancelCurrentTask", { taskId });
  expect(res.error).toBeUndefined();
  expect(res.result).toBeNull();
});
