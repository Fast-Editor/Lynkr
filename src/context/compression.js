/**
 * History Compression for Token Optimization
 *
 * Compresses conversation history to reduce token usage while
 * maintaining context quality. Uses sliding window approach:
 * - Keep recent turns verbatim
 * - Summarize older turns
 * - Compress tool results
 *
 */

const logger = require('../logger');
const config = require('../config');
const distill = require('./distill');
const { withHistoryImages } = require('./history-images');

// Lazy-loaded so requiring this module doesn't pull in the SQLite store
let skillsCache = null;
function getSkillsCache() {
  if (!skillsCache) skillsCache = require('../memory/skills-cache');
  return skillsCache;
}

/**
 * Compress conversation history to fit within token budget
 *
 * Strategy:
 * 1. Keep last N turns verbatim (fresh context)
 * 2. Summarize older turns (compressed history)
 * 3. Compress tool results to key information only
 * 4. Remove redundant exchanges
 *
 * @param {Array} messages - Conversation history
 * @param {Object} options - Compression options
 * @returns {Array} Compressed messages
 */
function compressHistory(messages, options = {}) {
  if (!messages || messages.length === 0) return messages;

  const opts = {
    keepRecentTurns: options.keepRecentTurns ?? config.historyCompression?.keepRecentTurns ?? 10,
    summarizeOlder: options.summarizeOlder ?? config.historyCompression?.summarizeOlder ?? true,
    enabled: options.enabled ?? config.historyCompression?.enabled ?? true,
    // Model token budget (e.g. effectiveMax from the orchestrator). When set,
    // the verbatim-recent window grows to USE the budget instead of a fixed
    // message count. Live incident: a 935-message session against a 128k
    // model kept only 10 recent messages (~56k tokens) while 108.8k tokens
    // of budget were available — ~50k tokens of context thrown away, giving
    // the model amnesia about its own recent edits.
    budgetTokens: options.budgetTokens ?? null,
    // Delta-encode repeated tool output inside the recent window. The base is
    // the text actually sent on an earlier turn (not the raw original), so a
    // previously compressed result can never make a delta unreadable.
    deltaEnabled: options.deltaEnabled ?? config.deltaToolOutput?.enabled === true,
  };

  if (!opts.enabled) {
    return messages; // Return uncompressed if disabled
  }

  // Recent-window size: fixed count by default; budget-driven when a model
  // token budget is provided. RECENT_BUDGET_FRACTION reserves the rest of
  // the budget for the summary block, system prompt, tools, and the
  // response itself.
  const RECENT_BUDGET_FRACTION = 0.6;
  const CHARS_PER_TOKEN = 4;
  let keepRecent = opts.keepRecentTurns;
  if (Number.isFinite(opts.budgetTokens) && opts.budgetTokens > 0) {
    const targetChars = opts.budgetTokens * CHARS_PER_TOKEN * RECENT_BUDGET_FRACTION;
    let accumulated = 0;
    let count = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      accumulated += estimateMessagesSize([messages[i]]);
      if (accumulated > targetChars) break;
      count++;
    }
    keepRecent = Math.max(opts.keepRecentTurns, count);
  }

  // Calculate split point
  let splitIndex = Math.max(0, messages.length - keepRecent);

  // Tool-exchange boundary alignment: never let the recent window START with
  // a tool_result whose paired tool_use just got summarized away — providers
  // reject orphaned tool_result blocks ("unexpected tool_use_id"). Pull the
  // split earlier until the boundary is clean.
  const startsWithToolResult = (msg) =>
    Array.isArray(msg?.content) && msg.content.some((b) => b?.type === 'tool_result');
  while (splitIndex > 0 && startsWithToolResult(messages[splitIndex])) {
    splitIndex--;
  }

  if (splitIndex === 0) {
    // All messages are recent, no compression needed
    return messages;
  }

  const recentMessages = messages.slice(splitIndex);
  const oldMessages = messages.slice(0, splitIndex);

  let compressed = [];

  // Summarize old messages if configured
  if (opts.summarizeOlder && oldMessages.length > 0) {
    const summary = summarizeOldHistory(oldMessages);
    if (summary) {
      compressed.push(summary);
    }
  } else {
    // Just compress tool results in old messages
    compressed = oldMessages.map(msg => compressMessage(msg));
  }

  // Apply Distill dedup across all old messages to collapse repetitive tool results
  if (compressed.length > 0) {
    const dedupResult = distill.deduplicateHistory(compressed);
    if (dedupResult.stats.deduplicated > 0) {
      compressed = dedupResult.messages;
      logger.debug({
        checked: dedupResult.stats.checked,
        deduplicated: dedupResult.stats.deduplicated,
      }, '[Distill] History dedup applied to old messages');
    }
  }

  // Add recent messages (may compress tool results but keep content).
  // Delta encoding needs the tool_use inputs (for the target key) and the
  // text actually sent per target, both maintained across the recent window.
  const targetByToolUseId = new Map();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type === 'tool_use' && block.id) {
        targetByToolUseId.set(block.id, toolTargetKey(block));
      }
    }
  }
  const sentByTarget = new Map();
  const recentCompressed = recentMessages.map((msg) =>
    compressToolResults(msg, {
      deltaEnabled: opts.deltaEnabled,
      targetByToolUseId,
      sentByTarget,
    })
  );

  const finalMessages = [...compressed, ...recentCompressed];

  // Log compression stats - estimate sizes without expensive JSON.stringify
  const originalLength = estimateMessagesSize(messages);
  const compressedLength = estimateMessagesSize(finalMessages);
  const saved = originalLength - compressedLength;

  if (saved > 1000) {
    logger.debug({
      originalMessages: messages.length,
      compressedMessages: finalMessages.length,
      originalChars: originalLength,
      compressedChars: compressedLength,
      saved,
      percentage: ((saved / originalLength) * 100).toFixed(1),
      splitIndex,
      oldMessages: oldMessages.length,
      recentMessages: recentMessages.length
    }, 'History compression applied');
  }

  return finalMessages;
}

