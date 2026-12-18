// Unit tests for the tool layer (src/tools/index.js).
// Runs with:  bun test src/tools/index.test.js
process.env.LOOM_MCP_NO_WARM = "1";
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, beforeAll, afterAll } from "bun:test";
import os from "os";
import fs from "fs";
import path from "path";

let tools;

beforeAll(async () => {
  tools = require("./index.js");
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-tools-"));
afterAll(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function tmpFile(name, content) {
  const p = path.join(tmpDir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, "utf8");
  return p;
}

test("getToolDefinitions: build exposes all base tools", () => {
  const defs = tools.getToolDefinitions("build");
  expect(defs.map((d) => d.name).sort()).toEqual(["ask", "bash", "browser", "edit", "glob", "grep", "lsp", "mcp", "orchestrate", "read", "repo_map", "sandbox", "semantic_search", "skill", "spawn_agents", "task", "tasks", "todoread", "todowrite", "tool_search", "webfetch", "websearch", "write"]);
  for (const d of defs) {
    expect(d.description).toBeTruthy();
    expect(d.input_schema).toBeTruthy();
    expect(Array.isArray(d.input_schema.required)).toBe(true);
  }
});

test("getToolDefinitions: plan exposes read-only tools + task, chat none", () => {
  const plan = tools.getToolDefinitions("plan");
  expect(plan.map((d) => d.name).sort()).toEqual(["glob", "grep", "read", "repo_map", "semantic_search", "skill", "spawn_agents", "task", "todoread", "todowrite", "webfetch", "websearch"]);
  expect(tools.getToolDefinitions("chat")).toEqual([]);
});

test("getAllToolDefinitions: chat is empty, build list is cached", async () => {
  expect(await tools.getAllToolDefinitions("chat")).toEqual([]);
  const a = await tools.getAllToolDefinitions("build");
  const b = await tools.getAllToolDefinitions("build");
  expect(a.length).toBeGreaterThanOrEqual(8);
  expect(b).toBe(a); // cached reference
});

test("selectToolDefinitions: adaptive mode hides optional/MCP tools behind tool_search", () => {
  const defs = tools.getToolDefinitions("build");
  const all = tools.selectToolDefinitions(defs, { mode: "build", config: { toolSchemaMode: "all" } });
  expect(all.map((d) => d.name)).toContain("browser");
  expect(all.map((d) => d.name)).toContain("sandbox");

  const search = tools.selectToolDefinitions(defs, { mode: "build", config: { toolSchemaMode: "search" } });
  const names = search.map((d) => d.name);
  expect(names).toContain("tool_search");
  expect(names).not.toContain("browser");
  expect(names).not.toContain("sandbox");
  expect(names).not.toContain("lsp");

  const loaded = tools.selectToolDefinitions(defs, {
    mode: "build",
    config: { toolSchemaMode: "search" },
    loaded: new Set(["browser"]),
  });
  expect(loaded.map((d) => d.name)).toContain("browser");

  const noSearch = defs.filter((d) => d.name !== "tool_search");
  const guarded = tools.selectToolDefinitions(noSearch, { mode: "build", config: { toolSchemaMode: "search" } });
  expect(guarded.map((d) => d.name)).toContain("browser");

  const huge = defs.concat([{
    name: "mcp__demo__search",
    description: "x".repeat(3000),
    input_schema: { type: "object", properties: {}, required: [] },
  }]);
  const auto = tools.selectToolDefinitions(huge, { mode: "build", config: { toolSchemaMode: "auto" } });
  const autoNames = auto.map((d) => d.name);
  expect(autoNames).toContain("tool_search");
  expect(autoNames).not.toContain("mcp__demo__search");
  expect(autoNames).not.toContain("browser");
});

test("searchToolDefs + tool_search: ranks matches and records loaded tools", async () => {
  const defs = tools.getToolDefinitions("build");
  expect(tools.searchToolDefs(defs, "browser", 3)[0].name).toBe("browser");
  expect(tools.searchToolDefs(defs, "lsp diagnostics", 3)[0].name).toBe("lsp");

  const session = { _loadedTools: new Set() };
  const res = await tools.executeTool("tool_search", { query: "browser" }, "build", { parentSession: session });
  expect(res.result).toContain("browser");
  expect(session._loadedTools.has("browser")).toBe(true);

  const scoped = {
    _loadedTools: new Set(),
    agent: { id: "custom", name: "Custom", mode: "subagent", tools: ["browser"] },
  };
  const hidden = await tools.executeTool("tool_search", { query: "sandbox" }, "build", { parentSession: scoped });
  expect(hidden.result).not.toContain("Loaded");
});

test("read: returns numbered lines, honors offset/limit", async () => {
  const p = tmpFile("readme.txt", "one\ntwo\nthree\nfour");
  const full = await tools.executeTool("read", { filePath: p });
  expect(full.result).toBe("1: one\n2: two\n3: three\n4: four");
  const win = await tools.executeTool("read", { filePath: p, offset: 2, limit: 2 });
  expect(win.result).toBe("2: two\n3: three");
  const missing = await tools.executeTool("read", { filePath: path.join(tmpDir, "nope.txt") });
  expect(missing.error).toContain("File not found");
});

test("read: large files use a bounded window instead of readFile", async () => {
  const p = path.join(tmpDir, "large-read.txt");
  const lines = Array.from({ length: 3000 }, (_, i) => "line-" + (i + 1) + " " + "x".repeat(200));
  fs.writeFileSync(p, lines.join("\n"), "utf8");
  expect(fs.statSync(p).size).toBeGreaterThan(512 * 1024);
  let wholeRead = false;
  const original = fs.promises.readFile;
  fs.promises.readFile = function (file, ...args) {
    if (path.resolve(String(file)) === path.resolve(p)) wholeRead = true;
    return original.call(this, file, ...args);
  };
  try {
    const win = await tools.executeTool("read", { filePath: p, offset: 2999, limit: 2 });
    expect(win.result).toBe("2999: " + lines[2998] + "\n3000: " + lines[2999]);
    const capped = await tools.executeTool("read", { filePath: p });
    expect(String(capped.result)).toContain("1: " + lines[0]);
    expect(String(capped.result)).toContain("2000: " + lines[1999]);
    expect(String(capped.result)).toContain("file truncated at 2000 lines");
    expect(wholeRead).toBe(false);
  } finally {
    fs.promises.readFile = original;
  }
});

test("read: large-file offsets beyond the read window still reach the requested lines", async () => {
  const p = path.join(tmpDir, "large-read-offset.txt");
  const lines = Array.from({ length: 16000 }, (_, i) => "line-" + (i + 1) + " " + "x".repeat(280));
  fs.writeFileSync(p, lines.join("\n"), "utf8");
  expect(fs.statSync(p).size).toBeGreaterThan(4 * 1024 * 1024);
  const win = await tools.executeTool("read", { filePath: p, offset: 15000, limit: 2 });
  expect(win.result).toContain("15000: " + lines[14999]);
  expect(win.result).toContain("15001: " + lines[15000]);
});

test("read: a long skipped line does not block later offsets", async () => {
  const p = path.join(tmpDir, "read-long-skip.txt");
  fs.writeFileSync(p, "x".repeat(5 * 1024 * 1024) + "\ntarget line", "utf8");
  const win = await tools.executeTool("read", { filePath: p, offset: 2, limit: 1 });
  expect(win.result).toBe("2: target line");
});

test("read: selected lines are capped by UTF-8 bytes without splitting characters", async () => {
  const p = path.join(tmpDir, "read-utf8-line.txt");
  fs.writeFileSync(p, "😀".repeat(1200000), "utf8");
  const raw = String(await tools.TOOLS.read.execute({ filePath: p }, null));
  const notice = "\n[file truncated at 1 lines";
  const noticeAt = raw.indexOf(notice);
  expect(noticeAt).toBeGreaterThan(0);
  const content = raw.slice(0, noticeAt);
  expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(4 * 1024 * 1024);
  const body = content.slice("1: ".length);
  expect(body.length).toBeGreaterThan(0);
  expect(Array.from(body).every((ch) => ch === "😀")).toBe(true);
  expect(raw).toContain(notice);
});

test("read: a window ending inside a UTF-8 character decodes an empty prefix", async () => {
  const p = path.join(tmpDir, "read-incomplete-utf8.txt");
  const cap = 4 * 1024 * 1024;
  const first = "x".repeat(cap - Buffer.byteLength("1: ") - Buffer.byteLength("2: ") - 4);
  fs.writeFileSync(p, first + "\n" + "😀".repeat(100), "utf8");
  const win = await tools.executeTool("read", { filePath: p });
  expect(String(win.result)).toContain("\n2: \n[file truncated at 2 lines");
});

test("write: creates parent dirs and writes content", async () => {
  const p = path.join(tmpDir, "deep", "nested", "out.txt");
  const res = await tools.executeTool("write", { filePath: p, content: "hello world" });
  expect(res.error).toBeUndefined();
  expect(fs.readFileSync(p, "utf8")).toBe("hello world");
});

test("edit: single replace, replaceAll, and error cases", async () => {
  const p = tmpFile("edit.txt", "aaa bbb ccc");
  const r1 = await tools.executeTool("edit", { filePath: p, oldString: "aaa", newString: "XXX" });
  expect(r1.result).toContain("replaced 1 occurrence");
  expect(fs.readFileSync(p, "utf8")).toBe("XXX bbb ccc");
  const r2 = await tools.executeTool("edit", { filePath: p, oldString: "XXX", newString: "YYY", replaceAll: true });
  expect(r2.result).toContain("replaced 1 occurrences");
  expect(fs.readFileSync(p, "utf8")).toBe("YYY bbb ccc");
  const notFound = await tools.executeTool("edit", { filePath: p, oldString: "zzz", newString: "q" });
  expect(notFound.error).toBe("oldString not found in content");
  const noFile = await tools.executeTool("edit", { filePath: path.join(tmpDir, "missing.txt"), oldString: "a", newString: "b" });
  expect(noFile.error).toContain("File not found");
});

test("write/edit: append LSP diagnostics when enabled", async () => {
  const prev = process.env.LOOM_CONFIG_DIR;
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-tools-lsp-cfg-"));
  const script = String.raw`
const fs = require('fs');
process.stdout.on('error', (err) => { if (err.code === 'EPIPE') process.exit(0); });
let buf = Buffer.alloc(0);
function send(obj) {
  const body = JSON.stringify(obj);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
}
function diagsFor(text) {
  return text.indexOf('BAD') >= 0
    ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, severity: 1, source: 'fake', message: 'bad token' }]
    : [];
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf('\r\n\r\n');
    if (idx < 0) break;
    const header = buf.slice(0, idx).toString('utf8');
    const m = /Content-Length:\s*(\d+)/i.exec(header);
    if (!m) { buf = buf.slice(idx + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const body = buf.slice(idx + 4, idx + 4 + len).toString('utf8');
    buf = buf.slice(idx + 4 + len);
    let msg;
    try { msg = JSON.parse(body); } catch { continue; }
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1 } } });
    } else if (msg.method === 'textDocument/didOpen') {
      const td = msg.params.textDocument;
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: td.uri, version: td.version, diagnostics: diagsFor(td.text) } });
    } else if (msg.method === 'textDocument/didChange') {
      const td = msg.params.textDocument;
      const text = msg.params.contentChanges && msg.params.contentChanges[0] ? msg.params.contentChanges[0].text : '';
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: td.uri, version: td.version, diagnostics: diagsFor(text) } });
    }
  }
});
`;
  const scriptPath = path.join(tmpDir, "fake-lsp-tools.js");
  fs.writeFileSync(scriptPath, script, "utf8");
  const lsp = require("../core/lsp.js");
  const cfg = {};
  for (const id of Object.keys(lsp.DEFAULT_LSP)) cfg[id] = { disabled: true };
  cfg.fake = { command: ["node", scriptPath], extensions: [".fake"] };
  fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ lsp: cfg }), "utf8");
  process.env.LOOM_CONFIG_DIR = cfgDir;
  try {
    const p = path.join(tmpDir, "lsp-write.fake");
    const w = await tools.executeTool("write", { filePath: p, content: "BAD" });
    expect(String(w.result)).toContain("[lsp fake: 1 error(s), 0 warning(s)]");
    expect(String(w.result)).toContain("E 1:1 [fake] bad token");
    const e = await tools.executeTool("edit", { filePath: p, oldString: "BAD", newString: "ok" });
    expect(String(e.result)).toContain("[lsp fake: clean]");
  } finally {
    lsp.shutdownAll();
    if (prev === undefined) delete process.env.LOOM_CONFIG_DIR;
    else process.env.LOOM_CONFIG_DIR = prev;
    try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch {}
  }
});

