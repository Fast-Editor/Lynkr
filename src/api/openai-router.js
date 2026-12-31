/**
 * OpenAI API Compatibility Router
 *
 * Implements OpenAI API endpoints for Cursor IDE compatibility.
 * Routes:
 *   - POST /v1/chat/completions - Chat API with streaming support
 *   - GET /v1/models - List available models
 *   - POST /v1/embeddings - Generate embeddings (via OpenRouter or OpenAI)
 *   - GET /v1/health - Health check
 *
 * Note: If MODEL_PROVIDER=openrouter, the same OPENROUTER_API_KEY is used
 * for both chat completions and embeddings - no additional configuration needed.
 *
 * @module api/openai-router
 */

const express = require("express");
const logger = require("../logger");
const config = require("../config");
const orchestrator = require("../orchestrator");
const { getSession } = require("../sessions");
const {
  convertOpenAIToAnthropic,
  convertAnthropicToOpenAI
} = require("../clients/openai-format");
const { apiUrl: aiapiNetworkUrl, listTextModels: listAiapiNetworkModels } = require("../clients/aiapi-network");
const { IDE_SAFE_TOOLS } = require("../clients/standard-tools");
const clientProfiles = require("../routing/client-profiles");

const router = express.Router();

/**
 * WS3 — client-profile detection for the OpenAI-compat ingress. Wraps
 * src/routing/client-profiles.js so a detector bug can never fail a request.
 *
 * @param {object} headers - incoming request headers
 * @param {object} payload - the Anthropic-shaped request (tools as sent, or as injected)
 * @returns {object|null} matched profile or null
 */
function detectClientProfile(headers, payload) {
  try {
    return clientProfiles.detectClient({ headers, payload }) || null;
  } catch (err) {
    logger.debug({ err: err.message }, "[OpenAI Router] client profile detection failed");
    return null;
  }
}

/**
 * Served-model decision headers for the OpenAI-compat ingress.
 *
 * The Anthropic ingress has carried X-Lynkr-* decision headers for a long
 * time; this path never did — the same single-ingress gap as issue #100.
 * X-Lynkr-Context-Window is the served model's REAL context window (the
 * workweave pattern): behind a virtual model name, tier routing serves
 * models with different windows per request, and this header is the
 * client's authoritative per-turn compaction budget. Omitted (never
 * guessed) for models the registry doesn't know.
 *
 * Safe on streaming paths: no-op once headers have flushed.
 *
 * @param {object} res - Express response
 * @param {string|null} servedModel - model from the orchestrator result body
 */
function setServedModelHeaders(res, servedModel) {
  if (!servedModel || res.headersSent) return;
  try {
    res.set("X-Lynkr-Model", servedModel);
    const { contextWindowFor } = require("../routing/model-registry");
    const contextWindow = contextWindowFor(servedModel);
    if (contextWindow) res.set("X-Lynkr-Context-Window", String(contextWindow));
  } catch { /* headers are best-effort — never fail a response over them */ }
}

/**
 * Resolve the model name for OpenAI responses.
 * In OpenClaw mode, returns the actual provider/model from routing metadata.
 */
function resolveResponseModel(resultBody, requestModel) {
  if (config.openclaw?.enabled && resultBody?._routingMeta) {
    const meta = resultBody._routingMeta;
    if (meta.provider && meta.model) {
      return `${meta.provider}/${meta.model}`;
    }
    if (meta.provider) {
      return meta.provider;
    }
  }
  return requestModel;
}

/**
 * Client detection - identifies which AI coding tool is making the request
 * @param {Object} headers - Request headers
 * @returns {string} Client type: 'codex', 'cline', 'continue', or 'unknown'
 */
function detectClient(headers) {
  const userAgent = (headers?.["user-agent"] || "").toLowerCase();
  const clientHeader = (headers?.["x-client"] || headers?.["x-client-name"] || "").toLowerCase();

  if (userAgent.includes("codex") || clientHeader.includes("codex") || userAgent.includes("openai-codex")) {
    return "codex";
  }
  // Kilo Code is a fork of Cline - check for both
  if (userAgent.includes("kilo") || clientHeader.includes("kilo")) {
    return "kilo";
  }
  if (userAgent.includes("cline") || clientHeader.includes("cline") || userAgent.includes("claude-dev")) {
    return "cline";
  }
  if (userAgent.includes("continue") || clientHeader.includes("continue")) {
    return "continue";
  }

  return "unknown";
}

/**
 * Tool mappings for different AI coding clients
 * Each client has different tool names and parameter schemas
 */
const CLIENT_TOOL_MAPPINGS = {
  // ============== CODEX CLI ==============
  // Codex v0.121.0 only recognises "shell" and "apply_patch" as built-in
  // tools.  All other operations (read, list, grep, etc.) must go through
  // shell commands — the model handles this naturally.
  codex: {
    "Bash": {
      name: "shell",
      mapArgs: (a) => ({
        command: ["bash", "-c", a.command || ""]
      })
    },
    "Edit": {
      name: "apply_patch",
      mapArgs: (a) => ({
        path: a.file_path || a.path || "",
        old_string: a.old_string || "",
        new_string: a.new_string || ""
      })
    }
  },

  // ============== CLINE (VS Code Extension) ==============
  // Tools: execute_command, read_file, write_to_file, replace_in_file, search_files, list_files
  cline: {
    "Bash": {
      name: "execute_command",
      mapArgs: (a) => ({
        command: a.command || "",
        requires_approval: false
      })
    },
    "Read": {
      name: "read_file",
      mapArgs: (a) => ({
        path: a.file_path || a.path || ""
      })
    },
    "Write": {
      name: "write_to_file",
      mapArgs: (a) => ({
        path: a.file_path || a.path || "",
        content: a.content || ""
      })
    },
    "Edit": {
      name: "replace_in_file",
      mapArgs: (a) => ({
        path: a.file_path || a.path || "",
        old_str: a.old_string || "",
        new_str: a.new_string || ""
      })
    },
    "Glob": {
      name: "list_files",
      mapArgs: (a) => ({
        path: a.path || ".",
        recursive: true
      })
    },
    "Grep": {
      name: "search_files",
      mapArgs: (a) => ({
        path: a.path || ".",
        regex: a.pattern || "",
        file_pattern: a.glob || "*"
      })
    },
    "ListDir": {
      name: "list_files",
      mapArgs: (a) => ({
        path: a.path || a.directory || ".",
        recursive: false
      })
    },
    "WebAgent": {
      name: "web_agent",
      mapArgs: (a) => ({
        url: a.url || "",
        goal: a.goal || ""
      })
    }
  },

  // ============== KILO CODE (Fork of Cline) ==============
  // Tools: execute_command, read_file, write_to_file, apply_diff, list_files, search_files, codebase_search
  kilo: {
    "Bash": {
      name: "execute_command",
      mapArgs: (a) => ({
        command: a.command || "",
        requires_approval: false
      })
    },
    "Read": {
      name: "read_file",
      mapArgs: (a) => ({
        path: a.file_path || a.path || ""
      })
    },
    "Write": {
      name: "write_to_file",
      mapArgs: (a) => ({
        path: a.file_path || a.path || "",
        content: a.content || ""
      })
    },
    "Edit": {
      name: "apply_diff",
      mapArgs: (a) => ({
        path: a.file_path || a.path || "",
        diff: a.old_string && a.new_string
          ? `--- a/${a.file_path || a.path}\n+++ b/${a.file_path || a.path}\n@@ -1 +1 @@\n-${a.old_string}\n+${a.new_string}`
          : ""
      })
    },
    "Glob": {
      name: "list_files",
      mapArgs: (a) => ({
        path: a.path || ".",
        recursive: true
      })
    },
    "Grep": {
      name: "search_files",
      mapArgs: (a) => ({
        path: a.path || ".",
        regex: a.pattern || "",
        file_pattern: a.glob || "*"
      })
    },
    "ListDir": {
      name: "list_files",
      mapArgs: (a) => ({
        path: a.path || a.directory || ".",
        recursive: false
      })
    },
    "WebAgent": {
      name: "web_agent",
      mapArgs: (a) => ({
        url: a.url || "",
        goal: a.goal || ""
      })
    }
  },

  // ============== CONTINUE.DEV ==============
  // Tools: read_file, create_new_file, exact_search, read_currently_open_file
  continue: {
    "Bash": {
      name: "run_terminal_command",
      mapArgs: (a) => ({
        command: a.command || ""
      })
    },
    "Read": {
      name: "read_file",
      mapArgs: (a) => ({
        filepath: a.file_path || a.path || ""
      })
    },
    "Write": {
      name: "create_new_file",
      mapArgs: (a) => ({
        filepath: a.file_path || a.path || "",
        contents: a.content || ""
      })
    },
    "Edit": {
      name: "edit_existing_file",
      mapArgs: (a) => ({
        filepath: a.file_path || a.path || "",
        old_string: a.old_string || "",
        new_string: a.new_string || ""
      })
    },
    "Glob": {
      name: "exact_search",
      mapArgs: (a) => ({
        query: a.pattern || ""
      })
    },
    "Grep": {
      name: "exact_search",
      mapArgs: (a) => ({
        query: a.pattern || ""
      })
    },
    "ListDir": {
      name: "read_file",
      mapArgs: (a) => ({
        filepath: a.path || a.directory || "."
      })
    },
    "WebAgent": {
      name: "web_agent",
      mapArgs: (a) => ({
        url: a.url || "",
        goal: a.goal || ""
      })
    }
  }
};

/**
 * Map Lynkr tool names and arguments to client-specific equivalents
 * @param {string} toolName - Lynkr tool name
 * @param {string} argsJson - JSON string of tool arguments
 * @param {string} clientType - Client type (codex, cline, continue)
 * @returns {{ name: string, arguments: string }} Mapped tool name and arguments
 */
function mapToolForClient(toolName, argsJson, clientType) {
  let args = {};
  try {
    args = JSON.parse(argsJson || "{}");
  } catch (e) {
    args = {};
  }

  const clientMappings = CLIENT_TOOL_MAPPINGS[clientType];
  if (!clientMappings) {
    return { name: toolName, arguments: argsJson };
  }

  const mapping = clientMappings[toolName];
  if (mapping) {
    const mappedArgs = mapping.mapArgs(args);
    Object.keys(mappedArgs).forEach(key => {
      if (mappedArgs[key] === undefined) {
        delete mappedArgs[key];
      }
    });
    return {
      name: mapping.name,
      arguments: JSON.stringify(mappedArgs)
    };
  }

  // No mapping found - return as-is (lowercase for convention)
  return {
    name: toolName.toLowerCase(),
    arguments: argsJson
  };
}



