// Unit tests for worktree isolation (src/core/worktree.js).
// Runs with:  bun test src/core/worktree.test.js
process.env.LOOM_MCP_NO_WARM = "1";
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, setDefaultTimeout } from "bun:test";
import os from "os";
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

const worktree = require("./worktree.js");
setDefaultTimeout(30000);

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error("git " + args.join(" ") + " failed: " + (res.stderr || res.stdout));
  }
  return String(res.stdout || "").trim();
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-wt-"));
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Loom Test"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  git(dir, ["add", "a.txt"]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test("worktree: isolates edits, saves a patch, and cleans up", () => {
  const dir = makeRepo();
  try {
    const created = worktree.createWorktree({ cwd: dir, id: "one" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(fs.existsSync(created.path)).toBe(true);
    expect(created.branch).toBe("loom/wt-one");

    fs.writeFileSync(path.join(created.path, "a.txt"), "two\n");
    fs.writeFileSync(path.join(created.path, "b.txt"), "new\n");

    const result = worktree.finishWorktree(created, "one");
    expect(result.patch).toContain("+two");
    expect(result.patch).toContain("+new");
    expect(result.files.some((f) => f.includes("a.txt"))).toBe(true);
    expect(result.files.some((f) => f.includes("b.txt"))).toBe(true);
    expect(result.patchPath).not.toBe("");
    expect(fs.existsSync(result.patchPath)).toBe(true);
    expect(fs.existsSync(created.path)).toBe(false);
    expect(git(dir, ["branch", "--list", "loom/wt-one"])).toBe("");

    // The main checkout is untouched until the patch is applied.
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("one\n");
    git(dir, ["apply", "--3way", result.patchPath]);
    expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("two\n");
    expect(fs.readFileSync(path.join(dir, "b.txt"), "utf8")).toBe("new\n");
  } finally {
    cleanup(dir);
  }
});

test("worktree: captures changes committed inside the worktree", () => {
  const dir = makeRepo();
  try {
    const created = worktree.createWorktree({ cwd: dir, id: "committed" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    fs.writeFileSync(path.join(created.path, "a.txt"), "three\n");
    git(created.path, ["add", "a.txt"]);
    git(created.path, ["commit", "-m", "child change"]);

    const result = worktree.finishWorktree(created, "committed");
    expect(result.patch).toContain("+three");
    expect(result.files.some((f) => f.includes("a.txt"))).toBe(true);
  } finally {
    cleanup(dir);
  }
});

test("worktree: no changes produces an empty patch", () => {
  const dir = makeRepo();
  try {
    const created = worktree.createWorktree({ cwd: dir, id: "empty" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const result = worktree.finishWorktree(created, "empty");
    expect(result.patch).toBe("");
    expect(result.files).toEqual([]);
    expect(result.patchPath).toBe("");
  } finally {
    cleanup(dir);
  }
});

test("worktree: non-git directory reports a clear error", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-wt-nogit-"));
  try {
    const created = worktree.createWorktree({ cwd: dir, id: "nope" });
    expect(created.ok).toBe(false);
    if (!created.ok) expect(created.error).toContain("Not a git repository");
  } finally {
    cleanup(dir);
  }
});
