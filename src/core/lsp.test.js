// Unit tests for the LSP layer (src/core/lsp.js), including the
// verify-after-edit path used by write/edit.
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, beforeEach, afterAll } from "bun:test";
import os from "os";
import fs from "fs";
import path from "path";

const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-lsp-cfg-"));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-lsp-"));
process.env.LOOM_CONFIG_DIR = cfgDir;
const lsp = require("./lsp.js");

const fakeScript = String.raw`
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
const docs = new Map();
function posAt(text, off) {
  let line = 0, start = 0;
  for (let i = 0; i < off; i++) if (text.charCodeAt(i) === 10) { line++; start = i + 1; }
  return { line, character: off - start };
}
function offsetOf(text, pos) {
  const lines = text.split('\n');
  let off = 0;
  for (let i = 0; i < pos.line && i < lines.length; i++) off += lines[i].length + 1;
  return off + Math.max(0, pos.character);
}
function identAt(text, pos) {
  let off = offsetOf(text, pos);
  const word = /[A-Za-z0-9_$]/;
  if (off >= text.length || !word.test(text[off])) {
    const left = off - 1;
    if (left < 0 || !word.test(text[left])) return null;
    off = left;
  }
  let start = off;
  while (start > 0 && word.test(text[start - 1])) start--;
  let end = off;
  while (end < text.length && word.test(text[end])) end++;
  return { start, end, name: text.slice(start, end) };
}
function occurrences(text, name) {
  const out = [];
  const escaped = name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  const re = new RegExp('\\b' + escaped + '\\b', 'g');
  let m;
  while ((m = re.exec(text))) out.push({ start: m.index, end: m.index + name.length });
  return out;
}
function locationsFor(ident, includeDeclaration, originUri) {
  const out = [];
  for (const [uri, text] of docs) {
    const occ = occurrences(text, ident.name);
    for (let i = 0; i < occ.length; i++) {
      if (!includeDeclaration && uri === originUri && i === 0) continue;
      out.push({ uri, range: { start: posAt(text, occ[i].start), end: posAt(text, occ[i].end) } });
    }
  }
  return out;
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
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, renameProvider: true, referencesProvider: true, codeActionProvider: true } } });
    } else if (msg.method === 'textDocument/didOpen') {
      const td = msg.params.textDocument;
      docs.set(td.uri, td.text);
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: td.uri, version: td.version, diagnostics: diagsFor(td.text) } });
    } else if (msg.method === 'textDocument/didChange') {
      const td = msg.params.textDocument;
      const text = msg.params.contentChanges && msg.params.contentChanges[0] ? msg.params.contentChanges[0].text : '';
      docs.set(td.uri, text);
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: td.uri, version: td.version, diagnostics: diagsFor(text) } });
    } else if (msg.method === 'textDocument/rename') {
      const uri = msg.params.textDocument.uri;
      const text = docs.get(uri) || '';
      const ident = identAt(text, msg.params.position);
      if (!ident) {
        send({ jsonrpc: '2.0', id: msg.id, error: { message: 'no symbol at position' } });
      } else {
        const documentChanges = [];
        for (const [docUri, docText] of docs) {
          const occ = occurrences(docText, ident.name);
          if (!occ.length) continue;
          documentChanges.push({
            textDocument: { uri: docUri, version: 2 },
            edits: occ.map((o) => ({ range: { start: posAt(docText, o.start), end: posAt(docText, o.end) }, newText: msg.params.newName })),
          });
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { documentChanges } });
      }
    } else if (msg.method === 'textDocument/references') {
      const uri = msg.params.textDocument.uri;
      const text = docs.get(uri) || '';
      const ident = identAt(text, msg.params.position);
      const includeDeclaration = !msg.params.context || msg.params.context.includeDeclaration !== false;
      send({ jsonrpc: '2.0', id: msg.id, result: ident ? locationsFor(ident, includeDeclaration, uri) : [] });
    } else if (msg.method === 'textDocument/codeAction') {
      send({ jsonrpc: '2.0', id: msg.id, result: [
        { title: 'Fix it', kind: 'quickfix', isPreferred: true },
        { title: 'Organize imports', kind: 'source.organizeImports' },
      ] });
    }
  }
});
`;

