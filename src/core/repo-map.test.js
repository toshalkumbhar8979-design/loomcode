import { test, expect, afterAll } from "bun:test";
import os from "os";
import fs from "fs";
import path from "path";

const { buildRepoMap, extractSymbols } = require("./repo-map.js");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-repo-map-"));
afterAll(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function project(name, files) {
  const root = path.join(tmpDir, name);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return root;
}

test("extractSymbols: recognizes common languages", () => {
  expect(extractSymbols("export function login() {}\nexport class TokenStore {}\nconst handler = () => {};", ".js", 10).map((s) => s.name)).toEqual(["login", "TokenStore", "handler"]);
  expect(extractSymbols("class Store:\n    pass\ndef load():\n    pass", ".py", 10).map((s) => s.name)).toEqual(["Store", "load"]);
  expect(extractSymbols("func (s *Server) Start() {}\ntype Config struct {}", ".go", 10).map((s) => s.name)).toEqual(["Start", "Config"]);
  expect(extractSymbols("pub fn run() {}\npub struct State;", ".rs", 10).map((s) => s.name)).toEqual(["run", "State"]);
});

test("buildRepoMap: lists source and config files, skips ignored dirs", () => {
  const root = project("basic", {
    "src/auth.js": "export function login() {}\nexport class TokenStore {}\n",
    "src/db.js": "export const query = () => {};\n",
    "test/auth.test.js": "export function testLogin() {}\n",
    "node_modules/pkg/index.js": "export function ignored() {}\n",
    "dist/bundle.js": "export function bundled() {}\n",
    "package.json": "{}",
    "README.md": "# demo\n",
  });
  const out = buildRepoMap(root);
  expect(out).toContain("src/auth.js");
  expect(out).toContain("L1 function login");
  expect(out).toContain("L2 class TokenStore");
  expect(out).toContain("package.json");
  expect(out).not.toContain("node_modules");
  expect(out).not.toContain("dist/bundle.js");
});

test("buildRepoMap: query ranks matching symbols and paths", () => {
  const root = project("query", {
    "src/auth.js": "export function login() {}\nexport class TokenStore {}\n",
    "src/db.js": "export const query = () => {};\n",
    "test/auth.test.js": "export function testLogin() {}\n",
  });
  const token = buildRepoMap(root, { query: "token" });
  expect(token.split("\n")[1]).toBe("src/auth.js");
  expect(token).toContain("L2 class TokenStore");
  const query = buildRepoMap(root, { query: "query" });
  expect(query.split("\n")[1]).toBe("src/db.js");
});

test("buildRepoMap: refreshes symbols when a file changes", () => {
  const root = project("refresh", { "src/auth.js": "export function login() {}\n" });
  expect(buildRepoMap(root, { query: "login" })).toContain("login");
  fs.writeFileSync(path.join(root, "src", "auth.js"), "export function refreshToken() {}\n", "utf8");
  const out = buildRepoMap(root, { query: "refreshToken" });
  expect(out).toContain("refreshToken");
  expect(out).not.toContain("login");
});

test("buildRepoMap: respects maxFiles", () => {
  const root = project("cap", {
    "src/a.js": "export const a = 1;\n",
    "src/b.js": "export const b = 2;\n",
    "src/c.js": "export const c = 3;\n",
  });
  const out = buildRepoMap(root, { maxFiles: 2 });
  expect(out).toContain("showing 2 of 3 files");
});
