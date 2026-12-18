// Unit tests for the OpenCode-style permission layer (src/core/permissions.js).
// Runs with:  bun test src/core/permissions.test.js
import { test, expect } from "bun:test";
import path from "path";
import os from "os";

const {
  PermissionManager, DEFAULT_PERMISSIONS, TOOL_TO_PERMISSION,
  wildcardToRegExp, matchNode, expandHome, normPathArg,
  PERMISSION_PROFILES, PROFILE_NAMES, normalizeProfileName, profilesText,
} = require("./permissions.js");

function pm(config) {
  const p = new PermissionManager();
  p.loadConfig(config || {});
  return p;
}

test("defaults: most tools allow; bash allows normal commands, dangerous still ask; edit/task ask; .env read denied, .env.example ok", () => {
  const p = pm({});
  expect(p.resolve("glob", "src/**")).toBe("allow");
  expect(p.resolve("webfetch", "https://x.dev")).toBe("allow");
  expect(p.resolve("read", "/abs/env/.env")).toBe("deny");
  expect(p.resolve("read", "/abs/env/.env.local")).toBe("deny");
  expect(p.resolve("read", "/abs/env/.env.example")).toBe("allow");
  expect(p.resolve("read", "/abs/src/app.js")).toBe("allow");
  expect(p.resolve("edit", "/abs/src/app.js")).toBe("ask");
  expect(p.resolve("bash", "ls")).toBe("allow");
  expect(p.resolve("bash", "rm -rf /tmp/x")).toBe("ask");
  expect(p.resolve("task", "general")).toBe("ask");
});

test("config.permission string shorthand; object overrides; last-match-wins", () => {
  const p = pm({ permission: "allow" });
  expect(p.resolve("bash", "echo hi")).toBe("allow");
  expect(p.resolve("read", "/x/.env")).toBe("allow");
  // Safety heuristics still hold under a blanket allow.
  expect(p.resolve("bash", "rm -rf /")).toBe("ask");

  const p2 = pm({ permission: { bash: { "*": "allow", "*.sh": "deny" } } });
  expect(p2.resolve("bash", "echo hi")).toBe("allow");
  expect(p2.resolve("bash", "run.sh")).toBe("deny");

  const p3 = pm({ permission: { read: { "*": "allow", "**/.env": "deny", "**/.env.example": "allow" } } });
  expect(p3.resolve("read", "/a/b/.env")).toBe("deny");
  expect(p3.resolve("read", "/a/b/.env.example")).toBe("allow");
});

test("agent-scoped permission overrides the global tree", () => {
  const cfg = {
    permission: { bash: "deny" },
    agent: { builder: { permission: { bash: "allow" } } },
  };
  const p = pm(cfg);
  p.setAgent("builder");
  expect(p.resolve("bash", "anything")).toBe("allow");
  p.setAgent(null);
  expect(p.resolve("bash", "anything")).toBe("deny");
});

test("danger heuristics: bash ask even when a rule allows, exact session rule wins", () => {
  const p = pm({ permission: { bash: "allow" } });
  expect(p.resolve("bash", "rm -rf /tmp/x")).toBe("ask");
  p.setRule("rm -rf /tmp/x", "allow");
  expect(p.resolve("bash", "rm -rf /tmp/x")).toBe("allow");
  expect(p.resolve("bash", "rm -rf /tmp/y")).toBe("ask");
});

test("wildcards: * any run, ? one char, case-insensitive on win32", () => {
  expect(wildcardToRegExp("*.env").test(".env")).toBe(true);
  expect(wildcardToRegExp("*.env").test("a/b/.env")).toBe(true);
  expect(wildcardToRegExp("*.env").test(".env.example")).toBe(false);
  expect(wildcardToRegExp("a?c").test("abc")).toBe(true);
  expect(wildcardToRegExp("a?c").test("ac")).toBe(false);
});

test("expandHome and normPathArg", () => {
  const home = os.homedir();
  expect(expandHome("~/x", home)).toBe(path.join(home, "x"));
  expect(expandHome("$HOME/x", home)).toBe(path.join(home, "x"));
  expect(normPathArg("src/a.js", "C:/proj")).toBe("C:/proj/src/a.js");
  expect(normPathArg("C:\\proj\\a.js", "C:/proj")).toBe("C:/proj/a.js");
});

test("external_directory: inside cwd allow; outside asks unless pattern allows", () => {
  const p = pm({ permission: { external_directory: "ask" } });
  p.cwd = "C:/proj";
  expect(p.checkExternal("C:/proj/src/x.js")).toBe("allow");
  expect(p.checkExternal("C:/other/x.js")).toBe("ask");
  const p2 = pm({ permission: { external_directory: { "~/projects/personal/**": "allow" } } });
  expect(p2.checkExternal(path.join(os.homedir(), "projects", "personal", "x.js"))).toBe("allow");
  expect(p2.checkExternal("C:/nope/x.js")).toBe("ask");
});