test("edit: ambiguous and no-op replacements are rejected", async () => {
  const p = tmpFile("ambiguous.txt", "aaa bbb aaa");
  const amb = await tools.executeTool("edit", { filePath: p, oldString: "aaa", newString: "XXX" });
  expect(amb.error).toContain("2 matches");
  expect(amb.error).toContain("replaceAll");
  expect(fs.readFileSync(p, "utf8")).toBe("aaa bbb aaa");
  const same = await tools.executeTool("edit", { filePath: p, oldString: "aaa", newString: "aaa" });
  expect(same.error).toContain("identical");
  const empty = await tools.executeTool("edit", { filePath: p, oldString: "", newString: "x" });
  expect(empty.error).toContain("cannot be empty");
});

test("bash: echo runs and returns stdout", async () => {
  const res = await tools.executeTool("bash", { command: "echo hello-bash" });
  expect(res.error).toBeUndefined();
  expect(String(res.result)).toContain("hello-bash");
});

test.skipIf(process.platform === "win32")("bash: non-zero exit is reported", async () => {
  const res = await tools.executeTool("bash", { command: "exit 3" });
  expect(String(res.result)).toContain("[exit code: 3]");
});

test("bash: empty command completes cleanly", async () => {
  const res = await tools.executeTool("bash", { command: "   " });
  expect(String(res.result)).toContain("empty");
});

