import { test, expect, beforeAll, afterAll } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";

let tmp;
let base;
let checkpoints;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-checkpoints-"));
  base = path.join(tmp, "project");
  fs.mkdirSync(path.join(base, "src"), { recursive: true });
  fs.writeFileSync(path.join(base, "src", "app.js"), "const v = 1;\n");
  process.env.LOOM_RESTORE_FILE = path.join(tmp, "restore.json");
  process.env.LOOM_CHECKPOINTS_FILE = path.join(tmp, "checkpoints.json");
  checkpoints = require("./checkpoints.js");
});

afterAll(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("createCheckpointAsync stores project files and conversation state", async () => {
  const cp = await checkpoints.createCheckpointAsync({
    label: "before edit",
    cwd: base,
    conversationId: "conv-1",
    messages: [{ role: "user", content: "change app" }],
    todos: [{ content: "edit app", status: "in_progress" }],
    ui: [{ role: "user", content: "change app" }],
  });
  expect(cp.id).toBeTruthy();
  expect(cp.restoreId).toBeTruthy();
  expect(cp.messages[0].content).toBe("change app");
  expect(cp.todos.length).toBe(1);
  expect(cp.ui[0].content).toBe("change app");
  expect(cp.cwd).toBe(path.resolve(base));
  expect(fs.existsSync(process.env.LOOM_CHECKPOINTS_FILE)).toBe(true);
  const raw = fs.readFileSync(process.env.LOOM_CHECKPOINTS_FILE, "utf8");
  expect(raw).not.toContain("\n  ");
  expect(checkpoints.getCheckpoint(cp.id).label).toBe("before edit");
});

test("rewindCheckpoint restores working tree and returns conversation snapshot", async () => {
  const cp = await checkpoints.createCheckpointAsync({
    label: "before break",
    cwd: base,
    messages: [{ role: "user", content: "initial" }, { role: "assistant", content: "ok" }],
    todos: [{ content: "done", status: "completed" }],
  });
  fs.writeFileSync(path.join(base, "src", "app.js"), "const v = 999;\n");
  fs.writeFileSync(path.join(base, "src", "later.js"), "new file\n");

  const res = checkpoints.rewindCheckpoint(cp.id, { cwd: base });
  expect(res.ok).toBe(true);
  expect(fs.readFileSync(path.join(base, "src", "app.js"), "utf8")).toBe("const v = 1;\n");
  expect(fs.existsSync(path.join(base, "src", "later.js"))).toBe(false);
  expect(res.checkpoint.messages.length).toBe(2);
  expect(res.checkpoint.label).toBe("before break");
  expect(res.restore.restored).toContain("src/app.js");
  expect(res.restore.deleted).toContain("src/later.js");
});

test("list and numeric / prefix refs are newest-first and project scoped", async () => {
  const other = path.join(tmp, "other");
  fs.mkdirSync(other, { recursive: true });
  await checkpoints.createCheckpointAsync({ label: "other", cwd: other, skipRestore: true });
  const list = checkpoints.listCheckpoints(base);
  expect(list.length).toBeGreaterThanOrEqual(2);
  expect(list[0].label).toBe("before break");
  expect(list[0].at).toBeGreaterThanOrEqual(list[1].at);
  expect(list.every((p) => p.cwd === base)).toBe(true);
  expect(checkpoints.resolveCheckpointRef("1", base).id).toBe(list[0].id);
  expect(checkpoints.resolveCheckpointRef("last", base).id).toBe(list[0].id);
  expect(checkpoints.resolveCheckpointRef(list[1].id.slice(0, 8), base).id).toBe(list[1].id);
  expect(checkpoints.resolveCheckpointRef("999", base)).toBe(null);
  expect(checkpoints.latestCheckpoint(base).id).toBe(list[0].id);
});

test("conversation-only rewind works when no restore point exists", async () => {
  const cp = checkpoints.createCheckpoint({
    label: "no files",
    cwd: base,
    skipRestore: true,
    restoreId: null,
    messages: [{ role: "user", content: "hello" }],
  });
  expect(cp.restoreId).toBe(null);
  const res = checkpoints.rewindCheckpoint(cp.id, { cwd: base });
  expect(res.ok).toBe(true);
  expect(res.checkpoint.messages[0].content).toBe("hello");
  expect(res.restore).toBe(null);
});

test("checkpoints are capped at 20 and clearCheckpoints is scoped", async () => {
  for (let i = 0; i < 22; i++) {
    checkpoints.createCheckpoint({ label: "cap-" + i, cwd: base, skipRestore: true });
  }
  expect(checkpoints.listCheckpoints(base).length).toBe(checkpoints.MAX_CHECKPOINTS);
  expect(checkpoints.listCheckpoints(base)[0].label).toBe("cap-21");
  const removed = checkpoints.clearCheckpoints(base);
  expect(removed).toBeGreaterThan(0);
  expect(checkpoints.listCheckpoints(base).length).toBe(0);
});
