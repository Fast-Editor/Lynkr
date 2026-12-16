const { describe, it } = require("node:test");
const assert = require("node:assert");

process.env.MODEL_PROVIDER = "databricks";
process.env.DATABRICKS_API_KEY = process.env.DATABRICKS_API_KEY || "test-key";
process.env.DATABRICKS_API_BASE = process.env.DATABRICKS_API_BASE || "http://test.com";

const { openaiToAnthropicSSE } = require("../src/orchestrator/sse-transformer");
const {
  applyInitialDisclosure,
  canResolveAll,
  resolve,
} = require("../src/tools/tool-search-exec");

// Build a web-ReadableStream-like upstream from SSE payload strings. Mirrors
// the helper in sse-transformer.test.js; a small inter-chunk delay keeps
// backpressure/partial-frame bugs from hiding behind synchronous mocks.
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mockUpstream(dataPayloads, { delayMs = 2 } = {}) {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    async pull(controller) {
      if (i >= dataPayloads.length) {
        controller.close();
        return;
      }
      if (delayMs > 0) await sleep(delayMs);
      controller.enqueue(encoder.encode(dataPayloads[i]));
      i += 1;
    },
  });
}

async function drainToString(readable) {
  const reader = readable.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

function parseEvents(sseText) {
  const events = [];
  for (const line of sseText.split("\n")) {
    if (line.startsWith("data: ")) {
      const raw = line.slice(6).trim();
      if (raw === "[DONE]") { events.push({ type: "[DONE]" }); continue; }
      events.push(JSON.parse(raw));
    }
  }
  return events;
}

function openaiChunk(delta, { finish = null, usage = null, id = "chatcmpl-1", model = "gpt-test" } = {}) {
  const chunk = { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] };
  if (usage) chunk.usage = usage;
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/** An upstream whose only output is a single tool_search tool call. */
function toolSearchUpstream({ id = "ts_1", query = "find files" } = {}) {
  return mockUpstream([
    openaiChunk({ tool_calls: [{ index: 0, id, type: "function", function: { name: "tool_search", arguments: `{"query":"${query}"}` } }] }),
    openaiChunk({}, { finish: "tool_calls" }),
    "data: [DONE]\n\n",
  ]);
}

/** An upstream that produces a plain text answer. */
function textUpstream(text) {
  return mockUpstream([
    openaiChunk({ content: text }),
    openaiChunk({}, { finish: "stop" }),
    "data: [DONE]\n\n",
  ]);
}

describe("SSE Transformer — streaming tool_search interception", () => {
  it("resolves a tool_search-only turn and streams the follow-up without leaking tool_search", async () => {
    let calls = 0;
    const second = textUpstream("Here is the answer");
    const onToolSearch = async (searchCalls) => {
      calls += 1;
      assert.strictEqual(searchCalls.length, 1);
      assert.strictEqual(searchCalls[0].name, "tool_search");
      assert.strictEqual(searchCalls[0].id, "ts_1");
      assert.deepStrictEqual(JSON.parse(searchCalls[0].args), { query: "find files" });
      return second;
    };

    const events = parseEvents(
      await drainToString(openaiToAnthropicSSE(toolSearchUpstream(), { onToolSearch }))
    );

    assert.strictEqual(calls, 1, "onToolSearch called exactly once");

    // Exactly one message_start for the whole client stream, across both passes.
    const starts = events.filter((e) => e.type === "message_start");
    assert.strictEqual(starts.length, 1, "exactly one message_start");

    // No tool_search tool_use block ever reaches the client.
    const toolUse = events.filter(
      (e) => e.type === "content_block_start" && e.content_block?.type === "tool_use"
    );
    assert.strictEqual(toolUse.length, 0, "no tool_use blocks emitted");

    // The follow-up text is streamed through.
    const textDeltas = events
      .filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
      .map((e) => e.delta.text)
      .join("");
    assert.strictEqual(textDeltas, "Here is the answer");

    // Terminal pass finalized the stream.
    assert.strictEqual(events.at(-1).type, "message_stop");
    const messageDelta = events.find((e) => e.type === "message_delta");
    assert.strictEqual(messageDelta.delta.stop_reason, "end_turn");
  });

  it("flushes a normal (non-tool_search) tool call unchanged and does NOT call onToolSearch", async () => {
    let called = false;
    const onToolSearch = async () => { called = true; return null; };

    const upstream = mockUpstream([
      openaiChunk({ tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "Read", arguments: '{"path":"a.js"}' } }] }),
      openaiChunk({}, { finish: "tool_calls" }),
      "data: [DONE]\n\n",
    ]);

    const events = parseEvents(await drainToString(openaiToAnthropicSSE(upstream, { onToolSearch })));

    assert.strictEqual(called, false, "onToolSearch not called for a normal tool call");

    const toolUse = events.filter(
      (e) => e.type === "content_block_start" && e.content_block?.type === "tool_use"
    );
    assert.strictEqual(toolUse.length, 1, "the Read tool_use is flushed to the client");
    assert.strictEqual(toolUse[0].content_block.name, "Read");

    const jsonDeltas = events.filter(
      (e) => e.type === "content_block_delta" && e.delta?.type === "input_json_delta"
    );
    assert.deepStrictEqual(JSON.parse(jsonDeltas[0].delta.partial_json), { path: "a.js" });

    const messageDelta = events.find((e) => e.type === "message_delta");
    assert.strictEqual(messageDelta.delta.stop_reason, "tool_use");
  });

  it("caps an infinite search→search loop at MAX_CONTINUATIONS and flushes as a last resort", async () => {
    const prev = process.env.LYNKR_STREAM_TOOLSEARCH_MAX;
    process.env.LYNKR_STREAM_TOOLSEARCH_MAX = "2";
    try {
      let calls = 0;
      // Every continuation returns yet another tool_search turn — a model stuck
      // searching forever.
      const onToolSearch = async () => {
        calls += 1;
        return toolSearchUpstream({ id: `ts_${calls + 1}`, query: `round ${calls}` });
      };

      const events = parseEvents(
        await drainToString(openaiToAnthropicSSE(toolSearchUpstream(), { onToolSearch }))
      );

      // Interception runs on pass 1 and pass 2 (continuations 0 and 1 < 2),
      // then pass 3 hits the cap (continuations === 2) and falls through.
      assert.strictEqual(calls, 2, "onToolSearch invoked exactly MAX_CONTINUATIONS times");

      // Still exactly one message_start across all passes.
      const starts = events.filter((e) => e.type === "message_start");
      assert.strictEqual(starts.length, 1, "exactly one message_start");

      // Last-resort flush emits the final (unresolved) tool_search tool_use so
      // the client stream stays well-formed rather than hanging.
      const toolUse = events.filter(
        (e) => e.type === "content_block_start" && e.content_block?.type === "tool_use"
      );
      assert.strictEqual(toolUse.length, 1, "one tool_use flushed as last resort");
      assert.strictEqual(toolUse[0].content_block.name, "tool_search");

      assert.strictEqual(events.at(-1).type, "message_stop", "stream is finalized, not hung");
    } finally {
      if (prev === undefined) delete process.env.LYNKR_STREAM_TOOLSEARCH_MAX;
      else process.env.LYNKR_STREAM_TOOLSEARCH_MAX = prev;
    }
  });
});