test("windowsShellCommand: translates Unix idioms and shell operators", () => {
  expect(tools.windowsShellCommand("ls -la")).toBe("Get-ChildItem -Force");
  expect(tools.windowsShellCommand("cat README.md")).toBe("Get-Content README.md");
  expect(tools.windowsShellCommand("mkdir -p a/b")).toBe("New-Item -ItemType Directory -Force -Path a/b");
  expect(tools.windowsShellCommand("mkdir -p a b")).toBe("New-Item -ItemType Directory -Force -Path @(a,b)");
  expect(tools.windowsShellCommand("rm -rf tmp")).toBe("Remove-Item -Recurse -Force -LiteralPath tmp");
  expect(tools.windowsShellCommand("find . -name \"*.js\"")).toBe("Get-ChildItem -Path . -Recurse -Filter \"*.js\"");
  expect(tools.windowsShellCommand("find src -type f -name \"*.js\"")).toBe("Get-ChildItem -Path src -Recurse -File -Filter \"*.js\"");
  expect(tools.windowsShellCommand("grep -rn \"foo bar\" src")).toBe("Get-ChildItem -Path src -Recurse -File | Select-String -Pattern \"foo bar\" -CaseSensitive");
  expect(tools.windowsShellCommand("ls -la | head -n 5")).toBe("Get-ChildItem -Force | Select-Object -First 5");
  expect(tools.windowsShellCommand("echo a; ls -la")).toBe("echo a; Get-ChildItem -Force");
  expect(tools.windowsShellCommand("cd C:\\foo; ls -la")).toBe("Set-Location -LiteralPath C:\\foo; Get-ChildItem -Force");
  expect(tools.windowsShellCommand("ls -la 2>/dev/null")).toBe("Get-ChildItem -Force 2> $null");
  expect(tools.windowsShellCommand("npm run build 2>/dev/null")).toBe("npm run build 2> $null");
  expect(tools.windowsShellCommand("export FOO=bar")).toBe("$env:FOO = \"bar\"");
  expect(tools.windowsShellCommand("echo a && echo b")).toBe("echo a; if ($?) { echo b }");
  expect(tools.windowsShellCommand("ls -la && cat foo")).toBe("Get-ChildItem -Force; if ($?) { Get-Content foo }");
  expect(tools.windowsShellCommand("a || b")).toBe("a; if (-not $?) { b }");
});

test.skipIf(process.platform !== "win32")("bash: ls -la runs on Windows", async () => {
  const res = await tools.executeTool("bash", { command: "ls -la " + tmpDir });
  expect(res.error).toBeUndefined();
  expect(String(res.result)).toContain("readme.txt");
});