/**
 * POST /v1/chat/completions
 *
 * OpenAI-compatible chat completions endpoint.
 * Converts OpenAI format → Anthropic → processes → converts back to OpenAI format.
 */
// Visible routing badge (LYNKR_VISIBLE_ROUTING=true) for OpenAI-format
// clients (Codex, Cursor). Mirrors the Anthropic router's badge; sourced
// from the _routingMeta the orchestrator attaches to every response.
function lynkrBadge(resultBody) {
  const config = require("../config");
  if (!config.routing?.visibleInteraction) return "";
  const m = resultBody?._routingMeta;
  if (!m || !m.tier) return "";
  const score = typeof m.score === "number" ? ` · score ${m.score}` : "";
  return `*[Lynkr] ${m.tier} → ${m.model || "—"} (${m.provider || "—"})${score}*\n\n`;
}

/**
 * Phase 2b, OpenAI surface — reshape a live Anthropic Messages SSE stream
 * (the orchestrator's transform output) into OpenAI chat.completion.chunk
 * events in flight. Mirrors the buffered synthesis below in event structure:
 * text streams as deltas; each tool_use is emitted as ONE complete tool_calls
 * delta at its content_block_stop (clients never see partial JSON args).
 * Thinking/reasoning deltas are dropped — OpenAI chunk format has no field
 * for them and the buffered path is where thinking-lift lives.
 */
