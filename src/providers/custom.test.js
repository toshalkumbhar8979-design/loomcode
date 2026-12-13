process.env.LOOM_MCP_NO_WARM = "1";
process.env.LOOM_MEM_AUTO = "0";
import { test, expect, afterAll } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const CFG_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "loom-custom-cfg-"));
const PREV_CFG_DIR = process.env.LOOM_CONFIG_DIR;
process.env.LOOM_CONFIG_DIR = CFG_TMP;

const MODEL = "AtomicChat/Qwen4-35B-A3B-Uncensored-AD-IQ2_XS";
const BASE = "http://127.0.0.1:1337/v1";
const CONFIG_FILE = path.join(CFG_TMP, "config.json");

function writeConfig(customProviders) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({
    provider: "atomic-chat",
    model: { "atomic-chat": MODEL },
    customProviders,
  }, null, 2));
}

writeConfig({
  "atomic-chat": { name: "Atomic Chat", baseUrl: BASE, models: [MODEL] },
  openai: { name: "Shadow", baseUrl: "http://127.0.0.1:9999/v1", models: ["shadow-model"] },
});

const settings = require("../config/settings.js");
const custom = await import("./custom.js?custom-test");
const index = await import("./index.js?custom-test");

afterAll(() => {
  delete process.env.ATOMIC_CHAT_API_KEY;
  try { fs.rmSync(CFG_TMP, { recursive: true, force: true }); } catch {}
  if (PREV_CFG_DIR === undefined) delete process.env.LOOM_CONFIG_DIR;
  else process.env.LOOM_CONFIG_DIR = PREV_CFG_DIR;
});

test("customProviderId: stable ids from display names", () => {
  expect(custom.customProviderId("Atomic Chat")).toBe("atomic-chat");
  expect(custom.customProviderId("  LM Studio  ")).toBe("lm-studio");
  expect(custom.customProviderId("")).toBe("custom");
});

test("normalizeBaseUrl: adds /v1 only for bare origins", () => {
  expect(custom.normalizeBaseUrl("http://127.0.0.1:1337")).toBe("http://127.0.0.1:1337/v1");
  expect(custom.normalizeBaseUrl("http://127.0.0.1:1337/v1/")).toBe("http://127.0.0.1:1337/v1");
  expect(custom.normalizeBaseUrl("https://example.com/openai/")).toBe("https://example.com/openai");
  expect(custom.normalizeBaseUrl("ftp://example.com")).toBeNull();
  expect(custom.normalizeBaseUrl("not a url")).toBeNull();
});

test("normalizeCustomProviders: validates ids, urls, and dedupes models", () => {
  const defs = custom.normalizeCustomProviders({
    "atomic-chat": { name: "Atomic Chat", baseUrl: BASE + "/", models: [MODEL, MODEL, ""] },
    "Bad Id": { name: "Bad", baseUrl: BASE, models: ["x"] },
    broken: { name: "Broken", baseUrl: "not-a-url", models: ["x"] },
  });
  expect(Object.keys(defs)).toEqual(["atomic-chat"]);
  expect(defs["atomic-chat"]).toEqual({ name: "Atomic Chat", baseUrl: BASE, models: [MODEL] });
});

test("merge at load: custom provider, models, base URL, and keyless auth", () => {
  const { PROVIDERS, PROVIDER_ORDER, PROVIDER_LABELS, getModelMeta, isCustomProvider } = index;
  expect(isCustomProvider("atomic-chat")).toBe(true);
  expect(isCustomProvider("openai")).toBe(false);
  expect(PROVIDERS["atomic-chat"]).toBeTruthy();
  expect(PROVIDER_LABELS["atomic-chat"]).toBe("Atomic Chat");
  expect(PROVIDER_ORDER.slice(0, 7)).toEqual([
    "anthropic", "openai", "nvidia", "google", "openrouter", "tokenrouter", "local",
  ]);
  expect(PROVIDER_ORDER[7]).toBe("atomic-chat");
  expect(PROVIDERS["atomic-chat"].models.map((m) => m.id)).toEqual([MODEL]);
  expect(PROVIDERS.openai.models.some((m) => m.id === "shadow-model")).toBe(false);
  expect(settings.getBaseUrl("atomic-chat")).toBe(BASE);
  expect(settings.hasApiKey("atomic-chat")).toBe(true);
  const meta = getModelMeta("atomic-chat", MODEL);
  expect(meta.context).toBe(131072);
  expect(meta.priceIn).toBe(0);
  expect(meta.priceOut).toBe(0);
});

test("custom base URL wins over baseUrls and setBaseUrl edits the definition", () => {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  cfg.baseUrls = { "atomic-chat": "http://127.0.0.1:9999/v1" };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  expect(settings.getBaseUrl("atomic-chat")).toBe(BASE);

  settings.setBaseUrl("atomic-chat", "http://127.0.0.1:1339/v1");
  const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  expect(saved.customProviders["atomic-chat"].baseUrl).toBe("http://127.0.0.1:1339/v1");
  expect(saved.baseUrls?.["atomic-chat"]).toBeUndefined();
  expect(settings.getBaseUrl("atomic-chat")).toBe("http://127.0.0.1:1339/v1");
});