test.skipIf(process.platform !== "win32")("bash: mkdir -p handles multiple Windows paths", async () => {
  const a = path.join(tmpDir, "multi a");
  const b = path.join(tmpDir, "multi b");
  const res = await tools.executeTool("bash", { command: `mkdir -p "${a}" "${b}"` });
  expect(res.error).toBeUndefined();
  expect(fs.existsSync(a)).toBe(true);
  expect(fs.existsSync(b)).toBe(true);
});

test("bash: dangerous commands are blocked unless approved", async () => {
  const blocked = await tools.executeTool("bash", { command: "rm -rf /" });
  expect(blocked.error).toContain("Blocked by safety filter");
  expect(blocked.error).toContain("recursive force delete");
});

test.skipIf(process.platform === "win32")("bash: approved commands bypass the filter (POSIX)", async () => {
  const approved = await tools.executeTool("bash", { command: "chmod 755 " + tmpDir, _approved: true });
  expect(String(approved.result)).not.toContain("Blocked by safety filter");
});

test("mcp: add with a dangerous command is blocked without approval", async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-mcp-cfg-"));
  process.env.LOOM_CONFIG_DIR = cfgDir;
  try {
    const blocked = await tools.executeTool("mcp", { action: "add", name: "x", command: "sudo npx -y server" });
    expect(blocked.error).toContain("Blocked by safety filter");
    expect(blocked.error).toContain("sudo");
    const approved = await tools.executeTool("mcp", { action: "add", name: "x", command: "echo hello", _approved: true });
    expect(approved.error).toBeUndefined();
    const listed = await tools.executeTool("mcp", { action: "list" });
    expect(String(listed.result)).toContain("x");
  } finally {
    delete process.env.LOOM_CONFIG_DIR;
    try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch {}
  }
});

test("edit: dry run previews without writing", async () => {
  const p = tmpFile("dry.txt", "aaa bbb aaa");
  const res = await tools.executeTool("edit", { filePath: p, oldString: "aaa", newString: "XXX", replaceAll: true, dryRun: true });
  expect(String(res.result)).toContain("Dry run");
  expect(String(res.result)).toContain("XXX bbb XXX");
  expect(fs.readFileSync(p, "utf8")).toBe("aaa bbb aaa");
});

test("sandbox: config sandbox.paths blocks outside, allows inside", async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-cfg-"));
  process.env.LOOM_CONFIG_DIR = cfgDir;
  try {
    fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify({ sandbox: { paths: [tmpDir] } }), "utf8");
    const inside = path.join(tmpDir, "in.txt");
    const outside = path.join(cfgDir, "out.txt");
    const wOut = await tools.executeTool("write", { filePath: outside, content: "x" });
    expect(wOut.error).toContain("Blocked by sandbox");
    expect(fs.existsSync(outside)).toBe(false);
    const rIn = await tools.executeTool("write", { filePath: inside, content: "y" });
    expect(rIn.error).toBeUndefined();
    const r = await tools.executeTool("read", { filePath: inside });
    expect(r.result).toContain("y");
    const g = await tools.executeTool("glob", { pattern: "**/*", path: path.join(tmpDir, "..") });
    expect(g.error).toContain("Blocked by sandbox");
  } finally {
    delete process.env.LOOM_CONFIG_DIR;
    try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch {}
  }
});
test("sandbox tool: opt-in only — helpful error when never set up (no auto-routing)", async () => {
  // Fresh config: sandbox not enabled. The tool must NOT fall back to the
  // host shell or docker; it explains how to set up. Bash is unaffected.
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-cfg-"));
  process.env.LOOM_CONFIG_DIR = cfgDir;
  process.env.LOOM_SANDBOX = "0"; // hard kill-switch also honored
  try {
    const res = await tools.executeTool("sandbox", { command: "echo hi" });
    expect(res.error).toContain("/sandbox");
    // Host bash keeps working regardless of the sandbox state.
    const bash = await tools.executeTool("bash", { command: "echo host-still-works" });
    expect(String(bash.result)).toContain("host-still-works");
    // bash sandbox:true must take the docker exec path — an unset sandbox
    // yields the setup error, never a silent host execution of the command.
    const marker = path.join(cfgDir, "must-not-exist.txt");
    const routed = await tools.executeTool("bash", { command: `echo leak > "${marker}"`, sandbox: true });
    expect(routed.error).toContain("/sandbox");
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    delete process.env.LOOM_SANDBOX;
    delete process.env.LOOM_CONFIG_DIR;
    try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch {}
  }
});

test("bash tool schema advertises the sandbox routing param", () => {
  const defs = tools.getToolDefinitions("build");
  const bash = defs.find((d) => d.name === "bash");
  expect(bash.input_schema.properties.sandbox).toBeTruthy();
  const sb = defs.find((d) => d.name === "sandbox");
  expect(sb.description).toContain("docker exec");
});
test("glob: finds files, ignores node_modules", async () => {
  tmpFile("gdir/a.txt", "x");
  tmpFile("gdir/b.md", "y");
  tmpFile("gdir/node_modules/z.txt", "nope");
  const res = await tools.executeTool("glob", { pattern: "**/*", path: path.join(tmpDir, "gdir") });
  const lines = String(res.result).split("\n");
  expect(lines.some((l) => l.endsWith("a.txt"))).toBe(true);
  expect(lines.some((l) => l.includes("node_modules"))).toBe(false);
});

test("grep: matches with line numbers, reports none", async () => {
  tmpFile("grepme.txt", "alpha\nbeta alpha\ngamma\n");
  const hit = await tools.executeTool("grep", { pattern: "alpha", path: tmpDir, include: "grepme.txt" });
  expect(String(hit.result).includes("grepme.txt:1")).toBe(true);
  expect(String(hit.result).includes("grepme.txt:2")).toBe(true);
  const miss = await tools.executeTool("grep", { pattern: "zzz", path: tmpDir, include: "grepme.txt" });
  expect(String(miss.result)).toBe("No matches found");
});