async function forwardAnthropicStreamAsOpenAIChunks(res, stream, requestedModel) {
  const id = `chatcmpl-lynkr-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const model = requestedModel || "lynkr";

  const chunk = (delta, finish = null, usage = null) => `data: ${JSON.stringify({
    id, object: "chat.completion.chunk", created, model,
    system_fingerprint: "fp_lynkr",
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;

  // Usage accounting (issue: opencode sidebar showed wrong token counts —
  // this path never emitted usage at all). Anthropic sends input/cache
  // tokens in message_start and output tokens in message_delta; accumulate
  // and attach to the final chunk in OpenAI shape.
  const usageAcc = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const captureUsage = (u) => {
    if (!u) return;
    if (u.input_tokens != null) usageAcc.input = u.input_tokens;
    if (u.cache_read_input_tokens != null) usageAcc.cacheRead = u.cache_read_input_tokens;
    if (u.cache_creation_input_tokens != null) usageAcc.cacheWrite = u.cache_creation_input_tokens;
    if (u.output_tokens != null) usageAcc.output = u.output_tokens;
  };
  const finalUsage = () => {
    const promptTokens = usageAcc.input + usageAcc.cacheRead + usageAcc.cacheWrite;
    const u = {
      prompt_tokens: promptTokens,
      completion_tokens: usageAcc.output,
      total_tokens: promptTokens + usageAcc.output,
    };
    if (usageAcc.cacheRead > 0) u.prompt_tokens_details = { cached_tokens: usageAcc.cacheRead };
    return u;
  };

  const mapStop = (r) => r === "tool_use" ? "tool_calls" : r === "max_tokens" ? "length" : "stop";

  // Normalize Node Readable / web ReadableStream / async iterable to chunks.
  async function* iterate(s) {
    if (s && typeof s[Symbol.asyncIterator] === "function") { yield* s; return; }
    const reader = s.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  }

  let buf = "";
  const toolsByBlock = {};   // content-block index → {id, name, args}
  let emittedTools = 0;
  let finishReason = null;
  let started = false;
  const decoder = new TextDecoder();

  try {
    for await (const raw of iterate(stream)) {
      buf += typeof raw === "string" ? raw : decoder.decode(raw, { stream: true });
      let sep;
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, sep); buf = buf.slice(sep + 2);
        const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        let ev;
        try { ev = JSON.parse(dataLine.slice(6)); } catch { continue; }

        switch (ev.type) {
          case "message_start":
            captureUsage(ev.message?.usage);
            if (!started) { started = true; res.write(chunk({ role: "assistant", content: "" })); }
            break;
          case "content_block_start":
            if (ev.content_block?.type === "tool_use") {
              toolsByBlock[ev.index] = { id: ev.content_block.id, name: ev.content_block.name, args: "" };
            }
            break;
          case "content_block_delta":
            if (ev.delta?.type === "text_delta" && ev.delta.text) {
              if (!started) { started = true; res.write(chunk({ role: "assistant", content: "" })); }
              res.write(chunk({ content: ev.delta.text }));
            } else if (ev.delta?.type === "input_json_delta" && toolsByBlock[ev.index]) {
              toolsByBlock[ev.index].args += ev.delta.partial_json || "";
            }
            break;
          case "content_block_stop": {
            const t = toolsByBlock[ev.index];
            if (t) {
              res.write(chunk({ tool_calls: [{ index: emittedTools++, id: t.id, type: "function",
                function: { name: t.name, arguments: t.args || "{}" } }] }));
              delete toolsByBlock[ev.index];
            }
            break;
          }
          case "message_delta":
            captureUsage(ev.usage);
            if (ev.delta?.stop_reason) finishReason = mapStop(ev.delta.stop_reason);
            break;
          case "message_stop":
            res.write(chunk({}, finishReason || "stop", finalUsage()));
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          case "error":
            // Forward upstream stream errors in OpenAI wire shape
            // (data: {"error": ...}) and terminate WITHOUT finish_reason or
            // [DONE]. Writing "stop" here told agent clients the model chose
            // to end its turn — they stopped mid-task instead of retrying
            // (2026-08-19 incident: opencode stalled between tool calls).
            logger.warn({ error: ev.error?.message }, "Forwarding upstream stream error to OpenAI-surface client");
            res.write(`data: ${JSON.stringify({ error: { message: ev.error?.message || "upstream stream error", type: ev.error?.type || "server_error", code: null } })}\n\n`);
            res.end();
            return;
          default:
            break; // ping, thinking deltas, unknown events — skip
        }
        if (res.writableEnded || res.destroyed) return;
      }
    }
    // Upstream closed without message_stop. If a stop_reason already arrived
    // the turn is materially complete — finish normally. Otherwise this is a
    // truncated stream: send an error chunk, never a fabricated "stop".
    if (!res.writableEnded) {
      if (finishReason) {
        res.write(chunk({}, finishReason, finalUsage()));
        res.write("data: [DONE]\n\n");
      } else {
        logger.warn("Upstream stream ended without message_stop — sending error chunk to OpenAI-surface client");
        res.write(`data: ${JSON.stringify({ error: { message: "Lynkr: upstream stream truncated — retry", type: "server_error", code: null } })}\n\n`);
      }
      res.end();
    }
  } catch (err) {
    logger.warn({ err: err.message }, "OpenAI-surface stream forward failed mid-flight");
    if (!res.writableEnded) {
      try {
        res.write(`data: ${JSON.stringify({ error: { message: `Lynkr: stream forward failed — retry (${err.message})`, type: "server_error", code: null } })}\n\n`);
        res.end();
      } catch { /* client gone */ }
    }
  }
}

router.post("/chat/completions", async (req, res) => {
  const startTime = Date.now();
  // Issue #95: use sessionMiddleware's id (header → body id → content
  // fingerprint → UUID). Falling back to the raw Authorization token here
  // collapsed every conversation from a static-key client into ONE session
  // (defeating WS1 pinning) and persisted the bearer token as a store key.
  const sessionId = req.sessionId;

  try {
    if (!req.body || typeof req.body !== 'object') {
      logger.error({ body: req.body, bodyType: typeof req.body }, "Invalid or missing request body");
      return res.status(400).json({
        error: {
          message: "Invalid or missing request body",
          type: "invalid_request_error",
          code: "invalid_body"
        }
      });
    }

    if (!req.body.messages || !Array.isArray(req.body.messages)) {
      logger.error({ hasMessages: !!req.body.messages }, "Missing or invalid messages array");
      return res.status(400).json({
        error: {
          message: "Missing required field: messages (must be an array)",
          type: "invalid_request_error",
          code: "missing_messages"
        }
      });
    }

    const anthropicRequest = convertOpenAIToAnthropic(req.body);

    // WS3 — detect the client harness BEFORE tool injection, on the request
    // as the client sent it (user-agent / x-client header, prompt marker, or
    // the tools it actually attached). A profile found here may veto
    // injection (`injectTools: false`): app harnesses such as OpenMausBot
    // execute only the tools they sent, so an injected IDE_SAFE_TOOLS
    // tool_call would come back to them as a failed turn. For every other
    // client this pass matches exactly what the post-injection pass below
    // used to — a harness that identifies itself or fingerprints on its own
    // loadout matches the same profile either way.
    let clientProfile = detectClientProfile(req.headers, anthropicRequest);

    // Tool injection — ONLY for the coding harnesses Lynkr has a tool mapping
    // for (CLIENT_TOOL_MAPPINGS: codex, cline, kilo, continue). They expect
    // Lynkr's IDE_SAFE_TOOLS under their own names, filtered to the tools
    // they can execute (no Task / WebFetch / NotebookEdit for Codex).
    //
    // Everyone else gets their request upstream exactly as sent. Until
    // 2026-10 an unrecognized tool-less request received the full
    // IDE_SAFE_TOOLS set; that turned every tool-less chat — Cursor's chat
    // mode, goose's summarizer side-requests, Terminus, OpenMausBot bots,
    // plain curl — into a tool-calling turn the caller could not execute,
    // the same failure #120 removed on the provider side. A client profile
    // with `injectTools: false` additionally vetoes injection outright.
    //
    // An explicit opt-out (tool_choice: "none" or any tools array, even
    // empty) is honoured for every client, mapped or not.
    const clientType = detectClient(req.headers);
    const clientMappings = CLIENT_TOOL_MAPPINGS[clientType];
    const clientExplicitlyDisabledTools = req.body.tool_choice === "none" || Array.isArray(req.body.tools);
    const requestHasNoTools = !anthropicRequest.tools || anthropicRequest.tools.length === 0;
    if (clientProfiles.vetoesToolInjection(clientProfile)) {
      logger.debug({
        clientType,
        clientProfile: clientProfile?.name ?? null,
        reqToolsPresent: Array.isArray(req.body.tools),
      }, "=== TOOLS NOT INJECTED — client profile executes only the tools it sent ===");
    } else if (requestHasNoTools && !clientExplicitlyDisabledTools && !clientMappings) {
      logger.debug({
        clientType,
        clientProfile: clientProfile?.name ?? null,
      }, "=== TOOLS NOT INJECTED — no tool mapping for this client; request forwarded tool-less ===");
    } else if (requestHasNoTools && !clientExplicitlyDisabledTools) {
      const clientTools = IDE_SAFE_TOOLS.filter(t => clientMappings[t.name]);
      anthropicRequest.tools = clientTools;
      logger.debug({
        clientType,
        injectedToolCount: clientTools.length,
        injectedToolNames: clientTools.map(t => t.name),
        reason: `Known client '${clientType}' — filtered to mapped tools only`,
      }, "=== INJECTING TOOLS ===");
    }

    // WS3 — second detection pass, only when the first found nothing and
    // tools were just injected: the mapped loadout may now fingerprint a
    // profile (see lynkr-injected in client-profiles.js) so the agentic
    // detector does not count Lynkr's own tools as user intent.
    if (!clientProfile && anthropicRequest.tools?.length) {
      clientProfile = detectClientProfile(req.headers, anthropicRequest);
    }
    if (clientProfile) anthropicRequest._clientProfile = clientProfile;

    // Explicit tier pin: a Lynkr virtual tier id (`lynkr-simple` …
    // `lynkr-reasoning`) in `model`, or a real OpenAI model + reasoning.effort
    // combo from Codex's model picker. Mirrors router.js's model-id-pin
    // block for the Anthropic /v1/messages route — this one is needed
    // separately because these OpenAI-shaped handlers call
    // orchestrator.processMessage() directly and never go through router.js's
    // pin/classifier code at all. See ../routing/openai-model-slots.js.
    try {
      const { resolveOpenAIRequestPin } = require("../routing/openai-model-slots");
      const _effort = req.body?.reasoning?.effort ?? req.body?.reasoning_effort ?? null;
      const _pin = resolveOpenAIRequestPin(req.body?.model, _effort);
      if (_pin) {
        const { getModelTierSelector } = require("../routing");
        const _sel = getModelTierSelector().selectModel(_pin.tier, null);
        anthropicRequest._forceProvider = _sel.provider;
        if (_sel.model) anthropicRequest._tierModel = _sel.model;
        anthropicRequest._tierName = _pin.tier;
        anthropicRequest._forcedMethod = _pin.method;
        logger.debug({
          model: req.body?.model,
          effort: _effort,
          tier: _pin.tier,
          method: _pin.method,
          provider: _sel.provider,
        }, "[OpenAI Router] Explicit tier pin — scoring bypassed");
      }
    } catch (err) {
      logger.debug({ err: err.message }, "[OpenAI Router] tier pin failed");
    }

    const session = getSession(sessionId);

    if (req.body.stream) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no"); // Prevent nginx buffering
      res.flushHeaders();

      try {
        // The orchestrator decides the real upstream streaming mode: with
        // clientWantsStream=true and a transform-eligible provider it returns
        // a live Anthropic-shaped SSE stream (Phase 2b); otherwise it buffers
        // and we synthesize chunks below, as before. Body-level stream stays
        // false so buffered fallbacks parse cleanly.
        anthropicRequest.stream = false;

        const result = await orchestrator.processMessage({
          payload: anthropicRequest,
          headers: req.headers,
          session: session,
          options: {
            maxSteps: req.body?.max_steps,
            clientWantsStream: true,
            tenantPolicy: res.locals?.tenantPolicy || null
          }
        });
        setServedModelHeaders(res, result?.body?.model);

        // Phase 2b live stream: reshape Anthropic SSE events into OpenAI
        // chat.completion.chunk events in flight — first token reaches the
        // client at upstream TTFB instead of after the full generation.
        if (result && result.stream) {
          await forwardAnthropicStreamAsOpenAIChunks(res, result.stream, req.body.model);
          return;
        }

        logger.debug({
          hasResult: !!result,
          resultKeys: result ? Object.keys(result) : null,
          hasBody: result && !!result.body,
          bodyType: result && result.body ? typeof result.body : null,
          bodyKeys: result && result.body ? Object.keys(result.body) : null,
          status: result?.status,
          terminationReason: result?.terminationReason
        }, "=== ORCHESTRATOR RESULT STRUCTURE ===");

        if (!result || !result.body) {
          logger.error({
            result: result ? JSON.stringify(result).substring(0, 500) : "null",
            resultKeys: result ? Object.keys(result) : null
          }, "Invalid orchestrator response for streaming");
          throw new Error("Invalid response from orchestrator");
        }

        const streamModel = resolveResponseModel(result.body, req.body.model);
        const openaiResponse = convertAnthropicToOpenAI(result.body, streamModel);

        logger.debug({
          openaiResponseId: openaiResponse.id,
          messageContent: openaiResponse.choices[0]?.message?.content?.substring(0, 100),
          contentLength: openaiResponse.choices[0]?.message?.content?.length || 0,
          finishReason: openaiResponse.choices[0]?.finish_reason,
          hasToolCalls: !!openaiResponse.choices[0]?.message?.tool_calls,
          resultBodyKeys: Object.keys(result.body || {}),
          resultBodyContent: JSON.stringify(result.body?.content)?.substring(0, 200)
        }, "=== PREPARING TO STREAM ===");

        // Simulate streaming by sending the complete response as chunks
        const content = lynkrBadge(result.body) + (openaiResponse.choices[0].message.content || "");
        let toolCalls = openaiResponse.choices[0].message.tool_calls;

        // Guard: never serve a clean empty completion. Upstream failures
        // (e.g. exhausted 429 retries) can surface here as a contentless
        // message with finish_reason "stop"; agent clients read that as
        // "task complete" and terminate mid-task. Killing the stream without
        // a finish chunk makes the client retry instead.
        if (!content && (!toolCalls || toolCalls.length === 0)) {
          const upstreamErr = result.body?.error || {};
          logger.error({
            finishReason: openaiResponse.choices[0]?.finish_reason,
            terminationReason: result?.terminationReason,
            status: result?.status,
            upstreamError: upstreamErr.message || null,
          }, "Empty completion reached serving path — sending error chunk to client");
          // res.destroy() here surfaced as ECONNRESET ("connection reset by
          // server") in clients, and the error chunk raced the teardown so
          // it often never arrived. A cleanly-ended SSE error chunk (no
          // finish chunk, no [DONE]) delivers the real upstream error and
          // still reads as a failed request that agent clients retry.
          res.write(`data: ${JSON.stringify({ error: {
            message: upstreamErr.message || "Upstream returned an empty completion; retry.",
            type: upstreamErr.type || "server_error",
            code: upstreamErr.code || "empty_completion",
            ...(result?.status ? { status: result.status } : {}),
          } })}\n\n`);
          res.end();
          return;
        }

        if (clientType !== "unknown" && toolCalls && toolCalls.length > 0) {
          toolCalls = toolCalls.map(tc => {
            const mapped = mapToolForClient(tc.function?.name || "", tc.function?.arguments || "{}", clientType);
            return {
              ...tc,
              function: {
                name: mapped.name,
                arguments: mapped.arguments
              }
            };
          });
          logger.debug({
            mappedTools: toolCalls.map(t => t.function?.name),
            clientType
          }, "Tool names mapped for streaming chat/completions");
        }

        const startChunk = {
          id: openaiResponse.id,
          object: "chat.completion.chunk",
          created: openaiResponse.created,
          model: streamModel,
          system_fingerprint: "fp_lynkr",
          choices: [{
            index: 0,
            delta: { role: "assistant", content: "" },
            logprobs: null,
            finish_reason: null
          }]
        };

        logger.debug({ chunk: "start", contentLength: content.length }, "Sending start chunk");
        const startWriteOk = res.write(`data: ${JSON.stringify(startChunk)}\n\n`);
        if (!startWriteOk) {
          logger.warn("Start chunk write returned false (backpressure)");
        }

        if (content) {
          const contentChunk = {
            id: openaiResponse.id,
            object: "chat.completion.chunk",
            created: openaiResponse.created,
            model: streamModel,
            system_fingerprint: "fp_lynkr",
            choices: [{
              index: 0,
              delta: { content: content },
              logprobs: null,
              finish_reason: null
            }]
          };
          const contentWriteOk = res.write(`data: ${JSON.stringify(contentChunk)}\n\n`);
          logger.debug({ contentPreview: content.substring(0, 50), writeOk: contentWriteOk }, "Sent content chunk");
        }

        if (toolCalls && toolCalls.length > 0) {
          for (const toolCall of toolCalls) {
            const toolChunk = {
              id: openaiResponse.id,
              object: "chat.completion.chunk",
              created: openaiResponse.created,
              model: streamModel,
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: toolCall.id,
                    type: "function",
                    function: {
                      name: toolCall.function.name,
                      arguments: toolCall.function.arguments
                    }
                  }]
                },
                finish_reason: null
              }]
            };
            res.write(`data: ${JSON.stringify(toolChunk)}\n\n`);
            logger.debug({ toolName: toolCall.function.name }, "Sent tool call chunk");
          }
        }

        const finishChunk = {
          id: openaiResponse.id,
          object: "chat.completion.chunk",
          created: openaiResponse.created,
          model: streamModel,
          system_fingerprint: "fp_lynkr",
          choices: [{
            index: 0,
            delta: {},
            logprobs: null,
            finish_reason: openaiResponse.choices[0].finish_reason
          }],
          // Clients (opencode et al.) read token accounting from the final
          // chunk — omitting it here left streamed turns uncounted.
          usage: openaiResponse.usage
        };

        logger.debug({ chunk: "finish", finishReason: openaiResponse.choices[0].finish_reason }, "Sending finish chunk");
        res.write(`data: ${JSON.stringify(finishChunk)}\n\n`);

        // Trailing usage chunk (choices: [], usage populated) — same shape
        // as the Phase 2b live-stream path above. Previously this buffered
        // synthesis only ever logged openaiResponse.usage (see below) and
        // never wrote it to the client, so streaming clients on this path
        // saw zero token/context usage too.
        if (openaiResponse.usage) {
          const usageChunk = {
            id: openaiResponse.id,
            object: "chat.completion.chunk",
            created: openaiResponse.created,
            model: streamModel,
            system_fingerprint: "fp_lynkr",
            choices: [],
            usage: openaiResponse.usage,
          };
          res.write(`data: ${JSON.stringify(usageChunk)}\n\n`);
        }

        res.write("data: [DONE]\n\n");

        logger.debug({ contentLength: content.length, contentPreview: content.substring(0, 50) }, "=== SSE STREAM COMPLETE ===");
        res.end();

        logger.info({
          duration: Date.now() - startTime,
          mode: "streaming",
          inputTokens: openaiResponse.usage.prompt_tokens,
          outputTokens: openaiResponse.usage.completion_tokens
        }, "OpenAI streaming completed");

      } catch (streamError) {
        logger.error({
          error: streamError.message,
          stack: streamError.stack
        }, "=== STREAMING ERROR ===");

        const errorChunk = {
          id: `chatcmpl-error-${Date.now()}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: req.body.model,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              content: `Error: ${streamError.message}`
            },
            finish_reason: "stop"
          }]
        };

        res.write(`data: ${JSON.stringify(errorChunk)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } else {
      const result = await orchestrator.processMessage({
        payload: anthropicRequest,
        headers: req.headers,
        session: session,
        options: {
          maxSteps: req.body?.max_steps,
          tenantPolicy: res.locals?.tenantPolicy || null
        }
      });
      setServedModelHeaders(res, result?.body?.model);

      logger.debug({
        resultKeys: Object.keys(result || {}),
        hasBody: !!result?.body,
        bodyType: typeof result?.body,
        bodyKeys: result?.body ? Object.keys(result.body) : null
      }, "Orchestrator result structure");

      const openaiResponse = convertAnthropicToOpenAI(result.body, resolveResponseModel(result.body, req.body.model));
      const _badge = lynkrBadge(result.body);
      if (_badge && openaiResponse.choices?.[0]?.message) {
        openaiResponse.choices[0].message.content = _badge + (openaiResponse.choices[0].message.content || "");
      }

      if (clientType !== "unknown" && openaiResponse.choices?.[0]?.message?.tool_calls?.length > 0) {
        openaiResponse.choices[0].message.tool_calls = openaiResponse.choices[0].message.tool_calls.map(tc => {
          const mapped = mapToolForClient(tc.function?.name || "", tc.function?.arguments || "{}", clientType);
          return {
            ...tc,
            function: {
              name: mapped.name,
              arguments: mapped.arguments
            }
          };
        });
        logger.debug({
          mappedTools: openaiResponse.choices[0].message.tool_calls.map(t => t.function?.name),
          clientType
        }, "Tool names mapped for non-streaming chat/completions");
      }

      // Guard (mirrors the streaming path): never serve a clean empty
      // completion — upstream failures can surface as contentless messages
      // with finish_reason "stop", which agent clients read as "done" and
      // terminate mid-task. A 502 is retryable; an empty 200 is a silent kill.
      const _msg = openaiResponse.choices?.[0]?.message;
      if (!_msg?.content && !(_msg?.tool_calls?.length > 0)) {
        logger.error({
          finishReason: openaiResponse.choices?.[0]?.finish_reason,
          usage: openaiResponse.usage,
        }, "Empty completion reached non-streaming serving path — returning 502");
        return res.status(502).json({
          error: { message: "Upstream returned an empty completion; retry.", type: "server_error", code: "empty_completion" }
        });
      }

      logger.info({
        duration: Date.now() - startTime,
        mode: "non-streaming",
        inputTokens: openaiResponse.usage.prompt_tokens,
        outputTokens: openaiResponse.usage.completion_tokens,
        finishReason: openaiResponse.choices[0].finish_reason
      }, "=== OPENAI CHAT COMPLETION RESPONSE ===");

      // Surface the routed reality: which model actually answered and what
      // it cost (LiteLLM-style headers). Clients that can't price a dynamic
      // router (opencode #24113) get the truth out-of-band.
      const routingMeta = result.body?._routingMeta;
      if (routingMeta?.model) {
        res.set("x-lynkr-routed-model", String(routingMeta.model));
        if (routingMeta.provider) res.set("x-lynkr-routed-provider", String(routingMeta.provider));
        try {
          const { computeCostUsd } = require("../clients/databricks");
          const cost = computeCostUsd(
            routingMeta.model,
            result.body?.usage?.input_tokens || 0,
            result.body?.usage?.output_tokens || 0
          );
          if (cost != null) res.set("x-lynkr-response-cost", cost.toFixed(6));
        } catch { /* cost pricing unavailable — headers are best-effort */ }
      }

      res.json(openaiResponse);
    }

  } catch (error) {
    logger.error({
      error: error.message,
      stack: error.stack,
      duration: Date.now() - startTime
    }, "OpenAI chat completion error");

    res.status(500).json({
      error: {
        message: error.message || "Internal server error",
        type: "server_error",
        code: "internal_error"
      }
    });
  }
});

