"use strict";

const assert = require("node:assert/strict");
const { describe, it, beforeEach, afterEach } = require("node:test");

function clearModules() {
  for (const modulePath of [
    "../src/config",
    "../src/clients/databricks",
    "../src/clients/routing",
    "../src/routing",
    "../src/routing/model-tiers",
    "../src/orchestrator",
    "../src/orchestrator/sse-transformer",
    "../src/clients/provider-capabilities",
  ]) {
    delete require.cache[require.resolve(modulePath)];
  }
}

describe("Scrokroad integration", () => {
  let originalEnv;
  let originalFetch;

  beforeEach(() => {
    originalEnv = { ...process.env };
    originalFetch = global.fetch;

    process.env.MODEL_PROVIDER = "scrokroad";
    process.env.SCROKROAD_API_KEY = "scrokroad-test-key";
    process.env.SCROKROAD_MODEL = "";
    process.env.SCROKROAD_ENDPOINT = "";
    process.env.FALLBACK_ENABLED = "false";
    process.env.TIER_SIMPLE = "";
    process.env.TIER_MEDIUM = "";
    process.env.TIER_COMPLEX = "";
    process.env.TIER_REASONING = "";
    process.env.LOG_FILE_ENABLED = "false";
    clearModules();
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    clearModules();
  });

  it("accepts scrokroad and applies safe defaults", () => {
    const config = require("../src/config");

    assert.equal(config.modelProvider.type, "scrokroad");
    assert.equal(config.scrokroad.model, "deepseek-v4.1-flash-uncensored");
    assert.equal(config.scrokroad.endpoint, "https://api.scrokroad.com/v1/chat/completions");
  });

  it("requires SCROKROAD_API_KEY for primary routing", () => {
    process.env.SCROKROAD_API_KEY = "";
    clearModules();

    assert.throws(
      () => require("../src/config"),
      /Set SCROKROAD_API_KEY before starting the proxy/,
    );
  });

  it("honors custom model and endpoint", () => {
    process.env.SCROKROAD_MODEL = "glm-5.3-uncensored";
    process.env.SCROKROAD_ENDPOINT = "https://ci.example/v1/chat/completions";
    clearModules();

    const config = require("../src/config");
    assert.equal(config.scrokroad.model, "glm-5.3-uncensored");
    assert.equal(config.scrokroad.endpoint, "https://ci.example/v1/chat/completions");
  });

  it("converts Anthropic messages and tools to one Scrokroad request", async () => {
    const calls = [];
    global.fetch = async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({
        id: "chatcmpl-scrokroad-test",
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { invokeScrokroad } = require("../src/clients/databricks");
    const result = await invokeScrokroad({
      system: "Be concise.",
      messages: [{ role: "user", content: "Say ok" }],
      tools: [{
        name: "get_weather",
        description: "Get weather",
        input_schema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      }],
      max_tokens: 32,
      stream: false,
    });

    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.scrokroad.com/v1/chat/completions");
    assert.equal(calls[0].options.headers.Authorization, "Bearer scrokroad-test-key");

    const request = JSON.parse(calls[0].options.body);
    assert.equal(request.model, "deepseek-v4.1-flash-uncensored");
    assert.deepEqual(request.messages[0], { role: "system", content: "Be concise." });
    assert.deepEqual(request.messages[1], { role: "user", content: "Say ok" });
    assert.equal(request.tools[0].type, "function");
    assert.equal(request.tools[0].function.name, "get_weather");
    assert.equal(request.parallel_tool_calls, false);
    assert.equal(request.tool_choice, "auto");
  });

  it("does not replay a failed billable POST", async () => {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "temporary" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    };

    const { invokeScrokroad } = require("../src/clients/databricks");
    const result = await invokeScrokroad({
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "noop", description: "No-op", input_schema: { type: "object" } }],
      stream: false,
    });

    assert.equal(result.status, 503);
    assert.equal(calls, 1);
  });

  it("throws 429 rate-limit errors so tier fallback can escalate", async () => {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    };

    const { invokeScrokroad } = require("../src/clients/databricks");
    await assert.rejects(
      () => invokeScrokroad({
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      }),
      (err) => err.status === 429 && /Scrokroad rate-limited/.test(err.message),
    );
    assert.equal(calls, 1);
  });

  it("leaves automatic selection unchanged when another provider has credentials", () => {
    const others = {
      databricks: { DATABRICKS_API_KEY: "k", DATABRICKS_API_BASE: "https://databricks.example" },
      "azure-anthropic": { AZURE_ANTHROPIC_API_KEY: "k", AZURE_ANTHROPIC_ENDPOINT: "https://azure.example" },
      bedrock: { AWS_BEDROCK_API_KEY: "k" },
      openrouter: { OPENROUTER_API_KEY: "k" },
      edenai: { EDENAI_API_KEY: "k" },
      openai: { OPENAI_API_KEY: "k" },
      atlas: { ATLASCLOUD_API_KEY: "k" },
      cheaperinference: { CHEAPER_INFERENCE_API_KEY: "k" },
      atmorouter: { ATMOROUTER_API_KEY: "k" },
      runcrate: { RUNCRATE_API_KEY: "k" },
      openscale: { OPENSCALE_API_KEY: "k" },
      standardcompute: { STANDARDCOMPUTE_API_KEY: "k" },
      atlara: { ATLARA_API_KEY: "k" },
      bf16: { BF16_API_KEY: "k" },
      "azure-openai": { AZURE_OPENAI_API_KEY: "k", AZURE_OPENAI_ENDPOINT: "https://azure.example" },
      orcarouter: { ORCAROUTER_API_KEY: "k" },
    };
    const keys = Object.values(others).flatMap((env) => Object.keys(env));
    const pick = (env) => {
      for (const key of keys) process.env[key] = "";
      Object.assign(process.env, env);
      clearModules();
      return require("../src/routing").getBestCloudProvider();
    };

    // SCROKROAD_API_KEY is set in every case.
    for (const [provider, env] of Object.entries(others)) {
      assert.equal(pick(env), provider);
    }
    assert.equal(pick({}), "scrokroad");
  });

  it("supports static routing, tier variants, tool sanitizing, reasoning content, and OpenAI SSE transforms", async () => {
    const routing = require("../src/clients/routing");
    const decision = await routing.determineProviderSmart({
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(decision.provider, "scrokroad");
    assert.equal(decision.method, "static");

    const { supportsReasoningContent } = require("../src/clients/provider-capabilities");
    assert.equal(supportsReasoningContent("scrokroad"), true);

    const { shouldTransform } = require("../src/orchestrator/sse-transformer");
    assert.equal(shouldTransform(true, "scrokroad"), true);

    const { sanitizePayload } = require("../src/orchestrator");
    const sanitized = sanitizePayload({
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "get_weather", description: "Get weather", input_schema: { type: "object" } }],
    });
    assert.equal(Array.isArray(sanitized.tools), true);
    assert.equal(sanitized.tools.length, 1);

    const { ModelTierSelector } = require("../src/routing/model-tiers");
    const selector = new ModelTierSelector();
    assert.deepEqual(selector._parseTierConfig("scrokroad:glm-5.3-uncensored"), {
      provider: "scrokroad",
      model: "glm-5.3-uncensored",
    });

    const init = require("../bin/lynkr-init.js");
    assert.equal(init.PROVIDERS.scrokroad.defaultModel, "deepseek-v4.1-flash-uncensored");
    assert.equal(init.PROVIDER_ORDER.includes("scrokroad"), true);
  });
});