const fakePath = path.join(tmpDir, "fake-lsp.js");
fs.writeFileSync(fakePath, fakeScript, "utf8");

function setConfig(obj) {
  fs.writeFileSync(path.join(cfgDir, "config.json"), JSON.stringify(obj), "utf8");
}

function enableFake() {
  const cfg = {};
  for (const id of Object.keys(lsp.DEFAULT_LSP)) cfg[id] = { disabled: true };
  cfg.fake = { command: ["node", fakePath], extensions: [".fake"] };
  setConfig({ lsp: cfg });
}

function tmpFile(name, content) {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, content, "utf8");
  return p;
}

beforeEach(() => {
  try { fs.rmSync(path.join(cfgDir, "config.json"), { force: true }); } catch {}
});

afterAll(() => {
  lsp.shutdownAll();
  try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  delete process.env.LOOM_CONFIG_DIR;
});

test("lsp: disabled by default and autoVerify is a no-op", async () => {
  expect(lsp.findServerForExt(".fake").found).toBe(false);
  expect(await lsp.autoVerify(path.join(tmpDir, "none.fake"))).toBe("");
});

test("formatDiagnosticNote: clean marker, error/warning lines, caps", () => {
  expect(lsp.formatDiagnosticNote({ ok: true, fresh: true, id: "fake", diagnostics: [] })).toBe("\n[lsp fake: clean]");
  expect(lsp.formatDiagnosticNote({ ok: true, fresh: false, id: "fake", diagnostics: [] })).toBe("");
  const note = lsp.formatDiagnosticNote({
    ok: true,
    fresh: true,
    id: "fake",
    diagnostics: [
      { severity: "error", line: 2, character: 4, source: "ts", message: "boom" },
      { severity: "warning", line: 3, character: 1, source: "ts", message: "hmm" },
    ],
  });
  expect(note).toContain("[lsp fake: 1 error(s), 1 warning(s)]");
  expect(note).toContain("E 3:5 [ts] boom");
  expect(note).toContain("W 4:2 [ts] hmm");
  const many = Array.from({ length: 20 }, (_, i) => ({ severity: "error", line: i, character: 0, source: "x", message: "m" }));
  const capped = lsp.formatDiagnosticNote({ ok: true, fresh: true, id: "fake", diagnostics: many });
  expect(capped).toContain("... 10 more");
});

test("checkFile: opens, publishes diagnostics, and refreshes after didChange", async () => {
  enableFake();
  const p = tmpFile("check.fake", "ok");
  const first = await lsp.checkFile(p, { timeoutMs: 2000 });
  expect(first.ok).toBe(true);
  expect(first.id).toBe("fake");
  expect(first.fresh).toBe(true);
  expect(first.diagnostics).toHaveLength(0);

  fs.writeFileSync(p, "BAD", "utf8");
  const second = await lsp.checkFile(p, { timeoutMs: 2000 });
  expect(second.ok).toBe(true);
  expect(second.fresh).toBe(true);
  expect(second.diagnostics).toHaveLength(1);
  expect(second.diagnostics[0].message).toBe("bad token");
  expect(second.diagnostics[0].severity).toBe("error");
  expect(second.diagnostics[0].line).toBe(0);
  expect(second.diagnostics[0].character).toBe(0);
});

test("autoVerify: appends errors and then a clean marker", async () => {
  enableFake();
  const p = tmpFile("auto.fake", "BAD");
  const note = await lsp.autoVerify(p);
  expect(note).toContain("[lsp fake: 1 error(s), 0 warning(s)]");
  expect(note).toContain("E 1:1 [fake] bad token");

  fs.writeFileSync(p, "ok", "utf8");
  expect(await lsp.autoVerify(p)).toBe("\n[lsp fake: clean]");
});