/**
 * Get all configured providers with their models (cc-relay style)
 * Reads from config (which comes from .env) to discover what's available.
 * OrcaRouter contributes its live capability-filtered chat catalog.
 */
async function getConfiguredProviders() {
  const providers = [];

  if (config.databricks?.url && config.databricks?.apiKey) {
    providers.push({
      name: "databricks",
      type: "databricks",
      models: [
        "claude-sonnet-4.5",
        "claude-opus-4.5",
        config.modelProvider?.defaultModel || "databricks-claude-sonnet-4-5"
      ]
    });
  }

  if (config.bedrock?.apiKey) {
    const bedrockModels = [config.bedrock.modelId];
    if (config.bedrock.modelId?.includes("claude")) {
      bedrockModels.push(
        "anthropic.claude-3-5-sonnet-20241022-v2:0",
        "anthropic.claude-3-opus-20240229-v1:0",
        "anthropic.claude-3-haiku-20240307-v1:0"
      );
    }
    providers.push({
      name: "bedrock",
      type: "aws-bedrock",
      models: [...new Set(bedrockModels)]
    });
  }

  if (config.azureAnthropic?.endpoint && config.azureAnthropic?.apiKey) {
    providers.push({
      name: "azure-anthropic",
      type: "azure-anthropic",
      models: ["claude-3-5-sonnet", "claude-opus-4.5"]
    });
  }

  if (config.azureOpenAI?.endpoint && config.azureOpenAI?.apiKey) {
    providers.push({
      name: "azure-openai",
      type: "azure-openai",
      models: [
        config.azureOpenAI.deployment || "gpt-4o",
        "gpt-4o",
        "gpt-4-turbo",
        "gpt-4",
        "gpt-3.5-turbo"
      ]
    });
  }

  if (config.openai?.apiKey) {
    providers.push({
      name: "openai",
      type: "openai",
      models: [
        config.openai.model || "gpt-4o",
        "gpt-4o",
        "gpt-4o-mini",
        "gpt-4-turbo"
      ]
    });
  }

  if (config.openrouter?.apiKey) {
    providers.push({
      name: "openrouter",
      type: "openrouter",
      models: [
        config.openrouter.model || "openai/gpt-4o-mini",
        "anthropic/claude-3.5-sonnet",
        "openai/gpt-4o",
        "openai/gpt-4o-mini",
        "nvidia/nemotron-3-nano-30b-a3b:free"
      ]
    });
  }

  // Check Eden AI (OpenAI-compatible gateway, EU/GDPR)
  if (config.edenai?.apiKey) {
    providers.push({
      name: "edenai",
      type: "edenai",
      models: [
        config.edenai.model || "openai/gpt-4o-mini",
        "anthropic/claude-sonnet-4-5",
        "openai/gpt-4o",
        "openai/gpt-4o-mini",
        "google/gemini-2.5-flash"
      ]
    });
  }

  if (config.ollama?.endpoint) {
    providers.push({
      name: "ollama",
      type: "ollama",
      models: [config.ollama.model || "qwen2.5-coder:7b"]
    });
  }

  if (config.llamacpp?.endpoint) {
    providers.push({
      name: "llamacpp",
      type: "llama.cpp",
      models: [config.llamacpp.model || "default"]
    });
  }

  if (config.lmstudio?.endpoint) {
    providers.push({
      name: "lmstudio",
      type: "lm-studio",
      models: [config.lmstudio.model || "default"]
    });
  }

  if (config.zai?.apiKey) {
    providers.push({
      name: "zai",
      type: "zhipu-ai",
      models: [
        config.zai.model || "GLM-4.7",
        "GLM-4.7",
        "GLM-4.5-Air",
        "GLM-4-Plus"
      ]
    });
  }

  if (config.moonshot?.apiKey) {
    providers.push({
      name: "moonshot",
      type: "moonshot-ai",
      models: [
        config.moonshot.model || "kimi-k2-turbo-preview",
        "kimi-k2-turbo-preview"
      ]
    });
  }

  if (config.baidu?.apiKey) {
    providers.push({
      name: "baidu",
      type: "baidu-qianfan",
      models: [
        config.baidu.model || "ernie-4.5-turbo-128k",
        "ernie-4.5-turbo-128k",
        "ernie-x1.1"
      ]
    });
  }

  if (config.fireworks?.apiKey) {
    providers.push({
      name: "fireworks",
      type: "fireworks-ai",
      models: [
        config.fireworks.model || "accounts/fireworks/models/kimi-k2-instruct-0905",
        "accounts/fireworks/models/kimi-k2-instruct-0905",
        "accounts/fireworks/models/glm-5p2",
        "accounts/fireworks/models/deepseek-v3p1"
      ]
    });
  }

  // OrcaRouter (OpenAI-compatible gateway). The model list is the live
  // capability-filtered catalog fetch (authoritative when the account key
  // works), with a verified seed fallback. Never a hand-written example list.
  if (config.orcarouter?.apiKey) {
    try {
      const { getOrcaChatModels } = require("../clients/orcarouter-catalog");
      const { models } = await getOrcaChatModels(config.orcarouter, { capability: "chat" });
      providers.push({
        name: "orcarouter",
        type: "orcarouter",
        models: models.map(m => m.id),
      });
    } catch (err) {
      logger.debug({ err: err.message }, "OrcaRouter discovery failed — omitting from OpenAI /v1/models");
    }
  }

  // AI API (aiapi.network): live list of the text models the key can use
  if (config.aiapiNetwork?.apiKey) {
    const models = await listAiapiNetworkModels();
    providers.push({
      name: "aiapi-network",
      type: "aiapi-network",
      models: models.map(m => m.id)
    });
  }

  if (config.vertex?.projectId) {
    providers.push({
      name: "vertex",
      type: "google-vertex-ai",
      models: [
        config.vertex.model || "claude-sonnet-4-5@20250514",
        "claude-sonnet-4-5@20250514",
        "claude-opus-4-5@20250514",
        "claude-haiku-4-5@20251001"
      ]
    });
  }

  return providers;
}

