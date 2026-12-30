const crypto = require("crypto");
const config = require("../config");
const http = require("http");
const https = require("https");
const { withRetry } = require("./retry");
const { getCircuitBreakerRegistry } = require("./circuit-breaker");
const { getMetricsCollector } = require("../observability/metrics");
const { getHealthTracker } = require("../observability/health-tracker");
const { createBulkhead } = require("./resilience");
const logger = require("../logger");

function clientStructuredOutput(body) {
  if (process.env.LYNKR_FORWARD_RESPONSE_FORMAT === "false") return null;
  const of = body?.output_format;
  if (of && typeof of === "object") {
    if (of.type === "json_schema" && of.schema) return { kind: "json_schema", schema: of.schema, name: of.name || of.schema?.title || "response" };
    if (of.type === "json_object") return { kind: "json_object" };
  }
  const rf = body?.response_format;
  if (rf && typeof rf === "object") {
    if (rf.type === "json_schema" && rf.json_schema?.schema) return { kind: "json_schema", schema: rf.json_schema.schema, name: rf.json_schema.name || "response" };
    if (rf.type === "json_object") return { kind: "json_object" };
  }
  return null;
}
/** OpenAI-style response_format for a provider; schemaSupported=false → json_object. */
function openaiResponseFormat(body, schemaSupported) {
  const so = clientStructuredOutput(body);
  if (!so) return null;
  if (so.kind === "json_schema" && schemaSupported) return { type: "json_schema", json_schema: { name: String(so.name).slice(0, 64), schema: so.schema } };
  return { type: "json_object" };
}
const { convertAnthropicToolsToOpenRouter } = require("./openrouter-utils");

/**
 * Capability-boundary guard (issue #114): a caller that sets
 * tool_choice "none" grants no tools. Substituting server-side tools would widen
 * the grant to shell execution with zero caller-visible signal, so every
 * injection site below must consult this first. Matches the convention
 * already used by the OpenRouter ingress path.
 */
function toolsDeclined(body) {
  const tc = body?.tool_choice;
  if (typeof tc === 'string') return tc.toLowerCase() === 'none';
  if (tc && typeof tc === 'object') return tc.type === 'none';
  return false;
}

/**
 * Carry the caller's tool_choice through where the target expresses it.
 * Only "none" is forwarded verbatim (the safety-critical value — the model
 * must not be offered tools the caller forbade); everything else keeps the
 * historical "auto" default so exotic shapes never 400 strict providers.
 */
function forwardToolChoice(body) {
  return toolsDeclined(body) ? 'none' : 'auto';
}
const {
  detectModelFamily
} = require("./bedrock-utils");
const telemetry = require("../routing/telemetry");
const { scoreResponseQuality } = require("../routing/quality-scorer");
const { getLatencyTracker } = require("../routing/latency-tracker");
// WS5.4 — feedback loop. `recordOutcome` runs on setImmediate and never
// throws; every failure is captured into the degradation registry.
const { recordOutcome: recordFeedbackOutcome } = require("../routing/feedback");




if (typeof fetch !== "function") {
  throw new Error("Node 18+ is required for the built-in fetch API.");
}

// Z.AI request bulkhead - limit concurrent requests to avoid rate limiting
// Configurable via ZAI_MAX_CONCURRENT env var (default: 2)
const zaiMaxConcurrent = parseInt(process.env.ZAI_MAX_CONCURRENT || '2', 10);
const zaiSemaphore = createBulkhead({ maxConcurrent: zaiMaxConcurrent, maxQueue: 50 });
logger.info({ maxConcurrent: zaiMaxConcurrent }, "Z.AI bulkhead initialized");



// HTTP connection pooling for better performance
// Increased maxSockets for high-concurrency team deployments (50+ devs)
const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 200,
  maxFreeSockets: 20,
  timeout: 120000,
  keepAliveMsecs: 30000,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 200,
  maxFreeSockets: 20,
  timeout: 120000,
  keepAliveMsecs: 30000,
});

/**
 * Strip Lynkr's internal underscore-prefixed fields from a body about to be
 * sent upstream. Every provider validates its request body (Anthropic and
 * Ollama Cloud both use Pydantic and reject unknown keys with "Extra inputs
 * are not permitted"), so any leak of _sessionId / _forceProvider / _tierModel
 * etc. into the outbound JSON hard-fails the request.
 *
 * This is a defense-in-depth strip at the last-hop chokepoint. Individual
 * invoke functions already whitelist their outbound bodies, but doing this
 * once here means no future codepath (or spread of `{...body}` in a new
 * provider) can regress the invariant.
 */
function _stripInternalFields(body) {
  if (!body || typeof body !== 'object') return body;
  let cleaned = null;
  for (const key of Object.keys(body)) {
    if (key.startsWith('_')) {
      if (!cleaned) cleaned = { ...body };
      delete cleaned[key];
    }
  }
  return cleaned || body;
}

async function performJsonRequest(url, { headers = {}, body, retryableStatusesOverride, maxRetriesOverride, timeoutMs }, providerLabel) {
  const agent = url.startsWith('https:') ? httpsAgent : httpAgent;
  body = _stripInternalFields(body);
  const isStreaming = body.stream === true;

  // Optional per-call abort timeout (opt-in via timeoutMs) — most callers
  // omit it and keep the historical unbounded-fetch behavior. Added for
  // llama.cpp (see invokeLlamaCpp): a dead upstream that accepts the TCP
  // connection but never answers at the application layer hangs fetch()
  // indefinitely — live-observed at ~75s, riding an incidental OS/tunnel
  // socket timeout rather than any deliberate bound. This makes the
  // already-configured (but previously unused) LLAMACPP_TIMEOUT_MS real.
  // A fresh signal is created per attempt below (not hoisted here) —
  // AbortSignal.timeout()'s clock starts at construction, so one signal
  // shared across withRetry's attempts would leave later retries with a
  // shrinking (or already-expired) budget instead of a full timeout each.
  const makeSignal = () => (typeof timeoutMs === "number" && timeoutMs > 0
    ? AbortSignal.timeout(timeoutMs)
    : undefined);

  // Streaming requests can't be retried, so handle them directly
  if (isStreaming) {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      agent,
      signal: makeSignal(),
    });

    logger.debug({
      provider: providerLabel,
      status: response.status,
      streaming: true,
    }, `${providerLabel} API streaming response`);

    if (!response.ok) {
      const errorText = await response.text();
      logger.warn({
        provider: providerLabel,
        status: response.status,
        error: errorText.substring(0, 200),
      }, `${providerLabel} API streaming error`);
    }

    return {
      ok: response.ok,
      status: response.status,
      stream: response.body, // Return the readable stream
      contentType: response.headers.get("content-type"),
      headers: response.headers,
    };
  }

  // Non-streaming requests use retry logic
  return withRetry(async () => {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      agent,
      signal: makeSignal(),
    });
    const text = await response.text();

    logger.debug({
      provider: providerLabel,
      status: response.status,
      responseLength: text.length,
    }, `${providerLabel} API response`);

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }

    const result = {
      ok: response.ok,
      status: response.status,
      json,
      text,
      contentType: response.headers.get("content-type"),
      headers: response.headers,
    };

    // Log errors for retry logic
    if (!response.ok) {
      logger.warn({
        provider: providerLabel,
        status: response.status,
        error: json?.error || text.substring(0, 200),
      }, `${providerLabel} API error`);
    }

    return result;
  }, {
    maxRetries: maxRetriesOverride ?? (config.apiRetry?.maxRetries || 3),
    initialDelay: config.apiRetry?.initialDelay || 1000,
    maxDelay: config.apiRetry?.maxDelay || 30000,
    ...(retryableStatusesOverride ? { retryableStatuses: retryableStatusesOverride } : {}),
  });
}

async function invokeDatabricks(body, _incomingHeaders = {}) {
  if (!config.databricks?.url) {
    throw new Error("Databricks configuration is missing required URL.");
  }

  // Create a copy of body to avoid mutating the original
  const databricksBody = { ...body };

  
  // Convert Anthropic format tools to OpenAI format (Databricks uses OpenAI format)
  if (Array.isArray(databricksBody.tools) && databricksBody.tools.length > 0) {
    // Check if tools are already in OpenAI format (have type: "function")
    const alreadyConverted = databricksBody.tools[0]?.type === "function";

    if (!alreadyConverted) {
      databricksBody.tools = convertAnthropicToolsToOpenRouter(databricksBody.tools);
      logger.debug({
        convertedToolCount: databricksBody.tools.length,
        convertedToolNames: databricksBody.tools.map(t => t.function?.name),
      }, "Converted tools to OpenAI format for Databricks");
    } else {
      logger.debug({
        toolCount: databricksBody.tools.length,
        toolNames: databricksBody.tools.map(t => t.function?.name),
      }, "Tools already in OpenAI format, skipping conversion");
    }
  }

  const headers = {
    Authorization: `Bearer ${config.databricks.apiKey}`,
    "Content-Type": "application/json",
  };
  return performJsonRequest(config.databricks.url, { headers, body: databricksBody }, "Databricks");
}

async function invokeAzureAnthropic(body, incomingHeaders = {}) {
  if (!config.azureAnthropic?.endpoint) {
    throw new Error("Azure Anthropic endpoint is not configured.");
  }

  // Copy body so we don't mutate the caller's object across agent-loop iterations.
  const azureBody = { ...body };

  // Tier routing wins over whatever model Claude Code sent.
  if (azureBody._tierModel) {
    azureBody.model = azureBody._tierModel;
  }

  // Strip ALL Lynkr-internal fields (convention: leading underscore). Anthropic
  // rejects unknown top-level keys with "Extra inputs are not permitted", and
  // the orchestrator sprinkles fields like _requestMode, _tierModel, _workspace,
  // _sessionId, _tenantPolicy, _suggestionModeModel onto the payload.
  for (const key of Object.keys(azureBody)) {
    if (key.startsWith('_')) delete azureBody[key];
  }

  // Tier routing can dispatch here even when the orchestrator formatted the
  // payload for a different provider (the orchestrator picks format from the
  // static MODEL_PROVIDER, not the tier-resolved provider). Normalize OpenAI-style
  // shapes back to Anthropic format so the API doesn't reject the request.

  // 1) Tools: {type:"function", function:{...}} -> {name, description, input_schema}
  if (Array.isArray(azureBody.tools)) {
    azureBody.tools = azureBody.tools.map((tool) => {
      if (tool?.type === "function" && tool.function) {
        return {
          name: tool.function.name,
          description: tool.function.description,
          input_schema: tool.function.parameters ?? { type: "object", properties: {} },
        };
      }
      return tool;
    });
  }

  // Strip Lynkr's Caveman "[brevity] …" trailer from the system prompt — it
  // changes the prompt vs. what Claude Code would send to Anthropic directly,
  // and Anthropic's OAuth subscription anti-abuse is sensitive to that drift.
  const stripBrevity = (s) => {
    if (typeof s !== 'string') return s;
    const idx = s.indexOf('[brevity]');
    if (idx === -1) return s;
    return s.slice(0, idx).trimEnd();
  };
  if (typeof azureBody.system === 'string') {
    azureBody.system = stripBrevity(azureBody.system);
  } else if (Array.isArray(azureBody.system)) {
    azureBody.system = azureBody.system
      .map((block) => block && typeof block === 'object' && typeof block.text === 'string'
        ? { ...block, text: stripBrevity(block.text) }
        : block)
      .filter((block) => !(block && typeof block === 'object' && block.text === ''));
  }

  // 2) System prompt: Anthropic wants top-level `system`, not a system message.
  //    Promote any leading role:"system" messages into the top-level field.
  if (Array.isArray(azureBody.messages) && azureBody.messages.length > 0) {
    const systemMessages = [];
    while (azureBody.messages.length > 0 && azureBody.messages[0]?.role === "system") {
      systemMessages.push(azureBody.messages.shift());
    }
    if (systemMessages.length > 0) {
      const systemText = systemMessages
        .map((m) => (typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((b) => b?.text || "").join("\n")
            : ""))
        .filter(Boolean)
        .join("\n\n");
      // Merge with any existing top-level system (string or array).
      if (azureBody.system) {
        const existing = typeof azureBody.system === "string"
          ? azureBody.system
          : Array.isArray(azureBody.system)
            ? azureBody.system.map((s) => s?.text || s).join("\n")
            : "";
        azureBody.system = existing ? `${existing}\n\n${systemText}` : systemText;
      } else {
        azureBody.system = systemText;
      }
    }
  }

  // OAuth passthrough: prefer incoming Bearer token (Claude Pro/Max subscription)
  // over a configured API key — but ONLY when it is actually an Anthropic
  // token (sk-ant-*). OpenAI-shape clients (Codex, goose) send their own
  // provider's Bearer, and forwarding that to api.anthropic.com earns a
  // guaranteed 401 "Invalid bearer token" (live incident 2026-07-21, Codex
  // via tier fallback).
  let incomingAuth = incomingHeaders?.authorization || incomingHeaders?.Authorization;
  if (incomingAuth && incomingAuth.startsWith("Bearer ") && !incomingAuth.slice("Bearer ".length).startsWith("sk-ant-")) {
    logger.debug({ tokenShape: incomingAuth.slice(7, 15) + "…" }, "Azure Anthropic: ignoring non-Anthropic bearer token from client");
    incomingAuth = null;
  }

  // Anthropic OAuth tokens are only meaningful at api.anthropic.com. When this
  // provider points at any OTHER Anthropic-compatible host (Azure AI Foundry
  // Claude, a corporate gateway), forwarding Claude Code's sk-ant-oat token
  // earns a 401 there — and the configured x-api-key below is the right auth.
  // This also means a subscription token never leaves the box unless the
  // endpoint is Anthropic itself.
  const isAnthropicDirect = String(config.azureAnthropic.endpoint || "").includes("api.anthropic.com");
  if (incomingAuth && !isAnthropicDirect) {
    logger.debug({ endpoint: config.azureAnthropic.endpoint }, "Azure Anthropic: non-Anthropic endpoint — using configured API key instead of client OAuth token");
    incomingAuth = null;
  }

  // Headers Anthropic uses to verify client identity for subscription OAuth tokens.
  // If we strip these, Anthropic returns 429 rate_limit_error with no rate-limit
  // headers (its terse anti-proxy response). Forward every Anthropic-relevant
  // request header from Claude Code verbatim — anthropic-beta, anthropic-version,
  // user-agent, x-app, x-stainless-*, etc. Strip only hop-by-hop and proxy-control
  // headers that would confuse fetch or leak Lynkr's identity.
  const HOP_BY_HOP = new Set([
    'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
    'proxy-authorization', 'proxy-authenticate', 'te', 'trailer',
    'content-length', 'accept-encoding',
  ]);
  const LYNKR_INTERNAL = new Set([
    'x-lynkr-tenant-id', 'x-lynkr-workspace', 'x-workspace-cwd',
    'x-session-id', 'x-request-id',
  ]);

  const headers = {};
  for (const [name, value] of Object.entries(incomingHeaders || {})) {
    if (value == null) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (LYNKR_INTERNAL.has(lower)) continue;
    // Skip authorization here; we re-add it below with our preferred source.
    if (lower === 'authorization') continue;
    headers[name] = value;
  }

  // Always set these explicitly (override anything Claude Code sent that we
  // don't want to forward verbatim).
  headers["Content-Type"] = "application/json";
  if (!headers["anthropic-version"] && !headers["Anthropic-Version"]) {
    headers["anthropic-version"] = config.azureAnthropic.version ?? "2023-06-01";
  }

  if (incomingAuth && incomingAuth.startsWith('Bearer ')) {
    headers["Authorization"] = incomingAuth;

    // Claude Code OAuth Access Tokens (sk-ant-oat01-...) require the OAuth
    // anthropic-beta header to be accepted by api.anthropic.com. Without it
    // Anthropic responds 429 rate_limit_error with empty rate-limit headers
    // and message:"Error" — its terse anti-proxy response. Ensure it's set.
    const token = incomingAuth.slice('Bearer '.length);
    if (token.startsWith('sk-ant-oat')) {
      const existingBeta = headers['anthropic-beta'] || headers['Anthropic-Beta'];
      const oauthBeta = 'oauth-2025-04-20';
      if (!existingBeta) {
        headers['anthropic-beta'] = oauthBeta;
      } else if (!String(existingBeta).split(',').map(s => s.trim()).includes(oauthBeta)) {
        headers['anthropic-beta'] = `${existingBeta},${oauthBeta}`;
      }
    }
  } else if (config.azureAnthropic.apiKey) {
    headers["x-api-key"] = config.azureAnthropic.apiKey;
  } else {
    throw new Error("Azure Anthropic requires authentication (OAuth token or API key)");
  }

  logger.debug({
    forwardedHeaderKeys: Object.keys(headers),
    targetModel: azureBody.model,
  }, "Azure Anthropic: header forwarding");

  // Don't retry 429 for Anthropic OAuth subscription. Claude Code has its own
  // backoff and UI — retrying here just amplifies the burst and trips Anthropic's
  // anti-abuse, keeping us 429ed for longer. Still retry 5xx (server faults).
  const result = await performJsonRequest(
    config.azureAnthropic.endpoint,
    {
      headers,
      body: azureBody,
      retryableStatusesOverride: [500, 502, 503, 504],
    },
    "Azure Anthropic",
  );

  if (!result?.ok) {
    logger.warn({
      status: result?.status,
      error: result?.json?.error?.message || result?.text?.substring(0, 200),
      model: azureBody.model,
    }, "Azure Anthropic API error");
  }

  return result;
}

/**
 * Lift any <think>...</think> tags leaked into text content blocks into proper
 * Anthropic thinking content blocks. No-op if the response is already clean.
 * Operates on the response shape returned by performJsonRequest (object/string).
 */
function _liftLeakedThinkingBlocks(response) {
  // performJsonRequest may wrap the JSON body — find it.
  const payload = response?.json ?? response?.body ?? response;
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.content)) {
    return response;
  }
  const thinkRegex = /<think>([\s\S]*?)<\/think>/g;
  const newContent = [];
  let lifted = 0;
  for (const block of payload.content) {
    if (block?.type === "text" && typeof block.text === "string" &&
        (block.text.includes("<think>") || block.text.includes("</think>"))) {
      const thoughts = [];
      let m;
      while ((m = thinkRegex.exec(block.text)) !== null) thoughts.push(m[1].trim());
      thinkRegex.lastIndex = 0;
      let cleaned = block.text.replace(thinkRegex, "").trim();
      // Orphan closing tag: GLM-family templates open <think> in the prompt,
      // so the completion may carry reasoning terminated by a bare </think>.
      const orphanIdx = cleaned.indexOf("</think>");
      if (orphanIdx !== -1) {
        thoughts.push(cleaned.slice(0, orphanIdx).trim());
        cleaned = cleaned.slice(orphanIdx + "</think>".length).trim();
      }
      const merged = thoughts.filter(Boolean).join("\n\n");
      if (merged) {
        newContent.push({ type: "thinking", thinking: merged });
        lifted++;
      }
      if (cleaned) newContent.push({ type: "text", text: cleaned });
    } else {
      newContent.push(block);
    }
  }
  if (lifted > 0) {
    payload.content = newContent;
    logger.debug({ lifted }, "Ollama: lifted leaked <think> tags into thinking content blocks");
  }
  return response;
}

/**
 * Ollama proxies cloud-provider errors as a JSON body that can arrive with
 * HTTP 200 (e.g. quota exhaustion). Unthrown, that serves as an empty
 * message and no fallback fires — so detect and throw, handing the request
 * to invokeModel's tier-fallback catch. On streamed requests the daemon
 * answers errors with JSON instead of SSE, so a json content-type on a
 * streaming response IS the error case.
 */
async function _throwIfOllamaError(response, modelName) {
  if (!response) return response;

  // Streamed request answered with JSON → provider error, not a stream.
  if (response.stream && /json/i.test(response.contentType || "")) {
    let text = "";
    try {
      for await (const chunk of response.stream) text += chunk;
    } catch { /* partial body is fine — we're throwing anyway */ }
    let j = null;
    try { j = JSON.parse(text); } catch { /* non-JSON error body */ }
    // A JSON content-type that is actually a valid non-streamed Anthropic
    // message would be unusual; treat anything without content blocks as error.
    if (!Array.isArray(j?.content)) {
      const msg = (typeof j?.error === "string" ? j.error : j?.error?.message) || text.slice(0, 200) || `HTTP ${response.status}`;
      const err = new Error(`Ollama error for ${modelName}: ${msg}`);
      err.status = Number(j?.StatusCode) >= 400 ? Number(j.StatusCode) : (response.ok ? 502 : response.status);
      throw err;
    }
    // Valid message that happened to be JSON — reshape as non-streamed result.
    return { ok: true, status: response.status, json: j, text, contentType: response.contentType, headers: response.headers };
  }

  const j = response.json;
  const errMsg = typeof j?.error === "string" ? j.error
    : typeof j?.error?.message === "string" ? j.error.message : null;
  const embeddedStatus = Number(j?.StatusCode);
  if (!response.ok || errMsg || (Number.isFinite(embeddedStatus) && embeddedStatus >= 400)) {
    const err = new Error(`Ollama error for ${modelName}: ${errMsg || `HTTP ${response.status}`}`);
    err.status = Number.isFinite(embeddedStatus) && embeddedStatus >= 400 ? embeddedStatus : response.status;
    throw err;
  }
  return response;
}

