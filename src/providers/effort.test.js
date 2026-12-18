// Unit tests for provider reasoning-effort capabilities and request wiring.
// Pure request builders only; never touches the network.
process.env.LOOM_MCP_NO_WARM = "1";
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, beforeAll, afterAll } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";

const CFG_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "loom-effort-cfg-"));
process.env.LOOM_CONFIG_DIR = CFG_TMP;

let effort, anthropic, openaiCompat, codex;

beforeAll(() => {
  effort = require("./effort.js");
  anthropic = require("./anthropic.js");
  openaiCompat = require("./openai-compat.js");
  codex = require("./codex.js");
});

afterAll(() => {
  try { fs.rmSync(CFG_TMP, { recursive: true, force: true }); } catch {}
  delete process.env.LOOM_CONFIG_DIR;
});

test("effort: canonical levels, aliases, and validation", () => {
  expect(effort.EFFORT_LEVELS).toEqual(["default", "low", "medium", "high", "xhigh", "max", "ultra"]);
  expect(effort.normalizeEffort("")).toBe("default");
  expect(effort.normalizeEffort("AUTO")).toBe("default");
  expect(effort.normalizeEffort("extra-high")).toBe("xhigh");
  expect(effort.normalizeEffort("EXTRA_HIGH")).toBe("xhigh");
  expect(effort.normalizeEffort(" Ultra ")).toBe("ultra");
  expect(effort.normalizeEffort("bogus")).toBe("default");
  expect(effort.isEffortLevel("xhigh")).toBe(true);
  expect(effort.isEffortLevel("auto")).toBe(false);
  expect(effort.isEffortLevel("bogus")).toBe(false);
});

test("effort: Claude 5.x and 4.6-4.8 capability matrix", () => {
  const sonnet = effort.getEffortCapability("anthropic", "claude-sonnet-5-5");
  expect(sonnet.levels).toEqual(["default", "low", "medium", "high", "xhigh", "max"]);
  expect(sonnet.adaptiveThinking).toBe(true);
  expect(sonnet.defaultLevel).toBe("high");

  const opus55 = effort.getEffortCapability("anthropic", "claude-opus-5-5");
  expect(opus55.defaultLevel).toBe("medium");
  expect(effort.getEffortCapability("anthropic", "claude-opus-4-8").levels).toContain("max");
  expect(effort.getEffortCapability("anthropic", "claude-sonnet-5").adaptiveThinking).toBe(true);
  expect(effort.getEffortCapability("anthropic", "claude-fable-5-2").adaptiveThinking).toBe(true);
  expect(effort.getEffortCapability("anthropic", "claude-mythos-5").levels).toContain("max");

  const opus46 = effort.getEffortCapability("anthropic", "claude-opus-4-6");
  expect(opus46.levels).toEqual(["default", "low", "medium", "high", "max"]);
  expect(opus46.adaptiveThinking).toBe(true);
  const sonnet46 = effort.getEffortCapability("anthropic", "claude-sonnet-4.6-20260217");
  expect(sonnet46.levels).toEqual(["default", "low", "medium", "high", "max"]);
  expect(sonnet46.adaptiveThinking).toBe(true);

  const clamped = effort.resolveEffort("anthropic", "claude-opus-4-6", "xhigh");
  expect(clamped).toMatchObject({
    supported: true,
    requested: "xhigh",
    effective: "high",
    wire: "high",
    family: "anthropic",
    ultra: false,
  });
});

test("effort: Claude 4.5, Haiku 5.5, and older models", () => {
  const opus45 = effort.getEffortCapability("anthropic", "claude-opus-4-5-20251101");
  expect(opus45.levels).toEqual(["default", "low", "medium", "high"]);
  expect(opus45.adaptiveThinking).toBe(false);
  expect(effort.resolveEffort("anthropic", "claude-opus-4-5-20251101", "max")).toMatchObject({
    effective: "high",
    wire: "high",
  });

  const haiku55 = effort.getEffortCapability("anthropic", "claude-haiku-5-5");
  expect(haiku55.levels).toEqual(["default", "low", "medium", "high", "xhigh", "max"]);
  expect(haiku55.adaptiveThinking).toBe(true);
  expect(haiku55.defaultLevel).toBe("medium");

  for (const old of ["claude-sonnet-4-5-20250929", "claude-haiku-4-5-20251001", "claude-opus-4-1"]) {
    expect(effort.getEffortCapability("anthropic", old)).toBeNull();
    expect(effort.getEffortLevels("anthropic", old)).toEqual([]);
    expect(effort.resolveEffort("anthropic", old, "high")).toMatchObject({
      supported: false,
      effective: "default",
      wire: null,
    });
  }
});