test("permissionArg extracts the right argument per tool", () => {
  const p = pm({});
  expect(p.permissionArg("bash", { command: "ls -la" })).toBe("ls -la");
  expect(p.permissionArg("read", { filePath: "src/a.js" }, "C:/proj")).toBe("C:/proj/src/a.js");
  expect(p.permissionArg("repo_map", { path: "src" }, "C:/proj")).toBe("C:/proj/src");
  expect(p.permissionArg("tool_search", { query: "browser" })).toBe("browser");
  expect(p.permissionArg("edit", { filePath: "src/a.js" }, "C:/proj")).toBe("C:/proj/src/a.js");
  expect(p.permissionArg("task", { agent: "explore" })).toBe("explore");
  expect(p.permissionArg("skill", { id: "cad" })).toBe("cad");
  expect(p.permissionArg("skill", { name: "cad" })).toBe("cad");
  expect(p.permissionArg("websearch", { query: "hi" })).toBe("hi");
});

test("legacy check/checkRule/loadRules API unchanged", async () => {
  const p = pm({});
  p.loadRules({ "npm install -g foo": "allow" });
  expect(p.checkRule("npm install -g foo")).toBe("allow");
  expect(await p.check("npm install -g foo")).toBe("allow");
  expect(await p.check("echo hi")).toBe("allow");
  expect(await p.check("rm -rf /")).toBe("ask");
  p.clearRule("npm install -g foo");
  expect(p.checkRule("npm install -g foo")).toBe(null);
});

test("setAuto toggles the auto flag; task/skill/webfetch map to permission keys", () => {
  expect(TOOL_TO_PERMISSION.write).toBe("edit");
  expect(TOOL_TO_PERMISSION.repo_map).toBe("read");
  expect(TOOL_TO_PERMISSION.tool_search).toBe("read");
  expect(TOOL_TO_PERMISSION.todowrite).toBe(null);
  const p = pm({});
  expect(p.auto).toBe(false);
  p.setAuto(true);
  expect(p.auto).toBe(true);
});

test("resolveKey: doom_loop defaults to ask; config can allow/deny it", () => {
  const p = pm({});
  expect(p.resolveKey("doom_loop", "bash:...")).toBe("ask");
  const p2 = pm({ permission: { doom_loop: "deny" } });
  expect(p2.resolveKey("doom_loop", "bash:...")).toBe("deny");
  const p3 = pm({ permission: { external_directory: "allow" } });
  expect(p3.resolveKey("external_directory", "C:/elsewhere")).toBe("allow");
});

// ─── v1.5.0: MCP tool gate + todoread mapping ───

test("mcp__* tools default to ask; patterns can allow one server/tool", () => {
  const p = pm({});
  // The session passes the FULL tool name as the pattern arg for mcp__* calls.
  expect(p.resolve("mcp__github__search_repos", "mcp__github__search_repos")).toBe("ask");
  expect(p.resolve("mcp__gmail__send_email", "mcp__gmail__send_email")).toBe("ask");
  // Precise allow: one server wildcard.
  const p2 = pm({ permission: { mcp: { "mcp__github__*": "allow" } } });
  expect(p2.resolve("mcp__github__search_repos", "mcp__github__search_repos")).toBe("allow");
  expect(p2.resolve("mcp__gmail__send_email", "mcp__gmail__send_email")).toBe("ask");
  // Exact tool allow + explicit deny.
  const p3 = pm({ permission: { mcp: { "mcp__fs__read_file": "allow", "mcp__fs__delete_*": "deny" } } });
  expect(p3.resolve("mcp__fs__read_file", "mcp__fs__read_file")).toBe("allow");
  expect(p3.resolve("mcp__fs__delete_all", "mcp__fs__delete_all")).toBe("deny");
});

test("todoread maps to read; tasks never prompts", () => {
  expect(TOOL_TO_PERMISSION.todoread).toBe("read");
  expect(TOOL_TO_PERMISSION.tasks).toBe(null);
  const p = pm({});
  expect(p.resolve("todoread", "/abs/anything.md")).toBe("allow");
});

// ─── namespaced saved rules ───

test("setRuleFor scopes saved rules by permission key", () => {
  const p = pm({ permission: { bash: "ask", edit: "ask", task: "ask" } });
  p.setRuleFor("bash", "explore", "allow");
  expect(p.getRuleFor("bash", "explore")).toBe("allow");
  expect(p.getRuleFor("task", "explore")).toBe(null);
  expect(p.resolve("bash", "explore")).toBe("allow");
  expect(p.resolve("task", "explore")).toBe("ask");
  // A command rule must not become a path rule for edit.
  p.setRuleFor("bash", "src/app.js", "allow");
  expect(p.resolve("edit", "src/app.js")).toBe("ask");
  expect(p.resolve("bash", "src/app.js")).toBe("allow");
});