async function invokeOllama(body, _incomingHeaders = {}) {
  if (!config.ollama?.endpoint) {
    throw new Error("Ollama endpoint is not configured.");
  }

  const { checkOllamaToolSupport, hasAnthropicEndpoint, convertAnthropicToolsToOllama } = require("./ollama-utils");

  const modelName = body._suggestionModeModel || body._tierModel || config.ollama.model;

  // Detect whether Ollama has the native Anthropic Messages API (v0.14.0+)
  const useAnthropicApi = await hasAnthropicEndpoint(config.ollama.endpoint);

  // Check if model supports tools FIRST (before wasteful injection)
  const supportsTools = await checkOllamaToolSupport(modelName);
  const injectToolsOllama = process.env.INJECT_TOOLS_OLLAMA !== "false";

  let toolsToSend = body.tools;
  let toolsInjected = false;

  if (!supportsTools) {
    toolsToSend = null;
  }

  // Consolidated tool injection log
  const toolCount = (supportsTools && Array.isArray(toolsToSend)) ? toolsToSend.length : 0;
  let logMessage;
  if (!supportsTools) {
    logMessage = `Tools not supported (0 tools)`;
  } else if (toolsInjected) {
    logMessage = `injected ${toolCount} tools`;
  } else if (Array.isArray(toolsToSend) && toolsToSend.length > 0) {
    logMessage = `Using client-provided tools (${toolCount} tools)`;
  } else if (!injectToolsOllama) {
    logMessage = `Tool injection disabled (0 tools)`;
  } else {
    logMessage = `No tools (0 tools)`;
  }

  logger.debug({
    model: modelName,
    apiMode: useAnthropicApi ? "anthropic" : "legacy",
    toolCount,
    toolsInjected,
    supportsTools,
    toolNames: (Array.isArray(toolsToSend) && toolsToSend.length > 0) ? toolsToSend.map(t => t.name || t.function?.name) : []
  }, `=== Ollama STANDARD TOOLS INJECTION for ${config.ollama.model} === ${logMessage}`);

  // ---- Anthropic-native path (Ollama v0.14.0+) ----
  if (useAnthropicApi) {
    const endpoint = `${config.ollama.endpoint}/v1/messages`;
    const headers = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    };

    // Build body with only valid Anthropic Messages API fields.
    // max_tokens floor: thinking models spend 200-400 tokens reasoning
    // before any text; small client budgets die mid-think and return
    // stop_reason=max_tokens with zero text.
    const minMaxTokens = Number(process.env.LYNKR_OLLAMA_MIN_MAX_TOKENS) || 1536;
    // Buffer ollama responses (opt out: LYNKR_OLLAMA_BUFFER_RESPONSES=false):
    // thinking models stream reasoning deltas Claude Code renders as dead
    // air. Buffered responses go through thinking-block cleanup + SSE
    // synthesis, and become verifiable by the cascade (streams bypass it).
    const bufferOllama = process.env.LYNKR_OLLAMA_BUFFER_RESPONSES !== "false";
    const ollamaBody = {
      model: modelName,
      messages: body.messages,
      max_tokens: Math.max(body.max_tokens || 16384, minMaxTokens),
      stream: bufferOllama ? false : (body.stream ?? false),
    };

    if (body.system) ollamaBody.system = body.system;
    if (body.temperature !== undefined) ollamaBody.temperature = body.temperature;
    if (body.top_p !== undefined) ollamaBody.top_p = body.top_p;
    if (body.top_k !== undefined) ollamaBody.top_k = body.top_k;
    if (body.stop_sequences) ollamaBody.stop_sequences = body.stop_sequences;
    if (body.tool_choice) ollamaBody.tool_choice = body.tool_choice;
    if (body.metadata) ollamaBody.metadata = body.metadata;

    // Tools: normalize to Anthropic shape. Callers that stayed OpenAI-format
    // upstream (OpenWorker, aisuite, any client hitting /v1/chat/completions)
    // otherwise ship {type:"function", function:{...}} which Ollama's
    // /v1/messages endpoint rejects with 400 "can't find closing '}' symbol".
    if (supportsTools && Array.isArray(toolsToSend) && toolsToSend.length > 0) {
      ollamaBody.tools = toolsToSend.map(tool =>
        tool?.type === "function" && tool.function
          ? {
              name: tool.function.name,
              description: tool.function.description || "",
              input_schema: tool.function.parameters || { type: "object", properties: {} },
            }
          : tool
      );
    }

    if (config.ollama.keepAlive !== undefined) {
      const keepAlive = config.ollama.keepAlive;
      ollamaBody.keep_alive = /^-?\d+$/.test(keepAlive)
        ? parseInt(keepAlive, 10)
        : keepAlive;
      logger.debug({ keepAlive: ollamaBody.keep_alive }, "Ollama keep_alive configured");
    }

    const response = await _throwIfOllamaError(
      await performJsonRequest(endpoint, { headers, body: ollamaBody }, "Ollama"),
      modelName,
    );
    // Even on the Anthropic-native path, Ollama Cloud's MiniMax M2.5 adapter
    // sometimes leaks <think>...</think> as raw text inside content blocks
    // instead of emitting a thinking content block (ollama/ollama#14220 was
    // patched server-side 2026-02-13 but coverage is incomplete). Sanitize:
    // pull leaked <think> tags out of text blocks and re-shape them as proper
    // Anthropic thinking blocks before returning to Claude Code, otherwise
    // Claude Code's loop sees stop_reason="end_turn" + empty text and halts.
    return _liftLeakedThinkingBlocks(response);
  }

  // ---- Legacy path (Ollama < v0.14.0, /api/chat with OpenAI format) ----
  const endpoint = `${config.ollama.endpoint}/api/chat`;
  const headers = { "Content-Type": "application/json" };

  // Convert Anthropic messages to Ollama format.
  //
  // CRITICAL for MiniMax M2/M2.5 and other interleaved-thinking models:
  // assistant `thinking` blocks MUST be preserved across turns (re-emitted as
  // <think>...</think> in content) and `tool_use` blocks MUST become OpenAI
  // tool_calls. Dropping these is the root cause of the 5-10-call stall — see
  // https://www.minimax.io/news/why-is-interleaved-thinking-important-for-m2
  // and HF model card: "Do not remove the <think>...</think> part, otherwise
  // the model's performance will be negatively affected."
  const convertedMessages = [];

  if (body.system && typeof body.system === "string" && body.system.trim().length > 0) {
    convertedMessages.push({ role: "system", content: body.system.trim() });
  }

  (body.messages || []).forEach(msg => {
    const content = msg.content;

    // Plain string content — pass through unchanged.
    if (typeof content === "string") {
      convertedMessages.push({ role: msg.role, content });
      return;
    }

    if (!Array.isArray(content)) {
      convertedMessages.push({ role: msg.role, content: "" });
      return;
    }

    // Block-array content. Separate by block type.
    if (msg.role === "assistant") {
      const textParts = [];
      const toolCalls = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
          // Re-emit thinking as <think>...</think> so MiniMax can re-read its own reasoning.
          textParts.push(`<think>${block.thinking}</think>`);
        } else if (block.type === "redacted_thinking" && typeof block.data === "string") {
          textParts.push(`<think>${block.data}</think>`);
        } else if (block.type === "text" && typeof block.text === "string") {
          textParts.push(block.text);
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            type: "function",
            function: {
              name: block.name,
              arguments: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      const assistantMsg = { role: "assistant", content: textParts.join("\n") };
      if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls;
      convertedMessages.push(assistantMsg);
      return;
    }

    // role === "user" — may contain tool_result blocks that need to become
    // role:"tool" messages in OpenAI format (one per tool_result).
    const userTextParts = [];
    const toolResultMsgs = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        userTextParts.push(block.text);
      } else if (block.type === "tool_result") {
        let resultText = "";
        if (typeof block.content === "string") {
          resultText = block.content;
        } else if (Array.isArray(block.content)) {
          resultText = block.content
            .map(c => (c?.type === "text" ? (c.text || "") : ""))
            .join("\n");
        }
        toolResultMsgs.push({
          role: "tool",
          tool_call_id: block.tool_use_id,
          content: resultText,
        });
      }
    }
    if (userTextParts.length > 0) {
      convertedMessages.push({ role: "user", content: userTextParts.join("\n") });
    }
    for (const tm of toolResultMsgs) convertedMessages.push(tm);
  });

  // MERGE consecutive messages with same role (only user/assistant — never
  // touch tool messages, each tool_call_id needs its own response).
  //
  // Previous behavior silently DROPPED the second message, which destroyed
  // the user's prompt when Claude Code preceded it with a <system-reminder>
  // user message — symptom: model said "I don't see a specific path".
  const deduplicated = [];
  for (const msg of convertedMessages) {
    const prev = deduplicated[deduplicated.length - 1];
    if (prev && prev.role === msg.role && msg.role !== "tool" && !prev.tool_calls && !msg.tool_calls) {
      const merged = [prev.content, msg.content].filter(Boolean).join("\n\n");
      prev.content = merged;
      logger.debug({
        role: msg.role,
        mergedLen: merged.length,
      }, 'Ollama: Merged consecutive same-role messages');
      continue;
    }
    deduplicated.push(msg);
  }

  const ollamaBody = {
    model: modelName,
    messages: deduplicated,
    stream: body.stream ?? false,
    options: {
      temperature: body.temperature ?? 0.7,
      num_predict: body.max_tokens ?? 16384,
      top_p: body.top_p ?? 1.0,
    },
  };

  if (config.ollama.keepAlive !== undefined) {
    const keepAlive = config.ollama.keepAlive;
    ollamaBody.keep_alive = /^-?\d+$/.test(keepAlive)
      ? parseInt(keepAlive, 10)
      : keepAlive;
    logger.debug({ keepAlive: ollamaBody.keep_alive }, "Ollama keep_alive configured");
  }

  // Tools need conversion to OpenAI function-calling format for legacy endpoint
  if (supportsTools && Array.isArray(toolsToSend) && toolsToSend.length > 0) {
    ollamaBody.tools = convertAnthropicToolsToOllama(toolsToSend);
  }

  return _throwIfOllamaError(
    await performJsonRequest(endpoint, { headers, body: ollamaBody }, "Ollama"),
    modelName,
  );
}

