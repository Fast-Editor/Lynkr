"use strict";

const assert = require("node:assert/strict");
const { describe, it, beforeEach, afterEach } = require("node:test");

function clearModules() {
  for (const modulePath of [
    "../src/config",
    "../src/clients/databricks",
    "../src/clients/routing",
    "../src/routing",
    "../src/orchestrator/sse-transformer",
    "../src/clients/provider-capabilities",
  ]) {
    delete require.cache[require.resolve(modulePath)];
  }
}

describe("Anubis Router integration", () => {
  let originalEnv;
  let originalFetch;

  beforeEach(() => {
    originalEnv = { ...process.env };
    originalFetch = global.fetch;

    process.env.MODEL_PROVIDER = "anubisrouter";
    process.env.ANUBIS_ROUTER_API_KEY = "anubisrouter-test-key";
    process.env.ANUBIS_ROUTER_MODEL = "";
    process.env.ANUBIS_ROUTER_ENDPOINT = "";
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

  it("accepts anubisrouter and applies safe defaults", () => {
    const config = require("../src/config");

    assert.equal(config.modelProvider.type, "anubisrouter");
    assert.equal(config.anubisrouter.model, "deepseek/deepseek-v4.1-flash");
    assert.equal(config.anubisrouter.endpoint, "https://api.anubisrouter.com/v1/chat/completions");
  });

  it("requires ANUBIS_ROUTER_API_KEY for primary routing", () => {
    process.env.ANUBIS_ROUTER_API_KEY = "";
    clearModules();

    assert.throws(
      () => require("../src/config"),
      /Set ANUBIS_ROUTER_API_KEY before starting the proxy/,
    );
  });

  it("honors custom model and endpoint", () => {
    process.env.ANUBIS_ROUTER_MODEL = "z-ai/glm-5.3-flash";
    process.env.ANUBIS_ROUTER_ENDPOINT = "https://ci.example/v1/chat/completions";
    clearModules();

    const config = require("../src/config");
    assert.equal(config.anubisrouter.model, "z-ai/glm-5.3-flash");
    assert.equal(config.anubisrouter.endpoint, "https://ci.example/v1/chat/completions");
  });

  it("converts Anthropic messages and tools to one Chat Completions request", async () => {
    const calls = [];
    global.fetch = async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({
        id: "chatcmpl-anubisrouter-test",
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { invokeAnubisRouter } = require("../src/clients/databricks");
    const result = await invokeAnubisRouter({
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
    assert.equal(calls[0].url, "https://api.anubisrouter.com/v1/chat/completions");
    assert.equal(calls[0].options.headers.Authorization, "Bearer anubisrouter-test-key");

    const request = JSON.parse(calls[0].options.body);
    assert.equal(request.model, "deepseek/deepseek-v4.1-flash");
    assert.deepEqual(request.messages[0], { role: "system", content: "Be concise." });
    assert.deepEqual(request.messages[1], { role: "user", content: "Say ok" });
    assert.equal(request.tools[0].type, "function");
    assert.equal(request.tools[0].function.name, "get_weather");
    assert.equal(request.parallel_tool_calls, false);
    assert.equal(request.tool_choice, "auto");
    assert.equal("temperature" in request, false);
    assert.equal("top_p" in request, false);
  });

  it("forwards the sampling fields the client sent, zero included", async () => {
    let request;
    global.fetch = async (_url, options) => {
      request = JSON.parse(options.body);
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const { invokeAnubisRouter } = require("../src/clients/databricks");
    await invokeAnubisRouter({
      messages: [{ role: "user", content: "hello" }],
      temperature: 0,
      top_p: 0.9,
      stream: false,
    });

    assert.equal(request.temperature, 0);
    assert.equal(request.top_p, 0.9);
  });

  it("throws a 429 so the caller can move to another tier", async () => {
    global.fetch = async () => new Response(JSON.stringify({ error: { message: "slow down" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });

    const { invokeAnubisRouter } = require("../src/clients/databricks");
    await assert.rejects(
      () => invokeAnubisRouter({ messages: [{ role: "user", content: "hello" }], stream: false }),
      (err) => err.status === 429 && /slow down/.test(err.message),
    );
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

    const { invokeAnubisRouter } = require("../src/clients/databricks");
    const result = await invokeAnubisRouter({
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "noop", description: "No-op", input_schema: { type: "object" } }],
      stream: false,
    });

    assert.equal(result.status, 503);
    assert.equal(calls, 1);
  });

  it("supports static routing, reasoning content, and OpenAI SSE transforms", async () => {
    const routing = require("../src/clients/routing");
    const decision = await routing.determineProviderSmart({
      messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(decision.provider, "anubisrouter");
    assert.equal(decision.method, "static");

    const { supportsReasoningContent } = require("../src/clients/provider-capabilities");
    assert.equal(supportsReasoningContent("anubisrouter"), true);

    const { shouldTransform } = require("../src/orchestrator/sse-transformer");
    assert.equal(shouldTransform(true, "anubisrouter"), true);
  });
});