test("applyTextEdits: CRLF line endings, UTF-16 columns, and overlap rejection", () => {
  const text = "alpha\r\nconst x = '😀 target';\r\nend\r\n";
  const emoji = text.indexOf("😀");
  expect(emoji).toBeGreaterThan(0);
  const targetStart = text.indexOf("target");
  const lineStart = text.indexOf("const");
  const startChar = targetStart - lineStart;
  const endChar = startChar + "target".length;
  expect(lsp.pathToUri("C:/tmp/a.js")).toBe("file:///C:/tmp/a.js");
  expect(lsp.uriToPath(lsp.pathToUri(path.join(tmpDir, "a.js")))).toBe(path.resolve(path.join(tmpDir, "a.js")));

  const res = lsp.applyTextEdits(text, [
    { range: { start: { line: 1, character: startChar }, end: { line: 1, character: endChar } }, newText: "changed" },
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: "ALPHA" },
  ]);
  expect(res.ok).toBe(true);
  expect(res.applied).toBe(2);
  expect(res.content).toBe("ALPHA\r\nconst x = '😀 changed';\r\nend\r\n");

  const overlap = lsp.applyTextEdits(text, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: "X" },
    { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }, newText: "Y" },
  ]);
  expect(overlap.ok).toBe(false);
  expect(overlap.error).toContain("overlapping");
});

test("applyWorkspaceEdit: dry run, root guard, rollback-safe validation, resource op rejection", () => {
  const p = tmpFile("workspace-edit.fake", "const oldName = 1;\n");
  const edit = {
    changes: {
      [lsp.pathToUri(p)]: [
        { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 13 } }, newText: "newName" },
      ],
    },
  };
  const preview = lsp.applyWorkspaceEdit(edit, { root: tmpDir, dryRun: true });
  expect(preview.ok).toBe(true);
  expect(preview.dryRun).toBe(true);
  expect(preview.edits).toBe(1);
  expect(preview.changedFiles).toEqual([path.resolve(p)]);
  expect(fs.readFileSync(p, "utf8")).toBe("const oldName = 1;\n");

  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), "loom-lsp-other-"));
  try {
    const blocked = lsp.applyWorkspaceEdit(edit, { root: otherRoot });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("outside root");
  } finally {
    try { fs.rmSync(otherRoot, { recursive: true, force: true }); } catch {}
  }

  const resource = lsp.applyWorkspaceEdit({ documentChanges: [{ kind: "delete", uri: lsp.pathToUri(p) }] }, { root: tmpDir });
  expect(resource.ok).toBe(false);
  expect(resource.error).toContain("unsupported resource operation");

  const overlap = lsp.applyWorkspaceEdit({
    changes: {
      [lsp.pathToUri(p)]: [
        { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } }, newText: "A" },
        { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 13 } }, newText: "B" },
      ],
    },
  }, { root: tmpDir });
  expect(overlap.ok).toBe(false);
  expect(overlap.error).toContain("overlapping");
  expect(fs.readFileSync(p, "utf8")).toBe("const oldName = 1;\n");

  const applied = lsp.applyWorkspaceEdit(edit, { root: tmpDir });
  expect(applied.ok).toBe(true);
  expect(applied.edits).toBe(1);
  expect(fs.readFileSync(p, "utf8")).toBe("const newName = 1;\n");
});