test("grep: searches nested includes and ignores node_modules", async () => {
  tmpFile("grep-nested/keep.txt", "needle\n");
  tmpFile("grep-nested/sub/deep.txt", "needle\n");
  tmpFile("grep-nested/node_modules/skip.txt", "needle\n");
  const res = await tools.executeTool("grep", {
    pattern: "needle",
    path: path.join(tmpDir, "grep-nested"),
    include: "**/*.txt",
  });
  const out = String(res.result);
  expect(out).toContain("keep.txt:1");
  expect(out).toContain("deep.txt:1");
  expect(out).not.toContain("node_modules");
});

test("grep: falls back to JS regex for lookbehind patterns", async () => {
  tmpFile("grep-look.txt", "alpha\nbeta\n");
  const res = await tools.executeTool("grep", {
    pattern: "(?<=a)lpha",
    path: tmpDir,
    include: "grep-look.txt",
  });
  expect(String(res.result)).toContain("grep-look.txt:1: alpha");
});

test("glob: absolute patterns resolve their own search root", async () => {
  tmpFile("glob-abs/a.txt", "x");
  tmpFile("glob-abs/sub/b.txt", "y");
  const pattern = path.join(tmpDir, "glob-abs", "**/*.txt").replace(/\\/g, "/");
  const res = await tools.executeTool("glob", { pattern });
  const out = String(res.result);
  expect(out).toContain("a.txt");
  expect(out).toContain("b.txt");
});

test("repo_map: ranks files and symbols, skips node_modules", async () => {
  const dir = path.join(tmpDir, "repo-map-tool");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "auth.js"), "export function login() {}\n", "utf8");
  fs.writeFileSync(path.join(dir, "src", "db.js"), "export const query = () => {};\n", "utf8");
  fs.writeFileSync(path.join(dir, "node_modules", "pkg", "index.js"), "export function ignored() {}\n", "utf8");
  const res = await tools.executeTool("repo_map", { path: dir, query: "login" });
  const out = String(res.result);
  expect(out).toContain("src/auth.js");
  expect(out).toContain("L1 function login");
  expect(out).not.toContain("node_modules");
});

test("semantic_search: conceptual search, rebuild, no query error, sandbox", async () => {
  const dir = path.join(tmpDir, "semantic-tool");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "auth.js"), "export function loginUser(name, password) { return issueToken(name); }\n", "utf8");
  fs.writeFileSync(path.join(dir, "src", "math.js"), "export function addNumbers(a, b) { return a + b; }\n", "utf8");
  const res = await tools.executeTool("semantic_search", { path: dir, query: "authenticate credentials token" });
  expect(res.error).toBeUndefined();
  expect(String(res.result)).toContain("Semantic search:");
  expect(String(res.result)).toContain("src/auth.js:");
  expect(fs.existsSync(path.join(dir, ".loom", "semantic-index.json"))).toBe(true);
  const rebuilt = await tools.executeTool("semantic_search", { path: dir, action: "rebuild" });
  expect(String(rebuilt.result)).toContain("Semantic index: 2 file(s)");
  const missing = await tools.executeTool("semantic_search", { path: dir, query: "   " });
  expect(missing.error).toContain("non-empty query");
  const noDir = await tools.executeTool("semantic_search", { path: path.join(dir, "nope"), query: "x" });
  expect(noDir.error).toContain("Directory not found");
});

test("read: cache reflects file changes", async () => {
  const p = tmpFile("cache-read.txt", "one");
  const first = await tools.executeTool("read", { filePath: p });
  expect(String(first.result)).toBe("1: one");
  await tools.executeTool("write", { filePath: p, content: "two-longer" });
  const second = await tools.executeTool("read", { filePath: p });
  expect(String(second.result)).toBe("1: two-longer");
});

test("grep: cache is invalidated by writes", async () => {
  const p = tmpFile("cache-grep.txt", "alpha\n");
  const hit = await tools.executeTool("grep", { pattern: "alpha", path: tmpDir, include: "cache-grep.txt" });
  expect(String(hit.result)).toContain("alpha");
  await tools.executeTool("write", { filePath: p, content: "beta\n" });
  const miss = await tools.executeTool("grep", { pattern: "alpha", path: tmpDir, include: "cache-grep.txt" });
  expect(String(miss.result)).toBe("No matches found");
});

test("glob: cache is invalidated by writes", async () => {
  const dir = path.join(tmpDir, "cache-glob");
  fs.mkdirSync(dir, { recursive: true });
  const before = await tools.executeTool("glob", { pattern: "*.txt", path: dir });
  expect(String(before.result)).toBe("No files found");
  await tools.executeTool("write", { filePath: path.join(dir, "new.txt"), content: "x" });
  const after = await tools.executeTool("glob", { pattern: "*.txt", path: dir });
  expect(String(after.result)).toContain("new.txt");
});

test("todowrite: renders list with status summary", async () => {
  const res = await tools.executeTool("todowrite", {
    todos: [
      { content: "one", status: "completed" },
      { content: "two", status: "in_progress" },
      { content: "three" },
      { content: "four", status: "cancelled" },
    ],
  });
  expect(String(res.result)).toContain("1 done, 1 in-progress, 1 pending, 1 cancelled");
});

test("task: rejects unknown agents and primary agents", async () => {
  const bad = await tools.executeTool("task", { prompt: "do it", agent: "nope-not-an-agent" });
  expect(bad.error).toContain("Unknown agent");
  const primary = await tools.executeTool("task", { prompt: "do it", agent: "build" });
  expect(primary.error).toContain("primary agent");
  const empty = await tools.executeTool("task", { prompt: "   " });
  expect(empty.error).toContain("non-empty prompt");
});

