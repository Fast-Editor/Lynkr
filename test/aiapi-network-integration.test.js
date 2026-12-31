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
    "../src/clients/aiapi-network",
    "../src/api/openai-router",
    "../src/api/providers-handler",
  ]) {
    delete require.cache[require.resolve(modulePath)];
  }
}

describe("AI API (aiapi.network) integration", () => {
  let originalEnv;
  let originalFetch;

  beforeEach(() => {
    originalEnv = { ...process.env };
    originalFetch = global.fetch;

    process.env.MODEL_PROVIDER = "aiapi-network";
    process.env.AIAPI_NETWORK_API_KEY = "aiapi-network-test-key";
    process.env.AIAPI_NETWORK_MODEL = "";
    process.env.AIAPI_NETWORK_ENDPOINT = "";
    process.env.FALLBACK_ENABLED = "false";
    process.env.AIAPI_NETWORK_EMBEDDINGS_MODEL = "";
    process.env.EMBEDDINGS_PROVIDER = "";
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

  it("accepts aiapi-network and applies safe defaults", () => {
    const config = require("../src/config");

    assert.equal(config.modelProvider.type, "aiapi-network");
    assert.equal(config.aiapiNetwork.model, "deepseek-v4.1-flash");
    assert.equal(config.aiapiNetwork.endpoint, "https://api.aiapi.network/v1/chat/completions");
  });

  it("requires AIAPI_NETWORK_API_KEY for primary routing", () => {
    process.env.AIAPI_NETWORK_API_KEY = "";
    clearModules();

    assert.throws(
      () => require("../src/config"),
      /Set AIAPI_NETWORK_API_KEY before starting the proxy/,
    );
  });

  it("honors custom model and endpoint", () => {
    process.env.AIAPI_NETWORK_MODEL = "glm-5.3-flash";
    process.env.AIAPI_NETWORK_ENDPOINT = "https://ci.example/v1/chat/completions";
    clearModules();

    const config = require("../src/config");
    assert.equal(config.aiapiNetwork.model, "glm-5.3-flash");
    assert.equal(config.aiapiNetwork.endpoint, "https://ci.example/v1/chat/completions");
  });

  it("converts Anthropic messages and tools to one AI API (aiapi.network) request", async () => {
    const calls = [];
    global.fetch = async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({
        id: "chatcmpl-aiapi-network-test",
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { invokeAIAPINetwork } = require("../src/clients/databricks");
    const result = await invokeAIAPINetwork({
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
    assert.equal(calls[0].url, "https://api.aiapi.network/v1/chat/completions");
    assert.equal(calls[0].options.headers.Authorization, "Bearer aiapi-network-test-key");

    const request = JSON.parse(calls[0].options.body);
    assert.equal(request.model, "deepseek-v4.1-flash");
    assert.deepEqual(request.messages[0], { role: "system", content: "Be concise." });
    assert.deepEqual(request.messages[1], { role: "user", content: "Say ok" });
    assert.equal(request.tools[0].type, "function");
    assert.equal(request.tools[0].function.name, "get_weather");
    assert.equal(request.parallel_tool_calls, false);
    assert.equal(request.tool_choice, "auto");
    assert.equal("temperature" in request, false);
    assert.equal("top_p" in request, false);
  });

  it("sends images as image_url parts and keeps the client's temperature", async () => {
    let request;
    global.fetch = async (_url, options) => {
      request = JSON.parse(options.body);
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    };

    const { invokeAIAPINetwork } = require("../src/clients/databricks");
    await invokeAIAPINetwork({
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        ],
      }],
      temperature: 0,
    });

    assert.equal(request.temperature, 0);
    assert.deepEqual(request.messages[0].content, [
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ]);
  });

  it("lists text models only, asks once, and never leaves the configured host", async () => {
    process.env.AIAPI_NETWORK_ENDPOINT = "https://ci.example/v1/chat/completions";
    clearModules();
    const calls = [];
    global.fetch = async (url, options) => {
      calls.push({ url, auth: options.headers.Authorization });
      return Response.json({
        object: "list",
        data: [
          { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", type: "text" },
          { id: "glm-5.3-flash", name: "GLM 5.3 Flash", type: "text" },
          { id: "an-image-model", name: "An image model", type: "image" },
          { id: "text-embedding-3-small", name: "Text Embedding 3 Small", type: "embeddings" },
        ],
      });
    };

    const { apiUrl, listTextModels } = require("../src/clients/aiapi-network");
    const expected = [
      { id: "deepseek-v4.1-flash", name: "Configured Model" },
      { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    ];
    assert.deepEqual(await listTextModels(), expected);
    assert.deepEqual(await listTextModels(), expected);
    assert.deepEqual(calls, [
      { url: "https://ci.example/v1/models", auth: "Bearer aiapi-network-test-key" },
    ]);
    assert.equal(apiUrl("/embeddings"), "https://ci.example/v1/embeddings");
  });

  it("falls back to the configured model when the list cannot be read", async () => {
    global.fetch = async () => Response.json({ error: { code: "invalid_api_key" } }, { status: 401 });

    const { listTextModels } = require("../src/clients/aiapi-network");
    assert.deepEqual(await listTextModels(), [
      { id: "deepseek-v4.1-flash", name: "Configured Model" },
    ]);
  });

  it("is picked last when another cloud provider has a key", () => {
    const config = require("../src/config");
    const { getBestCloudProvider } = require("../src/routing");
    for (const [name, provider] of Object.entries(config)) {
      if (name !== "aiapiNetwork" && provider?.apiKey) provider.apiKey = null;
    }
    assert.equal(getBestCloudProvider(), "aiapi-network");
    config.orcarouter.apiKey = "other-key";
    assert.equal(getBestCloudProvider(), "orcarouter");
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

    const { invokeAIAPINetwork } = require("../src/clients/databricks");
    const result = await invokeAIAPINetwork({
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

    const { invokeAIAPINetwork } = require("../src/clients/databricks");
    await assert.rejects(
      () => invokeAIAPINetwork({
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      }),
      (err) => err.status === 429 && /aiapi\.network\) rate-limited/.test(err.message),
    );
    assert.equal(calls, 1);
  });

  it("supports static routing, tier variants, tool sanitizing, reasoning content, and OpenAI SSE transforms", async () => {
    const routing = require("../src/clients/routing");
    const decision = await routing.determineProviderSmart({
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(decision.provider, "aiapi-network");
    assert.equal(decision.method, "static");

    const { supportsReasoningContent } = require("../src/clients/provider-capabilities");
    assert.equal(supportsReasoningContent("aiapi-network"), true);

    const { shouldTransform } = require("../src/orchestrator/sse-transformer");
    assert.equal(shouldTransform(true, "aiapi-network"), true);

    const { sanitizePayload } = require("../src/orchestrator");
    const sanitized = sanitizePayload({
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "get_weather", description: "Get weather", input_schema: { type: "object" } }],
    });
    assert.equal(Array.isArray(sanitized.tools), true);
    assert.equal(sanitized.tools.length, 1);

    const { ModelTierSelector } = require("../src/routing/model-tiers");
    const selector = new ModelTierSelector();
    assert.deepEqual(selector._parseTierConfig("aiapi-network:glm-5.3-flash"), {
      provider: "aiapi-network",
      model: "glm-5.3-flash",
    });

    const init = require("../bin/lynkr-init.js");
    assert.equal(init.PROVIDERS["aiapi-network"].defaultModel, "deepseek-v4.1-flash");
    assert.equal(init.PROVIDER_ORDER.includes("aiapi-network"), true);
  });
});