test("setBaseUrl: canonical ID updates a mixed-case custom definition", () => {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({
    provider: "atomic-chat",
    model: { "atomic-chat": MODEL },
    customProviders: {
      "Atomic-Chat": { name: "Atomic Chat", baseUrl: BASE, models: [MODEL] },
    },
    baseUrls: {
      "Atomic-Chat": "http://127.0.0.1:9998/v1",
      "atomic-chat": "http://127.0.0.1:9999/v1",
    },
  }, null, 2));

  settings.setBaseUrl("atomic-chat", "http://127.0.0.1:1444");
  const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  expect(saved.customProviders["Atomic-Chat"].baseUrl).toBe("http://127.0.0.1:1444");
  expect(saved.baseUrls?.["Atomic-Chat"]).toBeUndefined();
  expect(saved.baseUrls?.["atomic-chat"]).toBeUndefined();
  expect(settings.getBaseUrl("atomic-chat")).toBe("http://127.0.0.1:1444/v1");
});

test("mergeCustomProviders: updates endpoint/models and removes stale entries", () => {
  writeConfig({
    "atomic-chat": { name: "Atomic Chat", baseUrl: "http://127.0.0.1:1338/v1", models: [MODEL, "second-model"] },
  });
  expect(index.mergeCustomProviders()).toBe(0);
  expect(settings.getBaseUrl("atomic-chat")).toBe("http://127.0.0.1:1338/v1");
  expect(index.PROVIDERS["atomic-chat"].models.map((m) => m.id)).toEqual([MODEL, "second-model"]);

  writeConfig({});
  expect(index.mergeCustomProviders()).toBe(0);
  expect(index.isCustomProvider("atomic-chat")).toBe(false);
  expect(index.PROVIDERS["atomic-chat"]).toBeUndefined();
  expect(index.PROVIDER_ORDER.includes("atomic-chat")).toBe(false);
});

test("custom provider overrides a registry provider and restores it on removal", () => {
  fs.writeFileSync(path.join(CFG_TMP, "models-dev.json"), JSON.stringify({
    "atomic-chat": {
      name: "Atomic Chat",
      env: ["ATOMIC_CHAT_API_KEY"],
      npm: "@ai-sdk/openai-compatible",
      api: "http://127.0.0.1:1999/v1",
      models: {
        "registry-model": {
          id: "registry-model",
          name: "Registry Model",
          limit: { context: 4096 },
          cost: { input: 1, output: 2 },
        },
      },
    },
  }));
  expect(index.mergeRegistry()).toBe(1);
  expect(index.isCustomProvider("atomic-chat")).toBe(false);
  expect(index.PROVIDERS["atomic-chat"].models.map((m) => m.id)).toEqual(["registry-model"]);

  const router = new index.ProviderRouter();
  router.use("atomic-chat");
  writeConfig({ "atomic-chat": { name: "Atomic Chat", baseUrl: BASE, models: [MODEL] } });
  expect(index.mergeCustomProviders()).toBe(1);
  expect(index.isCustomProvider("atomic-chat")).toBe(true);
  expect(index.PROVIDERS["atomic-chat"].models.map((m) => m.id)).toEqual([MODEL]);
  const customChat = index.PROVIDERS["atomic-chat"].chat;
  expect(router.getChatFn()).toBe(customChat);

  writeConfig({});
  expect(index.mergeCustomProviders()).toBe(0);
  expect(index.isCustomProvider("atomic-chat")).toBe(false);
  expect(index.PROVIDERS["atomic-chat"].models.map((m) => m.id)).toEqual(["registry-model"]);
  expect(index.getModelMeta("atomic-chat", "registry-model").context).toBe(4096);
  expect(router.providers["atomic-chat"]).toBe(index.PROVIDERS["atomic-chat"]);
  expect(router.getChatFn()).toBe(index.PROVIDERS["atomic-chat"].chat);
  expect(router.getChatFn()).not.toBe(customChat);
});

test("settings: canonical custom IDs and built-ins cannot shadow URLs or keys", () => {
  const prevOpenAIBase = process.env.OPENAI_BASE_URL;
  const prevOpenAIKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.OPENAI_API_KEY;
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({
      provider: "atomic-chat",
      model: { "atomic-chat": MODEL },
      customProviders: {
        "Atomic-Chat": { name: "Atomic Chat", baseUrl: "http://127.0.0.1:1337", models: [MODEL] },
        openai: { name: "Shadow", baseUrl: "http://127.0.0.1:9999/v1", models: ["shadow-model"] },
        broken: { name: "Broken", baseUrl: "not-a-url", models: ["x"] },
      },
      baseUrls: { openai: "http://127.0.0.1:7777/v1" },
    }, null, 2));

    expect(settings.getBaseUrl("atomic-chat")).toBe(BASE);
    expect(settings.hasApiKey("atomic-chat")).toBe(true);
    expect(settings.getBaseUrl("openai")).toBe("http://127.0.0.1:7777/v1");
    expect(settings.hasApiKey("openai")).toBe(false);
    expect(settings.getBaseUrl("broken")).toBeNull();
  } finally {
    if (prevOpenAIBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevOpenAIBase;
    if (prevOpenAIKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAIKey;
  }
});

test("custom provider sends OpenAI-compatible chat requests to its base URL", async () => {
  let captured = null;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      captured = { url: req.url, body: JSON.parse(body || "{}") };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    writeConfig({
      "atomic-chat": { name: "Atomic Chat", baseUrl: "http://127.0.0.1:" + port, models: [MODEL] },
    });
    index.mergeCustomProviders();
    expect(settings.getBaseUrl("atomic-chat")).toBe("http://127.0.0.1:" + port + "/v1");
    const res = await index.PROVIDERS["atomic-chat"].chat(
      [{ role: "user", content: "ping" }],
      { model: MODEL, maxTokens: 32, temperature: 0, requestTimeoutMs: 5000 },
    );
    expect(res.content).toBe("pong");
    expect(captured.url).toBe("/v1/chat/completions");
    expect(captured.body.model).toBe(MODEL);
    expect(captured.body.messages).toEqual([{ role: "user", content: "ping" }]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