test("effort: OpenAI/Codex capability matrix and conservative clamping", () => {
  for (const model of ["gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-5.6-terra"]) {
    const cap = effort.getEffortCapability("openai", model);
    expect(cap.levels).toEqual(["default", "low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(effort.resolveEffort("openai", model, "ultra")).toMatchObject({ effective: "ultra", wire: "max", ultra: true });
  }
  for (const model of ["gpt-6-luna", "gpt-5.6-luna"]) {
    const cap = effort.getEffortCapability("openai", model);
    expect(cap.levels).toEqual(["default", "low", "medium", "high", "xhigh", "max"]);
    expect(effort.resolveEffort("openai", model, "ultra")).toMatchObject({ effective: "max", wire: "max", ultra: false });
  }
  for (const model of ["gpt-5.5", "gpt-5.4", "gpt-5.3-codex", "gpt-5.2"]) {
    const cap = effort.getEffortCapability("openai", model);
    expect(cap.levels).toEqual(["default", "low", "medium", "high", "xhigh"]);
    expect(effort.resolveEffort("openai", model, "max")).toMatchObject({ effective: "xhigh", wire: "xhigh" });
    expect(effort.resolveEffort("openai", model, "ultra")).toMatchObject({ effective: "xhigh", wire: "xhigh" });
  }
  for (const model of ["gpt-5", "gpt-5.1", "gpt-5-codex", "o3-mini", "o4-mini"]) {
    const cap = effort.getEffortCapability("openai", model);
    expect(cap.levels).toEqual(["default", "low", "medium", "high"]);
    expect(effort.resolveEffort("openai", model, "xhigh")).toMatchObject({ effective: "high", wire: "high" });
  }
  expect(effort.getEffortCapability("openai", "gpt-4o")).toBeNull();
  expect(effort.getEffortCapability("openai", "gpt-4.1")).toBeNull();
  expect(effort.getEffortLevels("openrouter", "gpt-6-sol")).toEqual([]);
  expect(effort.getEffortLevels("custom", "gpt-6-sol")).toEqual([]);
});

test("effort: DeepSeek mapping and provider scoping", () => {
  const cap = effort.getEffortCapability("deepseek", "deepseek-v4-flash");
  expect(cap.levels).toEqual(["default", "low", "high", "xhigh", "max"]);
  expect(effort.resolveEffort("deepseek", "deepseek-v4-flash", "low")).toMatchObject({ effective: "low", wire: "low" });
  expect(effort.resolveEffort("deepseek", "deepseek-v4-flash", "medium")).toMatchObject({ effective: "low", wire: "low" });
  expect(effort.resolveEffort("deepseek", "deepseek-v4-flash", "xhigh")).toMatchObject({ effective: "xhigh", wire: "high" });
  expect(effort.resolveEffort("deepseek", "deepseek-flash", "max")).toMatchObject({ effective: "max", wire: "max" });
  expect(effort.resolveEffort("deepseek", "deepseek-v4-flash", "ultra")).toMatchObject({ effective: "max", wire: "max" });
  expect(effort.resolveEffort("deepseek", "deepseek-v4-flash", "default")).toMatchObject({ effective: "default", wire: null });
  expect(effort.getEffortCapability("deepseek", "deepseek-reasoner")).toBeNull();
  expect(effort.getEffortLevels("nvidia", "deepseek-v4-flash")).toEqual([]);
  expect(effort.getEffortLevels("openrouter", "deepseek/deepseek-v4-flash")).toEqual([]);
});

test("anthropic buildBody: adaptive thinking and explicit output_config.effort", () => {
  const adaptive = anthropic.buildBody([{ role: "user", content: "x" }], {
    model: "claude-sonnet-5-5",
    reasoning: true,
    maxTokens: 8192,
    temperature: 0.7,
  });
  expect(adaptive.thinking).toEqual({ type: "adaptive" });
  expect(adaptive.max_tokens).toBe(8192);
  expect(adaptive.temperature).toBeUndefined();
  expect(adaptive.output_config).toBeUndefined();

  const xhigh = anthropic.buildBody([{ role: "user", content: "x" }], {
    model: "claude-sonnet-5-5",
    reasoning: true,
    effort: "xhigh",
    maxTokens: 8192,
  });
  expect(xhigh.thinking).toEqual({ type: "adaptive" });
  expect(xhigh.output_config).toEqual({ effort: "xhigh" });

  const clamps = anthropic.buildBody([{ role: "user", content: "x" }], {
    model: "claude-opus-4-6",
    reasoning: true,
    effort: "xhigh",
  });
  expect(clamps.thinking).toEqual({ type: "adaptive" });
  expect(clamps.output_config).toEqual({ effort: "high" });

  const defaultEffort = anthropic.buildBody([{ role: "user", content: "x" }], {
    model: "claude-sonnet-5-5",
    effort: "default",
  });
  expect(defaultEffort.output_config).toBeUndefined();

  const forced = anthropic.buildBody([{ role: "user", content: "x" }], {
    model: "claude-sonnet-5-5",
    reasoning: true,
    effort: "high",
    toolChoice: "required",
  });
  expect(forced.thinking).toBeUndefined();
  expect(forced.output_config).toEqual({ effort: "high" });
});

test("anthropic buildBody: legacy thinking budget still applies on Opus 4.5", () => {
  const body = anthropic.buildBody([{ role: "user", content: "x" }], {
    model: "claude-opus-4-5-20251101",
    reasoning: true,
    effort: "low",
    maxTokens: 8192,
    temperature: 0.7,
  });
  expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
  expect(body.temperature).toBeUndefined();
  expect(body.thinking.budget_tokens).toBeLessThan(body.max_tokens);
  expect(body.output_config).toEqual({ effort: "low" });
});

test("openai-compat buildRequest: OpenAI effort, legacy fallback, and default omission", () => {
  const build = openaiCompat.buildRequest;
  const noEffort = build([{ role: "user", content: "x" }], { model: "o3-mini", reasoning: true });
  expect(noEffort.reasoning_effort).toBe("high");
  expect(noEffort.temperature).toBeUndefined();

  const explicitDefault = build([{ role: "user", content: "x" }], {
    model: "gpt-5.5",
    reasoning: true,
    effort: "default",
    maxTokens: 8192,
    temperature: 0.7,
  });
  expect(explicitDefault.reasoning_effort).toBeUndefined();
  expect(explicitDefault.max_tokens).toBeUndefined();
  expect(explicitDefault.max_completion_tokens).toBe(8192);
  expect(explicitDefault.temperature).toBeUndefined();

  const ultra = build([{ role: "user", content: "x" }], {
    model: "gpt-6-sol",
    reasoning: true,
    effort: "ultra",
  });
  expect(ultra.reasoning_effort).toBe("max");
  expect(ultra.max_completion_tokens).toBeDefined();

  const lunaUltra = build([{ role: "user", content: "x" }], {
    model: "gpt-6-luna",
    reasoning: true,
    effort: "ultra",
  });
  expect(lunaUltra.reasoning_effort).toBe("max");

  const clamped = build([{ role: "user", content: "x" }], {
    model: "gpt-5.5",
    reasoning: true,
    effort: "ultra",
  });
  expect(clamped.reasoning_effort).toBe("xhigh");

  const xhigh = build([{ role: "user", content: "x" }], {
    model: "gpt-5.5",
    reasoning: true,
    effort: "xhigh",
  });
  expect(xhigh.reasoning_effort).toBe("xhigh");
});

test("openai-compat buildRequest: DeepSeek gets only reasoning_effort; other providers stay untouched", () => {
  const build = openaiCompat.buildRequest;
  const ds = build([{ role: "user", content: "x" }], {
    model: "deepseek-v4-flash",
    reasoning: true,
    effort: "xhigh",
    maxTokens: 4096,
    temperature: 0.7,
  }, "deepseek");
  expect(ds.reasoning_effort).toBe("high");
  expect(ds.max_tokens).toBe(4096);
  expect(ds.max_completion_tokens).toBeUndefined();
  expect(ds.temperature).toBe(0.7);

  const dsDefault = build([{ role: "user", content: "x" }], {
    model: "deepseek-v4-flash",
    reasoning: true,
    effort: "default",
  }, "deepseek");
  expect(dsDefault.reasoning_effort).toBeUndefined();

  const dsMax = build([{ role: "user", content: "x" }], {
    model: "deepseek-v4-flash",
    effort: "ultra",
  }, "deepseek");
  expect(dsMax.reasoning_effort).toBe("max");

  const r1 = build([{ role: "user", content: "x" }], {
    model: "deepseek-reasoner",
    reasoning: true,
    effort: "max",
  }, "deepseek");
  expect(r1.reasoning_effort).toBeUndefined();
  expect(r1.temperature).toBe(0.7);

  for (const providerId of ["openrouter", "nvidia", "custom"]) {
    const hosted = build([{ role: "user", content: "x" }], {
      model: "deepseek-v4-flash",
      reasoning: true,
      effort: "max",
    }, providerId);
    expect(hosted.reasoning_effort).toBeUndefined();
    expect(hosted.temperature).toBe(0.7);
  }
});

test("codex buildRequest: reasoning effort, default omission, and ultra mapping", () => {
  const base = [{ role: "user", content: "hi" }];
  const legacy = codex.buildRequest(base, { model: "gpt-5.5", reasoning: true });
  expect(legacy.reasoning).toEqual({ effort: "high", summary: "auto" });

  const def = codex.buildRequest(base, { model: "gpt-5.5", reasoning: true, effort: "default" });
  expect(def.reasoning).toEqual({ summary: "auto" });

  const ultra = codex.buildRequest(base, { model: "gpt-6-sol", reasoning: true, effort: "ultra" });
  expect(ultra.reasoning).toEqual({ effort: "max", summary: "auto" });

  const xhigh = codex.buildRequest(base, { model: "gpt-5.5", reasoning: true, effort: "xhigh" });
  expect(xhigh.reasoning).toEqual({ effort: "xhigh", summary: "auto" });

  const clamped = codex.buildRequest(base, { model: "gpt-5.5", reasoning: true, effort: "max" });
  expect(clamped.reasoning).toEqual({ effort: "xhigh", summary: "auto" });

  const explicitNoReasoning = codex.buildRequest(base, { model: "gpt-5.5", reasoning: false, effort: "low" });
  expect(explicitNoReasoning.reasoning).toEqual({ effort: "low", summary: "auto" });

  const off = codex.buildRequest(base, { model: "gpt-5.5", reasoning: false, effort: "default" });
  expect(off.reasoning).toBeUndefined();
});