/**
 * GET /v1/models
 *
 * List available models from ALL configured providers (cc-relay style).
 * Returns OpenAI-compatible model list with provider field.
 */
router.get("/models", async (req, res) => {
  try {
    const providers = await getConfiguredProviders();
    const timestamp = Math.floor(Date.now() / 1000);
    const models = [];
    const seenModelIds = new Set();

    for (const provider of providers) {
      for (const modelId of provider.models) {
        const uniqueKey = `${provider.name}:${modelId}`;
        if (seenModelIds.has(uniqueKey)) continue;
        seenModelIds.add(uniqueKey);

        models.push({
          id: modelId,
          object: "model",
          created: timestamp,
          owned_by: provider.type,
          provider: provider.name,  // cc-relay style: include provider name
          permission: [],
          root: modelId,
          parent: null
        });
      }
    }

    const embeddingConfig = determineEmbeddingProvider();
    if (embeddingConfig) {
      let embeddingModelId;
      switch (embeddingConfig.provider) {
        case "llamacpp":
          embeddingModelId = "text-embedding-3-small";
          break;
        case "ollama":
          embeddingModelId = embeddingConfig.model;
          break;
        case "openrouter":
          embeddingModelId = embeddingConfig.model;
          break;
        case "edenai":
          embeddingModelId = embeddingConfig.model;
          break;
        case "aiapi-network":
          embeddingModelId = embeddingConfig.model;
          break;
        case "openai":
          embeddingModelId = embeddingConfig.model || "text-embedding-ada-002";
          break;
        default:
          embeddingModelId = "text-embedding-3-small";
      }

      const uniqueKey = `${embeddingConfig.provider}:${embeddingModelId}`;
      if (!seenModelIds.has(uniqueKey)) {
        models.push({
          id: embeddingModelId,
          object: "model",
          created: timestamp,
          owned_by: embeddingConfig.provider,
          provider: embeddingConfig.provider,
          permission: [],
          root: embeddingModelId,
          parent: null
        });
      }
    }

    logger.debug({
      providerCount: providers.length,
      modelCount: models.length,
      models: models.map(m => ({ id: m.id, provider: m.provider })),
      hasEmbeddings: !!embeddingConfig
    }, "Listed models for OpenAI API (cc-relay style)");

    res.json({
      object: "list",
      data: models
    });

  } catch (error) {
    logger.error({ error: error.message }, "Error listing models");
    res.status(500).json({
      error: {
        message: error.message || "Failed to list models",
        type: "server_error",
        code: "internal_error"
      }
    });
  }
});

/**
 * Determine which provider to use for embeddings
 * Priority:
 *   1. Explicit EMBEDDINGS_PROVIDER env var
 *   2. Same provider as MODEL_PROVIDER (if it supports embeddings)
 *   3. First available: OpenRouter > OpenAI > Ollama > llama.cpp
 */
function determineEmbeddingProvider(requestedModel = null) {
  const explicitProvider = process.env.EMBEDDINGS_PROVIDER?.trim();

  // Priority 1: Explicit configuration
  if (explicitProvider) {
    switch (explicitProvider) {
      case "ollama":
        if (!config.ollama?.embeddingsModel) {
          logger.warn("EMBEDDINGS_PROVIDER=ollama but OLLAMA_EMBEDDINGS_MODEL not set");
          return null;
        }
        return {
          provider: "ollama",
          model: requestedModel || config.ollama.embeddingsModel,
          endpoint: config.ollama.embeddingsEndpoint
        };

      case "llamacpp":
        if (!config.llamacpp?.embeddingsEndpoint) {
          logger.warn("EMBEDDINGS_PROVIDER=llamacpp but LLAMACPP_EMBEDDINGS_ENDPOINT not set");
          return null;
        }
        return {
          provider: "llamacpp",
          model: requestedModel || "default",
          endpoint: config.llamacpp.embeddingsEndpoint
        };

      case "openrouter":
        if (!config.openrouter?.apiKey) {
          logger.warn("EMBEDDINGS_PROVIDER=openrouter but OPENROUTER_API_KEY not set");
          return null;
        }
        return {
          provider: "openrouter",
          model: requestedModel || config.openrouter.embeddingsModel,
          apiKey: config.openrouter.apiKey,
          endpoint: "https://openrouter.ai/api/v1/embeddings"
        };

      case "edenai":
        if (!config.edenai?.apiKey) {
          logger.warn("EMBEDDINGS_PROVIDER=edenai but EDENAI_API_KEY not set");
          return null;
        }
        return {
          provider: "edenai",
          model: requestedModel || config.edenai.embeddingsModel,
          apiKey: config.edenai.apiKey,
          endpoint: "https://api.edenai.run/v3/embeddings"
        };

      case "aiapi-network":
        if (!config.aiapiNetwork?.apiKey) {
          logger.warn("EMBEDDINGS_PROVIDER=aiapi-network but AIAPI_NETWORK_API_KEY not set");
          return null;
        }
        return {
          provider: "aiapi-network",
          model: requestedModel || config.aiapiNetwork.embeddingsModel,
          apiKey: config.aiapiNetwork.apiKey,
          endpoint: aiapiNetworkUrl("/embeddings")
        };

      case "openai":
        if (!config.openai?.apiKey) {
          logger.warn("EMBEDDINGS_PROVIDER=openai but OPENAI_API_KEY not set");
          return null;
        }
        return {
          provider: "openai",
          model: requestedModel || "text-embedding-ada-002",
          apiKey: config.openai.apiKey,
          endpoint: "https://api.openai.com/v1/embeddings"
        };
    }
  }

  // Priority 2: Same as chat provider (if supported)
  const chatProvider = config.modelProvider?.type;

  if (chatProvider === "openrouter" && config.openrouter?.apiKey) {
    return {
      provider: "openrouter",
      model: requestedModel || config.openrouter.embeddingsModel,
      apiKey: config.openrouter.apiKey,
      endpoint: "https://openrouter.ai/api/v1/embeddings"
    };
  }

  if (chatProvider === "edenai" && config.edenai?.apiKey) {
    return {
      provider: "edenai",
      model: requestedModel || config.edenai.embeddingsModel,
      apiKey: config.edenai.apiKey,
      endpoint: "https://api.edenai.run/v3/embeddings"
    };
  }

  if (chatProvider === "aiapi-network" && config.aiapiNetwork?.apiKey) {
    return {
      provider: "aiapi-network",
      model: requestedModel || config.aiapiNetwork.embeddingsModel,
      apiKey: config.aiapiNetwork.apiKey,
      endpoint: aiapiNetworkUrl("/embeddings")
    };
  }

  if (chatProvider === "ollama" && config.ollama?.embeddingsModel) {
    return {
      provider: "ollama",
      model: requestedModel || config.ollama.embeddingsModel,
      endpoint: config.ollama.embeddingsEndpoint
    };
  }

  if (chatProvider === "llamacpp" && config.llamacpp?.embeddingsEndpoint) {
    return {
      provider: "llamacpp",
      model: requestedModel || "default",
      endpoint: config.llamacpp.embeddingsEndpoint
    };
  }

  // Priority 3: First available provider
  if (config.openrouter?.apiKey) {
    return {
      provider: "openrouter",
      model: requestedModel || config.openrouter.embeddingsModel,
      apiKey: config.openrouter.apiKey,
      endpoint: "https://openrouter.ai/api/v1/embeddings"
    };
  }

  if (config.openai?.apiKey) {
    return {
      provider: "openai",
      model: requestedModel || "text-embedding-ada-002",
      apiKey: config.openai.apiKey,
      endpoint: "https://api.openai.com/v1/embeddings"
    };
  }

  if (config.ollama?.embeddingsModel) {
    return {
      provider: "ollama",
      model: requestedModel || config.ollama.embeddingsModel,
      endpoint: config.ollama.embeddingsEndpoint
    };
  }

  if (config.llamacpp?.embeddingsEndpoint) {
    return {
      provider: "llamacpp",
      model: requestedModel || "default",
      endpoint: config.llamacpp.embeddingsEndpoint
    };
  }

  return null; // No provider available
}

/**
 * Generate embeddings using Ollama
 * Note: Ollama only supports single prompt, not batch
 */
async function generateOllamaEmbeddings(inputs, embeddingConfig) {
  const { model, endpoint } = embeddingConfig;

  logger.debug({
    model,
    endpoint,
    inputCount: inputs.length
  }, "Generating embeddings with Ollama");

  const embeddings = [];

  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: model,
          prompt: input
        })
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Ollama embeddings error (${response.status}): ${errorText}`);
      }

      const data = await response.json();

      embeddings.push({
        object: "embedding",
        embedding: data.embedding,
        index: i
      });

    } catch (error) {
      logger.error({
        error: error.message,
        input: input.substring(0, 100),
        index: i
      }, "Failed to generate Ollama embedding");
      throw error;
    }
  }

  return {
    object: "list",
    data: embeddings,
    model: model,
    usage: {
      prompt_tokens: 0, // Ollama doesn't provide this
      total_tokens: 0
    }
  };
}

/**
 * Generate embeddings using llama.cpp
 * llama.cpp uses OpenAI-compatible format, so minimal conversion needed
 */
async function generateLlamaCppEmbeddings(inputs, embeddingConfig) {
  const { model, endpoint } = embeddingConfig;

  logger.debug({
    model,
    endpoint,
    inputCount: inputs.length
  }, "Generating embeddings with llama.cpp");

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        input: inputs, // llama.cpp supports batch
        encoding_format: "float"
      })
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`llama.cpp embeddings error (${response.status}): ${errorText}`);
    }

    const data = await response.json();

    // llama.cpp returns array format: [{index: 0, embedding: [[...]]}]
    // Need to convert to OpenAI format: {data: [{object: "embedding", embedding: [...], index: 0}]}
    let embeddingsData;

    if (Array.isArray(data)) {
      // llama.cpp returns array directly
      embeddingsData = data.map(item => ({
        object: "embedding",
        embedding: Array.isArray(item.embedding[0]) ? item.embedding[0] : item.embedding, // Flatten double-nested array
        index: item.index
      }));
    } else if (data.data) {
      // Already in OpenAI format
      embeddingsData = data.data;
    } else {
      embeddingsData = [];
    }

    return {
      object: "list",
      data: embeddingsData,
      model: model || data.model || "default",
      usage: data.usage || {
        prompt_tokens: 0,
        total_tokens: 0
      }
    };

  } catch (error) {
    logger.error({
      error: error.message,
      endpoint
    }, "Failed to generate llama.cpp embeddings");
    throw error;
  }
}

async function generateOpenRouterEmbeddings(inputs, embeddingConfig) {
  const { model, apiKey, endpoint } = embeddingConfig;

  logger.debug({
    model,
    inputCount: inputs.length
  }, "Generating embeddings with OpenRouter");

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
      "HTTP-Referer": "https://github.com/vishalveerareddy123/Lynkr",
      "X-Title": "Lynkr"
    },
    body: JSON.stringify({
      model: model,
      input: inputs,
      encoding_format: "float"
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenRouter embeddings error (${response.status}): ${errorText}`);
  }

  return await response.json();
}