/**
 * Summarize old conversation history into a single message
 *
 * Creates a compact summary of older exchanges to preserve
 * context without consuming excessive tokens.
 *
 * @param {Array} messages - Old messages to summarize
 * @returns {Object} Summary message
 */
function summarizeOldHistory(messages) {
  if (!messages || messages.length === 0) return null;

  // Extract key exchanges and decisions
  const keyPoints = [];
  let hasUserInput = false;
  let hasAssistantOutput = false;

  // Index tool_result blocks by tool_use_id so each tool_use below can carry
  // a one-line recap of what it actually found. Previously this summary kept
  // only the tool NAME ("Assistant used tools: bash") and threw away the
  // result entirely — which meant a long tool-calling session forgot its own
  // diagnosis every time it aged past the recent-turns window and had to
  // re-derive it from scratch (live symptom: an agent stuck re-reading the
  // same file and re-fetching the same issue instead of ever writing a fix).
  const resultByToolUseId = new Map();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type === 'tool_result' && block.tool_use_id) {
        resultByToolUseId.set(block.tool_use_id, extractResultSnippet(block));
      }
    }
  }

  for (const msg of messages) {
    if (msg.role === 'user') {
      hasUserInput = true;
      const content = extractTextContent(msg);
      if (content) {
        // compressText keeps head AND tail (unlike a flat substring(0, N)),
        // which matters here too: the actionable part of a long user
        // message is often at the end ("...so please fix X and open a PR").
        keyPoints.push(`User: ${compressText(content, 200)}`);
      }
    } else if (msg.role === 'assistant') {
      hasAssistantOutput = true;
      const content = extractTextContent(msg);

      // Extract tool uses WITH their outcome, not just the tool name.
      const toolUseBlocks = extractToolUseBlocks(msg);
      for (const use of toolUseBlocks) {
        const argsSnippet = summarizeToolArgs(use.input);
        const resultSnippet = resultByToolUseId.get(use.id);
        keyPoints.push(
          resultSnippet
            ? `Assistant called ${use.name}(${argsSnippet}) → ${resultSnippet}`
            : `Assistant called ${use.name}(${argsSnippet})`
        );
      }

      // Add assistant text if meaningful. compressText (head+tail) instead
      // of a head-only substring(0, 150) — conclusions ("Cause: ...",
      // "Findings: ...") are usually written at the END of a reasoning
      // turn, so a head-only cut was silently discarding exactly the part
      // that mattered for remembering what was already diagnosed.
      if (content.length > 20) {
        keyPoints.push(`Assistant: ${compressText(content, 300)}`);
      }
    }
  }

  const summaryText = hasUserInput && hasAssistantOutput
    ? `[Earlier conversation summary: ${keyPoints.join(' | ')}]`
    : '';
  const content = withHistoryImages(summaryText, messages);
  return content ? { role: 'user', content } : null;
}