test("skill tool: loads an exact ID, strips frontmatter, and lists supporting files", async () => {
  const prevCfg = process.env.LOOM_CONFIG_DIR;
  const prevAgents = process.env.LOOM_AGENTS_DIR;
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-tools-skill-cfg-"));
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-tools-skill-agents-"));
  const skillDir = path.join(cfgDir, "skills", "demo-skill");
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: Demo Skill\ndescription: demo instructions\n---\n\n# Body\nFollow me.\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "references", "guide.md"), "guide\n", "utf8");
  fs.writeFileSync(path.join(skillDir, "scripts", "run.js"), "run\n", "utf8");
  const hiddenDir = path.join(cfgDir, "skills", "hidden-skill");
  fs.mkdirSync(hiddenDir, { recursive: true });
  fs.writeFileSync(path.join(hiddenDir, "SKILL.md"), "---\nname: Hidden Skill\ndescription: hidden\ndisable-model-invocation: true\n---\n\nsecret\n", "utf8");
  process.env.LOOM_CONFIG_DIR = cfgDir;
  process.env.LOOM_AGENTS_DIR = agentsDir;
  try {
    const sess = { config: { skillDisabled: [] }, _activeSkill: [] };
    const res = await tools.executeTool("skill", { id: "demo-skill" }, "build", { parentSession: sess });
    expect(res.error).toBeUndefined();
    expect(String(res.result)).toContain("[Skill: demo-skill]");
    expect(String(res.result)).toContain("Name: Demo Skill");
    expect(String(res.result)).toContain("# Body");
    expect(String(res.result)).not.toContain("description: demo instructions");
    expect(String(res.result)).toContain("references/guide.md");
    expect(String(res.result)).toContain("scripts/run.js");
    expect(sess._activeSkill).toEqual(["demo-skill"]);

    const plan = await tools.executeTool("skill", { id: "demo-skill" }, "plan", { parentSession: { config: { skillDisabled: [] } } });
    expect(plan.error).toBeUndefined();

    const unknown = await tools.executeTool("skill", { id: "nope" });
    expect(unknown.error).toContain("Unknown skill");

    const disabled = await tools.executeTool("skill", { id: "demo-skill" }, "build", { parentSession: { config: { skillDisabled: ["demo-skill"] } } });
    expect(disabled.error).toContain("disabled");

    const hidden = await tools.executeTool("skill", { id: "hidden-skill" }, "build", { parentSession: sess });
    expect(hidden.error).toContain("disable-model-invocation");
    expect(sess._activeSkill).toEqual(["demo-skill"]);
  } finally {
    if (prevCfg === undefined) delete process.env.LOOM_CONFIG_DIR;
    else process.env.LOOM_CONFIG_DIR = prevCfg;
    if (prevAgents === undefined) delete process.env.LOOM_AGENTS_DIR;
    else process.env.LOOM_AGENTS_DIR = prevAgents;
    try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(agentsDir, { recursive: true, force: true }); } catch {}
  }
});

test("unknown tool returns an error", async () => {
  const res = await tools.executeTool("nonexistent", {});
  expect(res.error).toContain("Unknown tool");
});

test("mode gating: chat blocks everything, plan blocks writers and MCP", async () => {
  const p = tmpFile("gate.txt", "x");
  const chat = await tools.executeTool("read", { filePath: p }, "chat");
  expect(chat.error).toContain("Blocked in chat mode");
  const planWrite = await tools.executeTool("write", { filePath: path.join(tmpDir, "g.txt"), content: "x" }, "plan");
  expect(planWrite.error).toContain("not read-only");
  const planRead = await tools.executeTool("read", { filePath: p }, "plan");
  expect(planRead.result).toContain("1: x");
  const planMcp = await tools.executeTool("mcp__server__tool", {}, "plan");
  expect(planMcp.error).toContain("not available outside Build mode");
});

// ─── v1.5.0 harness-parity additions ───

test("truncateToolText: small text passes through, huge text is head+tail capped", () => {
  const small = "hello";
  expect(tools.truncateToolText(small)).toBe(small);
  const big = "A".repeat(60000) + "MIDDLE-MARKER" + "B".repeat(60000);
  const out = tools.truncateToolText(big);
  expect(out.length).toBeLessThan(big.length);
  expect(out.length).toBeLessThanOrEqual(100 * 1000 + 200);
  expect(out).toContain("A".repeat(100)); // head survives
  expect(out).toContain("B".repeat(100)); // tail survives
  expect(out).toContain("truncated");
});

test("executeTool: result strings above the cap are truncated at the boundary", async () => {
  // grep over a generated file yields a long string result — easiest way to
  // exercise the executeTool-level cap without a 100k bash run.
  const lines = [];
  for (let i = 0; i < 12000; i++) lines.push("hit-" + i + " alpha");
  tmpFile("big.txt", lines.join("\n"));
  const res = await tools.executeTool("grep", { pattern: "alpha", path: tmpDir, include: "big.txt" });
  expect(String(res.result).length).toBeLessThanOrEqual(100 * 1000 + 200);
  expect(String(res.result)).toContain("truncated");
});