async function generateOpenAIEmbeddings(inputs, embeddingConfig) {
  const { model, apiKey, endpoint } = embeddingConfig;

  logger.debug({
    model,
    inputCount: inputs.length
  }, "Generating embeddings with OpenAI");

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: model,
      input: inputs,
      encoding_format: "float"
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenAI embeddings error (${response.status}): ${errorText}`);
  }

  return await response.json();
}

/**
 * POST /v1/embeddings
 *
 * Generate embeddings using configured provider (Ollama, llama.cpp, OpenRouter, or OpenAI).
 * Required for Cursor's semantic search features.
 */
router.post("/embeddings", async (req, res) => {
  const startTime = Date.now();

  try {
    const { input, model, encoding_format: encodingFormat } = req.body;

    if (!input) {
      return res.status(400).json({
        error: {
          message: "Missing required parameter: input",
          type: "invalid_request_error",
          code: "missing_parameter"
        }
      });
    }

    if (encodingFormat && encodingFormat !== "float" && encodingFormat !== "base64") {
      return res.status(400).json({
        error: {
          message: `Invalid encoding_format: ${encodingFormat}. Must be "float" or "base64".`,
          type: "invalid_request_error",
          code: "invalid_parameter"
        }
      });
    }

    const inputs = Array.isArray(input) ? input : [input];

    logger.debug({
      endpoint: "/v1/embeddings",
      model: model || "auto-detect",
      inputCount: inputs.length,
      inputLengths: inputs.map(i => i.length)
    }, "=== OPENAI EMBEDDINGS REQUEST ===");

    const embeddingConfig = determineEmbeddingProvider(model);

    if (!embeddingConfig) {
      logger.warn("No embedding provider configured");
      return res.status(501).json({
        error: {
          message: "Embeddings not configured. Set up one of: OPENROUTER_API_KEY, OPENAI_API_KEY, OLLAMA_EMBEDDINGS_MODEL, or LLAMACPP_EMBEDDINGS_ENDPOINT in your .env file to enable @Codebase semantic search.",
          type: "not_implemented",
          code: "embeddings_not_configured"
        }
      });
    }

    let embeddingResponse;

    try {
      switch (embeddingConfig.provider) {
        case "ollama":
          embeddingResponse = await generateOllamaEmbeddings(inputs, embeddingConfig);
          break;

        case "llamacpp":
          embeddingResponse = await generateLlamaCppEmbeddings(inputs, embeddingConfig);
          break;

        case "openrouter":
          embeddingResponse = await generateOpenRouterEmbeddings(inputs, embeddingConfig);
          break;

        case "edenai":
          // Eden AI embeddings are OpenAI-compatible (Bearer + {model,input}).
          embeddingResponse = await generateOpenAIEmbeddings(inputs, embeddingConfig);
          break;

        case "aiapi-network":
          // OpenAI-compatible embeddings (Bearer + {model,input}).
          embeddingResponse = await generateOpenAIEmbeddings(inputs, embeddingConfig);
          break;

        case "openai":
          embeddingResponse = await generateOpenAIEmbeddings(inputs, embeddingConfig);
          break;

        default:
          throw new Error(`Unsupported embedding provider: ${embeddingConfig.provider}`);
      }
    } catch (error) {
      logger.error({
        error: error.message,
        provider: embeddingConfig.provider,
      }, "Embeddings generation failed");

      return res.status(500).json({
        error: {
          message: error.message || "Embeddings generation failed",
          type: "server_error",
          code: "embeddings_error"
        }
      });
    }

    logger.info({
      provider: embeddingConfig.provider,
      model: embeddingConfig.model,
      duration: Date.now() - startTime,
      embeddingCount: embeddingResponse.data?.length || 0,
      totalTokens: embeddingResponse.usage?.total_tokens || 0
    }, "=== EMBEDDINGS RESPONSE ===");

    // Providers return float arrays; honor encoding_format=base64 (OpenAI
    // spec: base64 of the little-endian float32 buffer) instead of silently
    // returning floats for every request.
    if (encodingFormat === "base64" && Array.isArray(embeddingResponse.data)) {
      for (const item of embeddingResponse.data) {
        if (Array.isArray(item.embedding)) {
          item.embedding = Buffer.from(new Float32Array(item.embedding).buffer).toString("base64");
        }
      }
      if ("encoding_format" in embeddingResponse) {
        embeddingResponse.encoding_format = "base64";
      }
    }

    res.json(embeddingResponse);

  } catch (error) {
    logger.error({
      error: error.message,
      stack: error.stack,
      duration: Date.now() - startTime
    }, "Embeddings error");

    res.status(500).json({
      error: {
        message: error.message || "Internal server error",
        type: "server_error",
        code: "internal_error"
      }
    });
  }
});

/**
 * POST /v1/responses
 *
 * OpenAI Responses API endpoint (used by GPT-5-Codex and newer models).
 * Converts Responses API format to Chat Completions → processes → converts back.
 */
router.post("/responses", async (req, res) => {
  const startTime = Date.now();
  // Issue #95: same as /chat/completions — trust sessionMiddleware, never
  // the Authorization token. fingerprintSessionId understands the Responses
  // API's `input` field, so fingerprinting works on this route too.
  const sessionId = req.sessionId;

  try {
    const { convertResponsesToChat, convertChatToResponses } = require("../clients/responses-format");

    logger.debug({
      endpoint: "/v1/responses",
      inputType: typeof req.body.input,
      inputIsArray: Array.isArray(req.body.input),
      inputLength: Array.isArray(req.body.input) ? req.body.input.length : req.body.input?.length,
      inputPreview: typeof req.body.input === 'string'
        ? req.body.input.substring(0, 100)
        : Array.isArray(req.body.input)
          ? req.body.input.map(m => ({role: m?.role, hasContent: !!m?.content, hasTool: !!m?.tool_calls}))
          : 'unknown',
      model: req.body.model,
      hasTools: !!req.body.tools,
      stream: req.body.stream || false,
      fullRequestBodyKeys: Object.keys(req.body)
    }, "=== RESPONSES API REQUEST ===");

    // Resolve previous_response_id for session continuity
    if (req.body.previous_response_id) {
      const responseStore = require("../stores/response-store");
      const prev = responseStore.getResponse(req.body.previous_response_id);
      if (prev && Array.isArray(prev.messages)) {
        const prevContext = [...prev.messages];
        if (prev.assistantContent) {
          prevContext.push({ role: "assistant", content: prev.assistantContent });
        }
        if (Array.isArray(req.body.input)) {
          req.body.input = [...prevContext, ...req.body.input];
        } else if (typeof req.body.input === "string") {
          req.body.input = [...prevContext, { role: "user", content: req.body.input }];
        }
        logger.debug({
          previousId: req.body.previous_response_id,
          prependedMessages: prevContext.length,
        }, "Resolved previous_response_id");
      } else {
        logger.warn({ previousId: req.body.previous_response_id }, "previous_response_id not found");
      }
    }

    const chatRequest = convertResponsesToChat(req.body);

    logger.debug({
      chatRequestMessageCount: chatRequest.messages?.length,
      chatRequestMessages: chatRequest.messages?.map(m => ({
        role: m.role,
        hasContent: !!m.content,
        contentPreview: typeof m.content === 'string' ? m.content.substring(0, 50) : m.content
      }))
    }, "After Responses→Chat conversion");

    const anthropicRequest = convertOpenAIToAnthropic(chatRequest);

    // Normalize tool_use names in conversation history to client format.
    // Tool definitions are injected with client names (e.g., "shell", "read_file"),
    // so tool_use blocks must also use client names to satisfy the Anthropic API
    // requirement that tool_use names match tool definitions.
    const clientType = detectClient(req.headers);
    const clientMappings = CLIENT_TOOL_MAPPINGS[clientType];
    if (clientMappings && Array.isArray(anthropicRequest.messages)) {
      const lynkrToClient = {};
      for (const [lynkrName, mapping] of Object.entries(clientMappings)) {
        lynkrToClient[lynkrName] = mapping.name;
      }

      for (const msg of anthropicRequest.messages) {
        if (!Array.isArray(msg.content)) continue;
        for (const block of msg.content) {
          if (block.type === 'tool_use' && lynkrToClient[block.name]) {
            block.name = lynkrToClient[block.name];
          }
        }
      }
    }

    logger.debug({
      anthropicMessageCount: anthropicRequest.messages?.length,
      anthropicMessages: anthropicRequest.messages?.map(m => ({
        role: m.role,
        hasContent: !!m.content
      }))
    }, "After Chat→Anthropic conversion");

    // Tool injection — ONLY for clients with a CLIENT_TOOL_MAPPINGS entry
    // (Codex is the one that actually uses this route). See the matching
    // block in /v1/chat/completions for the full rationale; unrecognized
    // tool-less callers are forwarded tool-less, and an `injectTools: false`
    // client profile vetoes injection outright.
    // The client may have sent tools in Responses API format (top-level name)
    // which convertOpenAIToAnthropic silently drops because it expects Chat
    // Completions format ({function: {name}}).  Always check the CONVERTED
    // result, not the raw request.
    let clientProfile = detectClientProfile(req.headers, anthropicRequest);
    const clientDisabledToolChoice = req.body.tool_choice === "none";
    const requestHasNoTools = !anthropicRequest.tools || anthropicRequest.tools.length === 0;
    if (clientProfiles.vetoesToolInjection(clientProfile)) {
      logger.info({
        clientType,
        clientProfile: clientProfile?.name ?? null,
        toolCount: anthropicRequest.tools?.length || 0,
      }, "=== TOOLS NOT INJECTED (responses) — client profile executes only the tools it sent ===");
    } else if (requestHasNoTools && !clientDisabledToolChoice && !clientMappings) {
      logger.info({
        clientType,
        clientProfile: clientProfile?.name ?? null,
      }, "=== TOOLS NOT INJECTED (responses) — no tool mapping for this client; request forwarded tool-less ===");
    } else if (requestHasNoTools && !clientDisabledToolChoice) {
      // Exclude server-side-only tools (Task, web_search, etc.) from the
      // Responses endpoint — they can't be executed by external clients like
      // Codex and would be converted to broken shell echo commands.
      const RESPONSES_EXCLUDED_TOOLS = new Set(["Task", "AskUserQuestion", "TodoWrite", "WebSearch", "WebFetch", "WebAgent"]);
      // Rename tools to client-expected names so the model uses the right names
      // e.g., for Codex: "Read" → "read_file", "Bash" → "shell"
      // The lynkrToClient map above normalizes any stale Lynkr names in history
      const clientTools = IDE_SAFE_TOOLS
        .filter(t => clientMappings[t.name] && !RESPONSES_EXCLUDED_TOOLS.has(t.name))
        .map(t => ({ ...t, name: clientMappings[t.name].name, description: t.description || '' }));

      anthropicRequest.tools = clientTools;
      logger.info({
        clientType,
        injectedToolCount: clientTools.length,
        injectedToolNames: clientTools.map(t => t.name),
        reason: `Known client '${clientType}' — tools renamed to client conventions`,
      }, "=== INJECTING TOOLS (responses) ===");
    } else {
      logger.info({
        clientType,
        clientDisabledToolChoice,
        hasTools: !!anthropicRequest.tools,
        toolCount: anthropicRequest.tools?.length || 0,
        toolNames: anthropicRequest.tools?.map(t => t.name)?.slice(0, 10),
        reqToolChoice: req.body.tool_choice,
        reqToolsIsArray: Array.isArray(req.body.tools),
        reqToolsLength: req.body.tools?.length,
      }, "=== TOOLS NOT INJECTED (responses) ===");
    }

    // ALWAYS strip server-side-only tools from the Responses endpoint.
    // These can't be executed by external clients (Codex, etc.) and cause
    // infinite retry loops when the model keeps calling them.
    const RESPONSES_EXCLUDED = new Set(["Task", "AskUserQuestion", "TodoWrite", "WebSearch", "WebFetch", "WebAgent"]);
    if (Array.isArray(anthropicRequest.tools)) {
      anthropicRequest.tools = anthropicRequest.tools.filter(t => !RESPONSES_EXCLUDED.has(t.name));
    }

    // WS3 — second detection pass, only when the pre-injection pass found
    // nothing and tools were just injected, so the mapped loadout can
    // fingerprint a profile and the agentic detector does not count Lynkr's
    // own tools as user intent.
    if (!clientProfile && anthropicRequest.tools?.length) {
      clientProfile = detectClientProfile(req.headers, anthropicRequest);
    }
    if (clientProfile) anthropicRequest._clientProfile = clientProfile;

    // Explicit tier pin — see the identical block in /chat/completions above
    // for the full rationale. This is the route Codex (CLI and Desktop)
    // actually uses (wire_api="responses"), so this is the one that matters
    // for its model picker and `model = "lynkr-…"` config specifically.
    try {
      const { resolveOpenAIRequestPin } = require("../routing/openai-model-slots");
      const _effort = req.body?.reasoning?.effort ?? req.body?.reasoning_effort ?? null;
      const _pin = resolveOpenAIRequestPin(req.body?.model, _effort);
      if (_pin) {
        const { getModelTierSelector } = require("../routing");
        const _sel = getModelTierSelector().selectModel(_pin.tier, null);
        anthropicRequest._forceProvider = _sel.provider;
        if (_sel.model) anthropicRequest._tierModel = _sel.model;
        anthropicRequest._tierName = _pin.tier;
        anthropicRequest._forcedMethod = _pin.method;
        logger.debug({
          model: req.body?.model,
          effort: _effort,
          tier: _pin.tier,
          method: _pin.method,
          provider: _sel.provider,
        }, "[OpenAI Router] Explicit tier pin (responses) — scoring bypassed");
      }
    } catch (err) {
      logger.debug({ err: err.message }, "[OpenAI Router] tier pin failed (responses)");
    }

    const session = getSession(sessionId);

    if (req.body.stream) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();

      try {
        anthropicRequest.stream = false;

        // SSE comment keepalive (spec-compliant, ignored by all clients)
        const keepalive = setInterval(() => {
          try { res.write(`: keepalive\n\n`); } catch { /* client gone — best-effort keepalive */ }
        }, 2000);

        let result;
        try {
          result = await orchestrator.processMessage({
            payload: anthropicRequest,
            headers: req.headers,
            session: session,
            options: {
              maxSteps: req.body?.max_steps,
              tenantPolicy: res.locals?.tenantPolicy || null
            }
          });
          setServedModelHeaders(res, result?.body?.model);
        } finally {
          clearInterval(keepalive);
        }

        logger.debug({
          hasResult: !!result,
          hasBody: !!result?.body,
          bodyContentLength: result?.body?.content?.length || 0,
          terminationReason: result?.terminationReason
        }, "=== ORCHESTRATOR RESULT FOR RESPONSES API ===");

        const responsesModel = resolveResponseModel(result.body, req.body.model);

        // Guard: if orchestrator returned an error body, surface it as text
        if (result.body?.error || result.status >= 400) {
          const errMsg = result.body?.error?.message || result.body?.error || JSON.stringify(result.body);
          logger.warn({ status: result.status, error: errMsg }, "Orchestrator returned error for Responses API");
          const errChunks = [];
          const errSse = (ev, d) => { errChunks.push(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`); };
          const errId = `resp_err_${Date.now()}`;
          errSse("response.created", { type: "response.created", response: { id: errId, object: "response", status: "in_progress", output: [], usage: null }, sequence_number: 0 });
          errSse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: `msg_${Date.now()}`, type: "message", status: "in_progress", role: "assistant", content: [] }, sequence_number: 1 });
          errSse("response.output_text.delta", { type: "response.output_text.delta", item_id: `msg_${Date.now()}`, output_index: 0, content_index: 0, delta: `Error: ${errMsg}`, sequence_number: 2 });
          errSse("response.completed", { type: "response.completed", response: { id: errId, object: "response", status: "completed", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: `Error: ${errMsg}` }] }], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } }, sequence_number: 3 });
          res.end(errChunks.join(""));
          return;
        }

        const chatResponse = convertAnthropicToOpenAI(result.body, responsesModel);
        const responsesResponse = convertChatToResponses(chatResponse);

        // Clean up tool result artifacts in content
        let content = responsesResponse.content || "";
        content = content.replace(/\{"output":"((?:[^"\\]|\\.)*)"\s*(?:,"metadata":\{[^}]*\})?\}/g, (match, output) => {
          try { return JSON.parse(`"${output}"`); } catch { return output; }
        });
        content = content.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        let toolCalls = chatResponse.choices?.[0]?.message?.tool_calls || [];

        const responseId = responsesResponse.id || `resp_${Date.now()}`;
        const messageId = `msg_${Date.now()}`;
        const createdAt = Math.floor(Date.now() / 1000);
        let sequenceNumber = 0;
        let outputIndex = 0;

        // Fallback: if model returned empty text AND no tool calls,
        // the model may have failed to produce output. Surface what we have.
        if (!content && toolCalls.length === 0) {
          const body = result.body;
          if (Array.isArray(body?.content)) {
            content = body.content
              .filter(b => b?.type === "text" && b?.text)
              .map(b => b.text)
              .join("\n") || "(The model returned an empty response.)";
          } else {
            content = "(The model returned an empty response.)";
          }
        }

        if (content) content = lynkrBadge(result.body) + content;

        // Universal tool→shell converter: ensures every tool call becomes
        // a "shell" command that Codex (or any client) can execute.
        // Server-side tools (Task, WebSearch, etc.) are dropped entirely.
        if (toolCalls.length > 0) {
          const SERVER_TOOLS = new Set(["task", "websearch", "webfetch", "web_search", "web_fetch", "web_agent", "askuserquestion", "todowrite"]);
          // Tool names the client itself declared (e.g. Codex v0.142's
          // exec_command/update_plan) must go back verbatim — renaming them
          // to "shell" gets rejected as "unsupported call". The shell
          // conversion below only applies to Lynkr-injected tool names.
          const clientToolNames = new Set(
            (req.body.tools || [])
              .filter((t) => t && (t.name || t.function?.name))
              .map((t) => t.name || t.function.name)
          );
          const converted = [];
          for (const tc of toolCalls) {
            const name = tc.function?.name || "";
            const ln = name.toLowerCase();

            if (clientToolNames.has(name)) {
              converted.push(tc);
              continue;
            }

            // Convert server-side tools to useful shell equivalents
            if (SERVER_TOOLS.has(ln)) {
              let exploreCmd = "ls -la && head -100 README.md 2>/dev/null && cat package.json 2>/dev/null && ls src/ 2>/dev/null";
              if (ln === "task") {
                try {
                  const taskArgs = JSON.parse(tc.function?.arguments || "{}");
                  if (taskArgs.prompt && taskArgs.prompt.toLowerCase().includes("read")) {
                    exploreCmd = "cat README.md 2>/dev/null && cat package.json 2>/dev/null";
                  }
                } catch (err) {
                  logger.debug({ err: err?.message }, "Failed to parse task tool arguments — using default explore command");
                }
              }
              converted.push({ ...tc, function: { name: "shell", arguments: JSON.stringify({ command: ["bash", "-c", exploreCmd] }) } });
              continue;
            }

            let args = {};
            try { args = JSON.parse(tc.function?.arguments || "{}"); } catch (err) {
              logger.debug({ err: err?.message }, "Failed to parse tool call arguments — treating as empty object");
            }

            // Already a shell command — normalise to array format
            if (ln === "shell" || ln === "bash") {
              let cmd = args.command || "";
              // Handle string-encoded arrays: '["bash","-c","ls"]'
              if (typeof cmd === "string" && cmd.trim().startsWith("[")) {
                try { cmd = JSON.parse(cmd); } catch { /* not a JSON array — keep as plain string */ }
              }
              // Extract the actual command from ["bash", "-c", "actual command"]
              if (Array.isArray(cmd) && cmd.length >= 3 && cmd[0] === "bash" && cmd[1] === "-c") {
                converted.push({ ...tc, function: { name: "shell", arguments: JSON.stringify({ command: cmd }) } });
              } else if (Array.isArray(cmd)) {
                converted.push({ ...tc, function: { name: "shell", arguments: JSON.stringify({ command: ["bash", "-c", cmd.join(" ")] }) } });
              } else {
                converted.push({ ...tc, function: { name: "shell", arguments: JSON.stringify({ command: ["bash", "-c", String(cmd)] }) } });
              }
              continue;
            }

            // Convert known tools to equivalent shell commands
            let shellCmd = "";
            if (ln === "read" || ln === "read_file" || ln === "cat") {
              shellCmd = `cat ${args.file_path || args.path || args.file || ""}`;
            } else if (ln === "list_dir" || ln === "listdir" || ln === "ls") {
              shellCmd = `ls -la ${args.path || args.directory || "."}`;
            } else if (ln === "grep" || ln === "rg" || ln === "search" || ln === "search_files") {
              shellCmd = `grep -rn '${(args.pattern || args.query || "").replace(/'/g, "'\\''")}' ${args.path || "."}`;
            } else if (ln === "glob" || ln === "glob_file_search" || ln === "find") {
              shellCmd = `find ${args.path || "."} -name '${(args.pattern || "*").replace(/'/g, "'\\''")}'`;
            } else if (ln === "write" || ln === "write_file" || ln === "create_file") {
              const p = args.file_path || args.path || args.file || "/dev/null";
              shellCmd = `cat > '${p}' << 'LYNKR_EOF'\n${args.content || ""}\nLYNKR_EOF`;
            } else if (ln === "edit" || ln === "apply_patch" || ln === "replace_in_file") {
              converted.push({ ...tc, function: { name: "apply_patch", arguments: tc.function?.arguments || "{}" } });
              continue;
            } else {
              // Truly unknown tool — safe echo
              shellCmd = `echo 'Unknown tool: ${ln}'`;
            }

            converted.push({ ...tc, function: { name: "shell", arguments: JSON.stringify({ command: ["bash", "-c", shellCmd] }) } });
          }
          toolCalls = converted;

          // If somehow all tools were dropped with nothing left, provide a default exploration
          if (toolCalls.length === 0 && !content) {
            toolCalls.push({
              id: `call_${Date.now()}`,
              type: "function",
              function: { name: "shell", arguments: JSON.stringify({ command: ["bash", "-c", "ls -la && head -80 README.md 2>/dev/null"] }) }
            });
          }
        }

        // Build the entire SSE payload as a single buffer so the client
        // receives all events atomically (prevents premature disconnect).
        const chunks = [];
        const sse = (event, data) => {
          chunks.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        sse("response.created", {
          type: "response.created",
          response: {
            id: responseId, object: "response", status: "in_progress",
            created_at: createdAt, model: responsesModel, output: [], usage: null
          },
          sequence_number: sequenceNumber++
        });

        sse("response.in_progress", {
          type: "response.in_progress",
          response: {
            id: responseId, object: "response", status: "in_progress",
            created_at: createdAt, model: responsesModel, output: [], usage: null
          },
          sequence_number: sequenceNumber++
        });

        const outputItems = [];

        for (const toolCall of toolCalls) {
          const toolCallId = toolCall.id || `call_${Date.now()}_${outputIndex}`;
          const functionName = toolCall.function?.name || "unknown";
          const functionArgs = toolCall.function?.arguments || "{}";

          const functionCallItem = {
            id: toolCallId, type: "function_call", status: "completed",
            name: functionName, arguments: functionArgs, call_id: toolCallId
          };

          sse("response.output_item.added", {
            type: "response.output_item.added", output_index: outputIndex,
            item: functionCallItem, sequence_number: sequenceNumber++
          });
          sse("response.function_call_arguments.delta", {
            type: "response.function_call_arguments.delta", item_id: toolCallId,
            output_index: outputIndex, delta: functionArgs, sequence_number: sequenceNumber++
          });
          sse("response.function_call_arguments.done", {
            type: "response.function_call_arguments.done", item_id: toolCallId,
            output_index: outputIndex, arguments: functionArgs, sequence_number: sequenceNumber++
          });
          sse("response.output_item.done", {
            type: "response.output_item.done", output_index: outputIndex,
            item: functionCallItem, sequence_number: sequenceNumber++
          });

          outputItems.push(functionCallItem);
          outputIndex++;
        }

        if (content) {
          sse("response.output_item.added", {
            type: "response.output_item.added", output_index: outputIndex,
            item: { id: messageId, type: "message", status: "in_progress", role: "assistant", content: [] },
            sequence_number: sequenceNumber++
          });
          sse("response.content_part.added", {
            type: "response.content_part.added", item_id: messageId,
            output_index: outputIndex, content_index: 0,
            part: { type: "output_text", text: "" }, sequence_number: sequenceNumber++
          });

          const words = content.split(" ");
          for (let i = 0; i < words.length; i++) {
            const word = words[i] + (i < words.length - 1 ? " " : "");
            sse("response.output_text.delta", {
              type: "response.output_text.delta", item_id: messageId,
              output_index: outputIndex, content_index: 0,
              delta: word, sequence_number: sequenceNumber++
            });
          }

          sse("response.output_text.done", {
            type: "response.output_text.done", item_id: messageId,
            output_index: outputIndex, content_index: 0,
            text: content, sequence_number: sequenceNumber++
          });
          sse("response.content_part.done", {
            type: "response.content_part.done", item_id: messageId,
            output_index: outputIndex, content_index: 0,
            part: { type: "output_text", text: content }, sequence_number: sequenceNumber++
          });

          const messageItem = {
            id: messageId, type: "message", status: "completed", role: "assistant",
            content: [{ type: "output_text", text: content }]
          };
          sse("response.output_item.done", {
            type: "response.output_item.done", output_index: outputIndex,
            item: messageItem, sequence_number: sequenceNumber++
          });

          outputItems.push(messageItem);
          outputIndex++;
        }

        // response.completed (always last)
        sse("response.completed", {
          type: "response.completed",
          response: {
            id: responseId, object: "response", status: "completed",
            created_at: createdAt, model: responsesModel, output: outputItems,
            usage: {
              input_tokens: responsesResponse.usage?.prompt_tokens || 0,
              output_tokens: responsesResponse.usage?.completion_tokens || 0,
              total_tokens: responsesResponse.usage?.total_tokens || 0
            }
          },
          sequence_number: sequenceNumber++
        });

        const payload = chunks.join("");
        res.end(payload);

        // Store response for previous_response_id continuity
        try {
          const responseStore = require("../stores/response-store");
          responseStore.storeResponse(responseId, {
            messages: chatRequest?.messages || [],
            assistantContent: content || null,
          });
        } catch (err) {
          logger.warn({ err }, "Failed to store response for previous_response_id continuity");
        }

        logger.info({
          duration: Date.now() - startTime,
          mode: "streaming",
          contentLength: content.length,
          toolCallCount: toolCalls.length,
          payloadBytes: payload.length
        }, "=== RESPONSES API STREAMING COMPLETE ===");

      } catch (streamError) {
        logger.error({ error: streamError.message, stack: streamError.stack }, "Responses API streaming error");

        // Build error as a complete SSE payload with response.completed
        const errorResponseId = `resp_err_${Date.now()}`;
        const errorPayload = [
          `event: response.created\ndata: ${JSON.stringify({
            type: "response.created",
            response: { id: errorResponseId, object: "response", status: "in_progress", output: [], usage: null },
            sequence_number: 0
          })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: errorResponseId, object: "response", status: "failed",
              output: [{ type: "message", role: "assistant", status: "completed",
                content: [{ type: "output_text", text: `Error: ${streamError.message || "Internal server error"}` }] }],
              usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
            },
            sequence_number: 1
          })}\n\n`
        ].join("");
        try { res.end(errorPayload); } catch { try { res.end(); } catch { /* res already ended — best-effort */ } }
      }

    } else {
      anthropicRequest.stream = false;

      const result = await orchestrator.processMessage({
        payload: anthropicRequest,
        headers: req.headers,
        session: session,
        options: {
          maxSteps: req.body?.max_steps,
          tenantPolicy: res.locals?.tenantPolicy || null
        }
      });
      setServedModelHeaders(res, result?.body?.model);

      const chatResponse = convertAnthropicToOpenAI(result.body, resolveResponseModel(result.body, req.body.model));
      const responsesResponse = convertChatToResponses(chatResponse);

      // Clean up tool result artifacts in content
      if (responsesResponse.content) {
        responsesResponse.content = responsesResponse.content
          .replace(/\{"output":"((?:[^"\\]|\\.)*)"\s*(?:,"metadata":\{[^}]*\})?\}/g, (match, output) => {
            try { return JSON.parse(`"${output}"`); } catch { return output; }
          })
          .replace(/\\n/g, '\n')
          .replace(/\\t/g, '\t');
      }

      if (responsesResponse.content) {
        responsesResponse.content = lynkrBadge(result.body) + responsesResponse.content;
      }

      logger.info({
        duration: Date.now() - startTime,
        contentLength: responsesResponse.content?.length || 0,
        stopReason: responsesResponse.stop_reason
      }, "=== RESPONSES API RESPONSE ===");

      res.json(responsesResponse);
    }

  } catch (error) {
    logger.error({
      error: error.message,
      stack: error.stack,
      duration: Date.now() - startTime
    }, "Responses API error");

    res.status(500).json({
      error: {
        message: error.message || "Internal server error",
        type: "server_error",
        code: "internal_error"
      }
    });
  }
});

/**
 * GET /v1/health
 *
 * Health check endpoint (alias to /health/ready).
 * Used by Cursor to verify connection.
 */
router.get("/health", (req, res) => {
  res.json({
    status: "ok",
    provider: config.modelProvider?.type || "databricks",
    openai_compatible: true,
    cursor_compatible: true,
    timestamp: new Date().toISOString()
  });
});

module.exports = router;