/**
 * Short, single-line recap of a tool_result's content — used so the
 * compacted history shows what a tool call actually found, not just that it
 * was called. Reuses compressText's head+tail truncation.
 *
 * @param {Object} block - tool_result block
 * @returns {string} snippet, or '' if the result had no usable text
 */
function extractResultSnippet(block) {
  const RESULT_SNIPPET_MAX = 160;
  let text = '';
  if (typeof block.content === 'string') {
    text = block.content;
  } else if (Array.isArray(block.content)) {
    text = block.content
      .filter(item => typeof item === 'string' || item?.type === 'text')
      .map(item => (typeof item === 'string' ? item : item.text || ''))
      .join(' ');
  }
  text = text.trim();
  if (!text) return '';
  const prefix = block.is_error ? 'error: ' : '';
  return prefix + compressText(text, RESULT_SNIPPET_MAX);
}

/**
 * Compact, single-line rendering of a tool_use's arguments for the summary
 * (e.g. `Read(file_path=".../types.go", offset=390)`), not the full JSON.
 *
 * @param {Object} input - tool_use input object
 * @returns {string}
 */
function summarizeToolArgs(input) {
  const ARGS_SNIPPET_MAX = 80;
  if (!input || typeof input !== 'object') return '';
  try {
    const flat = Object.entries(input)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(', ');
    return compressText(flat, ARGS_SNIPPET_MAX);
  } catch {
    return '';
  }
}

/**
 * Compress a single message
 *
 * Reduces message size while preserving essential information.
 *
 * @param {Object} message - Message to compress
 * @returns {Object} Compressed message
 */
function compressMessage(message) {
  if (!message) return message;

  const compressed = {
    role: message.role
  };

  // Compress content based on type
  if (typeof message.content === 'string') {
    compressed.content = compressText(message.content, 300);
  } else if (Array.isArray(message.content)) {
    compressed.content = message.content
      .map(block => compressContentBlock(block))
      .filter(Boolean);
  } else {
    compressed.content = message.content;
  }

  return compressed;
}

/**
 * Stable identity of a tool call's target, for delta matching: the same
 * command/file/url across turns means the outputs are comparable.
 */
function toolTargetKey(block) {
  const input = block?.input || {};
  const ident =
    input.command ?? input.file_path ?? input.path ?? input.url ?? input.pattern ?? input.query;
  if (ident !== undefined && ident !== null) {
    return `${block.name || 'tool'}:${String(ident)}`;
  }
  return `${block.name || 'tool'}:${JSON.stringify(input).slice(0, 120)}`;
}

/**
 * Compress tool results in a message while keeping other content
 *
 * Tool results can be very large. This compresses them while
 * keeping user and assistant text intact.
 *
 * @param {Object} message - Message to process
 * @param {Object} [options]
 * @param {boolean} [options.deltaEnabled] - Delta-encode against the previous
 *   sent result for the same tool target.
 * @param {Map<string,string>} [options.targetByToolUseId] - tool_use id -> target key
 * @param {Map<string,string>} [options.sentByTarget] - target key -> text sent
 * @returns {Object} Message with compressed tool results
 */
