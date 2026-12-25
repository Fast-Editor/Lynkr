/**
 * Phase 2b — cross-format SSE streaming transform.
 *
 * When the client speaks Anthropic but the tier-resolved upstream speaks
 * OpenAI Chat Completions, the buffered path costs a full generation of
 * latency before the client sees a single token. This module reshapes the
 * upstream's SSE deltas into Anthropic Messages events in flight.
 *
 * The hard part is tool calls: OpenAI streams tool_calls[i].function.arguments
 * as unparseable JSON slivers spread across chunks. The transformer
 * accumulates fragments per tool index and emits one clean
 * content_block_start + content_block_delta(input_json_delta) +
 * content_block_stop per COMPLETE tool_use, at stream end — matching the
 * shape Lynkr's buffered synthesis has always sent, so clients see no
 * difference in event structure.
 *
 * Default on; kill switch LYNKR_STREAM_TRANSFORM=false. The buffered path
 * stays for body.stream === false and for hallucination-recovery re-prompts
 * (which require a parsed, buffered response).
 */
const logger = require("../logger");

// Upstreams whose streaming streaming wire format is OpenAI Chat Completions SSE.
// ollama is excluded (own format + buffering quirks); zai is excluded (its
// invoke fn converts buffered responses to Anthropic, and its Anthropic-format
// endpoint has the native passthrough path instead). moonshot joined the list
// once invokeMoonshot learned to return the raw stream (its old forced
// stream:false predated this transformer). reasoning_content deltas (kimi/
// glm/gpt-oss/cursor thoughts) are reshaped into Anthropic thinking blocks
// (2026-09-27) so the thinking phase streams live instead of dropping.
// baidu (Qianfan's /v2/chat/completions) already returns the raw stream the
// same way moonshot does (invokeBaidu's `if (response?.stream) return
// response;`) and its endpoint is documented as OpenAI-compatible — but
// unlike moonshot this hasn't been E2E-verified against a live key as of
// this addition. If Qianfan's SSE deltas turn out not to match
// choices[0].delta exactly, remove it from this list (or set
// LYNKR_STREAM_TRANSFORM_PROVIDERS to exclude it) rather than patching the
// shared transformer for one provider's quirk.
const DEFAULT_OPENAI_SSE_PROVIDERS = [
  "openai",
  "cursor",
  "atlas",
  "cheaperinference",
  "atmorouter",
  "runcrate",
  "openscale",
  "standardcompute",
  "atlara",
  "bf16",
  "trustedrouter",
  "azure-openai",
  "openrouter",
  "databricks",
  "lmstudio",
  "llamacpp",
  "moonshot",
  "baidu",
  // fireworks (api.fireworks.ai/inference/v1/chat/completions) is documented
  // as OpenAI-compatible SSE — same baidu caveat applies: E2E-unverified
  // against a live key as of this addition. If its deltas turn out not to
  // match choices[0].delta exactly, remove it from this list rather than
  // patching the shared transformer for one provider's quirk.
  "fireworks",
  // orcarouter (api.orcarouter.ai/v1/chat/completions) is OpenAI-compatible
  // SSE — E2E-verified live 2026-09-12 through invokeOrcaRouter.
  "orcarouter",
];

// llama.cpp specific: reasoning-capable local builds (live-confirmed on this
// deployment's GPT-OSS model) emit `delta.reasoning_content` before any
// `delta.content`. This transformer only reads delta.content (see the
// per-chunk loop below) — reasoning deltas are silently dropped, so a client
// streaming through this path sees nothing at all during the thinking phase
// and, if reasoning consumes the whole max_tokens budget, nothing ever.
// Default OFF (buffered instead) for exactly the same reason Ollama already
// defaults to buffering (LYNKR_OLLAMA_BUFFER_RESPONSES) — the buffered path's
// convertOpenRouterResponseToAnthropic already lifts reasoning_content into a
// proper `thinking` block, so no data is lost there. Opt into live streaming
// (and accept dropped thinking text) via LYNKR_LLAMACPP_BUFFER_RESPONSES=false.
function _transformProviders() {
  const env = process.env.LYNKR_STREAM_TRANSFORM_PROVIDERS;
  if (env) {
    return new Set(env.split(",").map((s) => s.trim()).filter(Boolean));
  }
  const bufferLlamacpp = process.env.LYNKR_LLAMACPP_BUFFER_RESPONSES !== "false";
  return new Set(
    bufferLlamacpp
      ? DEFAULT_OPENAI_SSE_PROVIDERS.filter((p) => p !== "llamacpp")
      : DEFAULT_OPENAI_SSE_PROVIDERS,
  );
}

