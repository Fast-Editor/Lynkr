/**
 * OpenAI ↔ Anthropic Format Conversion Utilities
 *
 * Converts between OpenAI's /v1/chat/completions format and Anthropic's /v1/messages format.
 * Used for Cursor IDE compatibility.
 *
 * @module clients/openai-format
 */

const logger = require("../logger");

/**
 * Pick the first usable output-token cap from the candidates, in order.
 * Anything that is not a positive integer is ignored.
 * @param {...*} candidates - Values from the request, most preferred first
 * @returns {number|undefined} Output-token cap, or undefined when none is set
 */
function resolveMaxOutputTokens(...candidates) {
  return candidates.find((value) => Number.isInteger(value) && value > 0);
}
/* * Turn an OpenAI tool call's `arguments` into an Anthropic tool_use `input`.
 *
 * Clients echo past tool calls back verbatim, so this sees whatever a model
 * once produced: an empty string for a no-argument call, JSON cut off by an
 * output-token limit, or an already-parsed object. Anthropic requires `input`
 * to be an object; anything that does not parse to one becomes `{}` so a
 * single bad call in the history cannot fail every later turn.
 *
 * @param {*} args - The tool call's `function.arguments`
 * @param {string} [toolCallId] - For logging only
 * @returns {Object} Tool input object
 */
function parseToolCallArguments(args, toolCallId) {
  const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (isPlainObject(args)) return args;
  if (args === undefined || args === null || (typeof args === "string" && !args.trim())) return {};
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // Not valid JSON — handled below
    }
  }
  logger.warn({
    toolCallId,
    argumentsPreview: (typeof args === "string" ? args : JSON.stringify(args)).slice(0, 200)
  }, "Tool call arguments are not a JSON object; using empty input");
  return {};
}

/**
 * Convert OpenAI chat completion request to Anthropic messages format
 * @param {Object} openaiRequest - OpenAI format request
 * @returns {Object} Anthropic format request
 */
