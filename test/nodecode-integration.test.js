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

describe("Nodecode integration", () => {
  let originalEnv;
  let originalFetch;

  beforeEach(() => {
    originalEnv = { ...process.env };
    originalFetch = global.fetch;

    process.env.MODEL_PROVIDER = "nodecode";
    process.env.NODECODE_API_KEY = "nodecode-test-key";
    process.env.NODECODE_MODEL = "";
    process.env.NODECODE_ENDPOINT = "";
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

  it("accepts nodecode and applies safe defaults", () => {
    const config = require("../src/config");

    assert.equal(config.modelProvider.type, "nodecode");
    assert.equal(config.nodecode.model, "nodecode-cyber-v1");
    assert.equal(config.nodecode.endpoint, "https://api.nodecode.ai/v1/chat/completions");
  });

  it("requires NODECODE_API_KEY for primary routing", () => {
    process.env.NODECODE_API_KEY = "";
    clearModules();

    assert.throws(
      () => require("../src/config"),
      /Set NODECODE_API_KEY before starting the proxy/,
    );
  });

  it("honors custom model and endpoint", () => {
    process.env.NODECODE_MODEL = "custom-model";
    process.env.NODECODE_ENDPOINT = "https://ci.example/v1/chat/completions";
    clearModules();

    const config = require("../src/config");
    assert.equal(config.nodecode.model, "custom-model");
    assert.equal(config.nodecode.endpoint, "https://ci.example/v1/chat/completions");
  });

  it("converts Anthropic messages and tools to one Nodecode request", async () => {
    const calls = [];
    global.fetch = async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({
        id: "chatcmpl-nodecode-test",
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { invokeNodecode } = require("../src/clients/databricks");
    const result = await invokeNodecode({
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
    assert.equal(calls[0].url, "https://api.nodecode.ai/v1/chat/completions");
    assert.equal(calls[0].options.headers.Authorization, "Bearer nodecode-test-key");

    const request = JSON.parse(calls[0].options.body);
    assert.equal(request.model, "nodecode-cyber-v1");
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

    const { invokeNodecode } = require("../src/clients/databricks");
    const result = await invokeNodecode({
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

    const { invokeNodecode } = require("../src/clients/databricks");
    await assert.rejects(
      () => invokeNodecode({
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      }),
      (err) => err.status === 429 && /Nodecode rate-limited/.test(err.message),
    );
    assert.equal(calls, 1);
  });

  it("supports static routing, tier variants, tool sanitizing, reasoning content, and OpenAI SSE transforms", async () => {
    const routing = require("../src/clients/routing");
    const decision = await routing.determineProviderSmart({
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(decision.provider, "nodecode");
    assert.equal(decision.method, "static");

    const { supportsReasoningContent } = require("../src/clients/provider-capabilities");
    assert.equal(supportsReasoningContent("nodecode"), true);

    const { shouldTransform } = require("../src/orchestrator/sse-transformer");
    assert.equal(shouldTransform(true, "nodecode"), true);

    const { sanitizePayload } = require("../src/orchestrator");
    const sanitized = sanitizePayload({
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "get_weather", description: "Get weather", input_schema: { type: "object" } }],
    });
    assert.equal(Array.isArray(sanitized.tools), true);
    assert.equal(sanitized.tools.length, 1);

    const { ModelTierSelector } = require("../src/routing/model-tiers");
    const selector = new ModelTierSelector();
    assert.deepEqual(selector._parseTierConfig("nodecode:nodecode-cyber-v1"), {
      provider: "nodecode",
      model: "nodecode-cyber-v1",
    });

    const init = require("../bin/lynkr-init.js");
    assert.equal(init.PROVIDERS.nodecode.defaultModel, "nodecode-cyber-v1");
    assert.equal(init.PROVIDER_ORDER.includes("nodecode"), true);
  });
});