function compressToolResults(message, options = {}) {
  if (!message) return message;

  const compressed = {
    role: message.role
  };

  if (typeof message.content === 'string') {
    compressed.content = message.content;
  } else if (Array.isArray(message.content)) {
    compressed.content = message.content.map(block => {
      // Compress tool_result blocks
      if (block.type === 'tool_result') {
        const target = options.targetByToolUseId?.get(block.tool_use_id);
        const previousResult =
          options.deltaEnabled && target ? options.sentByTarget?.get(target) : undefined;
        const out = compressToolResultBlock(block, { previousResult });
        if (options.deltaEnabled && target && typeof out.content === 'string') {
          options.sentByTarget.set(target, out.content);
        }
        return out;
      }
      // Keep other blocks as-is
      return block;
    });
  } else {
    compressed.content = message.content;
  }

  return compressed;
}

/**
 * Compress a content block
 *
 * @param {Object} block - Content block
 * @returns {Object|null} Compressed block or null if removed
 */
function compressContentBlock(block) {
  if (!block) return null;

  switch (block.type) {
    case 'text':
      return {
        type: 'text',
        text: compressText(block.text, 300)
      };

    case 'tool_use':
      // Keep tool_use but compress arguments
      return {
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input // Keep as-is, these are usually small
      };

    case 'tool_result':
      return compressToolResultBlock(block);

    default:
      return block;
  }
}

/**
 * Compress tool result block
 *
 * Tool results can be very large (file contents, bash output).
 * Uses Distill algorithms (normalization, delta, dedup) before
 * falling back to head/tail truncation.
 *
 * @param {Object} block - tool_result block
 * @param {Object} options - Options for compression
 * @param {string} options.previousResult - Previous tool result for delta rendering
 * @returns {Object} Compressed tool_result
 */
function compressToolResultBlock(block, options = {}) {
  if (!block || block.type !== 'tool_result') return block;

  const compressed = {
    type: 'tool_result',
    tool_use_id: block.tool_use_id,
  };

  // Compress content using Distill when content is large enough to benefit.
  // The skills cache remembers how each output shape compressed before:
  // known-futile shapes skip dedup work, proven-compressible shapes get a
  // tighter length budget.
  const compressWithSkills = (text, previousResult) => {
    const skills = getSkillsCache();
    const hints = skills.getCompressionHints(text);
    const result = distill.compressToolResult(text, {
      previousResult,
      maxLength: Math.floor(500 * hints.maxLengthFactor),
      skipDedup: hints.skipDedup,
    });
    const savings = text.length > 0 ? 1 - result.text.length / text.length : 0;
    skills.record(hints.signature, result.method, savings);
    return result.text;
  };

  if (typeof block.content === 'string') {
    if (block.content.length > 500) {
      compressed.content = compressWithSkills(block.content, options.previousResult);
    } else {
      compressed.content = block.content;
    }
  } else if (Array.isArray(block.content)) {
    compressed.content = block.content.map(item => {
      if (typeof item === 'string') {
        if (item.length > 500) {
          return compressWithSkills(item);
        }
        return item;
      } else if (item.type === 'text') {
        if (item.text && item.text.length > 500) {
          return {
            type: 'text',
            text: compressWithSkills(item.text),
          };
        }
        return item;
      }
      return item;
    });
  } else {
    compressed.content = block.content;
  }

  // Preserve error status
  if (block.is_error !== undefined) {
    compressed.is_error = block.is_error;
  }

  return compressed;
}

/**
 * Compress text to maximum length
 *
 * Uses intelligent truncation to preserve meaning.
 *
 * @param {string} text - Text to compress
 * @param {number} maxLength - Maximum length
 * @returns {string} Compressed text
 */
function compressText(text, maxLength) {
  if (!text || text.length <= maxLength) return text;

  // Try to preserve beginning and end
  const keepStart = Math.floor(maxLength * 0.4);
  const keepEnd = Math.floor(maxLength * 0.4);

  const start = text.substring(0, keepStart);
  const end = text.substring(text.length - keepEnd);

  return `${start}...[${text.length - maxLength} chars omitted]...${end}`;
}