test("legacy flat rules still resolve for bash, but do not leak into another tool", () => {
  const p = pm({ permission: { bash: "ask", edit: "ask" } });
  p.setRule("echo hi", "allow");
  expect(p.resolve("bash", "echo hi")).toBe("allow");
  expect(p.getRuleFor("bash", "echo hi")).toBe("allow");
  expect(p.getRuleFor("edit", "echo hi")).toBe(null);
  expect(p.resolve("edit", "echo hi")).toBe("ask");
});

test("resolveKey honors saved namespaced doom_loop and external_directory rules", () => {
  const p = pm({});
  expect(p.resolveKey("doom_loop", "bash:...")).toBe("ask");
  p.setRuleFor("doom_loop", "bash:...", "allow");
  expect(p.resolveKey("doom_loop", "bash:...")).toBe("allow");
  expect(p.resolveKey("doom_loop", "bash:other")).toBe("ask");
  p.setRuleFor("external_directory", "C:/outside", "deny");
  expect(p.resolveKey("external_directory", "C:/outside")).toBe("deny");
  p.setRuleFor("external_directory", "C:/other/x.js", "allow");
  p.cwd = "C:/proj";
  expect(p.checkExternal("C:/other/x.js")).toBe("allow");
});

test("getDangerLabel only labels actual risky commands", () => {
  const p = pm({});
  expect(p.getDangerLabel("rm -rf build")).toContain("recursive force delete");
  expect(p.getDangerLabel("echo hi")).toBe(null);
});
// Named permission profiles

test("profiles: defaults to balanced, aliases normalize, unknown falls back safely", () => {
  const p = new PermissionManager();
  expect(p.getProfile()).toBe("balanced");
  expect(PROFILE_NAMES).toEqual(["read-only", "balanced", "strict", "full"]);
  expect(PERMISSION_PROFILES.balanced.tree).toBe(null);
  expect(normalizeProfileName("readonly")).toBe("read-only");
  expect(normalizeProfileName("READ-ONLY")).toBe("read-only");
  expect(normalizeProfileName("default")).toBe("balanced");
  expect(normalizeProfileName("safe")).toBe("strict");
  expect(normalizeProfileName("unrestricted")).toBe("full");
  expect(normalizeProfileName("read only")).toBe("read-only");
  expect(normalizeProfileName("nope")).toBe(null);

  expect(pm({ permissionProfile: "safe" }).getProfile()).toBe("strict");
  expect(pm({ permissionProfile: "bogus" }).getProfile()).toBe("balanced");

  const p2 = pm({});
  expect(p2.setProfile("nope")).toBe(null);
  expect(p2.getProfile()).toBe("balanced");
  expect(p2.setProfile("full")).toEqual({ profile: "full", previous: "balanced", changed: true });
  expect(p2.setProfile("trusted")).toEqual({ profile: "full", previous: "full", changed: false });

  const text = profilesText("strict");
  expect(text).toContain("* strict");
  expect(text).toContain("read-only");
  expect(text).toContain("Current profile: strict");
});

test("read-only profile allows research/read-only tools and denies mutations", () => {
  const p = pm({ permissionProfile: "read-only" });
  expect(p.getProfile()).toBe("read-only");
  expect(p.resolve("read", "/proj/src/a.js")).toBe("allow");
  expect(p.resolve("read", "/proj/.env")).toBe("deny");
  expect(p.resolve("read", "/proj/.env.example")).toBe("allow");
  expect(p.resolve("glob", "src/**")).toBe("allow");
  expect(p.resolve("grep", "TODO")).toBe("allow");
  expect(p.resolve("semantic_search", "src/a.js")).toBe("allow");
  expect(p.resolve("lsp", "/proj/src/a.js")).toBe("allow");
  expect(p.resolve("webfetch", "https://example.test")).toBe("allow");
  expect(p.resolve("websearch", "docs")).toBe("allow");
  expect(p.resolve("browser", "navigate https://example.test")).toBe("allow");
  expect(p.resolve("browser", "click #submit")).toBe("deny");
  expect(p.resolve("bash", "ls")).toBe("deny");
  expect(p.resolve("edit", "/proj/src/a.js")).toBe("deny");
  expect(p.resolve("write", "/proj/src/a.js")).toBe("deny");
  expect(p.resolve("task", "general")).toBe("deny");
  expect(p.resolve("mcp__github__search", "mcp__github__search")).toBe("deny");
  expect(p.resolve("plugin__x__tool", "plugin__x__tool")).toBe("deny");
  expect(p.resolve("question", "Which one?")).toBe("ask");
  expect(p.resolveKey("doom_loop", "bash:...")).toBe("deny");
  p.cwd = "C:/proj";
  expect(p.checkExternal("C:/outside/x.js")).toBe("deny");
});

