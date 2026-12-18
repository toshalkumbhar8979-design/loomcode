import { test, expect } from "bun:test";
import gh from "./github-workflows.js";

function fakeRun(handler) {
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return handler(cmd, args, opts, calls.length);
  };
  run.calls = calls;
  return run;
}

test("parses issue and PR references including URLs, rejecting options", () => {
  expect(gh.parseIssueRef("#42")).toEqual({ number: 42, repo: "" });
  expect(gh.parseIssueRef("https://github.com/acme/app/issues/7")).toEqual({ number: 7, repo: "acme/app" });
  expect(gh.parsePrRef("https://github.com/acme/app/pull/9")).toEqual({ number: 9, repo: "acme/app" });
  expect(gh.parseIssueRef("-42")).toBe(null);
  expect(gh.parsePrRef("oops")).toBe(null);
});

test("fetchIssue runs gh issue view and normalizes fields", () => {
  const run = fakeRun(() => ({
    status: 0,
    stdout: JSON.stringify({
      number: 12, title: "Fix crash", body: "Steps", url: "https://github.com/acme/app/issues/12",
      author: { login: "dev" }, labels: [{ name: "bug" }, { name: "high" }],
    }),
    stderr: "",
  }));
  const res = gh.fetchIssue("#12", { run, repo: "acme/app" });
  expect(res.ok).toBe(true);
  expect(res.issue.number).toBe(12);
  expect(res.issue.labels).toEqual(["bug", "high"]);
  expect(run.calls[0].cmd).toBe("gh");
  expect(run.calls[0].args.slice(0, 4)).toEqual(["issue", "view", "--repo", "acme/app"]);
  expect(run.calls[0].args).toContain("12");
});

test("buildIssuePrPrompt includes issue context and branch workflow", () => {
  const prompt = gh.buildIssuePrPrompt({
    number: 5, title: "Add retries", body: "Retry failed requests", url: "https://github.com/a/b/issues/5",
    author: "alice", labels: ["enhancement"],
  });
  expect(prompt).toContain("issue #5");
  expect(prompt).toContain("loom/issue-5");
  expect(prompt).toContain("Add retries");
  expect(prompt).toContain("Retry failed requests");
  expect(prompt).toContain("Closes #5");
});

test("prepareIssueBranch refuses dirty trees and creates a branch when clean", () => {
  let dirty = true;
  const run = fakeRun((cmd, args) => {
    if (args[0] === "status") return { status: 0, stdout: dirty ? " M src/a.js\n" : "", stderr: "" };
    if (args[0] === "checkout" && args[1] === "-b") return { status: 0, stdout: "", stderr: "" };
    return { status: 1, stdout: "", stderr: "unexpected" };
  });
  const issue = { number: 8, title: "x", body: "", url: "", author: "", labels: [] };
  const blocked = gh.prepareIssueBranch(issue, { run });
  expect(blocked.ok).toBe(false);
  expect(blocked.error).toContain("uncommitted");
  dirty = false;
  const ok = gh.prepareIssueBranch(issue, { run });
  expect(ok).toEqual({ ok: true, branch: "loom/issue-8" });
  expect(run.calls.some((c) => c.args.join(" ") === "checkout -b loom/issue-8")).toBe(true);
});