function convertOpenAIToAnthropic(openaiRequest) {
  const { messages, input, model, temperature, max_tokens, max_completion_tokens, top_p, stream, tools, tool_choice } = openaiRequest;

  // Cursor's inline edit uses "input" instead of "messages"
  const messageArray = messages || input;

  // Validate messages/input field
  if (!messageArray) {
    logger.error({
      openaiRequest: JSON.stringify(openaiRequest),
      hasMessages: !!messages,
      hasInput: !!input,
      messagesType: typeof messages,
      inputType: typeof input
    }, "convertOpenAIToAnthropic: neither messages nor input field present");
    throw new Error("OpenAI request missing 'messages' or 'input' field");
  }

  if (!Array.isArray(messageArray)) {
    logger.error({
      messageArray: JSON.stringify(messageArray),
      messageArrayType: typeof messageArray,
      isArray: Array.isArray(messageArray)
    }, "convertOpenAIToAnthropic: messages/input is not an array");
    throw new Error(`OpenAI request 'messages'/'input' must be an array, got ${typeof messageArray}`);
  }

  // Extract system message if present
  let system = null;
  const anthropicMessages = [];

  for (const msg of messageArray) {
    if (msg.role === "system" || msg.role === "developer") {
      // Anthropic uses a separate system field. OpenAI's `developer` role
      // (Codex sends its sandbox/permissions rules this way) is system-level
      // content — append rather than overwrite when both are present.
      const sysText = typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.filter((p) => p?.type === "text" || typeof p?.text === "string").map((p) => p.text || "").join("\n")
          : "";
      system = system ? `${system}\n\n${sysText}` : sysText;
    } else if (msg.role === "user" || msg.role === "assistant") {
      // Convert content format
      let content;
      if (typeof msg.content === "string") {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        // OpenAI content parts format
        content = msg.content.map(part => {
          if (part.type === "text") {
            return { type: "text", text: part.text };
          } else if (part.type === "image_url") {
            const url = part.image_url?.url || "";
            if (url.startsWith("data:")) {
              // Accept base64 and base64url alphabets; anything else falls
              // through to url-shape (provider validates downstream).
              const match = url.match(/^data:([^;]+);base64,([A-Za-z0-9+/=_-]+)$/);
              if (match) {
                // Image payloads become Anthropic image blocks; anything
                // else (e.g. application/pdf) becomes a document block so
                // the bytes survive the translation (issue #115).
                if (match[1].startsWith("image/")) {
                  return { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
                }
                return { type: "document", source: { type: "base64", media_type: match[1], data: match[2] } };
              }
            }
            return { type: "image", source: { type: "url", url } };
          } else if (part.type === "file" && part.file) {
            // OpenAI file part → Anthropic document block. file_data carries
            // a data URL whose media type + base64 payload map directly
            // (issue #115: previously forwarded unchanged → upstream 400).
            const dataUrl = part.file.file_data || "";
            const match = typeof dataUrl === "string" && dataUrl.match(/^data:([^;]+);base64,([A-Za-z0-9+/=_-]+)$/);
            if (match) {
              return { type: "document", source: { type: "base64", media_type: match[1], data: match[2] } };
            }
            const err = new Error(
              `Cannot translate OpenAI file part "${part.file.filename || "unnamed"}" to Anthropic format: ` +
              `file_data must be a base64 data: URL.`
            );
            err.statusCode = 400;
            err.code = "unsupported_content_block";
            err.isOperational = true;
            throw err;
          } else if (part.type === "input_audio") {
            // No Anthropic equivalent — fail loudly naming the block rather
            // than forwarding bytes the upstream rejects opaquely (issue #115).
            const err = new Error(
              "Cannot translate OpenAI input_audio content to Anthropic format: audio input is not supported."
            );
            err.statusCode = 400;
            err.code = "unsupported_content_block";
            err.isOperational = true;
            throw err;
          } else if (part.type === "document" || part.type === "image") {
            return part;
          }
          return part;
        });
      }

      // Handle tool calls in assistant messages (OpenAI format)
      if (msg.role === "assistant" && msg.tool_calls) {
        // Convert OpenAI tool_calls to Anthropic tool_use blocks
        const contentBlocks = [];

        // Add text content if present. Array content was already converted
        // to Anthropic blocks above; empty text blocks are rejected upstream.
        if (typeof content === "string" && content) {
          contentBlocks.push({ type: "text", text: content });
        } else if (Array.isArray(content)) {
          contentBlocks.push(...content.filter(part => part?.type !== "text" || part.text));
        }

        // Add tool use blocks
        for (const toolCall of msg.tool_calls) {
          if (!toolCall?.function?.name) {
            // Nothing to name the tool_use with; its result, if any, falls
            // through to the orphaned-result handling below.
            logger.warn({ toolCallId: toolCall?.id }, "Dropping assistant tool call without a function name");
            continue;
          }
          contentBlocks.push({
            type: "tool_use",
            id: toolCall.id,
            name: toolCall.function.name,
            input: parseToolCallArguments(toolCall.function.arguments, toolCall.id)
          });
        }

        anthropicMessages.push({
          role: "assistant",
          content: contentBlocks
        });
      } else {
        anthropicMessages.push({
          role: msg.role,
          content
        });
      }
    } else if (msg.role === "tool") {
      // OpenAI tool response → Anthropic tool_result. Two Anthropic rules
      // apply (violating either 400s the request):
      //   1. Every tool_use_id must match a tool_use block in the preceding
      //      assistant message — orphans are rejected as "unexpected
      //      tool_use_id".
      //   2. All tool_results for one assistant turn must arrive in a SINGLE
      //      user message — OpenAI sends parallel tool results as consecutive
      //      role:"tool" messages, which must merge, not split.
      const lastAssistant = anthropicMessages.findLast?.(m => m.role === "assistant")
        ?? [...anthropicMessages].reverse().find(m => m.role === "assistant");
      const hasMatchingToolUse = Array.isArray(lastAssistant?.content) &&
        lastAssistant.content.some(b => b?.type === "tool_use" && b.id === msg.tool_call_id);

      if (!hasMatchingToolUse) {
        // Orphaned result (history truncated or ids rewritten by the client):
        // degrade to plain text so the request survives instead of 400ing.
        logger.warn({ toolCallId: msg.tool_call_id }, "Orphaned tool result — no matching tool_use in prior assistant message; converting to text");
        const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
        anthropicMessages.push({
          role: "user",
          content: [{ type: "text", text: `[Tool result ${msg.tool_call_id}]: ${text}` }]
        });
        continue;
      }

      const resultBlock = {
        type: "tool_result",
        tool_use_id: msg.tool_call_id,
        content: msg.content
      };

      const prev = anthropicMessages[anthropicMessages.length - 1];
      const prevIsToolResultCarrier = prev?.role === "user" &&
        Array.isArray(prev.content) &&
        prev.content.length > 0 &&
        prev.content.every(b => b?.type === "tool_result");

      if (prevIsToolResultCarrier) {
        prev.content.push(resultBlock);
      } else {
        anthropicMessages.push({ role: "user", content: [resultBlock] });
      }
    }
  }

  // Convert tools format (OpenAI → Anthropic)
  let anthropicTools = null;
  if (tools && tools.length > 0) {
    anthropicTools = tools
      .filter(tool => tool && tool.function && tool.function.name) // Filter out invalid tools
      .map(tool => {
        const converted = {
          name: tool.function.name,
          description: tool.function.description || "",
          input_schema: tool.function.parameters || {
            type: "object",
            properties: {},
            required: []
          }
        };
        // Keep the strict-schema flag so it survives the round trip.
        if (typeof tool.function.strict === "boolean") converted.strict = tool.function.strict;
        return converted;
      });
  }

  // Build Anthropic request
  const anthropicRequest = {
    model: model || "claude-3-5-sonnet-20241022",
    messages: anthropicMessages,
    stream: stream || false
  };

  // Output cap: OpenAI deprecated `max_tokens` in favour of
  // `max_completion_tokens`, which current SDKs send instead. When the client
  // sets neither, leave it unset so the orchestrator applies the same default
  // as /v1/messages rather than silently capping OpenAI clients lower.
  const maxTokens = resolveMaxOutputTokens(max_completion_tokens, max_tokens);
  if (maxTokens !== undefined) {
    anthropicRequest.max_tokens = maxTokens;
  }

  if (system) {
    anthropicRequest.system = system;
  }

  if (temperature !== undefined) {
    anthropicRequest.temperature = temperature;
  }

  if (top_p !== undefined) {
    anthropicRequest.top_p = top_p;
  }

  if (anthropicTools) {
    anthropicRequest.tools = anthropicTools;
  }

  // Handle tool_choice
  if (tool_choice) {
    if (tool_choice === "auto") {
      anthropicRequest.tool_choice = { type: "auto" };
    } else if (tool_choice === "none") {
      anthropicRequest.tool_choice = { type: "none" };
    } else if (typeof tool_choice === "object" && tool_choice.function) {
      anthropicRequest.tool_choice = {
        type: "tool",
        name: tool_choice.function.name
      };
    }
  }

  logger.debug({
    openaiMessageCount: messageArray.length,
    anthropicMessageCount: anthropicMessages.length,
    hasSystem: !!system,
    hasTools: !!anthropicTools,
    toolCount: anthropicTools?.length || 0
  }, "Converted OpenAI request to Anthropic format");

  return anthropicRequest;
}

/**
 * Convert Anthropic messages response to OpenAI chat completion format
 * @param {Object} anthropicResponse - Anthropic format response
 * @param {string} model - Model name to include in response
 * @returns {Object} OpenAI format response
 */
function convertAnthropicToOpenAI(anthropicResponse, model = "claude-3-5-sonnet-20241022") {
  // Validate input
  if (!anthropicResponse) {
    throw new Error("convertAnthropicToOpenAI: anthropicResponse is undefined or null");
  }

  const { id, content, stop_reason, usage } = anthropicResponse;

  // Tolerant fallback: providers sometimes return reasoning-only responses
  // (Minimax/DeepSeek), error envelopes, or empty bodies. Treat missing/invalid
  // content as an empty turn so jcode/Pi/Codex don't crash on the response.
  const safeContent = Array.isArray(content) ? content : [];
  if (safeContent.length === 0) {
    logger.warn({
      hasContent: content !== undefined,
      contentType: typeof content,
      stop_reason,
      responseKeys: Object.keys(anthropicResponse),
      hasError: !!anthropicResponse.error,
      errorMessage: anthropicResponse.error?.message,
    }, "convertAnthropicToOpenAI: empty/missing content, returning empty assistant message");
  }

  // Convert content blocks to OpenAI format
  let messageContent = "";
  let reasoningContent = "";
  const toolCalls = [];
  let citations = [];

  for (const block of safeContent) {
    if (block.type === "text") {
      messageContent += block.text;
      if (Array.isArray(block.citations)) {
        citations.push(...block.citations);
      }
    } else if (block.type === "thinking") {
      // Preserve reasoning text so reasoning-only models (Minimax, DeepSeek-R1)
      // surface visible output to OpenAI clients that don't render thinking blocks
      reasoningContent += (block.thinking || "");
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id,
        type: "function",
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input)
        }
      });
    }
  }

  // Fallback: if the model returned only reasoning (no visible text and no tools),
  // promote reasoning into the visible content so jcode/Pi/Codex see something
  if (!messageContent && !toolCalls.length && reasoningContent) {
    messageContent = reasoningContent;
  }

  // Build OpenAI response
  // Ensure ID has the chatcmpl- prefix that OpenAI clients expect
  // Preserve the upstream id whatever its prefix (msg_… from Anthropic-shaped
  // providers) — clients don't validate the prefix and a stable id keeps
  // request tracing intact across the format conversion.
  const responseId = id || `chatcmpl-${Date.now()}`;
  const openaiResponse = {
    id: responseId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: messageContent || null
        },
        finish_reason: mapStopReason(stop_reason)
      }
    ],
    // OpenAI semantics: prompt_tokens INCLUDES cached tokens (Anthropic's
    // input_tokens excludes cache reads/writes). Dropping cache tokens made
    // clients like opencode undercount context — with prompt caching on,
    // most of a turn's input is cache-read (issue: sidebar token drift).
    usage: (() => {
      const cacheRead = usage?.cache_read_input_tokens || 0;
      const cacheWrite = usage?.cache_creation_input_tokens || 0;
      const promptTokens = (usage?.input_tokens || 0) + cacheRead + cacheWrite;
      const completionTokens = usage?.output_tokens || 0;
      const u = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens
      };
      if (cacheRead > 0) u.prompt_tokens_details = { cached_tokens: cacheRead };
      return u;
    })()
  };

  // Add citations if present
  if (citations.length > 0) {
    openaiResponse.citations = citations;
  }

  // Add reasoning_content as a side-channel field so clients that render
  // thinking (e.g. some jcode / OpenRouter setups) can show it without losing
  // it from the visible content fallback above
  if (reasoningContent && reasoningContent !== messageContent) {
    openaiResponse.choices[0].message.reasoning_content = reasoningContent;
  }

  // Add tool_calls if present
  if (toolCalls.length > 0) {
    openaiResponse.choices[0].message.tool_calls = toolCalls;
    openaiResponse.choices[0].finish_reason = "tool_calls";
  }

  logger.debug({
    anthropicStopReason: stop_reason,
    openaiFinishReason: openaiResponse.choices[0].finish_reason,
    hasToolCalls: toolCalls.length > 0,
    messageLength: messageContent.length
  }, "Converted Anthropic response to OpenAI format");

  return openaiResponse;
}

