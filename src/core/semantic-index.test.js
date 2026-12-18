// Unit tests for local semantic code search (src/core/semantic-index.js).
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, afterAll } from "bun:test";
import os from "os";
import fs from "fs";
import path from "path";

const semantic = require("./semantic-index.js");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "loom-semantic-"));
let caseSeq = 0;

function makeWorkspace(files) {
  const dir = path.join(tmpRoot, "case-" + (++caseSeq));
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

afterAll(() => {
  semantic.clearSemanticCache();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

test("tokenize: identifier splitting, stop words, plural stemming, concepts", () => {
  const tokens = semantic.tokenize("refreshAccessToken for the users in AuthenticationManager");
  expect(tokens).toContain("refresh");
  expect(tokens).toContain("access");
  expect(tokens).toContain("token");
  expect(tokens).toContain("manager");
  expect(tokens).toContain("user");
  expect(tokens).toContain("~auth");
  expect(tokens).not.toContain("for");
  expect(tokens).not.toContain("the");
});

test("buildIndex: indexes source/docs, skips node_modules and .loom cache, persists", () => {
  const root = makeWorkspace({
    "src/auth.js": "export function loginUser(name, password) {\n  return checkPassword(name, password);\n}\n",
    "src/billing.js": "export function chargeCard(card, cents) {\n  return gateway.charge(card, cents);\n}\n",
    "README.md": "# Accounts\nLogin and billing documentation for customers.\n",
    "node_modules/pkg/index.js": "export function zebraSecretAuthentication() { return 42; }\n",
  });
  const { index, stats } = semantic.buildIndex(root);
  expect(stats.files).toBe(3);
  expect(stats.indexed).toBe(3);
  expect(stats.reused).toBe(0);
  expect(stats.chunks).toBeGreaterThan(0);
  expect(stats.persisted).toBe(true);
  expect(Object.keys(index.files).sort()).toEqual(["README.md", "src/auth.js", "src/billing.js"]);
  const indexFile = semantic.indexPathFor(root);
  expect(fs.existsSync(indexFile)).toBe(true);
  const onDisk = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  expect(onDisk.version).toBe(semantic.INDEX_VERSION);
  expect(Object.keys(onDisk.files)).toHaveLength(3);

  const again = semantic.buildIndex(root);
  expect(again.stats.indexed).toBe(0);
  expect(again.stats.reused).toBe(3);
  expect(again.stats.rebuilt).toBe(false);
  expect(again.stats.persisted).toBe(false);
});

test("searchSemanticIndex: conceptual query ranks auth code and returns snippets", () => {
  const root = makeWorkspace({
    "src/auth.js": "export function loginUser(name, password) {\n  const token = issueToken(name);\n  return verifyPassword(password) ? token : null;\n}\n",
    "src/billing.js": "export function chargeCard(card, cents) {\n  return gateway.charge(card, cents);\n}\n",
    "docs/guide.md": "How customers update their billing address and invoices.\n",
  });
  const res = semantic.searchSemanticIndex(root, "authenticate user credentials", { limit: 3 });
  expect(res.results.length).toBeGreaterThan(0);
  expect(res.results[0].file).toBe("src/auth.js");
  expect(res.results[0].start).toBeGreaterThanOrEqual(1);
  expect(res.results[0].end).toBeGreaterThanOrEqual(res.results[0].start);
  expect(res.results[0].score).toBeGreaterThan(0);
  expect(res.results[0].snippet).toContain("loginUser");
  expect(res.stats.files).toBe(3);
});

test("searchSemanticIndex: camelCase/identifier query finds matching symbol", () => {
  const root = makeWorkspace({
    "src/session.js": "export function refreshAccessToken(session) {\n  return fetchNewToken(session.refresh);\n}\n",
    "src/math.js": "export function addNumbers(a, b) { return a + b; }\n",
  });
  const res = semantic.searchSemanticIndex(root, "refresh access token", { limit: 5 });
  expect(res.results[0].file).toBe("src/session.js");
  expect(res.results[0].snippet).toContain("refreshAccessToken");
});

test("searchSemanticIndex: deleted and edited files update incrementally", () => {
  const root = makeWorkspace({
    "src/billing.js": "export function chargeCard(card) { return card; }\n",
    "src/auth.js": "export function loginUser() { return true; }\n",
    "src/search.js": "export function findUsersByName(query) { return query; }\n",
  });
  const first = semantic.buildIndex(root);
  expect(first.stats.files).toBe(3);

  fs.rmSync(path.join(root, "src", "billing.js"));
  fs.writeFileSync(path.join(root, "src", "auth.js"), "export function loginUser() { return 'changed'; }\n", "utf8");
  fs.writeFileSync(path.join(root, "src", "upload.js"), "export function uploadAvatar(file) { return file; }\n", "utf8");

  const second = semantic.buildIndex(root);
  expect(second.stats.files).toBe(3);
  expect(second.stats.indexed).toBe(2);
  expect(second.stats.reused).toBe(1);
  expect(second.stats.removed).toBe(1);
  expect(second.stats.rebuilt).toBe(true);
  expect(second.stats.persisted).toBe(true);
  expect(second.index.files["src/billing.js"]).toBeUndefined();
  expect(second.index.files["src/upload.js"]).toBeDefined();

  const billing = semantic.searchSemanticIndex(root, "charge credit card", { limit: 5 });
  expect(billing.results.some((r) => r.file === "src/billing.js")).toBe(false);
  const upload = semantic.searchSemanticIndex(root, "upload avatar file", { limit: 5 });
  expect(upload.results.some((r) => r.file === "src/upload.js")).toBe(true);
});

test("buildIndex: reloads persisted index after memory cache clear", () => {
  const root = makeWorkspace({
    "src/cache.js": "export function memoizeValue(key, value) { cache.set(key, value); }\n",
  });
  semantic.buildIndex(root);
  semantic.clearSemanticCache(root);
  const reloaded = semantic.buildIndex(root);
  expect(reloaded.stats.reused).toBe(1);
  expect(reloaded.stats.indexed).toBe(0);
  expect(reloaded.stats.rebuilt).toBe(false);
  const res = semantic.searchSemanticIndex(root, "memoize cache value", { limit: 3 });
  expect(res.results[0].file).toBe("src/cache.js");
});

test("buildIndex: recovers from a corrupt index file and ignores node_modules secrets", () => {
  const root = makeWorkspace({
    "src/app.js": "export function renderDashboard() { return 'ok'; }\n",
    "node_modules/evil/index.js": "export const zebraQuasarSecret = 'hidden';\n",
  });
  const indexFile = semantic.indexPathFor(root);
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  fs.writeFileSync(indexFile, "{not json", "utf8");
  semantic.clearSemanticCache(root);
  const built = semantic.buildIndex(root);
  expect(built.stats.files).toBe(1);
  expect(built.stats.indexed).toBe(1);
  expect(built.stats.persisted).toBe(true);
  expect(JSON.parse(fs.readFileSync(indexFile, "utf8")).version).toBe(semantic.INDEX_VERSION);
  const secret = semantic.searchSemanticIndex(root, "zebra quasar secret", { limit: 5 });
  expect(secret.results).toHaveLength(0);
});

test("searchSemanticIndex: empty query returns no matches and formatted output is bounded", () => {
  const root = makeWorkspace({
    "src/a.js": "export function alphaFunction() { return 1; }\n",
  });
  const empty = semantic.searchSemanticIndex(root, "the and for", { limit: 5 });
  expect(empty.results).toHaveLength(0);
  const text = semantic.semanticSearch(root, "alpha function", { limit: 1 });
  expect(text).toContain("Semantic search: 1 result(s)");
  expect(text).toContain("src/a.js:");
  expect(text.length).toBeLessThanOrEqual(8000);
  expect(semantic.formatIndexStats(root, { force: true })).toContain("Semantic index:");
  expect(semantic.semanticSearch(path.join(root, "missing"), "x")).toContain("Semantic search failed");
});
