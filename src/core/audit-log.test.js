// Unit tests for the bounded, redacted audit log (src/core/audit-log.js).
// Runs with:  bun test src/core/audit-log.test.js
import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";

const audit = require("./audit-log.js");

let tmp;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-audit-"));
});

afterEach(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test("auditFile precedence: explicit file, LOOM_AUDIT_FILE, cwd/.loom/audit.jsonl", () => {
  const prev = process.env.LOOM_AUDIT_FILE;
  const cwd = path.join(tmp, "proj");
  fs.mkdirSync(cwd);
  try {
    delete process.env.LOOM_AUDIT_FILE;
    expect(audit.auditFile({ cwd })).toBe(path.join(cwd, ".loom", "audit.jsonl"));
    process.env.LOOM_AUDIT_FILE = path.join(tmp, "env.jsonl");
    expect(audit.auditFile({ cwd })).toBe(path.join(tmp, "env.jsonl"));
    expect(audit.auditFile({ cwd, file: path.join(tmp, "explicit.jsonl") })).toBe(path.join(tmp, "explicit.jsonl"));
  } finally {
    if (prev === undefined) delete process.env.LOOM_AUDIT_FILE;
    else process.env.LOOM_AUDIT_FILE = prev;
  }
});

test("append/read round-trip: JSONL, filters, limits, malformed-line tolerance", () => {
  const cwd = path.join(tmp, "proj");
  fs.mkdirSync(cwd);
  const file = audit.auditFile({ cwd });
  expect(file).toBe(path.join(cwd, ".loom", "audit.jsonl"));

  audit.appendAudit({
    type: "tool", at: "2026-01-01T00:00:00Z", sessionId: "s1", tool: "bash",
    input: { command: "echo hi" }, arg: "echo hi", decision: "allow",
    source: "profile", approved: true, status: "ok", resultPreview: "hi", durationMs: 12,
  }, { cwd });
  audit.appendAudit({
    type: "tool", at: "2026-01-01T00:00:01Z", sessionId: "s2", tool: "read",
    input: { filePath: "a.js" }, decision: "allow", source: "default", status: "ok",
  }, { cwd });
  audit.appendAudit({
    type: "profile", at: "2026-01-01T00:00:02Z", sessionId: "s1",
    from: "balanced", to: "strict",
  }, { cwd });

  fs.appendFileSync(file, "not json\n{\"type\":\"tool\",\"sessionId\":\"s3\",\"tool\":\"grep\"}\n", "utf8");

  const all = audit.readAudit({ cwd });
  expect(all).toHaveLength(4);
  expect(all[0].tool).toBe("bash");
  expect(all[0].durationMs).toBe(12);
  expect(all[1].tool).toBe("read");
  expect(all[2].type).toBe("profile");
  expect(all[3].tool).toBe("grep");

  expect(audit.readAudit({ cwd, limit: 2 }).map((e) => e.type)).toEqual(["profile", "tool"]);
  expect(audit.readAudit({ cwd, type: "profile" })).toHaveLength(1);
  expect(audit.readAudit({ cwd, sessionId: "s2" }).map((e) => e.tool)).toEqual(["read"]);
  expect(audit.readAudit({ cwd, since: Date.parse("2026-01-01T00:00:01Z") }).map((e) => e.type || e.tool)).toEqual(["tool", "profile"]);

  const cleared = audit.clearAudit({ cwd });
  expect(cleared.cleared).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
  expect(audit.readAudit({ cwd })).toEqual([]);
  expect(audit.clearAudit({ cwd }).cleared).toBe(false);
});

test("redacts secrets and bounds inputs, previews, errors, and rule keys", () => {
  const cwd = path.join(tmp, "proj");
  fs.mkdirSync(cwd);
  const row = audit.appendAudit({
    type: "tool",
    sessionId: "s1",
    tool: "bash",
    decision: "allow",
    arg: 'API_KEY=supersecret curl -H "Authorization: Bearer abc123" https://example.test',
    input: {
      command: 'curl https://user:pw@example.test/?api_key=abc123 -H "Authorization: Bearer topsecret"',
      apiKey: "sk-live-123456",
      password: "hunter2",
      nested: { token: "tok-123", safe: "hello" },
      env: { HOME: "/home/alice", GITHUB_TOKEN: "ghp_123456" },
      headers: { Authorization: "Bearer header-secret", Accept: "application/json" },
      list: Array.from({ length: 60 }, (_, i) => "item-" + i),
      long: "a".repeat(1000),
    },
    resultPreview: "token=ghp_123456 result ok",
    error: "password=opensesame failed",
    ruleKey: "bash|" + "k".repeat(500),
  }, { cwd });

  const raw = fs.readFileSync(audit.auditFile({ cwd }), "utf8");
  for (const secret of [
    "supersecret", "abc123", "user:pw", "topsecret", "sk-live-123456",
    "hunter2", "tok-123", "/home/alice", "ghp_123456", "header-secret", "opensesame",
  ]) {
    expect(raw).not.toContain(secret);
  }
  expect(raw).toContain(audit.REDACTED);

  expect(row.input.apiKey).toBe(audit.REDACTED);
  expect(row.input.password).toBe(audit.REDACTED);
  expect(row.input.nested.token).toBe(audit.REDACTED);
  expect(row.input.nested.safe).toBe("hello");
  expect(row.input.env.HOME).toBe(audit.REDACTED);
  expect(row.input.headers.Authorization).toBe(audit.REDACTED);
  expect(row.input.list).toHaveLength(51);
  expect(row.input.list[50]).toBe("...+(10 more)");
  expect(row.input.long.length).toBeLessThanOrEqual(600);
  expect(row.arg.length).toBeLessThanOrEqual(240);
  expect(row.resultPreview.length).toBeLessThanOrEqual(audit.MAX_PREVIEW_CHARS);
  expect(row.error.length).toBeLessThanOrEqual(500);
  expect(row.ruleKey.length).toBeLessThanOrEqual(240);
  expect(row.error).toContain(audit.REDACTED);
});

test("handles circular inputs and oversized inputs without throwing", () => {
  const cwd = path.join(tmp, "proj");
  fs.mkdirSync(cwd);
  const circular = { name: "loop" };
  circular.self = circular;
  const row = audit.appendAudit({
    type: "tool", tool: "bash", input: circular, resultPreview: "x".repeat(1000),
  }, { cwd });
  expect(row.input.name).toBe("loop");
  expect(row.input.self).toBe("[Circular]");
  expect(row.resultPreview.length).toBeLessThanOrEqual(audit.MAX_PREVIEW_CHARS);

  const huge = audit.appendAudit({
    type: "tool", tool: "write",
    input: { filePath: "a.js", content: Array.from({ length: 20 }, () => "z".repeat(200)) },
  }, { cwd });
  expect(huge.input._truncated).toBe(true);
  expect(JSON.stringify(huge.input).length).toBeLessThanOrEqual(audit.MAX_INPUT_CHARS + 80);
});

test("rotates at the size cap and export preserves entries in order", () => {
  const cwd = path.join(tmp, "proj");
  fs.mkdirSync(cwd);
  const file = audit.auditFile({ cwd });
  audit.appendAudit({ type: "tool", tool: "old", sessionId: "s1" }, { cwd });
  fs.writeFileSync(file, "x".repeat(audit.MAX_AUDIT_BYTES), "utf8");

  const next = audit.appendAudit({ type: "tool", tool: "new", sessionId: "s2" }, { cwd });
  expect(next.tool).toBe("new");
  expect(fs.existsSync(file + ".1")).toBe(true);
  const active = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  expect(active).toHaveLength(1);
  expect(JSON.parse(active[0]).tool).toBe("new");
  const entries = audit.readAudit({ cwd });
  expect(entries.map((e) => e.tool)).toEqual(["new"]);

  const exported = audit.exportAudit({ cwd, out: "exports/out.jsonl" });
  expect(exported.error).toBeUndefined();
  expect(exported.exported).toBe(1);
  expect(exported.file).toBe(path.join(cwd, "exports", "out.jsonl"));
  expect(JSON.parse(fs.readFileSync(exported.file, "utf8").trim()).tool).toBe("new");

  const defaultExport = audit.exportAudit({ cwd });
  expect(defaultExport.file).toBe(path.join(cwd, ".loom", "audit-export.jsonl"));

  const refused = audit.exportAudit({ cwd, out: ".loom/audit.jsonl" });
  expect(refused.exported).toBe(0);
  expect(refused.error).toContain("must differ");

  const cleared = audit.clearAudit({ cwd });
  expect(cleared.cleared).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
  expect(fs.existsSync(file + ".1")).toBe(false);
});

test("formatAudit renders tool, profile, and rule events; auditHelp explains the commands", () => {
  expect(audit.formatAudit([])).toBe("No audit entries yet.");
  const text = audit.formatAudit([
    {
      at: "2026-02-03T04:05:06.000Z", type: "tool", status: "denied", tool: "bash",
      decision: "ask", approved: false, auto: true, source: "config",
      arg: "rm -rf build", durationMs: 25, error: "Permission denied.",
    },
    { at: "2026-02-03T04:05:07.000Z", type: "profile", from: "balanced", to: "strict" },
    { at: "2026-02-03T04:05:08.000Z", type: "rule", ruleChange: "cleared", ruleKey: "bash|echo hi" },
  ]);
  expect(text).toContain("[denied] bash (ask, not approved, auto, source=config) rm -rf build  25ms  error: Permission denied.");
  expect(text).toContain("[profile] balanced -> strict");
  expect(text).toContain("[rule] cleared  bash|echo hi");

  const helpOn = audit.auditHelp(true, "/tmp/audit.jsonl");
  expect(helpOn).toContain("Audit log (ON): /tmp/audit.jsonl");
  expect(helpOn).toContain("/audit tail [n]");
  expect(helpOn).toContain("/audit export [path]");
  expect(audit.auditHelp(false, "/x")).toContain("Audit log (OFF): /x");
});