test("renameSymbol + findReferences + getCodeActions over a fake LSP server", async () => {
  enableFake();
  const a = tmpFile("rename-a.fake", "const oldRenameSymbol = 1;\nconsole.log(oldRenameSymbol);\n");
  const b = tmpFile("rename-b.fake", "const b = oldRenameSymbol + oldRenameSymbol;\n");
  expect((await lsp.checkFile(a, { timeoutMs: 2000 })).ok).toBe(true);
  expect((await lsp.checkFile(b, { timeoutMs: 2000 })).ok).toBe(true);

  const preview = await lsp.renameSymbol(a, 0, 6, "freshName", { dryRun: true, root: tmpDir });
  expect(preview.ok).toBe(true);
  expect(preview.dryRun).toBe(true);
  expect(preview.changedFiles.length).toBe(2);
  expect(preview.edits).toBe(4);
  expect(lsp.formatRenameResult(preview, tmpDir)).toContain("Rename preview");
  expect(fs.readFileSync(a, "utf8")).toContain("oldRenameSymbol");

  const applied = await lsp.renameSymbol(a, 0, 6, "freshName", { root: tmpDir });
  expect(applied.ok).toBe(true);
  expect(applied.dryRun).toBe(false);
  expect(fs.readFileSync(a, "utf8")).toBe("const freshName = 1;\nconsole.log(freshName);\n");
  expect(fs.readFileSync(b, "utf8")).toBe("const b = freshName + freshName;\n");
  expect(lsp.formatRenameResult(applied, tmpDir)).toContain("rename-a.fake");

  const refs = await lsp.findReferences(a, 0, 7, { includeDeclaration: true });
  expect(refs.ok).toBe(true);
  expect(refs.count).toBe(4);
  expect(refs.locations.map((x) => path.basename(x.file)).sort()).toEqual(["rename-a.fake", "rename-a.fake", "rename-b.fake", "rename-b.fake"]);
  const noDecl = await lsp.findReferences(a, 0, 7, { includeDeclaration: false });
  expect(noDecl.count).toBe(3);
  expect(lsp.formatReferencesResult(refs, tmpDir)).toContain("rename-a.fake:1:7");
  expect(lsp.formatReferencesResult({ ok: true, locations: [], count: 0 })).toBe("No references found.");

  const actions = await lsp.getCodeActions(a, { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } });
  expect(actions.ok).toBe(true);
  expect(actions.actions.length).toBe(2);
  const actionText = lsp.formatCodeActionsResult(actions);
  expect(actionText).toContain("Fix it [quickfix] (preferred)");
  expect(actionText).toContain("Organize imports");

  const missing = await lsp.renameSymbol(a, 0, 6, "   ", { root: tmpDir });
  expect(missing.ok).toBe(false);
  expect(missing.error).toContain("newName");

  const tools = require("../tools/index.js");
  const toolPreview = await tools.executeTool("lsp", {
    filePath: a, action: "rename", line: 1, character: 7, newName: "viaTool", apply: false,
  }, "build", { cwd: tmpDir });
  expect(toolPreview.error).toBeUndefined();
  expect(String(toolPreview.result)).toContain("Rename preview");
  const toolApplied = await tools.executeTool("lsp", {
    filePath: a, action: "rename", line: 1, character: 7, newName: "viaTool",
  }, "build", { cwd: tmpDir });
  expect(toolApplied.error).toBeUndefined();
  expect(fs.readFileSync(a, "utf8")).toContain("const viaTool = 1;");
  const toolRefs = await tools.executeTool("lsp", {
    filePath: a, action: "references", line: 1, character: 7,
  }, "build", { cwd: tmpDir });
  expect(toolRefs.error).toBeUndefined();
  expect(String(toolRefs.result)).toContain("References (");
  const toolActions = await tools.executeTool("lsp", {
    filePath: a, action: "code_actions", line: 1, character: 1,
  }, "build", { cwd: tmpDir });
  expect(String(toolActions.result)).toContain("Code actions (2)");
  const badPos = await tools.executeTool("lsp", {
    filePath: a, action: "rename", line: 0, character: 0, newName: "x",
  }, "build", { cwd: tmpDir });
  expect(badPos.error).toContain("1-based");
});