async function invokeOpenRouter(body, _incomingHeaders = {}) {
  if (!config.openrouter?.endpoint || !config.openrouter?.apiKey) {
    throw new Error("OpenRouter endpoint or API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.openrouter.endpoint;
  const headers = {
    "Authorization": `Bearer ${config.openrouter.apiKey}`,
    "Content-Type": "application/json",
    "HTTP-Referer": "https://localhost:8080",
    "X-Title": "Claude-Ollama-Proxy"
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  // Anthropic uses separate 'system' field, OpenAI needs it as first message
  if (body.system) {
    messages.unshift({
      role: "system",
      content: body.system
    });
  }

  const openRouterBody = {
    model: body._suggestionModeModel || body._tierModel || config.openrouter.model,
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false
  };

  {
    // Per-model pin: OPENROUTER_PROVIDER_ORDER_MAP="deepseek-v4.1-flash=DeepSeek;glm-5.3-flash=Novita,DeepInfra"
    // (';' between models, ',' between providers; substring match on model id). Global knob is the default.
    let _orderSrc = process.env.OPENROUTER_PROVIDER_ORDER || "";
    for (const entry of (process.env.OPENROUTER_PROVIDER_ORDER_MAP || "").split(";")) {
      const eq = entry.indexOf("=");
      if (eq < 0) continue;
      const k = entry.slice(0, eq).trim(), v = entry.slice(eq + 1).trim();
      if (k && v && String(openRouterBody.model).includes(k)) { _orderSrc = v; break; }
    }
    const _order = _orderSrc.split(",").map((x) => x.trim()).filter(Boolean);
    if (_order.length) {
      openRouterBody.provider = { order: _order, allow_fallbacks: process.env.OPENROUTER_ALLOW_FALLBACKS === "true" };
    }
    openRouterBody._pinnedProviders = _order;
    let _effort = body._effort || process.env.OPENROUTER_REASONING_EFFORT || null;
    const _map = body._effort ? "" : (process.env.OPENROUTER_REASONING_EFFORT_MAP || "");
    for (const pair of _map.split(",")) {
      const [k, v] = pair.split("=").map((x) => (x || "").trim());
      if (k && v && String(openRouterBody.model).includes(k)) { _effort = v; break; }
    }
    if (body.thinking?.type === "enabled" && body.thinking.budget_tokens) {
      openRouterBody.reasoning = { max_tokens: body.thinking.budget_tokens };
    } else if (_effort && _effort !== "none") {
      openRouterBody.reasoning = { effort: _effort };
    } else if (_effort === "none") {
      openRouterBody.reasoning = { enabled: false };
    }
    // Per-model map lookup helper: "k1=v1,k2=v2" (substring match on model id).
    const _mapLookup = (envName) => {
      for (const pair of (process.env[envName] || "").split(",")) {
        const [k, v] = pair.split("=").map((x) => (x || "").trim());
        if (k && v && String(openRouterBody.model).includes(k)) return v;
      }
      return null;
    };
    const _cap = parseInt(_mapLookup("OPENROUTER_MAX_TOKENS_MAP") || "", 10);
    if (_cap > 0 && openRouterBody.max_tokens > _cap) openRouterBody.max_tokens = _cap;
    // Schema enforcement only where the host supports it (Novita / DeepSeek
    // official reject json_schema; Friendli, Parasail, Together, Xiaomi honour it).
    //   OPENROUTER_SCHEMA_PROVIDERS="Friendli,Parasail,Together,Xiaomi"
    const _schemaProviders = (process.env.OPENROUTER_SCHEMA_PROVIDERS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    const _schemaOk = (prov) => !!prov && _schemaProviders.includes(String(prov).toLowerCase());
    const _globalSchema = process.env.OPENROUTER_RESPONSE_FORMAT_SCHEMA === "true";
    const _rf = openaiResponseFormat(body, _globalSchema || _schemaOk(_order[0]));
    if (_rf) {
      if (_rf.type === "json_schema") { _rf.json_schema.strict = true; if (openRouterBody.provider) openRouterBody.provider.require_parameters = true; }
      openRouterBody.response_format = _rf;
    }
    openRouterBody._schemaOk = _schemaOk;
    // Upstream timeout (Lynkr had none → waited 846s on a stalled host).
    //   OPENROUTER_TIMEOUT_MS=150000  OPENROUTER_TIMEOUT_MS_MAP="glm-5.3-flash=90000"
    openRouterBody._timeoutMs = parseInt(_mapLookup("OPENROUTER_TIMEOUT_MS_MAP") || process.env.OPENROUTER_TIMEOUT_MS || "150000", 10);
    // Ask for provider-side usage (cached prompt tokens, reasoning tokens, cost).
    openRouterBody.usage = { include: true };
  }

  // Issue #95: forward the Lynkr session id so OpenRouter's meta-routers
  // (auto/pareto) can apply session stickiness — without it every call in a
  // pinned session re-ranks fresh and one agentic task can span 6+ models.
  if (body._sessionId) {
    openRouterBody.session_id = body._sessionId;
  }

  // Add tools - inject standard tools if client didn't send any (passthrough mode)
  let toolsToSend = body.tools;
  let toolsInjected = false;

  
  if (Array.isArray(toolsToSend) && toolsToSend.length > 0) {
    openRouterBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    logger.debug({
      toolCount: toolsToSend.length,
      toolNames: toolsToSend.map(t => t.name || t.function?.name),
      toolsInjected
    }, "Sending tools to OpenRouter");
  } else if (toolsDeclined(body)) {
    // Explicit none with nothing to offer: state it so the upstream never
    // defaults into tool use (issue #114).
    openRouterBody.tool_choice = "none";
  }

  // Same pre-return 429 check as invokeMoonshot/invokeBaidu — see the comment
  // on invokeOpenAI's equivalent check for why this matters for streaming.
  const _pinnedProviders = openRouterBody._pinnedProviders; delete openRouterBody._pinnedProviders;
  const _schemaOkFn = openRouterBody._schemaOk; delete openRouterBody._schemaOk;
  const _timeoutMs = openRouterBody._timeoutMs; delete openRouterBody._timeoutMs;
  const _isTimeout = (e) => e && (e.name === "TimeoutError" || e.name === "AbortError" || e.cause?.name === "TimeoutError" || e.code === "UND_ERR_HEADERS_TIMEOUT");
  let response, _lastErr = null;
  const _orders = _pinnedProviders && _pinnedProviders.length > 1
    ? _pinnedProviders.map((_, i) => _pinnedProviders.slice(i))
    : [_pinnedProviders || []];
  for (let ai = 0; ai < _orders.length; ai++) {
    const ord = _orders[ai];
    if (ord.length) {
      openRouterBody.provider = { ...(openRouterBody.provider || {}), order: ord, allow_fallbacks: process.env.OPENROUTER_ALLOW_FALLBACKS === "true" };
      const wantSchema = !!(_schemaOkFn && _schemaOkFn(ord[0])) || process.env.OPENROUTER_RESPONSE_FORMAT_SCHEMA === "true";
      const rf = openaiResponseFormat(body, wantSchema);
      if (rf) { if (rf.type === "json_schema") rf.json_schema.strict = true; openRouterBody.response_format = rf; }
      openRouterBody.provider.require_parameters = !!(rf && rf.type === "json_schema");
    }
    const t0 = Date.now();
    try {
      response = await performJsonRequest(endpoint, {
        headers,
        body: openRouterBody,
        retryableStatusesOverride: [500, 502, 503, 504],
        timeoutMs: _timeoutMs,
      }, "OpenRouter");
      _lastErr = null;
    } catch (e) {
      _lastErr = e; response = null;
    }
    const failedSoft = response && !response.ok && (response.status >= 500 || response.status === 404 || response.status === 429);
    if ((_lastErr || failedSoft) && ai < _orders.length - 1) {
      logger.warn({
        model: openRouterBody.model, failedProvider: ord[0], nextProviders: _orders[ai + 1],
        reason: _lastErr ? (_isTimeout(_lastErr) ? `timeout after ${Date.now() - t0}ms (limit ${_timeoutMs})` : _lastErr.message) : `HTTP ${response.status} ${String(response.json?.error?.message || "").slice(0, 100)}`,
      }, "[Failover] OpenRouter provider failed — trying next pinned provider");
      continue;
    }
    break;
  }
  if (_lastErr) {
    if (_isTimeout(_lastErr)) { const err = new Error(`OpenRouter upstream timeout (${_timeoutMs}ms) on ${openRouterBody.model} via ${(_pinnedProviders || []).join(",") || "auto"}`); err.status = 504; err.code = "UPSTREAM_TIMEOUT"; throw err; }
    throw _lastErr;
  }
  openRouterBody._pinnedProviders = _pinnedProviders;

  if (!response.ok && response.status === 429) {
    const err = new Error(`OpenRouter rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  // Streaming: hand the raw SSE stream to the orchestrator's stream branch.
  if (response?.stream) {
    return response;
  }

  if (response?.ok && response?.json?.choices) {
    const raw = response.json;
    const anthropicJson = convertOpenAIToAnthropic(raw);
    if (raw.model) anthropicJson._providerModel = raw.model;
    if (raw.provider) anthropicJson._providerName = raw.provider;
    const _pinned = (openRouterBody._pinnedProviders || []).map((x) => String(x).toLowerCase());
    if (_pinned.length && raw.provider && !_pinned.includes(String(raw.provider).toLowerCase())) {
      logger.warn({ pinned: _pinned, served: raw.provider, model: raw.model }, "[ProviderCheck] OpenRouter served a provider outside OPENROUTER_PROVIDER_ORDER");
    }
    logger.info({
      model: raw.model, provider: raw.provider,
      prompt_tokens: raw.usage?.prompt_tokens, cached_tokens: raw.usage?.prompt_tokens_details?.cached_tokens,
      completion_tokens: raw.usage?.completion_tokens, reasoning_tokens: raw.usage?.completion_tokens_details?.reasoning_tokens,
      cost_usd: raw.usage?.cost,
    }, "=== OpenRouter USAGE ===");
    return {
      ok: response.ok,
      status: response.status,
      json: anthropicJson,
      text: JSON.stringify(anthropicJson),
      contentType: "application/json",
      headers: response.headers,
    };
  }

  return response;
}

// Eden AI is an OpenAI-compatible gateway (provider/model naming, EU/GDPR).
// It speaks the same wire format as OpenRouter, so this mirrors invokeOpenRouter
// and reuses the shared Anthropic<->OpenAI converters.
async function invokeEdenAI(body, _incomingHeaders = {}) {
  if (!config.edenai?.endpoint || !config.edenai?.apiKey) {
    throw new Error("Eden AI endpoint or API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.edenai.endpoint;
  const headers = {
    "Authorization": `Bearer ${config.edenai.apiKey}`,
    "Content-Type": "application/json"
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  if (body.system) {
    messages.unshift({
      role: "system",
      content: body.system
    });
  }

  const edenAIBody = {
    model: body._suggestionModeModel || body._tierModel || config.edenai.model,
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false
  };

  // Add tools - inject standard tools if client didn't send any (passthrough mode)
  let toolsToSend = body.tools;
  let toolsInjected = false;

  
  if (Array.isArray(toolsToSend) && toolsToSend.length > 0) {
    edenAIBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    logger.debug({
      toolCount: toolsToSend.length,
      toolNames: toolsToSend.map(t => t.name || t.function?.name),
      toolsInjected
    }, "Sending tools to Eden AI");
  } else if (toolsDeclined(body)) {
    // Explicit none with nothing to offer: state it so the upstream never
    // defaults into tool use (issue #114).
    edenAIBody.tool_choice = "none";
  }

  return performJsonRequest(endpoint, { headers, body: edenAIBody }, "EdenAI");
}

function detectAzureFormat(url) {
  if (url.includes("/openai/responses")) return "responses";
  if (url.includes("/models/")) return "models";
  if (url.includes("/openai/deployments")) return "deployments";
  throw new Error("Unknown Azure OpenAI endpoint");
}


/**
 * Stable per-conversation cache key for GPT-5.6 declared prompt caching.
 * Prefers the session id; falls back to hashing the first user message,
 * which is identical across every turn of the same conversation.
 */
function derivePromptCacheKey(body) {
  if (body._sessionId) return String(body._sessionId).slice(0, 64);
  const first = (body.messages || []).find(m => m.role === "user");
  let text = "";
  if (first) {
    text = typeof first.content === "string"
      ? first.content
      : JSON.stringify(first.content);
  }
  return "conv-" + crypto.createHash("sha1").update(text.slice(0, 4000)).digest("hex").slice(0, 32);
}

async function invokeAzureOpenAI(body, _incomingHeaders = {}) {
  if (!config.azureOpenAI?.endpoint || !config.azureOpenAI?.apiKey) {
    throw new Error("Azure OpenAI endpoint or API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.azureOpenAI.endpoint;
  const format = detectAzureFormat(endpoint);

  const headers = {
    "Content-Type": "application/json"
  };

  // Azure AI Foundry (services.ai.azure.com) uses Bearer auth
  // Standard Azure OpenAI (openai.azure.com) uses api-key header
  if (endpoint.includes("services.ai.azure.com")) {
    headers["Authorization"] = `Bearer ${config.azureOpenAI.apiKey}`;
  } else {
    headers["api-key"] = config.azureOpenAI.apiKey;
  }

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  if (body.system) {
    messages.unshift({
      role: "system",
      content: body.system
    });
  }

  const azureDeployment = body._suggestionModeModel || body._tierModel || config.azureOpenAI.deployment || "";
  const isGpt5 = /gpt-5/i.test(azureDeployment);
  // gpt-6+ deployments (e.g. gpt-6.2-astra) also reject `max_tokens` and any non-default temperature (400).
  const isGpt6Plus = /gpt-(?:[6-9]|1\d)(?!\d)/i.test(azureDeployment);
  const maxTokensKey = isGpt5 || isGpt6Plus ? "max_completion_tokens" : "max_tokens";

  // gpt-5 family supports much larger output budgets than 16k. The previous
  // 16384 hard cap caused silent mid-stream truncations on long "explain this
  // codebase" responses (Azure returns finish_reason=length → Anthropic
  // stop_reason=max_tokens → Claude Code halts and asks the user to continue).
  // Raise to 32768 as a sane default; respect a higher client-supplied
  // body.max_tokens up to that ceiling.
  const azureOpenAIMaxOutput = 32768;
  const azureBody = {
    messages,
    temperature: body.temperature ?? 0.3,
    [maxTokensKey]: Math.min(body.max_tokens ?? azureOpenAIMaxOutput, azureOpenAIMaxOutput),
    top_p: body.top_p ?? 1.0,
    stream: false,
    model: azureDeployment
  };
  if (isGpt6Plus) delete azureBody.temperature;

  // Add tools - inject standard tools if client didn't send any (passthrough mode)
  let toolsToSend = body.tools;
  let toolsInjected = false;


  if (Array.isArray(toolsToSend) && toolsToSend.length > 0) {
    azureBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    azureBody.parallel_tool_calls = true;
    azureBody.tool_choice = forwardToolChoice(body);  // Explicitly enable tool use (helps GPT models understand they should use tools)
    logger.debug({
      toolCount: toolsToSend.length,
      toolNames: toolsToSend.map(t => t.name || t.function?.name),
      toolsInjected,
      hasSystemMessage: !!body.system,
      messageCount: messages.length,
      temperature: azureBody.temperature,
      sampleTool: azureBody.tools[0] // Log first tool for inspection
    }, "=== SENDING TOOLS TO AZURE OPENAI ===");
  }

  logger.debug({
    endpoint,
    hasTools: !!azureBody.tools,
    toolCount: azureBody.tools?.length || 0,
    temperature: azureBody.temperature,
    max_tokens: azureBody.max_tokens,
    tool_choice: azureBody.tool_choice
  }, "=== AZURE OPENAI REQUEST ===");

  if (format === "deployments" || format === "models") {
    return performJsonRequest(endpoint, { headers, body: azureBody }, "Azure OpenAI");
  }
  else if (format === "responses") {
    // Responses API uses 'input' instead of 'messages' and flat tool format
    // Convert tools from Chat Completions format to Responses API format
    const responsesTools = azureBody.tools?.map(tool => {
      if (tool.type === "function" && tool.function) {
        // Flatten: {type:"function", function:{name,description,parameters}} -> {type:"function", name, description, parameters}
        return {
          type: "function",
          name: tool.function.name,
          description: tool.function.description,
          parameters: tool.function.parameters
        };
      }
      return tool;
    });

    // Convert messages to Responses API input format
    // Responses API uses different structure for tool calls and results
    const responsesInput = [];
    // Track function call IDs for matching with outputs
    const pendingCallIds = [];
    // Fallback IDs must be DETERMINISTIC: the same history must render
    // byte-identically on every turn, or provider prompt caching never hits.
    // (Was Date.now()+Math.random(), which re-randomized history each turn.)
    let stableIdCounter = 0;
    const stableCallId = (name, args) => {
      const h = crypto.createHash("sha1")
        .update(`${name || ""}|${args || ""}|${stableIdCounter++}`)
        .digest("hex").slice(0, 16);
      return `call_${h}`;
    };

    // Detect if this is a continuation request (has tool results)
    // Azure content filter triggers on full system prompt in continuations
    // Check for:
    // 1. tool_result blocks in user messages (Anthropic format)
    // 2. tool messages (OpenAI format)
    // 3. assistant messages with tool_use or tool_calls (indicates prior tool invocation)
    // 4. Flattened continuation pattern from orchestrator (contains "IMPORTANT: Focus on")
    const hasToolResults = (body.messages || []).some(msg => {
      // Check for Anthropic format tool_result in user messages
      if (msg.role === "user" && Array.isArray(msg.content)) {
        if (msg.content.some(block => block.type === "tool_result")) return true;
      }
      // Check for OpenAI format tool messages
      if (msg.role === "tool") return true;
      // Check for assistant messages with tool_use (Anthropic) or tool_calls (OpenAI)
      // If there's a prior tool use, this is a continuation
      if (msg.role === "assistant") {
        if (Array.isArray(msg.content)) {
          if (msg.content.some(block => block.type === "tool_use")) return true;
        }
        if (msg.tool_calls && msg.tool_calls.length > 0) return true;
      }
      return false;
    }) || azureBody.messages.some(msg => {
      // Also check converted messages for flattened continuation pattern
      // The orchestrator flattens tool results into user message with this marker
      if (msg.role === "user" && typeof msg.content === "string") {
        if (msg.content.includes("IMPORTANT: Focus on and respond ONLY to my most recent request")) return true;
      }
      return false;
    });

    if (hasToolResults) {
      logger.debug({
        hasToolResults: true,
        originalMessageCount: (body.messages || []).length,
        convertedMessageCount: azureBody.messages.length,
        messageRoles: (body.messages || []).map(m => m.role),
      }, "Continuation request — system prompt PRESERVED, system-reminder blocks stripped uniformly (the filter trigger was the reminders, not the prompt; see system-message handling below)");
    } else {
      logger.debug({
        hasToolResults: false,
        originalMessageCount: (body.messages || []).length,
        messageRoles: (body.messages || []).map(m => m.role),
      }, "Initial request - using full system prompt");
    }

    // Helper function to strip <system-reminder> tags and meta-instructions from content
    // Azure's jailbreak filter triggers on these instructions in continuation requests
    const stripSystemReminders = (content) => {
      if (!content || typeof content !== 'string') return content;
      // Remove <system-reminder>...</system-reminder> blocks
      let cleaned = content.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
      // Remove the continuation marker that orchestrator adds
      cleaned = cleaned.replace(/---\s*IMPORTANT:\s*Focus on and respond ONLY to my most recent request[^\n]*/gi, '');
      return cleaned.trim();
    };

    for (const msg of azureBody.messages) {
      if (msg.role === "system") {
        // The system prompt must be IDENTICAL on every turn of a conversation:
        // (a) swapping it per turn breaks provider prompt-cache prefixes, and
        // (b) replacing it on continuations silently dropped the client
        // agent's actual instructions mid-task. Strip system-reminder blocks
        // uniformly (that was the content-filter trigger, not the prompt).
        const sysText = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
        responsesInput.push({
          type: "message",
          role: "developer",
          content: stripSystemReminders(sysText) || sysText
        });
      } else if (msg.role === "user") {
        // Check if content contains tool_result blocks (Anthropic format)
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block.type === "tool_result") {
              const callId = block.tool_use_id || pendingCallIds.shift() || stableCallId("result", block.content);
              responsesInput.push({
                type: "function_call_output",
                call_id: callId,
                output: typeof block.content === 'string' ? block.content : JSON.stringify(block.content || "")
              });
            } else if (block.type === "text") {
              // Strip system-reminder tags on EVERY turn (uniformly), so the
              // same message renders identically across turns (cache prefix).
              const textContent = stripSystemReminders(block.text || "");
              if (textContent) {  // Only add if there's content after stripping
                responsesInput.push({
                  type: "message",
                  role: "user",
                  content: textContent
                });
              }
            }
          }
        } else {
          // Strip system-reminder tags uniformly on every turn (cache prefix).
          let userContent = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
          userContent = stripSystemReminders(userContent);
          if (userContent) {  // Only add if there's content after stripping
            responsesInput.push({
              type: "message",
              role: "user",
              content: userContent
            });
          }
        }
      } else if (msg.role === "assistant") {
        // Assistant messages - handle tool_calls (OpenAI format) and tool_use blocks (Anthropic format)
        if (msg.tool_calls && msg.tool_calls.length > 0) {
          // OpenAI format: tool_calls array
          for (const tc of msg.tool_calls) {
            const callId = tc.id || stableCallId(tc.function?.name || tc.name, tc.function?.arguments);
            pendingCallIds.push(callId);
            responsesInput.push({
              type: "function_call",
              call_id: callId,
              name: tc.function?.name || tc.name,
              arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {})
            });
          }
        }
        // Handle content - could be string, array with tool_use blocks, or array with text blocks
        if (Array.isArray(msg.content)) {
          // Anthropic format: content is array of blocks
          for (const block of msg.content) {
            if (block.type === "tool_use") {
              const callId = block.id || stableCallId(block.name, block.input);
              pendingCallIds.push(callId);
              responsesInput.push({
                type: "function_call",
                call_id: callId,
                name: block.name,
                arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input || {})
              });
            } else if (block.type === "text" && block.text) {
              responsesInput.push({
                type: "message",
                role: "assistant",
                content: block.text
              });
            }
          }
        } else if (msg.content) {
          // String content
          responsesInput.push({
            type: "message",
            role: "assistant",
            content: msg.content
          });
        }
      } else if (msg.role === "tool") {
        // Tool results become function_call_output
        const callId = msg.tool_call_id || pendingCallIds.shift() || stableCallId("tool", msg.content);
        responsesInput.push({
          type: "function_call_output",
          call_id: callId,
          output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
        });
      }
    }

    // Reasoning effort: honor the client's request, else the env default.
    // Without this, gpt-5.x reasoning models run at their shallowest setting.
    const reasoningEffort = body.reasoning_effort
      ?? body.reasoning?.effort
      ?? process.env.AZURE_OPENAI_REASONING_EFFORT
      ?? null;
    const responsesBody = {
      input: responsesInput,
      model: azureBody.model,
      // gpt-5.x deployments store the cap under max_completion_tokens.
      max_output_tokens: azureBody.max_completion_tokens ?? azureBody.max_tokens,
      tools: responsesTools,
      tool_choice: azureBody.tool_choice,
      ...((isGpt5 || isGpt6Plus) && reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      // GPT-5.6 caching is declaration-based: a stable per-conversation key
      // makes prefix cache matching reliable (~90% discount on agent loops).
      // _sessionId is empty on the agentic path, so fall back to a hash of
      // the conversation's first user message — stable across every turn of
      // the same task. Keep per-key traffic under ~15 req/min.
      ...(isGpt5 ? { prompt_cache_key: derivePromptCacheKey(body) } : {}),
      stream: body.stream ?? false
    };
    logger.debug({
      format: "responses",
      inputCount: responsesBody.input?.length,
      model: responsesBody.model,
      hasTools: !!responsesBody.tools,
      streaming: responsesBody.stream,
    }, "Using Responses API format");

    const result = await performJsonRequest(endpoint, { headers, body: responsesBody }, "Azure OpenAI Responses");

    // Streaming: hand back a synthetic OpenAI-Chat-Completions-shaped SSE
    // stream (see src/orchestrator/azure-responses-sse.js for why that shape
    // rather than Anthropic SSE directly) so the orchestrator's existing
    // sseTransform.openaiToAnthropicSSE call site — already wired for
    // moonshot/baidu/openai's raw streams — handles this one identically,
    // with zero changes needed there. Skips the whole buffered
    // output-array/dedup/usage-remap conversion below entirely; that logic
    // only makes sense for a complete, already-materialized response.
    if (result.stream) {
      const { azureResponsesToOpenAIChunks } = require("../orchestrator/azure-responses-sse");
      return {
        ...result,
        stream: azureResponsesToOpenAIChunks(result.stream, { model: responsesBody.model }),
      };
    }

    // Convert Responses API response to Chat Completions format
    if (result.ok && result.json?.output) {
      const outputArray = result.json.output || [];

      // Extract text across ALL message outputs and content-item shapes
      // ("output_text", "text", string content) — a single-shape find
      // silently returns "" and the whole answer vanishes.
      const messageOutputs = outputArray.filter(o => o.type === "message");
      const messageOutput = messageOutputs[0];
      const textContent = messageOutputs.map(mo => {
        if (typeof mo.content === "string") return mo.content;
        if (!Array.isArray(mo.content)) return "";
        return mo.content
          .filter(c => (c.type === "output_text" || c.type === "text") && typeof c.text === "string")
          .map(c => c.text)
          .join("");
      }).join("\n").trim() || "";
      if (!textContent && messageOutputs.length > 0) {
        logger.warn({
          contentShapes: messageOutputs.map(mo =>
            Array.isArray(mo.content) ? mo.content.map(c => c.type) : typeof mo.content),
        }, "[AzureResponses] Message output present but no text extracted — unknown content shape");
      }

      // Find function_call outputs (tool calls are separate items in output array)
      const rawToolCalls = outputArray
        .filter(o => o.type === "function_call")
        .map(tc => ({
          id: tc.call_id || tc.id || `call_${Date.now()}`,
          type: "function",
          function: {
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {})
          }
        }));

      // Deduplicate identical tool calls (GPT sometimes returns multiple identical calls)
      const seenSignatures = new Set();
      const toolCalls = rawToolCalls.filter(tc => {
        const signature = `${tc.function.name}:${tc.function.arguments}`;
        if (seenSignatures.has(signature)) {
          logger.warn({
            toolName: tc.function.name,
            signature: signature.substring(0, 100),
          }, "Filtered duplicate tool call from GPT response");
          return false;
        }
        seenSignatures.add(signature);
        return true;
      });

      if (rawToolCalls.length !== toolCalls.length) {
        logger.debug({
          originalCount: rawToolCalls.length,
          dedupedCount: toolCalls.length,
          removed: rawToolCalls.length - toolCalls.length,
        }, "Deduplicated identical tool calls from single response");
      }

      logger.debug({
        outputTypes: outputArray.map(o => o.type),
        hasMessage: !!messageOutput,
        toolCallCount: toolCalls.length,
        toolCallNames: toolCalls.map(tc => tc.function.name)
      }, "Parsing Responses API output");

      const _rawUsage = result.json.usage;

      result.json = {
        id: result.json.id,
        object: "chat.completion",
        created: result.json.created_at,
        model: result.json.model,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: textContent,
            tool_calls: toolCalls.length > 0 ? toolCalls : undefined
          },
          finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop"
        }],
        // Responses API usage is {input,output}_tokens; downstream reads
        // Chat Completions' {prompt,completion}_tokens.
        usage: _rawUsage ? {
          prompt_tokens: _rawUsage.prompt_tokens ?? _rawUsage.input_tokens ?? 0,
          completion_tokens: _rawUsage.completion_tokens ?? _rawUsage.output_tokens ?? 0,
          total_tokens: _rawUsage.total_tokens
            ?? ((_rawUsage.input_tokens ?? 0) + (_rawUsage.output_tokens ?? 0)),
          // Provider-side prompt-cache hits (Responses API: input_tokens_details,
          // Chat Completions: prompt_tokens_details) — telemetry reads this name.
          cache_read_input_tokens: _rawUsage.input_tokens_details?.cached_tokens
            ?? _rawUsage.prompt_tokens_details?.cached_tokens
            ?? null,
        } : undefined
      };

      logger.debug({
        convertedContent: textContent?.substring(0, 100),
        hasToolCalls: toolCalls.length > 0,
        toolCallCount: toolCalls.length
      }, "Converted Responses API to Chat Completions format");

      const anthropicJson = convertOpenAIToAnthropic(result.json);
      logger.debug({
        anthropicContentTypes: anthropicJson.content?.map(c => c.type),
        stopReason: anthropicJson.stop_reason
      }, "Converted to Anthropic format");

      return {
        ok: result.ok,
        status: result.status,
        json: anthropicJson,
        text: JSON.stringify(anthropicJson),
        contentType: "application/json",
        headers: result.headers,
      };
    }

    return result;
  }
  else {
    throw new Error(`Unsupported Azure OpenAI endpoint format: ${format}`);
  }
}


async function invokeOpenAI(body, _incomingHeaders = {}) {
  if (!config.openai?.apiKey) {
    throw new Error("OpenAI API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.openai.endpoint || "https://api.openai.com/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.openai.apiKey}`,
    "Content-Type": "application/json",
  };

  if (config.openai.organization) {
    headers["OpenAI-Organization"] = config.openai.organization;
  }

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  if (body.system) {
    messages.unshift({
      role: "system",
      content: body.system
    });
  }

  const openAIBody = {
    model: body._suggestionModeModel || body._tierModel || config.openai.model || "gpt-4o",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false
  };
  if (process.env.OPENAI_REASONING_EFFORT && (!body.thinking || body.thinking?.type === "disabled")) {
    openAIBody.reasoning_effort = process.env.OPENAI_REASONING_EFFORT;
  }
  {
    const _rf = openaiResponseFormat(body, process.env.OPENAI_RESPONSE_FORMAT_SCHEMA !== "false");
    if (_rf) openAIBody.response_format = _rf;
  }

  // Add tools - inject standard tools if client didn't send any (passthrough mode)
  let toolsToSend = body.tools;
  let toolsInjected = false;

  
  if (Array.isArray(toolsToSend) && toolsToSend.length > 0) {
    openAIBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    openAIBody.parallel_tool_calls = false;  // Disable parallel tool calls - GPT often makes duplicate calls
    openAIBody.tool_choice = forwardToolChoice(body);  // Let the model decide when to use tools
    logger.debug({
      toolCount: toolsToSend.length,
      toolNames: toolsToSend.map(t => t.name || t.function?.name),
      toolsInjected
    }, "=== SENDING TOOLS TO OPENAI ===");
  }

  logger.debug({
    endpoint,
    model: openAIBody.model,
    hasTools: !!openAIBody.tools,
    toolCount: openAIBody.tools?.length || 0,
    temperature: openAIBody.temperature,
    max_tokens: openAIBody.max_tokens,
  }, "=== OPENAI REQUEST ===");

  // Same pre-return 429 check as invokeMoonshot/invokeBaidu: performJsonRequest's
  // streaming branch never throws on a bad status (retry is skipped entirely for
  // stream:true), so without this a 429 was silently handed back as a "successful"
  // stream/response and tier-fallback never got a chance to climb.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: openAIBody,
    retryableStatusesOverride: [500, 502, 503, 504],
  }, "OpenAI");

  if (!response.ok && response.status === 429) {
    const err = new Error(`OpenAI rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeAtlas(body) {
  if (!config.atlas?.apiKey) {
    throw new Error("Atlas Cloud API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.atlas.endpoint || "https://api.atlascloud.ai/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.atlas.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const atlasBody = {
    model: body._suggestionModeModel || body._tierModel || config.atlas.model || "qwen/qwen3.8-max",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false,
  };

  let toolsToSend = body.tools;
  let toolsInjected = false;
  
  if (toolsToSend.length > 0) {
    atlasBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    atlasBody.parallel_tool_calls = false;
    atlasBody.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: atlasBody.model,
    hasTools: !!atlasBody.tools,
    toolCount: atlasBody.tools?.length || 0,
    toolsInjected,
    temperature: atlasBody.temperature,
    max_tokens: atlasBody.max_tokens,
  }, "=== ATLAS CLOUD REQUEST ===");

  // Chat completions are billable POSTs, so Atlas requests are never replayed
  // automatically. Callers can retry explicitly with their own idempotency policy.
  // maxRetriesOverride/retryableStatusesOverride stay at 0/[] — this does NOT
  // retry the Atlas request itself, it only decides whether invokeModel's
  // caller escalates to a DIFFERENT provider/tier on 429, same as
  // invokeMoonshot/invokeBaidu/invokeOpenAI/invokeOpenRouter already do.
  // Without this, a 429 here was silently handed back as a "successful"
  // response and tier-fallback never got a chance to climb.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: atlasBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "Atlas Cloud");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Atlas Cloud rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeCheaperInference(body) {
  if (!config.cheaperinference?.apiKey) {
    throw new Error("Cheaper Inference API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.cheaperinference.endpoint || "https://api.cheaperinference.com/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.cheaperinference.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const cheaperInferenceBody = {
    model: body._suggestionModeModel || body._tierModel || config.cheaperinference.model || "gpt-5.4-mini",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false,
  };

  let toolsToSend = body.tools;
  let toolsInjected = false;

  if (toolsToSend.length > 0) {
    cheaperInferenceBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    cheaperInferenceBody.parallel_tool_calls = false;
    cheaperInferenceBody.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: cheaperInferenceBody.model,
    hasTools: !!cheaperInferenceBody.tools,
    toolCount: cheaperInferenceBody.tools?.length || 0,
    toolsInjected,
    temperature: cheaperInferenceBody.temperature,
    max_tokens: cheaperInferenceBody.max_tokens,
  }, "=== CHEAPER INFERENCE REQUEST ===");

  // Chat completions are billable POSTs, so Cheaper Inference requests are never
  // replayed automatically. Callers can retry explicitly with their own
  // idempotency policy. maxRetriesOverride/retryableStatusesOverride stay at
  // 0/[] — this does NOT retry the request itself, it only decides whether
  // invokeModel's caller escalates to a DIFFERENT provider/tier on 429, same as
  // invokeAtlas/invokeMoonshot/invokeOpenAI already do. Without this, a 429 here
  // was silently handed back as a "successful" response and tier-fallback never
  // got a chance to climb.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: cheaperInferenceBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "Cheaper Inference");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Cheaper Inference rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeAtmoRouter(body) {
  if (!config.atmorouter?.apiKey) {
    throw new Error("AtmoRouter API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.atmorouter.endpoint || "https://atmorouter.dev/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.atmorouter.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const atmoRouterBody = {
    model: body._suggestionModeModel || body._tierModel || config.atmorouter.model || "cbcn/glm-5.3",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false,
  };

  const toolsToSend = Array.isArray(body.tools) ? body.tools : [];

  if (toolsToSend.length > 0) {
    atmoRouterBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    atmoRouterBody.parallel_tool_calls = false;
    atmoRouterBody.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: atmoRouterBody.model,
    hasTools: !!atmoRouterBody.tools,
    toolCount: atmoRouterBody.tools?.length || 0,
    temperature: atmoRouterBody.temperature,
    max_tokens: atmoRouterBody.max_tokens,
  }, "=== ATMOROUTER REQUEST ===");

  // Chat completions are billable POSTs, so AtmoRouter requests are never
  // replayed automatically. Callers can retry explicitly with their own
  // idempotency policy. maxRetriesOverride/retryableStatusesOverride stay at
  // 0/[] — this does NOT retry the request itself, it only decides whether
  // invokeModel's caller escalates to a DIFFERENT provider/tier on 429, same as
  // invokeAtlas/invokeMoonshot/invokeOpenAI already do. Without this, a 429 here
  // was silently handed back as a "successful" response and tier-fallback never
  // got a chance to climb.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: atmoRouterBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "AtmoRouter");

  if (!response.ok && response.status === 429) {
    const err = new Error(`AtmoRouter rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeRuncrate(body) {
  if (!config.runcrate?.apiKey) {
    throw new Error("Runcrate API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.runcrate.endpoint || "https://api.runcrate.ai/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.runcrate.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const runcrateBody = {
    model: body._suggestionModeModel || body._tierModel || config.runcrate.model || "deepseek-ai/DeepSeek-V4.1-Flash",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false,
  };

  const toolsToSend = Array.isArray(body.tools) ? body.tools : [];

  if (toolsToSend.length > 0) {
    runcrateBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    runcrateBody.parallel_tool_calls = false;
    runcrateBody.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: runcrateBody.model,
    hasTools: !!runcrateBody.tools,
    toolCount: runcrateBody.tools?.length || 0,
    temperature: runcrateBody.temperature,
    max_tokens: runcrateBody.max_tokens,
  }, "=== RUNCRATE REQUEST ===");

  // Chat completions are billable POSTs, so Runcrate requests are never
  // replayed automatically. Callers can retry explicitly with their own
  // idempotency policy. maxRetriesOverride/retryableStatusesOverride stay at
  // 0/[]: this does NOT retry the request itself, it only decides whether
  // invokeModel's caller escalates to a DIFFERENT provider/tier on 429, same as
  // invokeAtlas/invokeMoonshot/invokeOpenAI already do. Without this, a 429 here
  // was silently handed back as a "successful" response and tier-fallback never
  // got a chance to climb.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: runcrateBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "Runcrate");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Runcrate rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeOpenScale(body) {
  if (!config.openscale?.apiKey) {
    throw new Error("OpenScale API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.openscale.endpoint || "https://api.openscale.so/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.openscale.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const openScaleBody = {
    model: body._suggestionModeModel || body._tierModel || config.openscale.model || "deepseek/deepseek-v4.1-flash",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false,
  };

  const toolsToSend = Array.isArray(body.tools) ? body.tools : [];

  if (toolsToSend.length > 0) {
    openScaleBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    openScaleBody.parallel_tool_calls = false;
    openScaleBody.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: openScaleBody.model,
    hasTools: !!openScaleBody.tools,
    toolCount: openScaleBody.tools?.length || 0,
    temperature: openScaleBody.temperature,
    max_tokens: openScaleBody.max_tokens,
  }, "=== OPENSCALE REQUEST ===");

  // Chat completions are billable POSTs, so OpenScale requests are never
  // replayed automatically (same policy as invokeAtmoRouter). A 429 is thrown
  // so invokeModel's caller can escalate to a different provider/tier.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: openScaleBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "OpenScale");

  if (!response.ok && response.status === 429) {
    const err = new Error(`OpenScale rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeStandardCompute(body) {
  if (!config.standardcompute?.apiKey) {
    throw new Error("Standard Compute API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.standardcompute.endpoint || "https://api.stdcmpt.com/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.standardcompute.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const standardComputeBody = {
    model: body._suggestionModeModel || body._tierModel || config.standardcompute.model || "StandardCompute",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false,
  };

  const toolsToSend = Array.isArray(body.tools) ? body.tools : [];

  if (toolsToSend.length > 0) {
    standardComputeBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    standardComputeBody.parallel_tool_calls = false;
    standardComputeBody.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: standardComputeBody.model,
    hasTools: !!standardComputeBody.tools,
    toolCount: standardComputeBody.tools?.length || 0,
    temperature: standardComputeBody.temperature,
    max_tokens: standardComputeBody.max_tokens,
  }, "=== STANDARDCOMPUTE REQUEST ===");

  // Chat completions are billable POSTs, so Standard Compute requests are never
  // replayed automatically (same policy as invokeAtmoRouter). A 429 is thrown
  // so invokeModel's caller can escalate to a different provider/tier.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: standardComputeBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "Standard Compute");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Standard Compute rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeAtlara(body) {
  if (!config.atlara?.apiKey) {
    throw new Error("Atlara API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.atlara.endpoint || "https://api.atlara.ai/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.atlara.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const atlaraBody = {
    model: body._suggestionModeModel || body._tierModel || config.atlara.model || "DeepSeek-V4.1-Flash",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false,
  };

  const toolsToSend = Array.isArray(body.tools) ? body.tools : [];

  if (toolsToSend.length > 0) {
    atlaraBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    atlaraBody.parallel_tool_calls = false;
    atlaraBody.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: atlaraBody.model,
    hasTools: !!atlaraBody.tools,
    toolCount: atlaraBody.tools?.length || 0,
    temperature: atlaraBody.temperature,
    max_tokens: atlaraBody.max_tokens,
  }, "=== ATLARA REQUEST ===");

  // Chat completions are billable POSTs, so Atlara requests are never
  // replayed automatically (same policy as invokeAtmoRouter). A 429 is thrown
  // so invokeModel's caller can escalate to a different provider/tier.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: atlaraBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "Atlara");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Atlara rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeBF16(body) {
  if (!config.bf16?.apiKey) {
    throw new Error("bf16.ai API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.bf16.endpoint || "https://api.bf16.ai/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.bf16.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const bf16Body = {
    model: body._suggestionModeModel || body._tierModel || config.bf16.model || "bf16/auto",
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false,
  };

  const toolsToSend = Array.isArray(body.tools) ? body.tools : [];

  if (toolsToSend.length > 0) {
    bf16Body.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    bf16Body.parallel_tool_calls = false;
    bf16Body.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: bf16Body.model,
    hasTools: !!bf16Body.tools,
    toolCount: bf16Body.tools?.length || 0,
    temperature: bf16Body.temperature,
    max_tokens: bf16Body.max_tokens,
  }, "=== BF16 REQUEST ===");

  // Chat completions are billable POSTs, so bf16.ai requests are never
  // replayed automatically (same policy as invokeAtmoRouter). A 429 is thrown
  // so invokeModel's caller can escalate to a different provider/tier.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: bf16Body,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "bf16.ai");

  if (!response.ok && response.status === 429) {
    const err = new Error(`bf16.ai rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeAnubisRouter(body) {
  if (!config.anubisrouter?.apiKey) {
    throw new Error("Anubis Router API key is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.anubisrouter.endpoint || "https://api.anubisrouter.com/v1/chat/completions";
  const headers = {
    "Authorization": `Bearer ${config.anubisrouter.apiKey}`,
    "Content-Type": "application/json",
  };

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);
  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const anubisRouterBody = {
    model: body._suggestionModeModel || body._tierModel || config.anubisrouter.model || "deepseek/deepseek-v4.1-flash",
    messages,
    max_tokens: body.max_tokens ?? 16384,
    stream: body.stream ?? false,
  };

  // Sampling fields are forwarded only when the client sends them: the gateway
  // passes them on as they are, and some of its models refuse them.
  if (body.temperature !== undefined) anubisRouterBody.temperature = body.temperature;
  if (body.top_p !== undefined) anubisRouterBody.top_p = body.top_p;

  const toolsToSend = Array.isArray(body.tools) ? body.tools : [];

  if (toolsToSend.length > 0) {
    anubisRouterBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    anubisRouterBody.parallel_tool_calls = false;
    anubisRouterBody.tool_choice = forwardToolChoice(body);
  }

  logger.debug({
    endpoint,
    model: anubisRouterBody.model,
    hasTools: !!anubisRouterBody.tools,
    toolCount: anubisRouterBody.tools?.length || 0,
    temperature: anubisRouterBody.temperature,
    max_tokens: anubisRouterBody.max_tokens,
  }, "=== ANUBIS ROUTER REQUEST ===");

  // Chat completions are billable POSTs, so Anubis Router requests are never
  // replayed automatically (same policy as invokeAtmoRouter). A 429 is thrown
  // so invokeModel's caller can escalate to a different provider/tier.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: anubisRouterBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "Anubis Router");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Anubis Router rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  return response;
}

async function invokeLlamaCpp(body, _incomingHeaders = {}) {
  if (!config.llamacpp?.endpoint) {
    throw new Error("llama.cpp endpoint is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = `${config.llamacpp.endpoint}/v1/chat/completions`;
  const headers = {
    "Content-Type": "application/json",
  };

  // Add API key if configured (for secured llama.cpp servers)
  if (config.llamacpp.apiKey) {
    headers["Authorization"] = `Bearer ${config.llamacpp.apiKey}`;
  }

  let messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  // Fold EVERY system-role message into one leading system message. Claude
  // Code 2.1.216+ sends system-role entries inside `messages` (a leading one
  // plus a trailing billing-header-tagged one), and strict Jinja chat
  // templates (Qwen-family, e.g. Ornith) raise "System message must be at
  // the beginning" for any non-leading system message. Folding preserves
  // the content the old consecutive-dedup used to silently DROP.
  const systemParts = [];
  const nonSystem = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      if (text && text.trim()) systemParts.push(text);
    } else {
      nonSystem.push(msg);
    }
  }
  if (systemParts.length > 0) {
    nonSystem.unshift({ role: "system", content: systemParts.join("\n\n") });
    if (systemParts.length > 1) {
      logger.debug({ folded: systemParts.length }, "llama.cpp: folded system messages into one leading system message");
    }
  }
  messages = nonSystem;

  // Deduplicate consecutive messages with same role (llama.cpp rejects this)
  const deduplicated = [];
  let lastRole = null;
  for (const msg of messages) {
    if (msg.role === lastRole) {
      logger.debug({
        skippedRole: msg.role,
        contentPreview: typeof msg.content === 'string'
          ? msg.content.substring(0, 50)
          : JSON.stringify(msg.content).substring(0, 50)
      }, 'llama.cpp: Skipping duplicate consecutive message with same role');
      continue;
    }
    deduplicated.push(msg);
    lastRole = msg.role;
  }

  if (deduplicated.length !== messages.length) {
    logger.debug({
      originalCount: messages.length,
      deduplicatedCount: deduplicated.length,
      removed: messages.length - deduplicated.length,
      messageRoles: messages.map(m => m.role).join(' → '),
      deduplicatedRoles: deduplicated.map(m => m.role).join(' → ')
    }, 'llama.cpp: Removed consecutive duplicate roles from message sequence');
  }

  // max_tokens floor: reasoning-capable local models (live-confirmed on this
  // deployment's GPT-OSS build) can spend their entire budget on
  // `reasoning_content` before writing any visible answer — a caller-
  // supplied tiny budget (e.g. the caveman probe's max_tokens:1 seen in
  // production logs) then returns finish_reason:"length" with zero visible
  // text. Same fix already shipped for Ollama as LYNKR_OLLAMA_MIN_MAX_TOKENS;
  // mirrored here rather than inventing a different mechanism.
  const llamacppMinMaxTokens = Number(process.env.LYNKR_LLAMACPP_MIN_MAX_TOKENS) || 1536;
  const llamacppBody = {
    messages: deduplicated,
    temperature: body.temperature ?? 0.7,
    max_tokens: Math.max(body.max_tokens ?? 16384, llamacppMinMaxTokens),
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false
  };

  let toolsToSend = body.tools;
  const toolsInjected = false;


  if (Array.isArray(toolsToSend) && toolsToSend.length > 0) {
    llamacppBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    llamacppBody.tool_choice = forwardToolChoice(body);
    logger.debug({
      toolCount: toolsToSend.length,
      toolNames: toolsToSend.map(t => t.name || t.function?.name),
      toolsInjected
    }, "=== SENDING TOOLS TO LLAMA.CPP ===");
  }

  logger.debug({
    endpoint,
    hasTools: !!llamacppBody.tools,
    toolCount: llamacppBody.tools?.length || 0,
    temperature: llamacppBody.temperature,
    max_tokens: llamacppBody.max_tokens,
    messageCount: llamacppBody.messages?.length || 0,
    messageRoles: llamacppBody.messages?.map(m => m.role).join(' → '),
    messages: llamacppBody.messages?.map((m, i) => ({
      index: i,
      role: m.role,
      hasContent: !!m.content,
      contentPreview: typeof m.content === 'string' ? m.content.substring(0, 100) : JSON.stringify(m.content).substring(0, 100),
      hasToolCalls: !!m.tool_calls,
      toolCallCount: m.tool_calls?.length || 0,
    }))
  }, "=== LLAMA.CPP REQUEST ===");

  const result = await performJsonRequest(
    endpoint,
    { headers, body: llamacppBody, timeoutMs: config.llamacpp.timeout },
    "llama.cpp",
  );

  // Context overflow is a CAPACITY error, not a request error: the local
  // model's slot is simply too small for this conversation (llama-server
  // splits -c across --parallel slots). Returning the 400 as-is fails the
  // request AND records a provider "success" (nothing threw), so the
  // tier-fallback ladder never rescues it. Throw instead — same pattern as
  // _throwIfOllamaError — so invokeModel escalates to a bigger-context tier.
  const _llamaErrMsg = result?.json?.error?.message || "";
  if (!result?.ok && /exceeds the available context size/i.test(_llamaErrMsg)) {
    throw new Error(`llama.cpp context overflow: ${_llamaErrMsg}`);
  }

  return result;
}

async function invokeLMStudio(body, _incomingHeaders = {}) {
  if (!config.lmstudio?.endpoint) {
    throw new Error("LM Studio endpoint is not configured.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = `${config.lmstudio.endpoint}/v1/chat/completions`;
  const headers = {
    "Content-Type": "application/json",
  };

  // Add API key if configured (for secured LM Studio servers)
  if (config.lmstudio.apiKey) {
    headers["Authorization"] = `Bearer ${config.lmstudio.apiKey}`;
  }

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  if (body.system) {
    messages.unshift({ role: "system", content: body.system });
  }

  const lmstudioBody = {
    messages,
    temperature: body.temperature ?? 0.7,
    max_tokens: body.max_tokens ?? 16384,
    top_p: body.top_p ?? 1.0,
    stream: body.stream ?? false
  };

  let toolsToSend = body.tools;
  const toolsInjected = false;

  
  if (Array.isArray(toolsToSend) && toolsToSend.length > 0) {
    lmstudioBody.tools = convertAnthropicToolsToOpenRouter(toolsToSend);
    lmstudioBody.tool_choice = forwardToolChoice(body);
    logger.debug({
      toolCount: toolsToSend.length,
      toolNames: toolsToSend.map(t => t.name || t.function?.name),
      toolsInjected
    }, "=== SENDING TOOLS TO LM STUDIO ===");
  }

  logger.debug({
    endpoint,
    hasTools: !!lmstudioBody.tools,
    toolCount: lmstudioBody.tools?.length || 0,
    temperature: lmstudioBody.temperature,
    max_tokens: lmstudioBody.max_tokens,
  }, "=== LM STUDIO REQUEST ===");

  return performJsonRequest(endpoint, { headers, body: lmstudioBody }, "LM Studio");
}

/**
 * Map a single Anthropic content block to Bedrock Converse content.
 * Text -> {text}; image base64 -> {image:{format, source:{bytes}}};
 * image URL / unsupported -> text placeholder (Converse has no URL fetch).
 * Returns null for cache_control-only / empty blocks.
 *
 * @param {object|string} block
 * @returns {object|null}
 */
function anthropicBlockToConverseContent(block) {
  if (block == null) return null;
  if (typeof block === 'string') return block ? { text: block } : null;
  if (block.type === 'text' && typeof block.text === 'string') {
    return block.text ? { text: block.text } : null;
  }
  if (block.type === 'image' && block.source) {
    const src = block.source;
    if (src.type === 'base64' && src.data) {
      const mediaType = (src.media_type || 'image/jpeg').toLowerCase();
      const format = mediaType.includes('png') ? 'png'
        : mediaType.includes('gif') ? 'gif'
        : mediaType.includes('webp') ? 'webp'
        : 'jpeg';
      try {
        return { image: { format, source: { bytes: src.data } } };
      } catch { return null; }
    }
    if (src.type === 'url' && src.url) {
      return { text: `[Image URL: ${src.url}]` };
    }
  }
  // OpenAI-shaped image_url (may already be converted upstream)
  const imageUrl = block.image_url?.url || (typeof block.url === 'string' ? block.url : null);
  if ((block.type === 'image_url' || block.type === 'input_image' || imageUrl) && imageUrl) {
    const dataMatch = String(imageUrl).match(/^data:(image\/[^;]+);base64,(.+)$/);
    if (dataMatch) {
      const mediaType = dataMatch[1].toLowerCase();
      const format = mediaType.includes('png') ? 'png'
        : mediaType.includes('gif') ? 'gif'
        : mediaType.includes('webp') ? 'webp'
        : 'jpeg';
      return { image: { format, source: { bytes: dataMatch[2] } } };
    }
    return { text: `[Image URL: ${imageUrl}]` };
  }
  if (block.type === 'tool_use' || block.type === 'tool_result' || block.type === 'thinking') {
    // Tool/thinking blocks are handled by the toolConfig path or dropped for
    // pure-text turns — preserve text content when present.
    const text = block.text || (typeof block.content === 'string' ? block.content : null);
    return text ? { text } : null;
  }
  if (typeof block.text === 'string' && block.text) return { text: block.text };
  if (typeof block.content === 'string' && block.content) return { text: block.content };
  return null;
}

/**
 * Flatten an Anthropic-style content value into a plain string for the
 * Bedrock Converse API.
 *
 * Prompt-cache injection (injectPromptCaching) rewrites string `system`
 * fields and message `content` into arrays of `{ type, text, cache_control }`
 * blocks. The Converse API has no `cache_control` concept and expects
 * `system: [{ text: "<string>" }]` and message content blocks shaped as
 * `{ text: "<string>" }`. Passing the injected array through unchanged would
 * either drop the cache markers silently or nest an array under `text`,
 * producing a ValidationException.
 *
 * @param {string|Array|undefined} value - String or array of content blocks
 * @returns {string} Concatenated plain text
 */
function flattenContentToText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map(block => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object") return block.text || block.content || "";
        return "";
      })
      .join("");
  }
  return String(value);
}

/**
 * Normalize a request body for the Bedrock Converse API.
 *
 * Strips `cache_control` markers and flattens any array-shaped `system` /
 * message `content` (left behind by prompt-cache injection) back into the
 * plain strings the Converse API expects. Returns a shallow copy with a
 * normalized `messages` array; the original body is not mutated.
 *
 * @param {Object} body - Anthropic-format request body
 * @returns {Object} Body safe for Converse request construction
 */
function normalizeBodyForConverse(body) {
  const normalized = { ...body };

  if (normalized.system !== undefined) {
    normalized.system = flattenContentToText(normalized.system);
  }

  if (Array.isArray(normalized.messages)) {
    normalized.messages = normalized.messages.map(msg => ({
      ...msg,
      content: flattenContentToText(msg.content),
    }));
  }

  return normalized;
}

async function invokeBedrock(body, _incomingHeaders = {}) {
  if (!config.bedrock?.apiKey) {
    throw new Error(
      "AWS Bedrock requires AWS_BEDROCK_API_KEY (Bearer token). " +
      "Generate from AWS Console → Bedrock → API Keys, then set AWS_BEDROCK_API_KEY in your .env file."
    );
  }

  const bearerToken = config.bedrock.apiKey;
  logger.debug({ authMethod: "Bearer Token" }, "=== BEDROCK AUTH ===");

  // Inject standard tools if needed
  let toolsToSend = body.tools;

  
  // Normalize away cache_control / array shapes that prompt-cache injection
  // may have applied: the Converse API expects plain-string system and
  // message content, not Anthropic cache_control blocks.
  const bedrockBody = { ...normalizeBodyForConverse(body), tools: toolsToSend };

  const modelId = body._tierModel || config.bedrock.modelId;
  const modelFamily = detectModelFamily(modelId);

  logger.debug({
    modelId,
    modelFamily,
    hasTools: !!bedrockBody.tools,
    toolCount: bedrockBody.tools?.length || 0,
    streaming: body.stream || false,
  }, "=== BEDROCK REQUEST (FETCH) ===");

  // Convert to Bedrock Converse API format (simpler, more universal)
  // Bedrock Converse API only allows 'user' and 'assistant' roles in messages array

  // Extract system messages from messages array (if any)
  const systemMessages = bedrockBody.messages.filter(msg => msg.role === 'system');

  const converseBody = {
    messages: bedrockBody.messages
      .filter(msg => msg.role !== 'system')
      .map(msg => ({
        role: msg.role,
        content: Array.isArray(msg.content)
          ? msg.content.map(c => anthropicBlockToConverseContent(c)).filter(Boolean)
          : [{ text: String(msg.content ?? '') }]
      }))
      .map(m => ({ ...m, content: m.content.length > 0 ? m.content : [{ text: ' ' }] }))
  };

  // Add system prompt (from Anthropic system field OR extracted from messages)
  if (bedrockBody.system) {
    converseBody.system = [{ text: bedrockBody.system }];
  } else if (systemMessages.length > 0) {
    // If system messages were in the messages array, use the first one
    const systemContent = Array.isArray(systemMessages[0].content)
      ? systemMessages[0].content.map(c => c.text || c.content || "").join("\n")
      : systemMessages[0].content;
    converseBody.system = [{ text: systemContent }];
  }

  if (bedrockBody.max_tokens) {
    converseBody.inferenceConfig = {
      maxTokens: bedrockBody.max_tokens,
      temperature: bedrockBody.temperature,
      topP: bedrockBody.top_p,
    };
  }

  if (bedrockBody.tools && bedrockBody.tools.length > 0) {
    converseBody.toolConfig = {
      tools: bedrockBody.tools.map(tool => ({
        toolSpec: {
          name: tool.name,
          description: tool.description,
          inputSchema: {
            json: tool.input_schema
          }
        }
      }))
    };
  }

  const path = `/model/${modelId}/converse`;
  const host = `bedrock-runtime.${config.bedrock.region}.amazonaws.com`;
  const endpoint = `https://${host}${path}`;

  logger.debug({
    endpoint,
    authMethod: "Bearer Token",
    hasSystem: !!converseBody.system,
    hasTools: !!converseBody.toolConfig,
    messageCount: converseBody.messages.length
  }, "=== BEDROCK CONVERSE API REQUEST ===");

  const requestHeaders = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${bearerToken}`
  };

  try {
    const response = await performJsonRequest(endpoint, {
      headers: requestHeaders,
      body: converseBody
    }, "Bedrock");

    if (!response.ok) {
      const errorText = response.text;
      logger.error({
        status: response.status,
        error: errorText
      }, "=== BEDROCK CONVERSE API ERROR ===");
      throw new Error(`Bedrock Converse API failed: ${response.status} ${errorText}`);
    }

    // Parse Converse API response (already parsed by performJsonRequest)
    const converseResponse = response.json;

    logger.debug({
      stopReason: converseResponse.stopReason,
      inputTokens: converseResponse.usage?.inputTokens || 0,
      outputTokens: converseResponse.usage?.outputTokens || 0,
      hasToolUse: !!converseResponse.output?.message?.content?.some(c => c.toolUse)
    }, "=== BEDROCK CONVERSE API RESPONSE ===");

    const message = converseResponse.output.message;
    const anthropicResponse = {
      id: `bedrock-${Date.now()}`,
      type: "message",
      role: message.role,
      model: modelId,
      content: message.content.map(item => {
        if (item.text) {
          return { type: "text", text: item.text };
        } else if (item.toolUse) {
          return {
            type: "tool_use",
            id: item.toolUse.toolUseId,
            name: item.toolUse.name,
            input: item.toolUse.input
          };
        }
        return item;
      }),
      stop_reason: converseResponse.stopReason === "end_turn" ? "end_turn" :
                   converseResponse.stopReason === "tool_use" ? "tool_use" :
                   converseResponse.stopReason === "max_tokens" ? "max_tokens" : "end_turn",
      usage: {
        input_tokens: converseResponse.usage?.inputTokens || 0,
        output_tokens: converseResponse.usage?.outputTokens || 0,
      },
    };

    return {
      ok: true,
      status: 200,
      json: anthropicResponse,
      actualProvider: "bedrock",
      modelFamily,
    };
  } catch (e) {
    logger.error({
      error: e.message,
      modelId,
      region: config.bedrock.region,
      endpoint,
      stack: e.stack
    }, "=== BEDROCK CONVERSE API ERROR ===");
    throw e;
  }
}

/**
 * Z.AI (Zhipu) Provider
 *
 * Z.AI offers GLM models through an Anthropic-compatible API at ~1/7 the cost.
 * Minimal transformation needed - mostly passthrough with model mapping.
 */
async function invokeZai(body, _incomingHeaders = {}) {
  if (!config.zai?.apiKey) {
    throw new Error("Z.AI API key is not configured. Set ZAI_API_KEY in your .env file.");
  }

  const endpoint = config.zai.endpoint || "https://api.z.ai/api/anthropic/v1/messages";
  const isOpenAIFormat = endpoint.includes("/chat/completions");

  // Model mapping: Anthropic names → Z.AI names (lowercase)
  const modelMap = {
    "claude-sonnet-4-5-20250929": "glm-4.7",
    "claude-sonnet-4-5": "glm-4.7",
    "claude-sonnet-4.5": "glm-4.7",
    "claude-3-5-sonnet": "glm-4.7",
    "claude-haiku-4-5-20251001": "glm-4.5-air",
    "claude-haiku-4-5": "glm-4.5-air",
    "claude-3-haiku": "glm-4.5-air",
  };

  const requestedModel = body._tierModel || body.model || config.zai.model;
  let mappedModel = modelMap[requestedModel] || (body._tierModel ? requestedModel : null) || config.zai.model || "glm-4.7";
  mappedModel = mappedModel.toLowerCase();

  let zaiBody;
  let headers;

  if (isOpenAIFormat) {
    const {
      convertAnthropicToolsToOpenRouter,
      convertAnthropicMessagesToOpenRouter
    } = require("./openrouter-utils");

    let messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

    // Extract system content from body.system OR from system messages in the array
    let systemContent = "";
    if (body.system) {
      systemContent = Array.isArray(body.system)
        ? body.system.map(s => s.text || s).join("\n")
        : body.system;
    }

    // Filter out any system role messages (Z.AI doesn't support system role)
    // and collect their content
    const filteredMessages = [];
    for (const msg of messages) {
      if (msg.role === "system") {
        if (msg.content) {
          systemContent = systemContent ? `${systemContent}\n${msg.content}` : msg.content;
        }
      } else {
        filteredMessages.push(msg);
      }
    }
    messages = filteredMessages;

    // Prepend system content to first user message ONLY if no tools
    // When tools are present, system instructions can confuse tool calling
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (systemContent && messages.length > 0 && !hasTools) {
      const firstUserIdx = messages.findIndex(m => m.role === "user");
      if (firstUserIdx >= 0) {
        const firstUser = messages[firstUserIdx];
        firstUser.content = `[System Instructions]\n${systemContent}\n\n[User Message]\n${firstUser.content}`;
      } else {
        // No user message, add system as user message
        messages.unshift({ role: "user", content: systemContent });
      }
    } else if (systemContent && !hasTools) {
      // No messages at all, add system as user
      messages.push({ role: "user", content: systemContent });
    }

    let tools = undefined;
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      tools = convertAnthropicToolsToOpenRouter(body.tools);
    }

    zaiBody = {
      model: mappedModel,
      messages,
      max_tokens: body.max_tokens || 16384,
      temperature: body.temperature ?? 0.7,
      stream: body.stream,
    };
    {
      // OpenAI-compat branch → response_format (Z.AI accepts json_schema here).
      const _rf = openaiResponseFormat(body, true);
      if (_rf) zaiBody.response_format = _rf;
    }

    if (tools && tools.length > 0) {
      zaiBody.tools = tools;
      // Use "auto" to let the model decide when to use tools
      // "required" was forcing tools even for simple greetings
      zaiBody.tool_choice = forwardToolChoice(body);
      zaiBody.parallel_tool_calls = false;  // Disabled: duplicate-call risk
    }

    headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${config.zai.apiKey}`,
    };
  } else {
    // Anthropic format endpoint
    zaiBody = { ...body };
    zaiBody.model = mappedModel;

    // Honor body.stream as-is here. The ONLY caller that ever sets it true
    // for this branch is passthrough-stream.js's handleNativeStream — zai
    // isn't in sse-transformer.js's DEFAULT_OPENAI_SSE_PROVIDERS, so the
    // normal buffered orchestrator (orchestrator/index.js) always sets
    // cleanPayload.stream=false before invoking any provider not on that
    // allowlist, and never reaches this branch with stream:true itself.
    // Forcing false unconditionally (as this used to do) broke exactly that
    // caller: _anthropicNative() advertises this endpoint as native-passthrough
    // eligible, handleNativeStream sets stream:true and expects real
    // Anthropic SSE bytes back, but got a buffered JSON body instead —
    // handleNativeStream then saw no `.stream` field, silently gave up, and
    // fell back to the buffered orchestrator path, which called zai AGAIN.
    // Every native-passthrough request to this endpoint was double-invoking
    // the real API. If a future caller other than handleNativeStream ever
    // needs stream:true routed through the OpenAI-SSE transformer instead,
    // that's a different bug — add zai to DEFAULT_OPENAI_SSE_PROVIDERS then,
    // don't reintroduce this override.

    
    // Normalize to Anthropic tool shape — the /anthropic/v1/messages endpoint
    // rejects OpenAI-nested tools ({type:"function", function:{name,...}}) with
    // 422 missing body.tools[0].name. Callers that stayed OpenAI-format upstream
    // (OpenWorker, aisuite, any client hitting /v1/chat/completions with an
    // unusual tool shape) get unwrapped here.
    zaiBody.tools = zaiBody.tools.map(tool =>
      tool?.type === "function" && tool.function
        ? {
            name: tool.function.name,
            description: tool.function.description || "",
            input_schema: tool.function.parameters || { type: "object", properties: {} },
          }
        : tool
    );

    headers = {
      "Content-Type": "application/json",
      "x-api-key": config.zai.apiKey,
      "anthropic-version": "2023-06-01",
    };
  }

  logger.debug({
    endpoint,
    format: isOpenAIFormat ? "openai" : "anthropic",
    model: zaiBody.model,
    originalModel: requestedModel,
    messageCount: zaiBody.messages?.length || 0,
    firstMessageRole: zaiBody.messages?.[0]?.role,
    firstMessageContent: typeof zaiBody.messages?.[0]?.content === 'string'
      ? zaiBody.messages[0].content.substring(0, 200)
      : JSON.stringify(zaiBody.messages?.[0]?.content)?.substring(0, 200),
    hasTools: !!zaiBody.tools,
    toolCount: zaiBody.tools?.length || 0,
    toolNames: zaiBody.tools?.map(t => t.function?.name || t.name),
    toolChoice: zaiBody.tool_choice,
    fullRequest: JSON.stringify(zaiBody).substring(0, 500),
  }, "=== Z.AI REQUEST ===");

  logger.debug({
    zaiBody: JSON.stringify(zaiBody).substring(0, 1000),
  }, "Z.AI request body (truncated)");

  // Use bulkhead to limit concurrent Z.AI requests (prevents rate limiting)
  return zaiSemaphore.execute(async () => {
    logger.debug("Z.AI bulkhead executing request");

    const response = await performJsonRequest(endpoint, { headers, body: zaiBody }, "Z.AI");

    logger.debug({
      responseOk: response?.ok,
      responseStatus: response?.status,
      hasJson: !!response?.json,
      rawContent: response?.json?.choices?.[0]?.message?.content,
      hasReasoning: !!response?.json?.choices?.[0]?.message?.reasoning_content,
      isOpenAIFormat,
    }, "=== Z.AI RAW RESPONSE ===");

    if (isOpenAIFormat && response?.ok && response?.json) {
      const anthropicJson = convertOpenAIToAnthropic(response.json);
      logger.debug({
        convertedContent: JSON.stringify(anthropicJson.content).substring(0, 200),
      }, "=== Z.AI CONVERTED RESPONSE ===");
      // Return in the same format as other providers (with ok, status, json)
      return {
        ok: response.ok,
        status: response.status,
        json: anthropicJson,
        text: JSON.stringify(anthropicJson),
        contentType: "application/json",
        headers: response.headers,
      };
    }

    return response;
  });
}



/**
 * Moonshot AI (Kimi) Provider
 *
 * Moonshot offers Kimi models through an OpenAI-compatible chat completions API.
 * Uses native system role support (unlike Z.AI which merges into user message).
 */
async function invokeMoonshot(body, _incomingHeaders = {}) {
  if (!config.moonshot?.apiKey) {
    throw new Error("Moonshot API key is not configured. Set MOONSHOT_API_KEY in your .env file.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.moonshot.endpoint || "https://api.moonshot.ai/v1/chat/completions";

  // Model mapping: Anthropic names → Moonshot/Kimi names
  const modelMap = {
    "claude-sonnet-4-5-20250929": "kimi-k2.6",
    "claude-sonnet-4-5": "kimi-k2.6",
    "claude-sonnet-4.5": "kimi-k2.6",
    "claude-3-5-sonnet": "kimi-k2.6",
    "claude-haiku-4-5-20251001": "kimi-k2.6",
    "claude-haiku-4-5": "kimi-k2.6",
    "claude-3-haiku": "kimi-k2.6",
    // Retired ids (gone from /v1/models as of 2026-07: "Not found the model")
    // that older tier configs may still reference.
    "kimi-k2-turbo-preview": "kimi-k2.6",
    "kimi-k2-thinking": "kimi-k3",
    // moonshot-v1-auto 400s with "tokenization failed" (its server-side auto
    // context-size pass fails on large tool-bearing payloads). Remap to a
    // fixed model that's broadly available on api.moonshot.ai.
    "moonshot-v1-auto": "moonshot-v1-128k",
  };

  const requestedModel = body._tierModel || body.model || config.moonshot.model;
  // Honor tier-selected Moonshot ids (e.g. TIER_REASONING=moonshot:kimi-k2.6)
  // instead of silently swapping in the .env default model.
  let mappedModel = modelMap[requestedModel]
    || (/^(kimi-|moonshot-v1)/i.test(requestedModel || "") ? requestedModel : null)
    || config.moonshot.model
    || "kimi-k3";
  // Guard against the deprecated auto model arriving via config too.
  if (mappedModel === "moonshot-v1-auto") mappedModel = "moonshot-v1-128k";

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  // Moonshot natively supports system role — add as system message
  if (body.system) {
    const systemContent = Array.isArray(body.system)
      ? body.system.map(s => s.text || s).join("\n")
      : body.system;
    messages.unshift({ role: "system", content: systemContent });
  }

  // Every current kimi-k* model (k2.5, k2.6, k2.7-code, k3, …) pins sampling
  // params: temperature must be 1 — any other value 400s with "invalid
  // temperature: only 1 is allowed for this model" (probed live 2026-07-23).
  // Only the moonshot-v1-* models accept caller-supplied values.
  const isKimiPinned = /^kimi-k/i.test(mappedModel);

  const { resolveThinkingParam } = require("./provider-capabilities");
  const moonshotBody = {
    model: mappedModel,
    messages,
    max_tokens: body.max_tokens || 16384,
    temperature: isKimiPinned ? 1 : (body.temperature ?? 0.7),
    top_p: isKimiPinned ? 0.95 : (body.top_p ?? 1.0),
    // kimi-k3 emits verbose reasoning_content by default, sharing the same
    // token budget as the answer — without this, reasoning alone can (and
    // did, live-confirmed) consume the whole max_tokens before any answer
    // is written. See resolveThinkingParam's doc comment for the full story.
    thinking: resolveThinkingParam(body),
    // Streaming honored since the Phase-2b sse-transformer landed: the raw
    // OpenAI SSE stream is returned below and reshaped in flight by the
    // orchestrator (moonshot is in DEFAULT_OPENAI_SSE_PROVIDERS). Buffered
    // requests keep the Anthropic conversion path unchanged.
    stream: body.stream ?? false,
  };

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    moonshotBody.tools = convertAnthropicToolsToOpenRouter(body.tools);
    moonshotBody.tool_choice = forwardToolChoice(body);
    moonshotBody.parallel_tool_calls = false;
  }

  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${config.moonshot.apiKey}`,
  };

  logger.debug({
    endpoint,
    model: moonshotBody.model,
    originalModel: requestedModel,
    messageCount: moonshotBody.messages?.length || 0,
    hasTools: !!moonshotBody.tools,
    toolCount: moonshotBody.tools?.length || 0,
  }, "=== Moonshot REQUEST ===");

  // 429 is NOT retryable here: Moonshot's org-level limits persist for
  // minutes-hours, so retry backoff holds requests hostage. Fail fast and
  // let tier-fallback climb instead.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: moonshotBody,
    retryableStatusesOverride: [500, 502, 503, 504],
  }, "Moonshot");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Moonshot rate-limited (org quota): ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  // Streaming request: hand the raw OpenAI SSE stream to the orchestrator's
  // stream branch (sse-transformer reshapes it). The Anthropic conversion
  // below is buffered-only — it would consume the stream.
  if (response?.stream) {
    return response;
  }

  const rawMsg = response?.json?.choices?.[0]?.message;
  logger.debug({
    responseOk: response?.ok,
    responseStatus: response?.status,
    hasJson: !!response?.json,
    contentType: typeof rawMsg?.content,
    contentValue: typeof rawMsg?.content === 'string' ? rawMsg.content.substring(0, 300) : String(JSON.stringify(rawMsg?.content) || '').substring(0, 300),
    hasReasoning: !!rawMsg?.reasoning_content,
    reasoningType: typeof rawMsg?.reasoning_content,
    reasoningValue: typeof rawMsg?.reasoning_content === 'string' ? rawMsg.reasoning_content.substring(0, 300) : String(JSON.stringify(rawMsg?.reasoning_content) || '').substring(0, 300),
    finishReason: response?.json?.choices?.[0]?.finish_reason,
    messageKeys: rawMsg ? Object.keys(rawMsg) : [],
    fullRawResponse: String(JSON.stringify(response?.json) || '').substring(0, 800),
  }, "=== Moonshot RAW RESPONSE ===");

  if (response?.ok && response?.json) {
    const anthropicJson = convertOpenAIToAnthropic(response.json);
    logger.debug({
      convertedContent: JSON.stringify(anthropicJson.content).substring(0, 500),
      contentLength: anthropicJson.content?.length,
      firstContentType: anthropicJson.content?.[0]?.type,
      firstContentText: anthropicJson.content?.[0]?.text?.substring(0, 300),
    }, "=== Moonshot CONVERTED RESPONSE ===");
    return {
      ok: response.ok,
      status: response.status,
      json: anthropicJson,
      text: JSON.stringify(anthropicJson),
      contentType: "application/json",
      headers: response.headers,
    };
  }

  return response;
}

/**
 * Baidu Qianfan (ERNIE) Provider
 *
 * Qianfan's v2 endpoint is an OpenAI-compatible Chat Completions API
 * (bearer-token auth, key format "bce-v3/ALTAK-..."). Modeled on
 * invokeMoonshot: request side reuses the shared openrouter-utils
 * converters, response is converted to Anthropic shape locally so the
 * orchestrator branch is a plain passthrough.
 *
 * NOTE: sampling-param quirks and the exact model roster below are best
 * effort from public docs, not yet probed against a live key. Revisit the
 * modelMap and pinned-params logic (see Moonshot's kimi-k* precedent) once
 * real traffic surfaces 400s.
 */
async function invokeBaidu(body, _incomingHeaders = {}) {
  if (!config.baidu?.apiKey) {
    throw new Error("Baidu API key is not configured. Set BAIDU_API_KEY in your .env file.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.baidu.endpoint || "https://qianfan.baidubce.com/v2/chat/completions";

  // Model mapping: Anthropic names → Baidu ERNIE names.
  // Starting point only — refine once TIER_* mappings and live-probe results
  // are known (see file-level NOTE above).
  const modelMap = {
    "claude-sonnet-4-5-20250929": "ernie-4.5-turbo-128k",
    "claude-sonnet-4-5": "ernie-4.5-turbo-128k",
    "claude-sonnet-4.5": "ernie-4.5-turbo-128k",
    "claude-3-5-sonnet": "ernie-4.5-turbo-128k",
    "claude-opus-4-5": "ernie-x1.1",
    "claude-haiku-4-5-20251001": "ernie-speed-8k",
    "claude-haiku-4-5": "ernie-speed-8k",
    "claude-3-haiku": "ernie-speed-8k",
  };

  const requestedModel = body._tierModel || body.model || config.baidu.model;
  // Honor tier-selected ERNIE ids (e.g. TIER_REASONING=baidu:ernie-x1.1)
  // instead of silently swapping in the .env default model.
  const mappedModel = modelMap[requestedModel]
    || (/^ernie-/i.test(requestedModel || "") ? requestedModel : null)
    || config.baidu.model
    || "ernie-4.5-turbo-128k";

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  // Qianfan's OpenAI-compatible endpoint supports the system role natively.
  if (body.system) {
    const systemContent = Array.isArray(body.system)
      ? body.system.map(s => s.text || s).join("\n")
      : body.system;
    messages.unshift({ role: "system", content: systemContent });
  }

  const { resolveThinkingParam } = require("./provider-capabilities");
  const baiduBody = {
    model: mappedModel,
    messages,
    max_tokens: Math.min(body.max_tokens || 12288, 12288),
    temperature: body.temperature ?? 0.7,
    top_p: body.top_p ?? 1.0,
    // glm-5.2 emits verbose reasoning_content by default, sharing the same
    // token budget as the answer — without this, reasoning alone can (and
    // did, live-confirmed) consume the whole max_tokens before any answer
    // is written. See resolveThinkingParam's doc comment for the full story.
    thinking: resolveThinkingParam(body),
    // Streaming honored once "baidu" is added to DEFAULT_OPENAI_SSE_PROVIDERS
    // (sse-transformer.js) and confirmed to match OpenAI SSE shape. Buffered
    // requests use the Anthropic conversion path below regardless.
    stream: body.stream ?? false,
  };

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    baiduBody.tools = convertAnthropicToolsToOpenRouter(body.tools);
    baiduBody.tool_choice = forwardToolChoice(body);
    baiduBody.parallel_tool_calls = false;
  }

  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${config.baidu.apiKey}`,
  };

  logger.debug({
    endpoint,
    model: baiduBody.model,
    originalModel: requestedModel,
    messageCount: baiduBody.messages?.length || 0,
    hasTools: !!baiduBody.tools,
    toolCount: baiduBody.tools?.length || 0,
  }, "=== Baidu Qianfan REQUEST ===");

  const response = await performJsonRequest(endpoint, {
    headers,
    body: baiduBody,
    retryableStatusesOverride: [500, 502, 503, 504],
  }, "Baidu");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Baidu Qianfan rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  // Streaming request: hand the raw stream to the orchestrator's stream
  // branch. The Anthropic conversion below is buffered-only.
  if (response?.stream) {
    return response;
  }

  if (response?.ok && response?.json) {
    const anthropicJson = convertOpenAIToAnthropic(response.json);
    return {
      ok: response.ok,
      status: response.status,
      json: anthropicJson,
      text: JSON.stringify(anthropicJson),
      contentType: "application/json",
      headers: response.headers,
    };
  }

  return response;
}

/**
 * Fireworks AI Provider (serverless inference)
 *
 * Fireworks exposes an OpenAI-compatible Chat Completions API
 * (https://api.fireworks.ai/inference/v1/chat/completions, bearer-token
 * auth). Modeled on invokeBaidu: request side reuses the shared
 * openrouter-utils converters, response is converted to Anthropic shape
 * locally so the orchestrator branch is a plain passthrough.
 *
 * Model ids are long-form serverless paths
 * (accounts/fireworks/models/<slug>, accounts/fireworks/routers/<slug>).
 * The modelMap below covers bare Anthropic names; tier-selected Fireworks
 * ids (e.g. TIER_COMPLEX=fireworks:accounts/fireworks/models/glm-5p2)
 * reach the wire unchanged.
 *
 * NOTE (E2E-unverified as of this addition, same caveat Baidu shipped
 * with): sampling quirks, reasoning_content emission on reasoning models,
 * finish_reason shape on tool calls, and 429 retryability are best-effort
 * from public docs, not yet probed against a live key. Revisit once real
 * traffic surfaces 400s — see Moonshot's kimi-k* precedent for the shape
 * such fixes take.
 */
async function invokeFireworks(body, _incomingHeaders = {}) {
  if (!config.fireworks?.apiKey) {
    throw new Error("Fireworks API key is not configured. Set FIREWORKS_API_KEY in your .env file.");
  }

  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");

  const endpoint = config.fireworks.endpoint || "https://api.fireworks.ai/inference/v1/chat/completions";

  // Model mapping: Anthropic names → Fireworks serverless ids.
  const modelMap = {
    "claude-sonnet-4-5-20250929": "accounts/fireworks/models/kimi-k2-instruct-0905",
    "claude-sonnet-4-5": "accounts/fireworks/models/kimi-k2-instruct-0905",
    "claude-sonnet-4.5": "accounts/fireworks/models/kimi-k2-instruct-0905",
    "claude-3-5-sonnet": "accounts/fireworks/models/kimi-k2-instruct-0905",
    "claude-opus-4-5": "accounts/fireworks/models/glm-5p2",
    "claude-opus-4.5": "accounts/fireworks/models/glm-5p2",
    "claude-3-opus": "accounts/fireworks/models/glm-5p2",
    "claude-haiku-4-5-20251001": "accounts/fireworks/models/llama-3.1-8b-instruct",
    "claude-haiku-4-5": "accounts/fireworks/models/llama-3.1-8b-instruct",
    "claude-3-haiku": "accounts/fireworks/models/llama-3.1-8b-instruct",
  };

  const requestedModel = body._tierModel || body.model || config.fireworks.model;

  // Honor tier-selected Fireworks ids instead of silently swapping in the
  // .env default model. Accepts full serverless paths as well as well-known
  // open-weight family slugs hosted on Fireworks.
  const FIREWORKS_ID_RE = /^(accounts\/|kimi-|glm-|deepseek-|qwen|llama-|mistral-|mixtral-|phi-|gemma-|grok-|solar-|yi-|fireworks-)/i;
  const mappedModel = modelMap[requestedModel]
    || (FIREWORKS_ID_RE.test(requestedModel || "") ? requestedModel : null)
    || config.fireworks.model
    || "accounts/fireworks/models/kimi-k2-instruct-0905";

  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  // Fireworks supports the system role natively.
  if (body.system) {
    const systemContent = Array.isArray(body.system)
      ? body.system.map(s => s.text || s).join("\n")
      : body.system;
    messages.unshift({ role: "system", content: systemContent });
  }

  const { resolveThinkingParam } = require("./provider-capabilities");
  const fireworksBody = {
    model: mappedModel,
    messages,
    max_tokens: body.max_tokens || 16384,
    temperature: body.temperature ?? 0.7,
    top_p: body.top_p ?? 1.0,
    // Reasoning models (R1/GLM) share the answer budget with thinking output;
    // the buffered path lifts reasoning_content into thinking blocks.
    thinking: resolveThinkingParam(body),
    // Streaming honored once "fireworks" joins DEFAULT_OPENAI_SSE_PROVIDERS
    // (sse-transformer.js). Buffered requests use the Anthropic conversion
    // path below regardless.
    stream: body.stream ?? false,
  };
  const _keepThinkingRe = new RegExp(process.env.FIREWORKS_THINKING_MODELS || "glm-5p3|glm-5\\.3|deepseek-v4p1-flash", "i");
  if (_keepThinkingRe.test(String(fireworksBody.model)) && fireworksBody.thinking?.type === "disabled") {
    delete fireworksBody.thinking;
  }
  {
    let _effort = body._effort || process.env.FIREWORKS_REASONING_EFFORT || null;
    const _map = body._effort ? "" : (process.env.FIREWORKS_REASONING_EFFORT_MAP || "");
    for (const pair of _map.split(",")) {
      const [k, v] = pair.split("=").map((x) => (x || "").trim());
      if (k && v && String(fireworksBody.model).includes(k)) { _effort = v; break; }
    }
    if (_effort && (!body.thinking || body.thinking?.type === "disabled") && !fireworksBody.reasoning_effort) {
      fireworksBody.reasoning_effort = _effort;
    }
  }
  {
    // Fireworks 400s on json_schema with $ref; json_object is universally accepted.
    const _rf = openaiResponseFormat(body, process.env.FIREWORKS_RESPONSE_FORMAT_SCHEMA === "true");
    if (_rf) fireworksBody.response_format = _rf;
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    fireworksBody.tools = convertAnthropicToolsToOpenRouter(body.tools);
    fireworksBody.tool_choice = forwardToolChoice(body);
    fireworksBody.parallel_tool_calls = false;
  }

  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${config.fireworks.apiKey}`,
  };

  logger.debug({
    endpoint,
    model: fireworksBody.model,
    originalModel: requestedModel,
    messageCount: fireworksBody.messages?.length || 0,
    hasTools: !!fireworksBody.tools,
    toolCount: fireworksBody.tools?.length || 0,
  }, "=== Fireworks REQUEST ===");

  // No retryableStatusesOverride: Fireworks serverless 429s are standard
  // per-minute rate limits (unlike Moonshot's persistent org quotas), so the
  // default retry-with-backoff applies. A 429 that survives retries throws
  // below with status set so tier-fallback climbs instead of hanging.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: fireworksBody,
  }, "Fireworks");

  if (!response.ok && response.status === 429) {
    const err = new Error(`Fireworks rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  // Streaming request: hand the raw stream to the orchestrator's stream
  // branch. The Anthropic conversion below is buffered-only.
  if (response?.stream) {
    return response;
  }

  if (response?.ok && response?.json) {
    const anthropicJson = convertOpenAIToAnthropic(response.json);
    if (response.json?.model) anthropicJson._providerModel = response.json.model;
    return {
      ok: response.ok,
      status: response.status,
      json: anthropicJson,
      text: JSON.stringify(anthropicJson),
      contentType: "application/json",
      headers: response.headers,
    };
  }

  return response;
}

/**
 * Convert OpenAI response to Anthropic format
 */
function convertOpenAIToAnthropic(response) {
  if (!response.choices || !response.choices[0]) {
    return response; // Return as-is if unexpected format
  }

  const choice = response.choices[0];
  const message = choice.message || {};
  const content = [];

  // Extract tool calls embedded as XML/text in content (Minimax, Qwen, GLM, etc.)
  const _mc = typeof message.content === "string" ? message.content.trim() : "";
  const _isJsonObject = _mc.startsWith("{") && _mc.endsWith("}");
  if (!_isJsonObject && !message.tool_calls?.length && typeof message.content === "string" && message.content.trim()) {
    const { extractToolCallsFromText } = require("./xml-tool-extractor");
    const extracted = extractToolCallsFromText(message.content);
    if (extracted.toolCalls.length > 0) {
      message.tool_calls = extracted.toolCalls;
      message.content = extracted.cleanedText;
      choice.finish_reason = "tool_calls";
    }
  }

  // Don't add placeholder text if there are tool_calls - tools are the actual response
  const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;

  // Extract text content and reasoning from thinking models
  let textContent = typeof message.content === 'string' ? message.content : '';
  const reasoningContent = typeof message.reasoning_content === 'string' ? message.reasoning_content : '';

  // GLM-family models leak reasoning into `content` in two shapes:
  //   1. matched <think>...</think> pairs;
  //   2. an ORPHAN closing </think> — GLM's chat template opens <think>
  //      inside the prompt, so the completion starts mid-reasoning and only
  //      emits the closer (observed live 2026-08-23, baidu/glm-5.2:
  //      "Hi. What need?</think>Hi. What need?" reached the client verbatim).
  let leakedThinking = '';
  if (textContent.includes('</think>')) {
    if (textContent.includes('<think>')) {
      const thoughts = [];
      textContent = textContent
        .replace(/<think>([\s\S]*?)<\/think>/g, (_, t) => { thoughts.push(t.trim()); return ''; })
        .trim();
      leakedThinking = thoughts.filter(Boolean).join('\n\n');
    } else {
      const idx = textContent.indexOf('</think>');
      leakedThinking = textContent.slice(0, idx).trim();
      textContent = textContent.slice(idx + '</think>'.length).trim();
    }
  }

  // Emit reasoning (side-channel and/or leaked) as a proper thinking block
  const combinedThinking = [reasoningContent, leakedThinking].filter(Boolean).join('\n\n');
  if (combinedThinking) {
    content.push({ type: "thinking", thinking: combinedThinking });
  }

  if (textContent) {
    content.push({ type: "text", text: textContent });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const toolCall of message.tool_calls) {
      content.push({
        type: "tool_use",
        id: toolCall.id,
        name: toolCall.function?.name,
        input: JSON.parse(toolCall.function?.arguments || "{}")
      });
    }
  }

  if (content.length === 0) {
    content.push({ type: "text", text: "" });
  }

  // Determine stop reason
  // IMPORTANT: Check for actual tool_calls presence, not just finish_reason string.
  // Some providers (Moonshot, etc.) return finish_reason: "stop" even when tool_calls exist.
  // If we don't set stop_reason to "tool_use", the CLI won't execute the tool calls.
  let stopReason = "end_turn";
  if (hasToolCalls) {
    stopReason = "tool_use";
  } else if (choice.finish_reason === "length") {
    stopReason = "max_tokens";
  }

  return {
    id: response.id || `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    content,
    model: response.model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: (() => {
      // Anthropic semantics: input_tokens EXCLUDES cache reads. OpenAI's
      // prompt_tokens INCLUDES them, so subtract here — downstream rebuilders
      // (openai-format.js finalUsage/convertUsage) add cache_read back when
      // emitting OpenAI shape. Copying prompt_tokens verbatim double-counted
      // cached tokens (2× reported prompt, cache % halved — exp2 2026-09-29).
      const cacheRead = response.usage?.cache_read_input_tokens
        ?? response.usage?.prompt_tokens_details?.cached_tokens
        ?? null;
      return {
        input_tokens: Math.max(0, (response.usage?.prompt_tokens || 0) - (cacheRead || 0)),
        output_tokens: response.usage?.completion_tokens || 0,
        // Provider-side prompt-cache hits — telemetry reads this field name.
        cache_read_input_tokens: cacheRead,
      };
    })()
  };
}

/**
 * Sanitize JSON schema for Gemini API
 * Gemini doesn't support certain JSON Schema properties like additionalProperties
 */
function sanitizeSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  const sanitized = { ...schema };

  delete sanitized.additionalProperties;
  delete sanitized.$schema;
  delete sanitized.definitions;
  delete sanitized.$ref;

  if (sanitized.properties && typeof sanitized.properties === 'object') {
    const cleanProps = {};
    for (const [key, value] of Object.entries(sanitized.properties)) {
      cleanProps[key] = sanitizeSchemaForGemini(value);
    }
    sanitized.properties = cleanProps;
  }

  if (sanitized.items) {
    sanitized.items = sanitizeSchemaForGemini(sanitized.items);
  }

  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(sanitized[key])) {
      sanitized[key] = sanitized[key].map(item => sanitizeSchemaForGemini(item));
    }
  }

  return sanitized;
}

/**
 * OrcaRouter Provider (OpenAI-compatible gateway)
 *
 * OrcaRouter exposes an OpenAI-compatible Chat Completions API at
 * https://api.orcarouter.ai/v1/chat/completions with Bearer-token auth.
 * Modeled on invokeFireworks/invokeAtlas: request side reuses the shared
 * openrouter-utils converters, streaming returns the raw OpenAI SSE stream
 * (orcarouter is in DEFAULT_OPENAI_SSE_PROVIDERS), buffered responses are
 * converted to Anthropic shape locally so the orchestrator branch is a plain
 * passthrough.
 *
 * The key comes from the credential seam (src/clients/orcarouter-credentials):
 * either a user-pasted sk-orca-… key or a key issued via OAuth 2.0 + PKCE.
 * Downstream code never knows which source produced it.
 */
async function invokeOrcaRouter(body, _incomingHeaders = {}) {
  const {
    convertAnthropicToolsToOpenRouter,
    convertAnthropicMessagesToOpenRouter
  } = require("./openrouter-utils");
  const { chatCompletionsUrl } = require("./orcarouter-catalog");

  const apiKey = config.orcarouter?.apiKey;
  if (!apiKey) {
    throw new Error("OrcaRouter API key is not configured. Run `lynkr connect orcarouter` or set ORCAROUTER_API_KEY in your .env file.");
  }

  // Defense in depth: never send the Bearer key over remote plaintext HTTP.
  // chatCompletionsUrl() already validates the base; validate an explicit
  // ORCAROUTER_ENDPOINT override here too (config is lazy by design).
  try {
    const { assertAllowedOrigin } = require("./orcarouter-credentials");
    const epOrigin = new URL(config.orcarouter?.endpoint || chatCompletionsUrl(config.orcarouter?.apiBaseUrl)).origin;
    assertAllowedOrigin(epOrigin, { allowHttpLoopback: true });
  } catch (err) {
    throw new Error(`OrcaRouter endpoint rejected: ${err.message}`);
  }

  const endpoint = config.orcarouter?.endpoint || chatCompletionsUrl(config.orcarouter?.apiBaseUrl || "https://api.orcarouter.ai");

  const requestedModel = body._tierModel || body.model || config.orcarouter?.model || "orcarouter/auto";
  const messages = convertAnthropicMessagesToOpenRouter(body.messages || []);

  if (body.system) {
    const systemContent = Array.isArray(body.system)
      ? body.system.map(s => s.text || s).join("\n")
      : body.system;
    messages.unshift({ role: "system", content: systemContent });
  }

  const { resolveThinkingParam } = require("./provider-capabilities");
  const orcaBody = {
    model: requestedModel,
    messages,
    max_tokens: body.max_tokens || 16384,
    temperature: body.temperature ?? 0.7,
    top_p: body.top_p ?? 1.0,
    thinking: resolveThinkingParam(body),
    stream: body.stream ?? false,
  };

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    orcaBody.tools = convertAnthropicToolsToOpenRouter(body.tools);
    orcaBody.tool_choice = forwardToolChoice(body);
    orcaBody.parallel_tool_calls = false;
  }

  const headers = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey}`,
  };

  logger.debug({
    endpoint,
    model: orcaBody.model,
    originalModel: requestedModel,
    messageCount: orcaBody.messages?.length || 0,
    hasTools: !!orcaBody.tools,
    toolCount: orcaBody.tools?.length || 0,
  }, "=== OrcaRouter REQUEST ===");

  // Same pre-return 429 check as the other OpenAI-compatible providers:
  // performJsonRequest's streaming branch never throws on a bad status, so a
  // 429 would otherwise be silently handed back as a "successful" response
  // and tier-fallback would never climb. Like Atlas Cloud, chat completions
  // are billable POSTs and are never replayed automatically — callers can
  // retry explicitly with their own idempotency policy; only 429 escalates
  // to tier-fallback.
  const response = await performJsonRequest(endpoint, {
    headers,
    body: orcaBody,
    maxRetriesOverride: 0,
    retryableStatusesOverride: [],
  }, "OrcaRouter");

  // A 401 means the durable key was revoked (there is no refresh grant).
  // Mark the exact credential generation needsReauth — the UI/status command
  // surfaces it and the user re-runs `lynkr connect orcarouter`. No retry
  // loop, no fake refresh.
  if (response && !response.ok && response.status === 401) {
    try {
      const { getCredentialStore } = require("./orcarouter-credentials");
      getCredentialStore().markRejected(apiKey, null);
    } catch { /* reauth marking is best-effort — never fail the request path */ }
  }

  if (!response.ok && response.status === 429) {
    const err = new Error(`OrcaRouter rate-limited: ${String(response.json?.error?.message || '').slice(0, 120)}`);
    err.status = 429;
    throw err;
  }

  if (response?.stream) {
    return response;
  }

  if (response?.ok && response?.json) {
    const anthropicJson = convertOpenAIToAnthropic(response.json);
    return {
      ok: response.ok,
      status: response.status,
      json: anthropicJson,
      text: JSON.stringify(anthropicJson),
      contentType: "application/json",
      headers: response.headers,
    };
  }

  return response;
}

/**
 * Vertex AI Provider - Gemini Models
 *
 * Despite the name, this calls the Gemini API directly
 * (generativelanguage.googleapis.com), not Google Cloud Vertex AI.
 * Converts Anthropic format to Gemini format and back.
 */
async function invokeVertex(body, _incomingHeaders = {}) {
  const apiKey = config.vertex?.apiKey;

  if (!apiKey) {
    throw new Error(
      "Vertex AI API key is not configured. Set VERTEX_API_KEY in your .env file."
    );
  }

  // Model mapping: Anthropic names → Gemini models
  const modelMap = {
    "claude-sonnet-4-5-20250929": "gemini-2.0-flash",
    "claude-sonnet-4-5": "gemini-2.0-flash",
    "claude-sonnet-4.5": "gemini-2.0-flash",
    "claude-3-5-sonnet": "gemini-2.0-flash",
    "claude-haiku-4-5-20251001": "gemini-2.0-flash-lite",
    "claude-haiku-4-5": "gemini-2.0-flash-lite",
    "claude-opus-4-5": "gemini-2.5-pro",
  };

  const requestedModel = body._tierModel || body.model || config.vertex.model;
  const geminiModel = modelMap[requestedModel] || config.vertex.model || "gemini-2.0-flash";

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${apiKey}`;

  const contents = convertAnthropicToGemini(body.messages || [], body.system);

  let tools = undefined;
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    tools = [{
      functionDeclarations: body.tools.map(tool => ({
        name: tool.name,
        description: tool.description || "",
        parameters: sanitizeSchemaForGemini(tool.input_schema || { type: "object", properties: {} })
      }))
    }];
  }

  const geminiBody = {
    contents,
    generationConfig: {
      temperature: body.temperature ?? 0.7,
      maxOutputTokens: body.max_tokens || 16384,
      topP: body.top_p ?? 1.0,
    }
  };

  if (tools) {
    geminiBody.tools = tools;
    geminiBody.toolConfig = {
      functionCallingConfig: {
        mode: "AUTO"
      }
    };
  }

  const headers = {
    "Content-Type": "application/json",
  };

  logger.debug({
    endpoint: endpoint.replace(apiKey, "***"),
    model: geminiModel,
    originalModel: requestedModel,
    hasTools: !!tools,
    toolCount: body.tools?.length || 0,
    contentCount: contents.length,
  }, "=== VERTEX AI (GEMINI) REQUEST ===");

  const response = await performJsonRequest(endpoint, { headers, body: geminiBody }, "Vertex AI");

  if (!response?.ok) {
    logger.error({
      status: response?.status,
      error: response?.json?.error || response?.text?.substring(0, 500),
      model: geminiModel,
    }, "=== VERTEX AI (GEMINI) ERROR ===");

    // Throw error to trigger circuit breaker correctly
    const errorMessage = response?.json?.error?.message || response?.text || `Gemini API error: ${response?.status}`;
    const err = new Error(errorMessage);
    err.status = response?.status;
    throw err;
  }

  if (response?.json) {
    const anthropicJson = convertGeminiToAnthropic(response.json, requestedModel);
    logger.debug({
      convertedContent: JSON.stringify(anthropicJson.content).substring(0, 200),
    }, "=== VERTEX AI (GEMINI) CONVERTED RESPONSE ===");
    return {
      ok: response.ok,
      status: response.status,
      json: anthropicJson,
      text: JSON.stringify(anthropicJson),
      contentType: "application/json",
      headers: response.headers,
    };
  }

  return response;
}

/**
 * Convert Anthropic messages to Gemini format
 */
function convertAnthropicToGemini(messages, system) {
  const contents = [];

  // Add system as first user message if present
  // Also add Gemini-specific tool usage instructions
  const geminiToolInstructions = `
IMPORTANT TOOL USAGE RULES:
- To create or write files, use the Write tool with file_path and content parameters. Do NOT use Bash echo.
- To read files, use the Read tool. Do NOT use Bash cat.
- To search for files, use the Glob tool. Do NOT use Bash find.
- To search file contents, use the Grep tool. Do NOT use Bash grep.
- Always use the specific tool designed for the task.
- When you want to call a tool, use the function calling mechanism, not text output.
`;

  if (system) {
    const systemText = Array.isArray(system)
      ? system.map(s => s.text || s).join("\n")
      : system;
    contents.push({
      role: "user",
      parts: [{ text: `[System Instructions]\n${systemText}\n\n${geminiToolInstructions}` }]
    });
    contents.push({
      role: "model",
      parts: [{ text: "I understand. I will follow these instructions and use the proper tools." }]
    });
  } else {
    // Even without system, add tool instructions
    contents.push({
      role: "user",
      parts: [{ text: `[System Instructions]\n${geminiToolInstructions}` }]
    });
    contents.push({
      role: "model",
      parts: [{ text: "I understand. I will use the proper tools." }]
    });
  }

  for (const msg of messages) {
    // Map roles: user → user, assistant → model
    const role = msg.role === "assistant" ? "model" : "user";
    const parts = [];

    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === "text") {
          parts.push({ text: block.text });
        } else if (block.type === "image" && block.source?.type === "base64" && block.source?.data) {
          parts.push({
            inlineData: {
              mimeType: block.source.media_type || "image/jpeg",
              data: block.source.data,
            },
          });
        } else if (block.type === "image" && block.source?.type === "url" && block.source?.url) {
          parts.push({ text: `[Image URL: ${block.source.url}]` });
        } else if ((block.type === "image_url" || block.type === "input_image") && block.image_url?.url) {
          const url = block.image_url.url;
          const dataMatch = String(url).match(/^data:(image\/[^;]+);base64,(.+)$/);
          if (dataMatch) {
            parts.push({ inlineData: { mimeType: dataMatch[1], data: dataMatch[2] } });
          } else {
            parts.push({ text: `[Image URL: ${url}]` });
          }
        } else if (block.image_url?.url) {
          const url = block.image_url.url;
          const dataMatch = String(url).match(/^data:(image\/[^;]+);base64,(.+)$/);
          if (dataMatch) {
            parts.push({ inlineData: { mimeType: dataMatch[1], data: dataMatch[2] } });
          } else {
            parts.push({ text: `[Image URL: ${url}]` });
          }
        } else if (block.inlineData?.data) {
          parts.push({ inlineData: block.inlineData });
        } else if (block.type === "tool_use") {
          // Assistant's tool call
          parts.push({
            functionCall: {
              name: block.name,
              args: block.input || {}
            }
          });
        } else if (block.type === "tool_result") {
          // Tool result - add as function response
          parts.push({
            functionResponse: {
              name: block.tool_use_id || "unknown",
              response: {
                result: typeof block.content === "string" ? block.content : JSON.stringify(block.content)
              }
            }
          });
        }
      }
    } else if (typeof msg.content === "string") {
      parts.push({ text: msg.content });
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  return contents;
}

/**
 * Convert Gemini response to Anthropic format
 */
function convertGeminiToAnthropic(response, requestedModel) {
  const candidate = response.candidates?.[0];
  if (!candidate) {
    return {
      id: `msg_${Date.now()}`,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "" }],
      model: requestedModel,
      stop_reason: "end_turn",
      usage: { input_tokens: 0, output_tokens: 0 }
    };
  }

  const content = [];
  const parts = candidate.content?.parts || [];

  for (const part of parts) {
    if (part.text) {
      content.push({ type: "text", text: part.text });
    } else if (part.functionCall) {
      content.push({
        type: "tool_use",
        id: `toolu_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name: part.functionCall.name,
        input: part.functionCall.args || {}
      });
    }
  }

  if (content.length === 0) {
    content.push({ type: "text", text: "" });
  }

  let stopReason = "end_turn";
  if (content.some(c => c.type === "tool_use")) {
    stopReason = "tool_use";
  } else if (candidate.finishReason === "MAX_TOKENS") {
    stopReason = "max_tokens";
  }

  return {
    id: `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    content,
    model: requestedModel,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: response.usageMetadata?.promptTokenCount || 0,
      output_tokens: response.usageMetadata?.candidatesTokenCount || 0,
    }
  };
}

async function invokeCodex(body, _incomingHeaders = {}) {
  const { getCodexProcess } = require("./codex-process");
  const { convertAnthropicToCodexPrompt, convertCodexResponseToAnthropic } = require("./codex-utils");

  const codex = getCodexProcess();
  await codex.ensureRunning();

  const model = body._tierModel || config.codex?.model || "gpt-5.3-codex";
  const { prompt, systemContext } = convertAnthropicToCodexPrompt(body);

  if (!prompt) {
    throw new Error("Codex: no prompt content to send");
  }

  const threadParams = { model };
  if (systemContext) {
    threadParams.instructions = systemContext;
  }
  const threadResult = await codex.sendRequest("thread/start", threadParams);
  const threadId = threadResult?.threadId || threadResult?.id;

  if (!threadId) {
    throw new Error("Codex: thread/start did not return a threadId");
  }

  logger.debug({ threadId, model, promptLength: prompt.length }, "[Codex] Thread started");

  const turnResult = await codex.sendTurn(threadId, prompt, model);

  logger.debug({
    threadId,
    responseLength: turnResult.text?.length || 0,
  }, "[Codex] Turn completed");

  const anthropicJson = convertCodexResponseToAnthropic(turnResult, model);

  return {
    ok: true,
    status: 200,
    json: anthropicJson,
    text: JSON.stringify(anthropicJson),
    contentType: "application/json",
  };
}

async function invokeCursor(body, _incomingHeaders = {}) {
  const cursorUtils = require("./cursor-utils");

  if (config.cursor?.enabled === false) {
    throw new Error("Cursor provider is disabled (set CURSOR_ENABLED=true to use cursor: tiers)");
  }

  const model = body._tierModel || config.cursor?.model || cursorUtils.DEFAULT_MODEL;
  const { prompt, systemContext } = cursorUtils.convertAnthropicToCursorPrompt(body);

  if (!prompt) {
    throw new Error("Cursor: no prompt content to send");
  }

  const fullPrompt = systemContext ? `System context:\n${systemContext}\n\nUser request:\n${prompt}` : prompt;
  const binaryPath = cursorUtils.getBinaryPath(config.cursor);
  const baseTimeoutMs = config.cursor?.timeout || cursorUtils.DEFAULT_TIMEOUT_MS;
  const workspace = body._workspace || null;

  // Streaming (Phase 3, 2026-09-27): synthesize an OpenAI SSE stream from
  // ACP session/update deltas. "cursor" is registered in
  // DEFAULT_OPENAI_SSE_PROVIDERS, so the orchestrator either transforms this
  // to Anthropic SSE (badge injection included) or passes it through to
  // OpenAI-surface clients. The legacy spawn fallback emits no deltas — its
  // full text arrives as one chunk at the end, which is still a valid
  // stream. Errors after SSE has started cannot re-enter tier fallback (the
  // 200 is already committed) — same semantics as every streaming provider.
  if (body.stream === true) {
    const { PassThrough } = require("node:stream");
    const stream = new PassThrough();
    const chunkId = `chatcmpl-cursor-${Date.now()}`;
    let deltasSent = false;
    const writeChunk = (delta, finishReason = null) => {
      stream.write(`data: ${JSON.stringify({
        id: chunkId,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`);
    };
    writeChunk({ role: "assistant" });
    // SSE comment keep-alive: harmless to parsers, keeps idle-timeout-prone
    // clients on passthrough surfaces alive during silent gaps.
    const keepAlive = setInterval(() => { try { stream.write(": ka\n\n"); } catch { /* stream gone */ } }, 15000);
    keepAlive.unref?.();
    cursorUtils.runCursorAgent({
      prompt: fullPrompt,
      resumePrompt: cursorUtils.latestUserTurnPrompt(body),
      sessionKey: cursorUtils.deriveSessionKey(body),
      model,
      baseTimeoutMs,
      binaryPath,
      workspace,
      onDelta: (text, kind) => {
        deltasSent = true;
        if (kind === "thought") {
          writeChunk({ reasoning_content: text });
        } else if (kind === "tool") {
          // Visible in EVERY client (Cursor chat ignores reasoning_content),
          // badge-styled so stripLynkrBadges removes it from resubmitted
          // history — narration renders once and never re-enters context.
          writeChunk({ content: `\n\n*[Lynkr] ${String(text).replace(/[*\n]+/g, " ").trim()}*\n\n` });
        } else {
          writeChunk({ content: text });
        }
      },
    }).then((run) => {
      clearInterval(keepAlive);
      if (!deltasSent && run.text) writeChunk({ content: run.text });
      writeChunk({}, "stop");
      stream.write("data: [DONE]\n\n");
      stream.end();
    }).catch((err) => {
      clearInterval(keepAlive);
      logger.warn({ err: err.message }, "[Cursor] streaming serve failed mid-flight");
      writeChunk({ content: `\n[cursor provider error: ${String(err.message || err).slice(0, 200)}]` }, "stop");
      stream.write("data: [DONE]\n\n");
      stream.end();
    });
    return { ok: true, status: 200, stream, contentType: "text/event-stream", headers: {} };
  }

  let run;
  try {
    run = await cursorUtils.runCursorAgent({
      prompt: fullPrompt,
      resumePrompt: cursorUtils.latestUserTurnPrompt(body),
      sessionKey: cursorUtils.deriveSessionKey(body),
      model,
      baseTimeoutMs,
      binaryPath,
      workspace,
    });
  } catch (err) {
    // classifyCursorError already attached the honest cause (timeout vs
    // auth vs missing binary) — no blanket subscription hint here.
    throw new Error(`Cursor CLI failed: ${err.message || err}`);
  }

  if (!run.text) {
    throw new Error("Cursor: empty response from cursor-agent");
  }

  const anthropicJson = cursorUtils.convertCursorResponseToAnthropic(run.text, model, run.usage, run.thinking);

  return {
    ok: true,
    status: 200,
    json: anthropicJson,
    text: JSON.stringify(anthropicJson),
    contentType: "application/json",
  };
}

/**
 * Compute request cost in USD from model pricing × token usage.
 * Registry returns per-1M-token prices ({ input, output }); returns null when
 * pricing is unknown so we don't record misleading zeros.
 */
const _unknownCostWarned = new Set();
function computeCostUsd(model, inputTokens, outputTokens) {
  try {
    const { getModelRegistrySync } = require("../routing/model-registry");
    const reg = getModelRegistrySync && getModelRegistrySync();
    const cost = reg?.getCost?.(model);
    if (!cost) return null;
    // Unknown model → record null (not a fabricated default), warn once so the
    // gap is visible and can be fixed via MODEL_PRICE_OVERRIDES.
    if (cost.unknown) {
      if (model && !_unknownCostWarned.has(model)) {
        _unknownCostWarned.add(model);
        logger.warn({ model }, "[Cost] No pricing for model — recording cost_usd=null. Set MODEL_PRICE_OVERRIDES to fix.");
      }
      return null;
    }
    if (cost.input == null && cost.output == null) return null;
    const inUsd = ((inputTokens || 0) / 1e6) * (cost.input || 0);
    const outUsd = ((outputTokens || 0) / 1e6) * (cost.output || 0);
    return Number((inUsd + outUsd).toFixed(6));
  } catch {
    return null;
  }
}

// Telemetry prompt/response text is always captured (truncated) to build the
// routing ML training corpus. Stored locally in .lynkr/telemetry.db only.
const TELEMETRY_TEXT_MAXLEN = 2000;

/** Flatten the latest user message to plain text (for telemetry capture). */
function captureRequestText(body) {
  const messages = body?.messages;
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    let text = "";
    if (typeof m.content === "string") text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content.filter((b) => b?.type === "text").map((b) => b.text || "").join(" ");
    }
    if (text) return text.slice(0, TELEMETRY_TEXT_MAXLEN);
  }
  return null;
}

/** Flatten an Anthropic response's text blocks to plain text (for telemetry). */
function captureResponseText(resultJson) {
  const content = resultJson?.content;
  if (!Array.isArray(content)) return null;
  const text = content.filter((b) => b?.type === "text").map((b) => b.text || "").join(" ");
  return text ? text.slice(0, TELEMETRY_TEXT_MAXLEN) : null;
}

// Strip prior-turn Lynkr routing badges from assistant content[]. The badge
// is injected into the response stream as a content block (see router.js paths
// near lines 213, 1078, 1264, 1402) so the TUI renders it. Claude Code persists
// content[] into the session transcript and resubmits it as conversation
// history on each subsequent request, so without this strip the badge text
// dominates the model's view of its own prior turns — which breaks M2.5's
// interleaved-thinking continuity (HF model card requires preserved <think>
// blocks across turns; resubmitted badges replace them and Tau²/BrowseComp
// scores collapse). Render-side injection stays untouched; this only sanitises
// what we forward upstream.
// Matches a Lynkr badge string anchored at the start, e.g.
//   "*[Lynkr] SIMPLE → minimax-m2.5:cloud (ollama) · score 21*\n\n\n"
// The badge format never contains an inner `*` until the closing one, so a
// non-greedy lazy match is unnecessary — match up to (and including) the
// closing `*` plus trailing whitespace.
const LYNKR_BADGE_PREFIX_RE = /^\*\[Lynkr\][^*\n]*\*\s*/;
// Mid-message badge LINES (tool narration, 2026-09-27) — strip anywhere in
// assistant content, swallowing surrounding blank lines so paragraphs reflow.
const LYNKR_BADGE_LINE_RE = /\n{0,2}\*\[Lynkr\][^*\n]*\*[ \t]*(?=\n|$)/g;

function _stripBadgeText(text) {
  return text.replace(LYNKR_BADGE_PREFIX_RE, "").replace(LYNKR_BADGE_LINE_RE, "");
}

function stripLynkrBadges(messages) {
  if (!Array.isArray(messages)) return messages;
  let mutated = false;
  const out = messages.map((msg) => {
    if (msg?.role !== 'assistant') return msg;

    // String content variant — assistant.content is a bare string. This is
    // what the orchestrator's OpenAI-format response branch produces, and
    // it's where badges actually leak in the Ollama agent loop.
    if (typeof msg.content === 'string') {
      const stripped = _stripBadgeText(msg.content);
      if (stripped === msg.content) return msg;
      mutated = true;
      // Badge-only content must not become an empty string — Anthropic
      // rejects empty assistant content (this is the interrupted-response
      // continuation case, where the partial text WAS just the badge).
      return { ...msg, content: stripped.trim() ? stripped : '…' };
    }

    // Array content variant — Anthropic-format responses keep content as an
    // array of blocks. Strip the badge PREFIX from matching blocks rather
    // than dropping whole blocks: clients that merge text blocks on replay
    // produce "badge + real answer" in ONE block, and dropping it would
    // silently delete the model's actual reply from history. A block that
    // was badge-only disappears entirely.
    if (Array.isArray(msg.content)) {
      let changed = false;
      const rebuilt = [];
      for (const b of msg.content) {
        if (b?.type === 'text' && typeof b.text === 'string' && _stripBadgeText(b.text) !== b.text) {
          changed = true;
          const strippedText = _stripBadgeText(b.text);
          if (strippedText.trim()) rebuilt.push({ ...b, text: strippedText });
          // badge-only block → drop
        } else {
          rebuilt.push(b);
        }
      }
      if (!changed) return msg;
      mutated = true;
      // Anthropic rejects BOTH empty content[] and empty-string text blocks
      // (min length 1) — the previous `text: ''` placeholder 400'd upstream
      // on interrupted-response continuations where the partial assistant
      // text was just the badge. Use a visible-but-benign ellipsis.
      return { ...msg, content: rebuilt.length ? rebuilt : [{ type: 'text', text: '…' }] };
    }

    return msg;
  });
  return mutated ? out : messages;
}

// Single source of truth for provider dispatch. Both the initial call and the
// fallback ladder MUST route through invokeProvider — the previous duplicated
// if/else chains drifted (the fallback chain was missing ollama, bedrock,
// lmstudio and codex), and unknown providers silently dialed databricks,
// which under tier routing is a deliberate dead number (see .env note about
// the 2026-07-07 self-loop incident). Add new providers HERE, nowhere else;
// the registry-coverage unit test fails if this map and
// SUPPORTED_MODEL_PROVIDERS fall out of sync.
const PROVIDER_INVOKERS = {
  "azure-openai": invokeAzureOpenAI,
  "azure-anthropic": invokeAzureAnthropic,
  ollama: invokeOllama,
  openrouter: invokeOpenRouter,
  edenai: invokeEdenAI,
  openai: invokeOpenAI,
  atlas: invokeAtlas,
  cheaperinference: invokeCheaperInference,
  atmorouter: invokeAtmoRouter,
  runcrate: invokeRuncrate,
  openscale: invokeOpenScale,
  standardcompute: invokeStandardCompute,
  atlara: invokeAtlara,
  bf16: invokeBF16,
  anubisrouter: invokeAnubisRouter,
  llamacpp: invokeLlamaCpp,
  lmstudio: invokeLMStudio,
  bedrock: invokeBedrock,
  zai: invokeZai,
  vertex: invokeVertex,
  moonshot: invokeMoonshot,
  codex: invokeCodex,
  cursor: invokeCursor,
  baidu: invokeBaidu,
  fireworks: invokeFireworks,
  orcarouter: invokeOrcaRouter,
};

async function invokeProvider(provider, body, incomingHeaders) {
  const invoke = PROVIDER_INVOKERS[provider];
  if (!invoke) {
    // databricks itself, or an unknown name. Loud, not silent: under tier
    // routing this path used to swallow misconfigured providers.
    if (provider !== "databricks") {
      logger.warn({ provider }, "No invoker registered for provider — defaulting to databricks");
    }
    return invokeDatabricks(body, incomingHeaders);
  }
  const res = await invoke(body, incomingHeaders);
  try {
    const wanted = body?._tierModel ? String(body._tierModel).split("/").pop().toLowerCase() : null;
    const _rawServed = res?.json?._providerModel || res?.json?.model;
    const served = _rawServed ? String(_rawServed).split("/").pop().toLowerCase() : null;
    if (wanted && served && served !== wanted && !served.startsWith(wanted) && !wanted.startsWith(served)) {
      logger.warn({ provider, requested: body._tierModel, served: _rawServed }, "[ModelCheck] provider served a DIFFERENT model than requested");
    }
  } catch { /* never block */ }
  return res;
}


async function invokeModel(body, options = {}) {
  const { determineProviderSmart, isFallbackEnabled, getFallbackProvider } = require("./routing");
  const metricsCollector = getMetricsCollector();
  const registry = getCircuitBreakerRegistry();
  const healthTracker = getHealthTracker();

  // Extract incoming headers for OAuth passthrough
  const incomingHeaders = options.headers || {};

  // Sanitise inbound history before any provider sees it. See stripLynkrBadges
  // comment for the M2.5-collapse rationale. Safe for all providers — the badge
  // is never legitimate prior-turn content.
  if (Array.isArray(body?.messages)) {
    body = { ...body, messages: stripLynkrBadges(body.messages) };
  }

  // Determine provider via async tier routing
  // Thread workspace for code-graph integration (from X-Lynkr-Workspace header or body._workspace)
  const workspace = body._workspace || options.workspace || null;
  const tenantPolicy = body._tenantPolicy || options.tenantPolicy || null;
  const routingResult = options.forceProvider
    ? {
        // Forced path (OAuth intent + subscription): the actual decision was
        // made upstream in api/router.js. Reconstitute the shape from
        // req.body so WS0 telemetry columns (tier, base_tier,
        // escalation_source, pinned, switch_reason) survive the hop.
        provider: options.forceProvider,
        model: body._tierModel ?? null,
        tier: body._tierName ?? null,
        method: body._forcedMethod || 'forced',
        base_tier: body._baseTier ?? null,
        escalation_source: body._escalationSource ?? null,
        pinned: body._pinnedRoute ? true : false,
        switch_reason: body._switchReason ?? null,
        // TaskBand stamp for the continuation telemetry columns
        // (telemetry.taskbandFields reads routingResult.taskband).
        taskband: body._taskband ?? null,
        // Jev verdict (telemetry.jevFields reads routingResult.jev).
        jev: body._jev ?? null,
        engine: body._engine ?? null,
        prev_outcome: body._prevOutcome ?? null,
        gate: body._gate ?? null,
        // WS4 — off-policy evaluation from telemetry alone requires
        // propensity + candidates on every row. Deterministic default is
        // 1.0 with a single-entry candidate list matching the served pair.
        propensity: body._propensity ?? 1.0,
        candidates: body._candidates ?? [{ provider: options.forceProvider, model: body._tierModel ?? null }],
        // WS5 — feedback loop. Forward the bandit context vector so
        // bandit.update fires with the same features the arm was scored on,
        // and the query embedding so conclusive-quality outcomes grow the
        // kNN index without paying for a second embedding call.
        _banditContext: body._banditContext ?? null,
        _queryEmbedding: body._queryEmbedding ?? null,
        _queryText: body._queryText ?? null,
      }
    : await determineProviderSmart(body, { workspace, tenantPolicy });
  // Canonicalize the provider name ONCE. Tier configs write z.ai as "z-ai";
  // every dispatch case, breaker, and health key below uses "zai". Without
  // this the dispatch chain falls through to the Databricks default — whose
  // base is a deliberate fail-fast dummy port in tier-routing setups — so
  // every "z-ai" tier request died with fetch's bad-port blocklist while
  // z.ai itself was perfectly healthy (live incident 2026-07-21/22).
  const initialProvider = routingResult.provider === "z-ai" ? "zai" : routingResult.provider;
  const tierSelectedModel = routingResult.model;

  // Inject tier-selected model into body so provider functions can use it
  if (tierSelectedModel) {
    body._tierModel = tierSelectedModel;
  }

  // Inject provider-side prompt caching (cache_control breakpoints)
  // Reduces input token cost by up to 90% and latency by up to 80%
  const { injectPromptCaching } = require('./prompt-cache-injection');
  injectPromptCaching(body, initialProvider);

  // Always-on markdown formatting guard. Stops formatting-weak backends
  // (Moonshot/Kimi, Ollama, etc.) from emitting mangled ASCII box-drawing
  // "diagrams". Keyed off the routing-resolved provider/model; skipped for
  // Claude-family backends which already format cleanly.
  const { injectFormatGuard } = require('../context/output-format-guard');
  injectFormatGuard(body, { provider: initialProvider, model: tierSelectedModel });

  // Build routing decision object for response headers
  const routingDecision = {
    provider: initialProvider,
    tier: routingResult.tier || null,
    model: tierSelectedModel || null,
    score: routingResult.score,
    threshold: routingResult.threshold,
    mode: routingResult.mode,
    reason: routingResult.reason,
    method: routingResult.method || 'static',
  };

  logger.debug({
    initialProvider,
    tierSelectedModel,
    tier: routingResult.tier,
    fallbackEnabled: isFallbackEnabled(),
    toolCount: Array.isArray(body?.tools) ? body.tools.length : 0,
    score: routingResult.score,
    reason: routingResult.reason,
    method: routingResult.method,
  }, "Provider routing decision");

  // Phase 3.3 — small-first cascade (LYNKR_CASCADE_ENABLED=true to opt in).
  // _cascadeInner prevents recursive cascade when invokeModel is called from inside.
  if (!options._cascadeInner) {
    const cascadeModule = require('../routing/cascade');
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (cascadeModule.shouldCascade({
      tier: routingDecision.tier,
      streaming: !!body.stream,
      hasTools,
    })) {
      try {
        const { getModelTierSelector } = require('../routing/model-tiers');
        const simpleSelection = getModelTierSelector().selectModel('SIMPLE', null);
        const cascadeResult = await cascadeModule.run({
          payload: body,
          smallModel: simpleSelection,
          bigModel: { provider: initialProvider, model: tierSelectedModel },
          invoke: async (provider, model, payload) => {
            const cloned = { ...payload };
            if (model) cloned._tierModel = model;
            const resp = await invokeModel(cloned, { forceProvider: provider, _cascadeInner: true });
            return resp.json; // confidence-scorer needs response body (.content)
          },
          taskType: body._taskType || routingResult.reason || 'reasoning',
          threshold: 0.85,
        });
        logger.debug({
          accepted: cascadeResult.cascadeStats.accepted,
          usedModel: cascadeResult.usedModel,
          totalMs: cascadeResult.cascadeStats.totalLatency,
        }, '[Cascade] Result');
        return {
          ok: true,
          status: 200,
          json: cascadeResult.response,
          stream: null,
          routingDecision: { ...routingDecision, cascadeStats: cascadeResult.cascadeStats, usedModel: cascadeResult.usedModel },
        };
      } catch (err) {
        logger.debug({ err: err.message }, '[Cascade] Failed, falling through to normal routing');
      }
    }
  }

  metricsCollector.recordProviderRouting(initialProvider);

  const breaker = registry.get(initialProvider, {
    failureThreshold: 5,
    successThreshold: 2,
    timeout: 60000,
  });

  let retries = 0;
  const startTime = Date.now();

  healthTracker.recordRequestStart(initialProvider);

  try {
    const result = await breaker.execute(async () => {
      return await invokeProvider(initialProvider, body, incomingHeaders);
    });

    // Grounding check on completion claims (observe mode: telemetry + log).
    // Only runs when the reply claims the task is done; ~25 ms/claim on CPU.
    if (process.env.LYNKR_GROUNDING && process.env.LYNKR_GROUNDING !== 'off' && result?.ok !== false && Array.isArray(result?.json?.content)) {
      try {
        const grounding = require('../routing/grounding');
        const replyText = result.json.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
        if (grounding.extractClaims(replyText).claimsDone) {
          const g = await grounding.check({ replyText, messages: body.messages });
          routingResult.grounding = { verdict: g.verdict, maxContradiction: g.maxContradiction ?? null, reason: g.reason ?? null };
          if (g.verdict === 'contradicted' || g.verdict === 'unverified') {
            logger.info({ provider: initialProvider, model: routingResult.model, verdict: g.verdict, contradiction: g.maxContradiction, pairs: (g.pairs || []).length }, '[Grounding] completion claim not supported by evidence');
          }
        }
      } catch (err) {
        logger.debug({ err: err.message }, '[Grounding] check failed (ignored)');
      }
    }

    const latency = Date.now() - startTime;
    metricsCollector.recordProviderSuccess(initialProvider, latency);
    metricsCollector.recordDatabricksRequest(true, retries);
    healthTracker.recordSuccess(initialProvider, latency);

    // Record latency for routing intelligence
    getLatencyTracker().record(initialProvider, latency);

    const outputTokens = result.json?.usage?.output_tokens || result.json?.usage?.completion_tokens || 0;
    const inputTokens = result.json?.usage?.input_tokens || result.json?.usage?.prompt_tokens || 0;
    if (result.json?.usage) {
      metricsCollector.recordTokens(inputTokens, outputTokens);

      if (initialProvider === "ollama") {
        const savings = estimateCostSavings(inputTokens, outputTokens);
        metricsCollector.recordCostSavings(savings);
      }
    }

    const toolCallsMade = result.json?.content?.filter?.(
      (b) => b.type === "tool_use"
    )?.length || 0;

    let qualityScore = scoreResponseQuality(
      { tier: routingDecision.tier, hasTools: Array.isArray(body?.tools) && body.tools.length > 0 },
      null,
      {
        status_code: 200,
        output_tokens: outputTokens,
        tool_calls_made: toolCallsMade,
        was_fallback: false,
        retry_count: retries,
        error_type: null,
        latency_ms: latency,
      }
    );

    // WS6 — cascade verification. Only cheap-tier answers are judged, only
    // on top-level calls (never re-verify an escalated attempt), only when
    // opted in. A verify-fail overrides the heuristic quality score so the
    // telemetry row and the WS5 feedback loop record the attempt as the
    // hard negative it is (kNN learns "questions like this outgrow the
    // cheap tier"), then the request escalates below.
    let cascadeVerify = null;
    if (
      process.env.LYNKR_CASCADE_VERIFY === 'true' &&
      !options._cascadeVerifyInner &&
      (routingDecision.tier === 'SIMPLE' || routingDecision.tier === 'MEDIUM')
    ) {
      const { verify } = require('../routing/verifier');
      cascadeVerify = verify({ payload: body, responseBody: result.json });
      if (cascadeVerify.verdict === 'fail') {
        qualityScore = Math.min(qualityScore ?? 100, 20);
      }
    }

    // Record routing telemetry (non-blocking)
    telemetry.record({
      request_id: crypto.randomUUID(),
      session_id: body._sessionId || null,
      timestamp: Date.now(),
      complexity_score: routingResult.score ?? null,
      tier: routingDecision.tier,
      agentic_type: routingResult.agenticResult?.agentType || null,
      tool_count: Array.isArray(body?.tools) ? body.tools.length : 0,
      input_tokens: inputTokens || null,
      message_count: Array.isArray(body?.messages) ? body.messages.length : 0,
      request_type: routingResult.analysis?.requestType || null,
      provider: initialProvider,
      model: routingDecision.model ?? body._tierModel ?? null,
      routing_method: routingDecision.method,
      was_fallback: false,
      output_tokens: outputTokens || null,
      latency_ms: latency,
      status_code: 200,
      error_type: null,
      tool_calls_made: toolCallsMade,
      retry_count: retries,
      circuit_breaker_state: breaker.state,
      quality_score: qualityScore,
      tokens_per_second: outputTokens && latency > 0 ? outputTokens / (latency / 1000) : null,
      cost_usd: computeCostUsd(routingDecision.model || body._tierModel, inputTokens, outputTokens),
      request_text: captureRequestText(body),
      response_text: captureResponseText(result.json),
      base_tier: routingResult.base_tier ?? null,
      escalation_source: routingResult.escalation_source ?? null,
      propensity: routingResult.propensity ?? null,
      context: routingResult._banditContext ?? null,
      candidates: routingResult.candidates ?? null,
      pinned: routingResult.pinned ? 1 : 0,
      switch_reason: routingResult.switch_reason ?? null,
      ...telemetry.jevFields(routingResult),
      ...telemetry.engineFields(routingResult),
      ...telemetry.taskbandFields(routingResult),
      cache_decision: routingResult._cacheDecision ?? null,
      cache_read_tokens: result.json?.usage?.cache_read_input_tokens ?? null,
      cache_creation_tokens: result.json?.usage?.cache_creation_input_tokens ?? null,
    });

    // WS5.4 — feedback loop (success path).
    recordFeedbackOutcome({
      routingResult,
      body,
      outcome: {
        qualityScore,
        costUsd: computeCostUsd(routingDecision.model || body._tierModel, inputTokens, outputTokens),
        latencyMs: latency,
        statusCode: 200,
        errorType: null,
        wasFallback: false,
      },
    });

    // WS6 — cascade escalation: the cheap answer failed verification, so
    // discard it and climb the tier ladder (upward candidates only). If
    // every escalation attempt fails, serve the original cheap answer —
    // the cascade must never make things worse than no cascade.
    if (cascadeVerify?.verdict === 'fail') {
      logger.info({
        tier: routingDecision.tier,
        model: routingDecision.model,
        reasons: cascadeVerify.reasons,
      }, '[Cascade] Cheap-tier answer failed verification — escalating');
      try {
        const { getFallbackChain } = require('../routing/tier-fallback');
        const upward = getFallbackChain(routingDecision.tier).filter((c) => c.direction === 'up');
        for (const cand of upward) {
          try {
            const attempt = await invokeModel(
              { ...body, _tierModel: cand.model },
              {
                forceProvider: cand.provider,
                _cascadeVerifyInner: true,
                _cascadeInner: true,
                disableFallback: true,
                workspace,
                tenantPolicy,
                headers: incomingHeaders,
              }
            );
            logger.info({
              from: `${routingDecision.tier}:${routingDecision.model}`,
              to: `${cand.tier}:${cand.model}`,
            }, '[Cascade] Escalated answer served');
            return {
              ...attempt,
              actualProvider: cand.provider,
              routingDecision: {
                ...routingDecision,
                provider: cand.provider,
                model: cand.model,
                servedTier: cand.tier,
                method: (routingDecision.method || '') + '+verify_escalated',
                cascade: { failedTier: routingDecision.tier, reasons: cascadeVerify.reasons },
              },
            };
          } catch (innerErr) {
            logger.warn({ to: cand.provider, error: innerErr.message }, '[Cascade] Escalation candidate failed, trying next');
          }
        }
      } catch (err) {
        logger.debug({ err: err.message }, '[Cascade] Escalation setup failed — serving original answer');
      }
      // All escalations failed → fall through to the original cheap answer.
    }

    return {
      ...result,
      actualProvider: initialProvider,
      routingDecision,
    };

  } catch (err) {
    const failLatency = Date.now() - startTime;
    metricsCollector.recordProviderFailure(initialProvider);
    healthTracker.recordFailure(initialProvider, err, err.status);
    getLatencyTracker().record(initialProvider, routingDecision?.model, failLatency);

    // Accumulate every provider failure for this request so the terminal
    // error can tell the client WHY nothing answered (quota exhausted vs
    // context overflow vs dead config) instead of only the last rung's
    // error. Rendered by the SSE writer when the whole chain fails.
    const failureTrail = [
      `${initialProvider}${routingDecision?.model ? ` (${routingDecision.model})` : ""}: ${err.status ? `HTTP ${err.status} — ` : ""}${err.message}`,
    ];

    // undici wraps every network failure as "TypeError: fetch failed" — the
    // actionable detail (ENOTFOUND vs ECONNRESET vs ETIMEDOUT vs TLS) lives
    // in err.cause. Without this line the z-ai breaker trips on repeated
    // "fetch failed" with nothing to diagnose (live incidents 2026-07-21/22:
    // ~5ms failures from a long-lived process while fresh processes succeed).
    logger.warn({
      provider: initialProvider,
      model: routingDecision?.model ?? null,
      error: err.message,
      causeCode: err.cause?.code ?? null,
      causeMessage: err.cause?.message ?? null,
      causeErrors: Array.isArray(err.cause?.errors) ? err.cause.errors.map((e) => e.code || e.message).slice(0, 4) : null,
      failLatencyMs: failLatency,
    }, "Provider invocation failed");

    // Tier-aware escalate-then-demote fallback (TIER_FALLBACK_ENABLED).
    // On failure, try a MORE capable tier first (climb toward REASONING); only
    // if every higher tier is unavailable do we fall downward to SIMPLE/local.
    // Runs before the flat global fallback below and is never silent.
    if (config.tierFallback?.enabled && !options._tierFallbackInner && routingDecision.tier) {
      const { getFallbackChain } = require("../routing/tier-fallback");
      const chain = getFallbackChain(routingDecision.tier);
      for (const cand of chain) {
        try {
          logger.warn({
            fromTier: routingDecision.tier,
            fromProvider: initialProvider,
            toTier: cand.tier,
            toProvider: cand.provider,
            toModel: cand.model,
            direction: cand.direction,
          }, "[TierFallback] Primary tier failed — attempting tier fallback");

          const attempt = await invokeModel(
            { ...body, _tierModel: cand.model },
            {
              forceProvider: cand.provider,
              _tierFallbackInner: true,
              disableFallback: true,
              _cascadeInner: true,
              workspace,
              tenantPolicy,
              // Forward the client's headers: azure-anthropic in wrap mode
              // authenticates with the incoming OAuth Bearer token, so a
              // fallback attempt without headers is guaranteed to fail with
              // "requires authentication".
              headers: incomingHeaders,
            }
          );

          // A candidate that answers with an error is a FAILED candidate,
          // not a serve. Provider clients return {ok:false} on 4xx instead
          // of throwing, and serving that here hands the client a 401/403
          // while healthier rungs below never get tried (live incident
          // 2026-07-21: Codex request served azure-anthropic's 401 while
          // llamacpp sat idle one rung down).
          if (attempt?.ok === false) {
            logger.warn({
              toProvider: cand.provider,
              status: attempt.status,
              error: attempt.json?.error?.message || attempt.text?.slice(0, 120) || null,
            }, "[TierFallback] Candidate answered with an error response, trying next");
            failureTrail.push(`${cand.provider} (${cand.model}): HTTP ${attempt.status} — ${attempt.json?.error?.message || attempt.text?.slice(0, 120) || "error response"}`);
            continue;
          }

          metricsCollector.recordFallbackAttempt(initialProvider, cand.provider, "tier_fallback");
          logger.warn({
            servedTier: cand.tier,
            servedProvider: cand.provider,
            fromTier: routingDecision.tier,
            direction: cand.direction,
          }, "[TierFallback] Served by tier fallback");

          return {
            ...attempt,
            actualProvider: cand.provider,
            routingDecision: {
              ...routingDecision,
              provider: cand.provider,
              model: cand.model,
              servedTier: cand.tier,
              fromTier: routingDecision.tier,
              fallback: true,
              fallbackDirection: cand.direction,
              method: "tier_fallback",
            },
          };
        } catch (innerErr) {
          logger.warn(
            { toProvider: cand.provider, error: innerErr.message },
            "[TierFallback] Candidate failed, trying next"
          );
          failureTrail.push(`${cand.provider} (${cand.model}): ${innerErr.message}`);
        }
      }
      logger.warn(
        { fromTier: routingDecision.tier },
        "[TierFallback] All tier candidates exhausted — falling through"
      );
    }

    // Check if we should fallback (any provider can fall back, not just ollama)
    const shouldFallback =
      isFallbackEnabled() &&
      initialProvider !== getFallbackProvider() &&
      !options.disableFallback;

    if (!shouldFallback) {
      metricsCollector.recordDatabricksRequest(false, retries);

      const failQualityScore = scoreResponseQuality(
        { tier: routingDecision.tier, hasTools: Array.isArray(body?.tools) && body.tools.length > 0 },
        null,
        { error_type: err.code || err.name, was_fallback: false, retry_count: retries, latency_ms: failLatency }
      );

      telemetry.record({
        request_id: crypto.randomUUID(),
        session_id: body._sessionId || null,
        timestamp: Date.now(),
        complexity_score: routingResult.score ?? null,
        tier: routingDecision.tier,
        agentic_type: routingResult.agenticResult?.agentType || null,
        tool_count: Array.isArray(body?.tools) ? body.tools.length : 0,
        input_tokens: null,
        message_count: Array.isArray(body?.messages) ? body.messages.length : 0,
        request_type: routingResult.analysis?.requestType || null,
        provider: initialProvider,
        model: routingDecision.model ?? body._tierModel ?? null,
        routing_method: routingDecision.method,
        was_fallback: false,
        latency_ms: failLatency,
        status_code: err.status || null,
        error_type: err.code || err.name || "unknown",
        quality_score: failQualityScore,
        base_tier: routingResult.base_tier ?? null,
        escalation_source: routingResult.escalation_source ?? null,
        propensity: routingResult.propensity ?? null,
      context: routingResult._banditContext ?? null,
        candidates: routingResult.candidates ?? null,
        pinned: routingResult.pinned ? 1 : 0,
        switch_reason: routingResult.switch_reason ?? null,
      ...telemetry.jevFields(routingResult),
      ...telemetry.engineFields(routingResult),
      ...telemetry.taskbandFields(routingResult),
      cache_decision: routingResult._cacheDecision ?? null,
      });

      // WS5.4 — feedback loop (primary-failed, no fallback). Low quality
      // scores are signal too: the bandit's reward drops, and if the
      // outcome is conclusive-negative (≤40) the kNN index learns to
      // steer away from this (query → model) pairing.
      recordFeedbackOutcome({
        routingResult,
        body,
        outcome: {
          qualityScore: failQualityScore,
          costUsd: null,
          latencyMs: failLatency,
          statusCode: err.status || null,
          errorType: err.code || err.name || "unknown",
          wasFallback: false,
        },
      });

      err.lynkrFailureTrail = failureTrail;
      throw err;
    }

    const reason = categorizeFailure(err);
    const fallbackProvider = getFallbackProvider();

    logger.info({
      originalProvider: initialProvider,
      fallbackProvider,
      reason,
      error: err.message,
    }, "Primary provider failed, attempting transparent fallback");

    metricsCollector.recordFallbackAttempt(initialProvider, fallbackProvider, reason);

    healthTracker.recordRequestStart(fallbackProvider);

    try {
      const fallbackBreaker = registry.get(fallbackProvider, {
        failureThreshold: 5,
        successThreshold: 2,
        timeout: 60000,
      });

      const fallbackStart = Date.now();

      // Strip the failed primary's routing stamps before re-dispatch: every
      // provider client prefers body._tierModel over its own configured
      // model, so leaving the failed tier's model on the body makes the
      // fallback provider serve a model it doesn't have — azure-openai
      // treats it as the deployment id and 404s with DeploymentNotFound
      // (live incident 2026-08-19). The fallback provider must fall through
      // to its own configured model.
      const fallbackBody = { ...body };
      delete fallbackBody._tierModel;
      delete fallbackBody._suggestionModeModel;

      const fallbackResult = await fallbackBreaker.execute(async () => {
        return await invokeProvider(fallbackProvider, fallbackBody, incomingHeaders);
      });

      const fallbackLatency = Date.now() - fallbackStart;

      // Provider clients return {ok:false} on 4xx/5xx instead of throwing,
      // so a fallback rung that answered with an error body used to sail
      // through the success path below — logging "Fallback to cloud
      // provider succeeded" and recording status_code:200 telemetry for
      // what was actually a double failure. Treat it as one.
      if (fallbackResult?.ok === false) {
        const fbErrMessage = fallbackResult.json?.error?.message || String(fallbackResult.text || "").slice(0, 120) || "error response";

        metricsCollector.recordFallbackFailure();
        metricsCollector.recordDatabricksRequest(false, retries);
        healthTracker.recordFailure(fallbackProvider, new Error(fbErrMessage), fallbackResult.status);

        logger.warn({
          originalProvider: initialProvider,
          fallbackProvider,
          status: fallbackResult.status,
          error: fbErrMessage,
        }, "Fallback provider answered with an error response");

        // Thread the whole trail into the error payload so the client sees
        // every failure, not just this one (e.g. "moonshot: quota" matters
        // more than "azure: 404").
        failureTrail.push(`${fallbackProvider}: HTTP ${fallbackResult.status} — ${fbErrMessage}`);
        if (fallbackResult.json && typeof fallbackResult.json === "object") {
          fallbackResult.json._lynkr_failure_trail = failureTrail;
        }

        const fbFailLatency = Date.now() - startTime;
        telemetry.record({
          request_id: crypto.randomUUID(),
          session_id: body._sessionId || null,
          timestamp: Date.now(),
          complexity_score: routingResult.score ?? null,
          tier: routingDecision.tier,
          provider: fallbackProvider,
          model: routingDecision.model ?? body._tierModel ?? null,
          routing_method: "fallback",
          was_fallback: true,
          latency_ms: fbFailLatency,
          status_code: fallbackResult.status || null,
          error_type: "fallback_error_response",
          quality_score: 0,
          base_tier: routingResult.base_tier ?? null,
          escalation_source: routingResult.escalation_source ?? null,
          propensity: routingResult.propensity ?? null,
      context: routingResult._banditContext ?? null,
          candidates: routingResult.candidates ?? null,
          pinned: routingResult.pinned ? 1 : 0,
          switch_reason: routingResult.switch_reason ?? null,
      ...telemetry.jevFields(routingResult),
      ...telemetry.engineFields(routingResult),
      ...telemetry.taskbandFields(routingResult),
          cache_decision: routingResult._cacheDecision ?? null,
        });

        // WS5.4 — feedback loop (fallback answered with an error). Same
        // hard-negative signal as a double failure.
        recordFeedbackOutcome({
          routingResult,
          body,
          outcome: {
            qualityScore: 0,
            costUsd: null,
            latencyMs: fbFailLatency,
            statusCode: fallbackResult.status || null,
            errorType: "fallback_error_response",
            wasFallback: true,
          },
        });

        return {
          ...fallbackResult,
          actualProvider: fallbackProvider,
          routingDecision: {
            ...routingDecision,
            provider: fallbackProvider,
            method: 'fallback',
            fallbackReason: reason,
          },
        };
      }

      metricsCollector.recordFallbackSuccess(fallbackLatency);
      metricsCollector.recordDatabricksRequest(true, retries);
      healthTracker.recordSuccess(fallbackProvider, fallbackLatency);

      if (fallbackResult.json?.usage) {
        metricsCollector.recordTokens(
          fallbackResult.json.usage.input_tokens || fallbackResult.json.usage.prompt_tokens || 0,
          fallbackResult.json.usage.output_tokens || fallbackResult.json.usage.completion_tokens || 0
        );
      }

      logger.info({
        originalProvider: initialProvider,
        fallbackProvider,
        fallbackLatency,
        totalLatency: Date.now() - startTime,
      }, "Fallback to cloud provider succeeded");

      getLatencyTracker().record(fallbackProvider, routingDecision?.model, fallbackLatency);

      const fbOutputTokens = fallbackResult.json?.usage?.output_tokens || fallbackResult.json?.usage?.completion_tokens || 0;
      const fbInputTokens = fallbackResult.json?.usage?.input_tokens || fallbackResult.json?.usage?.prompt_tokens || 0;
      const fbToolCalls = fallbackResult.json?.content?.filter?.(
        (b) => b.type === "tool_use"
      )?.length || 0;

      const fbTotalLatency = Date.now() - startTime;
      const fbQualityScore = scoreResponseQuality(
        { tier: routingDecision.tier, hasTools: Array.isArray(body?.tools) && body.tools.length > 0 },
        null,
        { status_code: 200, output_tokens: fbOutputTokens, tool_calls_made: fbToolCalls, was_fallback: true, retry_count: 0, latency_ms: fbTotalLatency }
      );
      const fbCostUsd = computeCostUsd(routingDecision.model || body._tierModel, fbInputTokens, fbOutputTokens);

      telemetry.record({
        request_id: crypto.randomUUID(),
        session_id: body._sessionId || null,
        timestamp: Date.now(),
        complexity_score: routingResult.score ?? null,
        tier: routingDecision.tier,
        agentic_type: routingResult.agenticResult?.agentType || null,
        tool_count: Array.isArray(body?.tools) ? body.tools.length : 0,
        input_tokens: fbInputTokens || null,
        message_count: Array.isArray(body?.messages) ? body.messages.length : 0,
        request_type: routingResult.analysis?.requestType || null,
        provider: fallbackProvider,
        model: routingDecision.model ?? body._tierModel ?? null,
        routing_method: "fallback",
        was_fallback: true,
        output_tokens: fbOutputTokens || null,
        latency_ms: fbTotalLatency,
        status_code: 200,
        error_type: null,
        tool_calls_made: fbToolCalls,
        retry_count: 0,
        quality_score: fbQualityScore,
        tokens_per_second: fbOutputTokens && fallbackLatency > 0 ? fbOutputTokens / (fallbackLatency / 1000) : null,
        cost_usd: fbCostUsd,
        request_text: captureRequestText(body),
        response_text: captureResponseText(fallbackResult.json),
        base_tier: routingResult.base_tier ?? null,
        escalation_source: routingResult.escalation_source ?? null,
        propensity: routingResult.propensity ?? null,
      context: routingResult._banditContext ?? null,
        candidates: routingResult.candidates ?? null,
        pinned: routingResult.pinned ? 1 : 0,
        switch_reason: routingResult.switch_reason ?? null,
      ...telemetry.jevFields(routingResult),
      ...telemetry.engineFields(routingResult),
      ...telemetry.taskbandFields(routingResult),
      cache_decision: routingResult._cacheDecision ?? null,
      cache_read_tokens: fallbackResult.json?.usage?.cache_read_input_tokens ?? null,
      cache_creation_tokens: fallbackResult.json?.usage?.cache_creation_input_tokens ?? null,
      });

      // WS5.4 — feedback loop (fallback success). The served provider
      // isn't the one the router picked, so the bandit reward records the
      // fallback outcome under the original arm — which is the honest
      // signal for future picks of that arm.
      recordFeedbackOutcome({
        routingResult,
        body,
        outcome: {
          qualityScore: fbQualityScore,
          costUsd: fbCostUsd,
          latencyMs: fbTotalLatency,
          statusCode: 200,
          errorType: null,
          wasFallback: true,
        },
      });

      return {
        ...fallbackResult,
        actualProvider: fallbackProvider,
        routingDecision: {
          ...routingDecision,
          provider: fallbackProvider,
          method: 'fallback',
          fallbackReason: reason,
        },
      };

    } catch (fallbackErr) {
      metricsCollector.recordFallbackFailure();
      metricsCollector.recordDatabricksRequest(false, retries);
      healthTracker.recordFailure(fallbackProvider, fallbackErr, fallbackErr.status);

      const dfLatencyMs = Date.now() - startTime;

      telemetry.record({
        request_id: crypto.randomUUID(),
        session_id: body._sessionId || null,
        timestamp: Date.now(),
        complexity_score: routingResult.score ?? null,
        tier: routingDecision.tier,
        provider: fallbackProvider,
        model: routingDecision.model ?? body._tierModel ?? null,
        routing_method: "fallback",
        was_fallback: true,
        latency_ms: dfLatencyMs,
        status_code: fallbackErr.status || null,
        error_type: fallbackErr.code || fallbackErr.name || "double_failure",
        quality_score: 0,
        base_tier: routingResult.base_tier ?? null,
        escalation_source: routingResult.escalation_source ?? null,
        propensity: routingResult.propensity ?? null,
      context: routingResult._banditContext ?? null,
        candidates: routingResult.candidates ?? null,
        pinned: routingResult.pinned ? 1 : 0,
        switch_reason: routingResult.switch_reason ?? null,
      ...telemetry.jevFields(routingResult),
      ...telemetry.engineFields(routingResult),
      ...telemetry.taskbandFields(routingResult),
      cache_decision: routingResult._cacheDecision ?? null,
      });

      // WS5.4 — feedback loop (double failure). quality=0 is a hard
      // negative exemplar; the kNN index will learn to steer away from
      // this arm for similar queries.
      recordFeedbackOutcome({
        routingResult,
        body,
        outcome: {
          qualityScore: 0,
          costUsd: null,
          latencyMs: dfLatencyMs,
          statusCode: fallbackErr.status || null,
          errorType: fallbackErr.code || fallbackErr.name || "double_failure",
          wasFallback: true,
        },
      });

      logger.error({
        originalProvider: initialProvider,
        fallbackProvider,
        originalError: err.message,
        fallbackError: fallbackErr.message,
      }, "Both primary and fallback provider failed");

      // Return fallback error (more actionable than Ollama error)
      failureTrail.push(`${fallbackProvider}: ${fallbackErr.message}`);
      fallbackErr.lynkrFailureTrail = failureTrail;
      throw fallbackErr;
    }
  }
}

/**
 * Categorize failure for metrics
 */
function categorizeFailure(error) {
  if (error.name === "CircuitBreakerError" || error.code === "circuit_breaker_open") {
    return "circuit_breaker";
  }
  if (error.name === "AbortError" || error.code === "ETIMEDOUT") {
    return "timeout";
  }
  if (error.message?.includes("not configured") ||
    error.message?.includes("not available") ||
    error.code === "ECONNREFUSED") {
    return "service_unavailable";
  }
  if (error.message?.includes("tool") || error.message?.includes("function")) {
    return "tool_incompatible";
  }
  if (error.status === 429 || error.code === "RATE_LIMITED") {
    return "rate_limited";
  }
  return "error";
}

/**
 * Estimate cost savings from using Ollama
 */
function estimateCostSavings(inputTokens, outputTokens) {
  // Anthropic Claude Sonnet 4.5 pricing
  const INPUT_COST_PER_1M = 3.00;   // $3 per 1M input tokens
  const OUTPUT_COST_PER_1M = 15.00; // $15 per 1M output tokens

  const inputCost = (inputTokens / 1_000_000) * INPUT_COST_PER_1M;
  const outputCost = (outputTokens / 1_000_000) * OUTPUT_COST_PER_1M;

  return inputCost + outputCost;
}

/**
 * Destroy HTTP agents (for graceful shutdown)
 */
function destroyHttpAgents() {
  try {
    if (httpAgent) {
      httpAgent.destroy();
    }
    if (httpsAgent) {
      httpsAgent.destroy();
    }
    logger.info("HTTP agents destroyed");
  } catch (error) {
    logger.warn({ error }, "Failed to destroy HTTP agents");
  }
}

module.exports = {
  invokeModel,
  toolsDeclined,
  forwardToolChoice,
  computeCostUsd,
  convertOpenAIToAnthropic,
  invokeAzureAnthropic,
  invokeZai,
  invokeOllama,
  invokeMoonshot,
  invokeBaidu,
  invokeFireworks,
  invokeAtlas,
  invokeCheaperInference,
  invokeAtmoRouter,
  invokeRuncrate,
  invokeOpenScale,
  invokeStandardCompute,
  invokeAtlara,
  invokeBF16,
  invokeAnubisRouter,
  invokeOrcaRouter,
  invokeCursor,
  PROVIDER_INVOKERS,
  stripLynkrBadges,
  destroyHttpAgents,
  normalizeBodyForConverse,
  _stripInternalFields,
  _throwIfOllamaError,
};