function shouldTransform(clientWantsStream, provider) {
  // Default ON since 2026-07-21 (E2E-verified against live upstreams);
  // LYNKR_STREAM_TRANSFORM=false is the kill switch, mirroring
  // LYNKR_NATIVE_PASSTHROUGH. Kill switches stay on streaming paths because
  // past the first byte a stream cannot be retried — reverting behavior via
  // env + restart beats reverting code during an incident.
  if (process.env.LYNKR_STREAM_TRANSFORM === "false") return false;
  if (clientWantsStream !== true) return false;
  return _transformProviders().has(provider);
}

// Streaming tool_search interception (item 1B). Default ON; kill switch
// LYNKR_STREAM_TOOLSEARCH=false. Mirrors the LYNKR_STREAM_TRANSFORM kill
// switch — reverting behavior via env + restart beats reverting code during
// an incident, and a stream can't be retried past the first byte. When off,
// progressive tool disclosure is also suppressed on the transform path (see
// runAgentLoop) so an unresolved tool_search can never leak to the client.
function streamToolSearchEnabled() {
  return process.env.LYNKR_STREAM_TOOLSEARCH !== "false";
}

function _sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function _mapFinishReason(reason) {
  switch (reason) {
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "stop":
    default:
      return "end_turn";
  }
}

/** Normalize a web ReadableStream or Node Readable into an async iterator of Buffers. */
async function* _iterateStream(stream) {
  if (typeof stream.getReader === "function") {
    const reader = stream.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      try { reader.releaseLock(); } catch { /* released */ }
    }
  } else {
    yield* stream;
  }
}

/** Split an SSE byte stream into `data:` payload strings. */
async function* _sseDataLines(stream) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of _iterateStream(stream)) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data:")) yield trimmed.slice(5).trim();
    }
  }
  const trimmed = buffer.trim();
  if (trimmed.startsWith("data:")) yield trimmed.slice(5).trim();
}

/**
 * Core transform: OpenAI Chat Completions SSE → Anthropic Messages SSE.
 * Yields Anthropic SSE event strings. `stats` accumulates for the onClose
 * finalizer: tool names/arg sizes and usage, gathered DURING the stream so
 * telemetry needs no second pass.
 */
