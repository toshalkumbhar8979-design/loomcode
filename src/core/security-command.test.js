// Unit tests for the built-in /security prompt builder (src/core/security-command.js).
import { test, expect } from "bun:test";

const { SECURITY_TEMPLATE, buildSecurityPrompt } = require("./security-command.js");

test("security prompt: defaults to auditing the whole repository", () => {
  const prompt = buildSecurityPrompt("");
  expect(prompt).toContain("Input: (none - audit the whole repository)");
  expect(prompt).toContain("whole repository");
  expect(prompt).not.toContain("$ARGUMENTS");
});

test("security prompt: substitutes paths, commits, branches and URLs everywhere", () => {
  for (const target of ["src/tools", "abc1234", "feature/auth", "https://github.com/org/repo/pull/42"]) {
    const prompt = buildSecurityPrompt("  " + target + "  ");
    expect(prompt).toContain("Input: " + target);
    expect(prompt).not.toContain("$ARGUMENTS");
  }
});

test("security prompt: requires source-to-sink evidence and real checks", () => {
  expect(SECURITY_TEMPLATE).toContain("source to sink");
  expect(SECURITY_TEMPLATE).toContain("npm audit --omit=dev --json");
  expect(SECURITY_TEMPLATE).toContain("CONFIRMED");
  expect(SECURITY_TEMPLATE).toContain("UNCONFIRMED");
  expect(SECURITY_TEMPLATE).toContain("file:line");
  expect(SECURITY_TEMPLATE).toContain("Do not claim \"no vulnerabilities\"");
  expect(SECURITY_TEMPLATE).toContain("Do not modify repository files");
});