/**
 * Extract text content from message
 *
 * @param {Object} message - Message object
 * @returns {string} Extracted text
 */
function extractTextContent(message) {
  if (typeof message.content === 'string') {
    return message.content;
  }

  if (Array.isArray(message.content)) {
    return message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join(' ')
      .trim();
  }

  return '';
}

/**
 * Extract tool_use blocks (id/name/input) from a message — the fuller
 * counterpart to extractToolUses(), which only returns names. Used by
 * summarizeOldHistory() to pair each call with its outcome.
 *
 * @param {Object} message - Message object
 * @returns {Array<{id: string, name: string, input: Object}>}
 */
function extractToolUseBlocks(message) {
  if (!Array.isArray(message.content)) return [];

  return message.content
    .filter(block => block.type === 'tool_use')
    .map(block => ({ id: block.id, name: block.name, input: block.input }));
}

/**
 * Calculate compression statistics
 *
 * @param {Array} original - Original messages
 * @param {Array} compressed - Compressed messages
 * @returns {Object} Statistics
 */
function calculateCompressionStats(original, compressed) {
  const originalLength = JSON.stringify(original).length;
  const compressedLength = JSON.stringify(compressed).length;
  const saved = originalLength - compressedLength;

  // Rough token estimate (4 chars ≈ 1 token)
  const tokensOriginal = Math.ceil(originalLength / 4);
  const tokensCompressed = Math.ceil(compressedLength / 4);
  const tokensSaved = tokensOriginal - tokensCompressed;

  return {
    originalMessages: original.length,
    compressedMessages: compressed.length,
    originalChars: originalLength,
    compressedChars: compressedLength,
    charsSaved: saved,
    tokensOriginal,
    tokensCompressed,
    tokensSaved,
    percentage: originalLength > 0 ? ((saved / originalLength) * 100).toFixed(1) : '0.0'
  };
}

/**
 * Check if history needs compression
 *
 * @param {Array} messages - Messages to check
 * @param {number} threshold - Minimum message count to trigger compression
 * @returns {boolean} True if compression recommended
 */
function needsCompression(messages, threshold = 15) {
  return messages && messages.length > threshold;
}

/**
 * Estimate size of messages array without full JSON serialization
 *
 * Provides a rough size estimation that's much faster than JSON.stringify
 * while being accurate enough for compression statistics.
 *
 * @param {Array} messages - Messages to estimate
 * @returns {number} Estimated size in characters
 */
function estimateMessagesSize(messages) {
  if (!messages || !Array.isArray(messages)) return 0;

  let totalSize = 0;

  for (const msg of messages) {
    // Base overhead for message structure
    totalSize += 50;

    // Role field
    if (msg.role) totalSize += msg.role.length;

    // Content estimation
    if (typeof msg.content === 'string') {
      totalSize += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        totalSize += 20; // Block overhead

        if (block.type) totalSize += block.type.length;

        if (block.text) {
          totalSize += block.text.length;
        } else if (block.content) {
          if (typeof block.content === 'string') {
            totalSize += block.content.length;
          } else if (Array.isArray(block.content)) {
            for (const item of block.content) {
              if (typeof item === 'string') {
                totalSize += item.length;
              } else if (item.text) {
                totalSize += item.text.length;
              }
            }
          }
        }

        // Tool use fields
        if (block.name) totalSize += block.name.length;
        if (block.id) totalSize += block.id.length;
        if (block.tool_use_id) totalSize += block.tool_use_id.length;

        // Input estimation (rough)
        if (block.input) {
          totalSize += JSON.stringify(block.input).length;
        }
      }
    }
  }

  return totalSize;
}

module.exports = {
  compressHistory,
  compressMessage,
  compressToolResults,
  compressToolResultBlock,
  calculateCompressionStats,
  needsCompression,
  summarizeOldHistory,
  // Distill re-exports for direct access
  distill,
};