async function* _openaiToAnthropicEvents(upstream, opts = {}) {
  const fallbackModel = opts.model || "unknown";
  const stats = {
    toolCalls: [], // { name, argBytes }
    usage: { input_tokens: null, output_tokens: null },
    stopReason: null,
  };

  let started = false;
  let messageId = null;
  let model = fallbackModel;
  let nextIndex = 0;
  let textIndex = null; // open text block index, null when closed
  let thinkingIndex = null; // open thinking block index, null when closed
  let finishReason = null;
  const toolAcc = new Map(); // openai tool index -> { id, name, args }

  const startMessage = function* () {
    if (started) return;
    started = true;
    yield _sse("message_start", {
      type: "message_start",
      message: {
        id: messageId || `msg_${Date.now()}`,
        type: "message",
        role: "assistant",
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 1 },
      },
    });
    // LYNKR_VISIBLE_ROUTING badge — a clean first text block, before any
    // upstream content. Unlike the byte-pipe passthrough, the transformer
    // owns the indices, so the badge slots in properly.
    if (opts.badgeText) {
      const index = nextIndex++;
      yield _sse("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
      yield _sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: opts.badgeText } });
      yield _sse("content_block_stop", { type: "content_block_stop", index });
    }
  };

  // GLM-family reasoning leak filter (streaming twin of the fix in
  // convertOpenAIToAnthropic): suppresses matched <think>…</think> spans and
  // strips a bare orphan closing tag from visible text deltas, holding back
  // trailing partial-tag fragments so tags split across chunk boundaries
  // still match. Orphan pre-text has already been emitted by the time the
  // closer arrives — a stream can't retract — so only the tag is removed.
  let _inThink = false;
  let _tagTail = "";
  const _partialTagLen = (s) => {
    for (let k = Math.min(8, s.length); k > 0; k--) {
      const suf = s.slice(-k);
      if ("</think>".startsWith(suf) || "<think>".startsWith(suf)) return k;
    }
    return 0;
  };
  const filterThink = (text) => {
    let s = _tagTail + text;
    _tagTail = "";
    let out = "";
    for (;;) {
      if (_inThink) {
        const close = s.indexOf("</think>");
        if (close === -1) break; // still inside thinking — discard s (tail kept below)
        s = s.slice(close + 8);
        _inThink = false;
      } else {
        const open = s.indexOf("<think>");
        const close = s.indexOf("</think>");
        if (close !== -1 && (open === -1 || close < open)) {
          out += s.slice(0, close); // orphan closer: drop the tag only
          s = s.slice(close + 8);
        } else if (open !== -1) {
          out += s.slice(0, open);
          s = s.slice(open + 7);
          _inThink = true;
        } else {
          break;
        }
      }
    }
    const keep = _partialTagLen(s);
    if (keep > 0) _tagTail = s.slice(-keep);
    if (!_inThink && s.length > keep) out += s.slice(0, s.length - keep);
    return out;
  };

  const closeThinkingBlock = function* () {
    if (thinkingIndex === null) return;
    yield _sse("content_block_stop", { type: "content_block_stop", index: thinkingIndex });
    thinkingIndex = null;
  };

  const closeTextBlock = function* () {
    // Flush a held-back fragment that turned out not to be a tag.
    if (_tagTail && !_inThink && textIndex !== null) {
      yield _sse("content_block_delta", {
        type: "content_block_delta",
        index: textIndex,
        delta: { type: "text_delta", text: _tagTail },
      });
      _tagTail = "";
    }
    if (textIndex === null) return;
    yield _sse("content_block_stop", { type: "content_block_stop", index: textIndex });
    textIndex = null;
  };

  const flushToolBlocks = function* () {
    for (const [, tool] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      const index = nextIndex++;
      const args = tool.args || "{}";
      yield _sse("content_block_start", {
        type: "content_block_start",
        index,
        content_block: {
          type: "tool_use",
          id: tool.id || `toolu_${Date.now()}_${index.toString(36)}`,
          name: tool.name || "unknown",
          input: {},
        },
      });
      yield _sse("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: args },
      });
      yield _sse("content_block_stop", { type: "content_block_stop", index });
      stats.toolCalls.push({ name: tool.name || "unknown", argBytes: args.length });
    }
    toolAcc.clear();
  };

  // Continuation loop: on a tool_search-only turn the interception block below
  // resolves it server-side and re-enters with the upstream's follow-up
  // response, streaming it on the SAME client connection. Persistent state
  // (started/messageId/model/nextIndex/textIndex/thinkingIndex/stats) is
  // declared ONCE above and survives across passes, so the client sees exactly
  // one message_start and monotonically increasing block indices. Per-pass
  // state is reset at the top of each iteration.
  const MAX_CONTINUATIONS = (() => {
    const n = Number.parseInt(process.env.LYNKR_STREAM_TOOLSEARCH_MAX, 10);
    return Number.isNaN(n) ? 3 : Math.max(1, n);
  })();
  let continuations = 0;
  let currentUpstream = upstream;

  for (;;) {
  finishReason = null;
  toolAcc.clear();
  _inThink = false;
  _tagTail = "";

  try {
    for await (const payload of _sseDataLines(currentUpstream)) {
      if (payload === "[DONE]") break;

      let chunk;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue; // partial/garbled chunk — skip, never crash the stream
      }

      if (chunk.id && !messageId) messageId = chunk.id;
      if (chunk.model) model = chunk.model;
      if (chunk.usage) {
        if (chunk.usage.prompt_tokens != null) stats.usage.input_tokens = chunk.usage.prompt_tokens;
        if (chunk.usage.completion_tokens != null) stats.usage.output_tokens = chunk.usage.completion_tokens;
        const cached = chunk.usage.prompt_tokens_details?.cached_tokens;
        if (cached != null) stats.usage.cache_read_input_tokens = cached;
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};

      yield* startMessage();

      // Reasoning deltas (kimi/glm/gpt-oss/cursor-ACP thoughts) become a
      // proper Anthropic thinking block so clients show live activity during
      // the thinking phase instead of dead air (2026-09-26 complaint: badge,
      // then minutes of silence). Thinking and text are sequential blocks —
      // close one before opening the other.
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
        yield* closeTextBlock();
        if (thinkingIndex === null) {
          thinkingIndex = nextIndex++;
          yield _sse("content_block_start", {
            type: "content_block_start",
            index: thinkingIndex,
            content_block: { type: "thinking", thinking: "" },
          });
        }
        yield _sse("content_block_delta", {
          type: "content_block_delta",
          index: thinkingIndex,
          delta: { type: "thinking_delta", thinking: delta.reasoning_content },
        });
      }

      // Text deltas are straightforward: open a block on first text, then
      // emit a text_delta per chunk.
      if (typeof delta.content === "string" && delta.content.length > 0) {
        const visible = filterThink(delta.content);
        if (visible.length > 0) {
          yield* closeThinkingBlock();
          if (textIndex === null) {
            textIndex = nextIndex++;
            yield _sse("content_block_start", {
              type: "content_block_start",
              index: textIndex,
              content_block: { type: "text", text: "" },
            });
          }
          yield _sse("content_block_delta", {
            type: "content_block_delta",
            index: textIndex,
            delta: { type: "text_delta", text: visible },
          });
        }
      }

      // Tool-call fragments: accumulate per OpenAI tool index. Fragments of
      // function.arguments are NOT parseable individually — only the full
      // concatenation is valid JSON, so blocks are emitted at stream end.
      if (Array.isArray(delta.tool_calls)) {
        yield* closeThinkingBlock();
        yield* closeTextBlock();
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          if (!toolAcc.has(idx)) toolAcc.set(idx, { id: null, name: null, args: "" });
          const acc = toolAcc.get(idx);
          if (tc.id) acc.id = tc.id;
          if (tc.function?.name) acc.name = (acc.name || "") + tc.function.name;
          if (typeof tc.function?.arguments === "string") acc.args += tc.function.arguments;
        }
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, "[SSETransform] Upstream stream failed mid-flight");
    yield* startMessage();
    yield* closeThinkingBlock();
    yield* closeTextBlock();
    yield _sse("error", {
      type: "error",
      error: { type: "overloaded_error", message: `Lynkr: upstream stream failed — retry (${err.message})` },
    });
    stats.stopReason = "stream_error";
    stats.finishReason = finishReason ?? null;
    if (opts.onClose) { try { opts.onClose(stats); } catch { /* non-fatal */ } }
    return;
  }

  // Normal end of stream ([DONE] or upstream EOF).
  yield* startMessage();
  yield* closeThinkingBlock();
  yield* closeTextBlock();

  // An EOF with no finish_reason is a dropped upstream, not a completed
  // turn. Mapping it to end_turn hands the client a success-shaped stop —
  // agent loops halt mid-task believing the model chose to stop (live
  // incident 2026-08-19: opencode stalled between tool calls; the stream
  // closed as end_turn with null output tokens). Spec-compliant upstreams
  // always send finish_reason on the last choice chunk, so signal an error
  // and let the client retry, mirroring the mid-flight failure path above.
  // Accumulated tool fragments are NOT flushed: without finish_reason their
  // argument JSON may be truncated mid-string.
  if (!finishReason) {
    logger.warn(
      {
        droppedToolFragments: toolAcc.size,
        inputTokens: stats.usage.input_tokens,
        outputTokens: stats.usage.output_tokens,
      },
      "[SSETransform] Upstream ended without finish_reason — signaling stream error"
    );
    yield _sse("error", {
      type: "error",
      error: { type: "overloaded_error", message: "Lynkr: upstream ended without finish_reason — retry" },
    });
    stats.stopReason = "stream_error";
    stats.finishReason = null;
    if (opts.onClose) { try { opts.onClose(stats); } catch { /* non-fatal */ } }
    return;
  }

  // INTERCEPTION — progressive tool disclosure on the streaming path. If the
  // whole turn is tool_search call(s), hand them to opts.onToolSearch, which
  // resolves them server-side and returns the upstream's follow-up stream. We
  // then re-enter the loop WITHOUT flushing or finalizing, so the internal
  // tool_search tool_use never reaches the client. Bounded by
  // MAX_CONTINUATIONS so a model that loops search→search can't stream
  // forever; on the cap (or any failure) we fall through to flush so the
  // client stream stays well-formed.
  const accs = [...toolAcc.values()];
  const allToolSearch =
    accs.length > 0 &&
    accs.every((t) => String(t.name || "").toLowerCase() === "tool_search");
  if (allToolSearch && typeof opts.onToolSearch === "function" && continuations < MAX_CONTINUATIONS) {
    const searchCalls = accs.map((t, i) => ({
      id: t.id || `toolu_search_${i}`,
      name: t.name,
      args: t.args || "{}",
    }));
    continuations++;
    let next = null;
    try {
      next = await opts.onToolSearch(searchCalls);
    } catch (err) {
      logger.warn({ err: err.message }, "[SSETransform] tool_search continuation threw");
      next = null;
    }
    if (next) {
      currentUpstream = next;
      continue; // re-enter the loop: do NOT flush, do NOT finalize
    }
    logger.warn(
      { continuations, max: MAX_CONTINUATIONS },
      "[SSETransform] tool_search continuation produced no stream — flushing tool_use as last resort"
    );
    // fall through to flush
  }

  yield* flushToolBlocks();

  const stopReason = _mapFinishReason(finishReason);
  stats.stopReason = stopReason;
  stats.finishReason = finishReason;
  // Usage ordering problem, solved here: the Anthropic protocol reports
  // input_tokens in message_start, but OpenAI-shaped upstreams (Azure
  // Responses API especially) only deliver usage at END of stream — so our
  // message_start necessarily went out with input_tokens: 0. Emit the real
  // cumulative usage in the final message_delta instead: Anthropic's own
  // newer streams carry input_tokens/cache fields here, and SDK clients
  // (incl. opencode's @ai-sdk/anthropic) merge message_delta usage over
  // message_start. Without this, clients see only output tokens (~tens) and
  // render nonsense like "Context: 64 tokens, 0% used" for a 60k-token
  // prompt — and misprice every turn.
  yield _sse("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: {
      output_tokens: stats.usage.output_tokens ?? 0,
      ...(stats.usage.input_tokens != null ? { input_tokens: stats.usage.input_tokens } : {}),
      ...(stats.usage.cache_read_input_tokens != null
        ? { cache_read_input_tokens: stats.usage.cache_read_input_tokens }
        : {}),
    },
  });
  yield _sse("message_stop", { type: "message_stop" });
  break;
  }

  if (opts.onClose) { try { opts.onClose(stats); } catch { /* non-fatal */ } }
}