/**
 * Convert Anthropic streaming chunk to OpenAI streaming format
 * @param {Object} chunk - Anthropic SSE event
 * @param {string} model - Model name
 * @returns {string} OpenAI format SSE line (data: {...})
 */
function convertAnthropicStreamChunkToOpenAI(chunk, model = "claude-3-5-sonnet-20241022") {
  const eventType = chunk.type;

  if (eventType === "message_start") {
    // Initial message metadata
    return {
      id: chunk.message?.id || `chatcmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: model,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "" },
          finish_reason: null
        }
      ]
    };
  } else if (eventType === "content_block_start") {
    // Start of content block (text or tool_use)
    const contentBlock = chunk.content_block;

    if (contentBlock?.type === "tool_use") {
      return {
        id: `chatcmpl-${Date.now()}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: chunk.index,
                  id: contentBlock.id,
                  type: "function",
                  function: {
                    name: contentBlock.name,
                    arguments: ""
                  }
                }
              ]
            },
            finish_reason: null
          }
        ]
      };
    }
  } else if (eventType === "content_block_delta") {
    // Incremental content
    const delta = chunk.delta;

    if (delta?.type === "text_delta") {
      return {
        id: `chatcmpl-${Date.now()}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: model,
        choices: [
          {
            index: 0,
            delta: { content: delta.text },
            finish_reason: null
          }
        ]
      };
    } else if (delta?.type === "input_json_delta") {
      // Tool call arguments streaming
      return {
        id: `chatcmpl-${Date.now()}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: model,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: chunk.index,
                  function: {
                    arguments: delta.partial_json
                  }
                }
              ]
            },
            finish_reason: null
          }
        ]
      };
    }
  } else if (eventType === "message_delta") {
    // Final message metadata (stop reason, usage)
    const stopReason = chunk.delta?.stop_reason;
    const usage = chunk.usage;

    return {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: mapStopReason(stopReason)
        }
      ],
      // Anthropic's message_delta usage carries output_tokens and (on newer
      // API versions) cumulative input_tokens — forward whatever is present
      // instead of hardcoding prompt_tokens: 0.
      usage: usage ? {
        prompt_tokens: (usage.input_tokens || 0) +
          (usage.cache_read_input_tokens || 0) +
          (usage.cache_creation_input_tokens || 0),
        completion_tokens: usage.output_tokens || 0,
        total_tokens: (usage.input_tokens || 0) +
          (usage.cache_read_input_tokens || 0) +
          (usage.cache_creation_input_tokens || 0) +
          (usage.output_tokens || 0)
      } : undefined
    };
  } else if (eventType === "message_stop") {
    // End of stream
    return {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: "stop"
        }
      ]
    };
  }

  // Unknown event type, return empty chunk
  return null;
}

/**
 * Map Anthropic stop_reason to OpenAI finish_reason
 * @param {string} stopReason - Anthropic stop reason
 * @returns {string} OpenAI finish reason
 */
function mapStopReason(stopReason) {
  const mapping = {
    "end_turn": "stop",
    "max_tokens": "length",
    "stop_sequence": "stop",
    "tool_use": "tool_calls"
  };

  return mapping[stopReason] || "stop";
}

module.exports = {
  convertOpenAIToAnthropic,
  convertAnthropicToOpenAI,
  convertAnthropicStreamChunkToOpenAI,
  mapStopReason,
  resolveMaxOutputTokens,
  parseToolCallArguments
};