test("strict profile asks before side effects, denies doom loops, allows read-only tools", () => {
  const p = pm({ permissionProfile: "strict" });
  expect(p.resolve("read", "/proj/src/a.js")).toBe("allow");
  expect(p.resolve("read", "/proj/.env")).toBe("deny");
  expect(p.resolve("glob", "src/**")).toBe("allow");
  expect(p.resolve("grep", "TODO")).toBe("allow");
  expect(p.resolve("lsp", "/proj/src/a.js")).toBe("allow");
  expect(p.resolve("bash", "ls")).toBe("ask");
  expect(p.resolve("edit", "/proj/src/a.js")).toBe("ask");
  expect(p.resolve("websearch", "docs")).toBe("ask");
  expect(p.resolve("webfetch", "https://example.test")).toBe("ask");
  expect(p.resolve("task", "general")).toBe("ask");
  expect(p.resolve("skill", "cad")).toBe("ask");
  expect(p.resolve("mcp__github__search", "mcp__github__search")).toBe("ask");
  expect(p.resolve("browser", "navigate https://example.test")).toBe("allow");
  expect(p.resolve("browser", "click #submit")).toBe("ask");
  expect(p.resolve("question", "Which one?")).toBe("ask");
  expect(p.resolveKey("doom_loop", "bash:...")).toBe("deny");
  expect(p.resolveKey("external_directory", "C:/outside/x.js")).toBe("ask");
});

test("full profile allows tools and external paths but keeps dangerous bash safety and question ask", () => {
  const p = pm({ permissionProfile: "full" });
  expect(p.resolve("bash", "ls")).toBe("allow");
  expect(p.resolve("bash", "rm -rf /tmp/x")).toBe("ask");
  expect(p.resolve("edit", "/proj/src/a.js")).toBe("allow");
  expect(p.resolve("write", "/proj/src/a.js")).toBe("allow");
  expect(p.resolve("read", "/proj/.env")).toBe("allow");
  expect(p.resolve("task", "general")).toBe("allow");
  expect(p.resolve("skill", "cad")).toBe("allow");
  expect(p.resolve("mcp__github__search", "mcp__github__search")).toBe("allow");
  expect(p.resolve("browser", "click #submit")).toBe("allow");
  expect(p.resolve("question", "Which one?")).toBe("ask");
  expect(p.resolveKey("doom_loop", "bash:...")).toBe("allow");
  expect(p.resolveKey("external_directory", "C:/outside/x.js")).toBe("allow");
});

test("custom config and saved session/agent rules override profiles with expected precedence", () => {
  const p = pm({ permissionProfile: "read-only", permission: { bash: "allow", edit: { "src/**": "allow" } } });
  expect(p.resolveDetailed("bash", "echo hi")).toEqual({ action: "allow", source: "config" });
  expect(p.resolveDetailed("bash", "rm -rf /tmp/x")).toEqual({ action: "ask", source: "safety" });
  expect(p.resolveDetailed("edit", "src/a.js")).toEqual({ action: "allow", source: "config" });
  expect(p.resolveDetailed("edit", "secret.js")).toEqual({ action: "deny", source: "profile" });

  p.setRuleFor("bash", "echo hi", "deny");
  expect(p.resolveDetailed("bash", "echo hi")).toEqual({ action: "deny", source: "session-rule" });
  p.setRuleFor("bash", "rm -rf /tmp/x", "allow");
  expect(p.resolveDetailed("bash", "rm -rf /tmp/x")).toEqual({ action: "allow", source: "session-rule" });

  const pa = pm({
    permissionProfile: "read-only",
    agent: { builder: { permission: { bash: "allow" } } },
  });
  expect(pa.resolveDetailed("bash", "ls")).toEqual({ action: "deny", source: "profile" });
  pa.setAgent("builder");
  expect(pa.resolveDetailed("bash", "ls")).toEqual({ action: "allow", source: "agent" });
  pa.setAgent(null);
  expect(pa.resolveDetailed("bash", "ls")).toEqual({ action: "deny", source: "profile" });

  const pp = pm({ permissionProfile: "read-only", permission: { bash: { "ls*": "allow" } } });
  expect(pp.resolveDetailed("bash", "ls -la")).toEqual({ action: "allow", source: "config" });
  expect(pp.resolveDetailed("bash", "echo hi")).toEqual({ action: "deny", source: "profile" });
});