test("edit: edits array applies sequentially; entries require unique matches", async () => {
  const p = tmpFile("multi.txt", "one two three");
  const r = await tools.executeTool("edit", {
    filePath: p,
    edits: [
      { oldString: "one", newString: "1" },
      { oldString: "two", newString: "2" },
    ],
  });
  expect(r.result).toContain("replaced 1 occurrence");
  expect(r.result).toContain("replaced 1 occurrence");
  expect(fs.readFileSync(p, "utf8")).toBe("1 2 three");
  // Sequential: the second edit sees the first edit's output.
  const p2 = tmpFile("seq.txt", "aaa");
  await tools.executeTool("edit", { filePath: p2, edits: [
    { oldString: "aaa", newString: "bbb" },
    { oldString: "bbb", newString: "ccc" },
  ] });
  expect(fs.readFileSync(p2, "utf8")).toBe("ccc");
  // Ambiguous entry fails and writes nothing.
  const p3 = tmpFile("ambig.txt", "dup dup");
  const amb = await tools.executeTool("edit", { filePath: p3, edits: [{ oldString: "dup", newString: "x" }] });
  expect(amb.error).toContain("2 matches");
  expect(fs.readFileSync(p3, "utf8")).toBe("dup dup");
});

test("read: binary files are detected and skipped", async () => {
  const p = path.join(tmpDir, "bin.dat");
  fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02, 0x00, 0x03]));
  const res = await tools.executeTool("read", { filePath: p });
  expect(String(res.result)).toContain("binary file");
});

test("bash: timeoutMs kills a hung command and reports the timeout", async () => {
  const res = await tools.executeTool("bash", {
    command: process.platform === "win32" ? "powershell -NoProfile -Command Start-Sleep -Seconds 30" : "sleep 30",
    timeoutMs: 800,
  });
  expect(String(res.result)).toContain("timed out");
}, 15000);

test("bash: huge output keeps the real tail within the result cap", async () => {
  const script = tmpFile("emit-big.js", "process.stdout.write('x'.repeat(11 * 1024 * 1024) + 'END_MARKER');");
  const res = await tools.executeTool("bash", {
    command: process.platform === "win32"
      ? `& "${process.execPath}" "${script}"`
      : `"${process.execPath}" "${script}"`,
    timeoutMs: 60000,
  });
  const out = String(res.result);
  expect(out.length).toBeLessThanOrEqual(100 * 1000 + 200);
  expect(out).toContain("END_MARKER");
  expect(out).toContain("stdout truncated");
}, 60000);

test("bash: ctx.signal abort kills the running command", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 400);
  const res = await tools.executeTool("bash", {
    command: process.platform === "win32" ? "powershell -NoProfile -Command Start-Sleep -Seconds 30" : "sleep 30",
    timeoutMs: 60000,
  }, "build", { signal: ac.signal });
  expect(String(res.result)).toContain("aborted by user");
}, 15000);

test("executeTool: a deadline returns promptly even when a tool ignores abort", async () => {
  // This is the important production property: an uncooperative plugin must
  // not pin the main agent loop after its time budget is exhausted.
  tools.TOOLS.__deadline_probe = {
    name: "__deadline_probe", description: "test-only", parameters: {},
    execute: () => new Promise((resolve) => setTimeout(() => resolve("late"), 200)),
  };
  try {
    const t0 = Date.now();
    const res = await tools.executeTool("__deadline_probe", {}, "build", { toolTimeoutMs: 25 });
    expect(Date.now() - t0).toBeLessThan(150);
    expect(res.error).toContain("timed out after 1s");
  } finally {
    delete tools.TOOLS.__deadline_probe;
  }
});

test("tasks: list/output/kill round-trip a background task", async () => {
  const bt = require("../core/background-tasks.js");
  const start = bt.startBackgroundTask("echo tasks-tool-ok");
  expect(start.id).toBeTruthy();
  // Wait for the echo to finish.
  for (let i = 0; i < 50; i++) {
    const t = bt.getBackgroundTask(start.id);
    if (t && t.status !== "running") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const list = await tools.executeTool("tasks", { action: "list" });
  expect(String(list.result)).toContain(start.id);
  const out = await tools.executeTool("tasks", { action: "output", id: start.id, tailLines: 10 });
  expect(String(out.result)).toContain("tasks-tool-ok");
  const missing = await tools.executeTool("tasks", { action: "output", id: "bt-nope" });
  expect(missing.error).toContain("Unknown task id");
});

test("todoread: returns the parent session todo list", async () => {
  const parent = { todos: [{ content: "alpha", status: "in_progress", priority: "high" }, { content: "beta", status: "pending" }] };
  const res = await tools.executeTool("todoread", {}, "build", { parentSession: parent });
  expect(String(res.result)).toContain("alpha");
  expect(String(res.result)).toContain("[>] [high] alpha");
  expect(String(res.result)).toContain("1 in-progress, 1 pending");
  const empty = await tools.executeTool("todoread", {}, "build", { parentSession: { todos: [] } });
  expect(String(empty.result)).toContain("no todos");
});

test("websearch: uses TinyFish keyless MCP search before SearXNG", async () => {
  const saved = { brave: process.env.BRAVE_API_KEY, tavily: process.env.TAVILY_API_KEY, tiny: process.env.TINYFISH_API_KEY, tinyUrl: process.env.TINYFISH_URL, searx: process.env.SEARXNG_URL, list: process.env.SEARXNG_INSTANCES };
  delete process.env.BRAVE_API_KEY;
  delete process.env.TAVILY_API_KEY;
  delete process.env.TINYFISH_API_KEY;
  delete process.env.SEARXNG_INSTANCES;
  const calls = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      calls.push({ method: body.method, keyless: req.headers.get("x-tinyfish-access-mode"), apiKey: req.headers.get("x-api-key"), body });
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({ results: [
              { title: "Tiny <b>A</b>", url: "tiny.example/a", snippet: "First <i>snippet</i>" },
              { title: "Tiny B", url: "https://tiny.example/b", snippet: "Second snippet" },
              { title: "Ignored", url: "https://tiny.example/c", snippet: "beyond count" },
            ] }),
          }],
        },
      });
      return new Response("event: message\ndata: " + payload + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  process.env.TINYFISH_URL = server.url.origin + "/mcp";
  process.env.SEARXNG_URL = "http://127.0.0.1:1";
  try {
    const res = await tools.executeTool("websearch", { query: "loom tiny", count: 2 });
    expect(String(res.result)).toContain("1. Tiny A");
    expect(String(res.result)).toContain("https://tiny.example/a");
    expect(String(res.result)).toContain("First snippet");
    expect(String(res.result)).not.toContain("Ignored");
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("tools/call");
    expect(calls[0].keyless).toBe("keyless");
    expect(calls[0].apiKey).toBeNull();
    expect(calls[0].body.params.name).toBe("search");
    expect(calls[0].body.params.arguments.query).toBe("loom tiny");
  } finally {
    await server.stop(true);
    if (saved.brave == null) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = saved.brave;
    if (saved.tavily == null) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved.tavily;
    if (saved.tiny == null) delete process.env.TINYFISH_API_KEY; else process.env.TINYFISH_API_KEY = saved.tiny;
    if (saved.tinyUrl == null) delete process.env.TINYFISH_URL; else process.env.TINYFISH_URL = saved.tinyUrl;
    if (saved.searx == null) delete process.env.SEARXNG_URL; else process.env.SEARXNG_URL = saved.searx;
    if (saved.list == null) delete process.env.SEARXNG_INSTANCES; else process.env.SEARXNG_INSTANCES = saved.list;
  }
});