// End-to-end: drive the transformer with the SAME onToolSearch contract the
// orchestrator uses (src/orchestrator/index.js), backed by the REAL
// tool-search-exec resolver rather than a mock. This exercises the full splice:
// progressive disclosure → streamed tool_search → normalize {id,name,args} →
// canResolveAll → resolve (mutating the live payload) → continuation stream.
// The only piece not covered here is invokeModel itself (a live provider call).
describe("SSE Transformer — tool_search interception end-to-end with the real resolver", () => {
  it("discloses, intercepts, resolves against the real catalog, and continues one clean stream", async () => {
    const catalog = [
      { name: "Read", description: "Read a file", input_schema: { type: "object", properties: {} } },
      { name: "Bash", description: "Run a shell command", input_schema: { type: "object", properties: {} } },
      { name: "github_create_issue", description: "Create a GitHub issue", input_schema: { type: "object", properties: {} } },
      { name: "slack_send_message", description: "Send a Slack message", input_schema: { type: "object", properties: {} } },
      { name: "k8s_restart_deployment", description: "Restart a Kubernetes deployment", input_schema: { type: "object", properties: {} } },
      { name: "postgres_query", description: "Run a SQL query", input_schema: { type: "object", properties: {} } },
    ];
    // The sanitized request payload, exactly as runAgentLoop holds it.
    const cleanPayload = {
      tools: catalog.map((t) => ({ ...t })),
      messages: [{ role: "user", content: "restart the kubernetes deployment" }],
    };

    // Progressive disclosure reduces the tool list and stores _toolCatalog.
    const disclosed = applyInitialDisclosure(cleanPayload, { topK: 2, coreTools: ["Read"] });
    assert.ok(disclosed, "disclosure applied");
    assert.ok(cleanPayload._toolCatalog, "full catalog stored on _toolCatalog");
    assert.ok(cleanPayload.tools.some((t) => t.name === "tool_search"), "tool_search injected");
    // Premise of this test: the tool the follow-up search asks for was NOT
    // surfaced by initial disclosure, so resolve() genuinely loads it new.
    assert.ok(
      !cleanPayload.tools.some((t) => t.name === "github_create_issue"),
      "github_create_issue should not be disclosed up front"
    );
    const toolsBefore = cleanPayload.tools.length;

    // Mirrors the orchestrator's onToolSearch body: normalize the transformer's
    // {id,name,args} shape, resolve against the stored catalog (mutating
    // messages + tools in place), and return the follow-up stream the model's
    // re-invoke would produce.
    const follow = textUpstream("Restarting the deployment now.");
    let loaded = null;
    const onToolSearch = async (searchCalls) => {
      const normalized = searchCalls.map((c) => ({
        id: c.id,
        function: { name: c.name, arguments: c.args || "{}" },
      }));
      if (!canResolveAll(normalized, cleanPayload._toolCatalog)) return null;
      loaded = resolve(normalized, cleanPayload.messages, cleanPayload._toolCatalog, {
        tools: cleanPayload.tools,
        topK: 2,
      }).loaded;
      return follow;
    };

    const events = parseEvents(
      await drainToString(
        openaiToAnthropicSSE(
          toolSearchUpstream({ id: "ts_real", query: "create a github issue" }),
          { onToolSearch }
        )
      )
    );

    // Resolver loaded the matching schema into the live tool list and appended
    // the assistant tool_use + user tool_result turns.
    assert.ok(loaded && loaded.includes("github_create_issue"), `loaded: ${loaded}`);
    assert.ok(cleanPayload.tools.some((t) => t.name === "github_create_issue"), "schema added to tools");
    assert.ok(cleanPayload.tools.length > toolsBefore, "live tool list grew");
    assert.deepStrictEqual(
      cleanPayload.messages.map((m) => m.role),
      ["user", "assistant", "user"],
      "tool_use + tool_result turns appended to the conversation"
    );
    assert.strictEqual(cleanPayload.messages[1].content[0].type, "tool_use");
    assert.strictEqual(cleanPayload.messages[2].content[0].type, "tool_result");

    // The client sees exactly one lifecycle, the follow-up answer, and NO
    // tool_search tool_use leak.
    assert.strictEqual(events.filter((e) => e.type === "message_start").length, 1, "one message_start");
    assert.strictEqual(
      events.filter((e) => e.type === "content_block_start" && e.content_block?.type === "tool_use").length,
      0,
      "tool_search never leaked to the client"
    );
    const text = events
      .filter((e) => e.type === "content_block_delta" && e.delta?.type === "text_delta")
      .map((e) => e.delta.text)
      .join("");
    assert.strictEqual(text, "Restarting the deployment now.");
    assert.strictEqual(events.at(-1).type, "message_stop");
  });
});