test("commitAndPush stages, commits, and pushes", () => {
  const run = fakeRun((cmd, args) => {
    if (args[0] === "diff") return { status: 1, stdout: "", stderr: "" };
    if (args[0] === "rev-parse") return { status: 0, stdout: "abc123\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
  const res = gh.commitAndPush({ branch: "loom/issue-5", message: "fix: thing (#5)", run });
  expect(res).toEqual({ ok: true, commit: "abc123" });
  const seq = run.calls.map((c) => c.args[0]);
  expect(seq).toEqual(["add", "diff", "commit", "rev-parse", "push"]);
  expect(run.calls[4].args).toEqual(["push", "-u", "origin", "loom/issue-5"]);
});

test("createPullRequest returns the created PR URL", () => {
  const run = fakeRun(() => ({ status: 0, stdout: "https://github.com/acme/app/pull/44\n", stderr: "" }));
  const res = gh.createPullRequest(
    { number: 5, title: "Add retries", body: "", url: "", author: "", labels: [] },
    { run, branch: "loom/issue-5", base: "main" }
  );
  expect(res).toEqual({ ok: true, url: "https://github.com/acme/app/pull/44" });
  const args = run.calls[0].args;
  expect(args).toContain("--head");
  expect(args).toContain("--base");
  expect(args.join(" ")).toContain("Closes #5");
});

test("fetchPullRequest views metadata + diff and builds a review prompt", () => {
  const run = fakeRun((cmd, args) => {
    if (args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({
          number: 3, title: "Refactor", body: "Moves code", url: "https://github.com/a/b/pull/3",
          author: { login: "bob" }, baseRefName: "main", headRefName: "feat",
        }),
        stderr: "",
      };
    }
    return { status: 0, stdout: "diff --git a/x b/x\n+new line\n", stderr: "" };
  });
  const res = gh.fetchPullRequest("3", { run });
  expect(res.ok).toBe(true);
  expect(res.pr.headRefName).toBe("feat");
  expect(res.diff).toContain("+new line");
  const prompt = gh.buildPrReviewPrompt(res.pr, res.diff);
  expect(prompt).toContain("Review pull request #3");
  expect(prompt).toContain("+new line");
  expect(prompt).toContain("file:line");
});

test("postPrReview passes the body over stdin", () => {
  const run = fakeRun(() => ({ status: 0, stdout: "", stderr: "" }));
  const res = gh.postPrReview(17, "Looks good", { run });
  expect(res).toEqual({ ok: true });
  expect(run.calls[0].args).toContain("--comment");
  expect(run.calls[0].args).toContain("--body-file");
  expect(run.calls[0].opts.input).toBe("Looks good");
});

test("failed CI runs are listed and failure details/prompt are built", () => {
  const run = fakeRun((cmd, args) => {
    if (args[1] === "list") {
      return {
        status: 0,
        stdout: JSON.stringify([
          { databaseId: 77, name: "test", workflowName: "CI", headBranch: "main", conclusion: "success", url: "u1" },
          { databaseId: 78, name: "test", workflowName: "CI", headBranch: "feat", conclusion: "failure", url: "u2" },
        ]),
        stderr: "",
      };
    }
    if (args[1] === "view" && args.includes("--log-failed")) {
      return { status: 0, stdout: "AssertionError: expected 1 to be 2\n", stderr: "" };
    }
    if (args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({
          databaseId: 78, name: "test", workflowName: "CI", headBranch: "feat", conclusion: "failure",
          url: "u2", jobs: [{ name: "unit", conclusion: "failure" }],
        }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  });
  const listed = gh.listFailedRuns({ run });
  expect(listed.ok).toBe(true);
  expect(listed.runs.length).toBe(1);
  expect(listed.runs[0].id).toBe("78");
  const failure = gh.fetchRunFailure("78", { run });
  expect(failure.ok).toBe(true);
  expect(failure.log).toContain("AssertionError");
  expect(failure.run.branch).toBe("feat");
  const prompt = gh.buildCiFixPrompt(failure.run, failure.log);
  expect(prompt).toContain("failed GitHub Actions");
  expect(prompt).toContain("AssertionError");
  expect(prompt).toContain("push");
});

test("runGithubWorkflow dispatches issue, pr, ci, help, and errors", () => {
  const run = fakeRun((cmd, args) => {
    if (args[0] === "issue") {
      return {
        status: 0,
        stdout: JSON.stringify({ number: 4, title: "Bug", body: "Details", url: "u", author: { login: "x" }, labels: [] }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({ number: 6, title: "PR", body: "", url: "p", author: "x", baseRefName: "main", headRefName: "b" }),
        stderr: "",
      };
    }
    if (args[0] === "pr" && args[1] === "diff") return { status: 0, stdout: "+x\n", stderr: "" };
    if (args[0] === "run" && args[1] === "list") {
      return {
        status: 0,
        stdout: JSON.stringify([{ databaseId: 9, name: "ci", workflowName: "CI", headBranch: "main", conclusion: "failure", url: "c" }]),
        stderr: "",
      };
    }
    if (args[0] === "run" && args[1] === "view" && args.includes("--log-failed")) return { status: 0, stdout: "boom", stderr: "" };
    if (args[0] === "run" && args[1] === "view") {
      return {
        status: 0,
        stdout: JSON.stringify({ databaseId: 9, name: "ci", workflowName: "CI", headBranch: "main", conclusion: "failure", url: "c" }),
        stderr: "",
      };
    }
    return { status: 1, stdout: "", stderr: "unexpected" };
  });
  const issue = gh.runGithubWorkflow(["issue", "4"], { run });
  expect(issue.ok).toBe(true);
  expect(issue.type).toBe("issue");
  expect(issue.branch).toBe("loom/issue-4");
  expect(issue.prompt).toContain("loom/issue-4");
  const pr = gh.runGithubWorkflow(["pr", "6"], { run });
  expect(pr.ok).toBe(true);
  expect(pr.agent).toBe("reviewer");
  const ci = gh.runGithubWorkflow(["ci"], { run });
  expect(ci.ok).toBe(true);
  expect(ci.run.id).toBe("9");
  expect(gh.runGithubWorkflow([], { run }).type).toBe("help");
  expect(gh.parseGithubCommand(["wat"]).type).toBe("unknown");
  expect(gh.parseGithubCommand(["https://github.com/a/b/pull/2"])).toEqual({ type: "pr", target: "https://github.com/a/b/pull/2" });
  const bad = gh.runGithubWorkflow(["issue", "nope"], { run });
  expect(bad.ok).toBe(false);
});