/**
 * OpenAI SSE → Anthropic SSE. Returns a web ReadableStream (exposes
 * getReader(), matching what the router's stream-forwarding path expects).
 */
function openaiToAnthropicSSE(upstream, opts = {}) {
  const generator = _openaiToAnthropicEvents(upstream, opts);
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await generator.next();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(value));
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      try { await generator.return(); } catch { /* already finished */ }
    },
  });
}

/**
 * Anthropic SSE → OpenAI SSE. The symmetric direction — unused by Lynkr's
 * current routes (OpenAI-speaking clients get buffered conversion) but kept
 * so both directions live and are tested together.
 */
async function* _anthropicToOpenaiEvents(upstream, opts = {}) {
  const model = opts.model || "unknown";
  let id = `chatcmpl_${Date.now()}`;
  let usage = null;
  let stopReason = null;
  const blockTypes = new Map(); // anthropic block index -> type
  let toolOrdinal = -1; // openai tool_calls array index

  const chunk = (delta, finish = null) => ({
    id,
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage && finish ? { usage } : {}),
  });

  for await (const payload of _sseDataLines(upstream)) {
    let evt;
    try {
      evt = JSON.parse(payload);
    } catch {
      continue;
    }

    switch (evt.type) {
      case "message_start":
        if (evt.message?.id) id = evt.message.id;
        if (evt.message?.usage?.input_tokens != null) {
          usage = { prompt_tokens: evt.message.usage.input_tokens, completion_tokens: 0, total_tokens: evt.message.usage.input_tokens };
        }
        yield `data: ${JSON.stringify(chunk({ role: "assistant", content: "" }))}\n\n`;
        break;
      case "content_block_start":
        blockTypes.set(evt.index, evt.content_block?.type);
        if (evt.content_block?.type === "tool_use") {
          toolOrdinal += 1;
          yield `data: ${JSON.stringify(chunk({
            tool_calls: [{
              index: toolOrdinal,
              id: evt.content_block.id,
              type: "function",
              function: { name: evt.content_block.name, arguments: "" },
            }],
          }))}\n\n`;
        }
        break;
      case "content_block_delta":
        if (evt.delta?.type === "text_delta") {
          yield `data: ${JSON.stringify(chunk({ content: evt.delta.text }))}\n\n`;
        } else if (evt.delta?.type === "input_json_delta") {
          yield `data: ${JSON.stringify(chunk({
            tool_calls: [{ index: toolOrdinal, function: { arguments: evt.delta.partial_json } }],
          }))}\n\n`;
        }
        break;
      case "message_delta":
        if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
        if (evt.usage?.output_tokens != null) {
          usage = usage || { prompt_tokens: 0 };
          usage.completion_tokens = evt.usage.output_tokens;
          usage.total_tokens = (usage.prompt_tokens || 0) + evt.usage.output_tokens;
        }
        break;
      case "message_stop": {
        const finish = stopReason === "tool_use" ? "tool_calls" : stopReason === "max_tokens" ? "length" : "stop";
        yield `data: ${JSON.stringify(chunk({}, finish))}\n\n`;
        yield "data: [DONE]\n\n";
        break;
      }
      default:
        break; // ping, content_block_stop — no OpenAI equivalent needed
    }
  }
}

function anthropicToOpenaiSSE(upstream, opts = {}) {
  const generator = _anthropicToOpenaiEvents(upstream, opts);
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await generator.next();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(value));
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      try { await generator.return(); } catch { /* already finished */ }
    },
  });
}

module.exports = {
  shouldTransform,
  streamToolSearchEnabled,
  openaiToAnthropicSSE,
  anthropicToOpenaiSSE,
  // Exported for unit tests.
  _openaiToAnthropicEvents,
  _anthropicToOpenaiEvents,
  // Exported for reuse by other SSE adapters (e.g. azure-responses-sse.js) —
  // generic, provider-agnostic SSE byte-stream parsing with no OpenAI-specific
  // behavior, worth sharing rather than reimplementing per adapter.
  _iterateStream,
  _sseDataLines,
};