test("websearch: TinyFish keyed mode initializes an MCP session", async () => {
  const saved = { brave: process.env.BRAVE_API_KEY, tavily: process.env.TAVILY_API_KEY, tiny: process.env.TINYFISH_API_KEY, tinyUrl: process.env.TINYFISH_URL };
  delete process.env.BRAVE_API_KEY;
  delete process.env.TAVILY_API_KEY;
  const calls = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      calls.push({ method: body.method, apiKey: req.headers.get("x-api-key"), session: req.headers.get("mcp-session-id") });
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "tinyfish", version: "1" } } }), {
          headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-1" },
        });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: JSON.stringify({ results: [
          { title: "Keyed Result", url: "https://example.com/keyed", snippet: "Keyed snippet" },
        ] }) }] },
      });
    },
  });
  process.env.TINYFISH_API_KEY = "tiny-test-key";
  process.env.TINYFISH_URL = server.url.origin + "/mcp";
  try {
    const res = await tools.executeTool("websearch", { query: "keyed tiny", count: 1 });
    expect(String(res.result)).toContain("1. Keyed Result");
    expect(String(res.result)).toContain("https://example.com/keyed");
    expect(String(res.result)).toContain("Keyed snippet");
    expect(calls.map((c) => c.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(calls[0].apiKey).toBe("tiny-test-key");
    expect(calls[0].session).toBeNull();
    expect(calls[1].session).toBe("sess-1");
    expect(calls[2].session).toBe("sess-1");
  } finally {
    await server.stop(true);
    if (saved.brave == null) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = saved.brave;
    if (saved.tavily == null) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved.tavily;
    if (saved.tiny == null) delete process.env.TINYFISH_API_KEY; else process.env.TINYFISH_API_KEY = saved.tiny;
    if (saved.tinyUrl == null) delete process.env.TINYFISH_URL; else process.env.TINYFISH_URL = saved.tinyUrl;
  }
});

test("websearch: uses the open-source SearXNG JSON fallback when configured", async () => {
  const saved = { brave: process.env.BRAVE_API_KEY, tavily: process.env.TAVILY_API_KEY, tiny: process.env.TINYFISH_API_KEY, tinyUrl: process.env.TINYFISH_URL, searx: process.env.SEARXNG_URL, list: process.env.SEARXNG_INSTANCES };
  delete process.env.BRAVE_API_KEY;
  delete process.env.TAVILY_API_KEY;
  delete process.env.TINYFISH_API_KEY;
  delete process.env.SEARXNG_INSTANCES;
  let requested = "";
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/mcp") return new Response("unavailable", { status: 503 });
      requested = req.url;
      return Response.json({ results: [
        { title: "Result <b>A</b>", url: "https://example.com/a", content: "First <i>snippet</i>" },
        { title: "Result B", url: "https://example.com/b", content: "Second snippet" },
        { title: "Ignored", url: "https://example.com/c", content: "beyond count" },
      ] });
    },
  });
  process.env.TINYFISH_URL = server.url.origin + "/mcp";
  process.env.SEARXNG_URL = server.url.origin;
  try {
    const res = await tools.executeTool("websearch", { query: "loom search", count: 2 });
    expect(String(res.result)).toContain("1. Result A");
    expect(String(res.result)).toContain("https://example.com/a");
    expect(String(res.result)).toContain("First snippet");
    expect(String(res.result)).not.toContain("Ignored");
    const u = new URL(requested);
    expect(u.pathname).toBe("/search");
    expect(u.searchParams.get("q")).toBe("loom search");
    expect(u.searchParams.get("format")).toBe("json");
  } finally {
    await server.stop(true);
    if (saved.brave == null) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = saved.brave;
    if (saved.tavily == null) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved.tavily;
    if (saved.tiny == null) delete process.env.TINYFISH_API_KEY; else process.env.TINYFISH_API_KEY = saved.tiny;
    if (saved.tinyUrl == null) delete process.env.TINYFISH_URL; else process.env.TINYFISH_URL = saved.tinyUrl;
    if (saved.searx == null) delete process.env.SEARXNG_URL; else process.env.SEARXNG_URL = saved.searx;
    if (saved.list == null) delete process.env.SEARXNG_INSTANCES; else process.env.SEARXNG_INSTANCES = saved.list;
  }
});
