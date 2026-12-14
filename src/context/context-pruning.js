'use strict';

/**
 * Stale tool-exchange pruning.
 *
 * Rewrites the message list before it is sent to the provider so that old,
 * large tool payloads are replaced with short placeholders while the
 * tool_use / tool_result pairing stays valid. This is the provider-agnostic
 * counterpart of Anthropic's `clear_tool_uses_20250919` context editing.
 *
 * What it elides, in order of aggressiveness:
 *   - old tool results (text) above a size floor;
 *   - images inside old tool results;
 *   - large string values inside the inputs of old tool_use calls
 *     (the block, its id, its name, and short values survive);
 *   - exact-duplicate results (pointer to the first intact occurrence);
 *   - optionally, old assistant prose.
 *
 * Everything elided stays recoverable through a `tee` reference when an
 * `onElide` callback stores the original (the orchestrator wires this to the
 * tool-result compressor's tee store).
 *
 * Cache safety: the elision frontier is bucketed, so the pruned prefix is
 * byte-identical between advances. Relevance retention is scored against the
 * ORIGINAL task, never the latest message, for the same reason.
 *
 * @module context/context-pruning
 */

const crypto = require('crypto');

const DEFAULTS = {
  keepRecentToolResults: 4,
  bucketResults: 4,
  minElideChars: 1200,
  keepErrors: true,
  collapseDuplicates: true,
  minDuplicateChars: 400,
  elideImages: true,
  imageTokenEstimate: 1600,
  marker: '[tool result elided:',
  elideToolUseInputs: true,
  minInputElideChars: 400,
  inputMarker: '[input elided:',
  elideAssistantText: false,
  minAssistantTextChars: 2000,
  keepRecentAssistantTexts: 4,
  assistantTextMarker: '[assistant text elided:',
  shouldKeep: null,
  keepRelevantResults: 0,
  relevanceFloor: 0.15,
  taskAnchor: null,
};

const IMAGE_TYPES = new Set(['image', 'image_url', 'input_image']);

function isErrorResult(block) {
  if (!block) return false;
  // OpenAI-shaped tool message.
  if (block.role === 'tool') return /^error\b/i.test(String(block.content || '').trim());
  if (block.type !== 'tool_result') return false;
  if (block.is_error === true) return true;
  const content = block.content;
  if (typeof content === 'string') return /^error\b/i.test(content.trim());
  if (Array.isArray(content)) {
    return content.some(
      (item) => item && item.type === 'text' && /^error\b/i.test(String(item.text || '').trim())
    );
  }
  return false;
}

function alreadyElided(block) {
  const content = block && block.content;
  if (typeof content === 'string') return content.startsWith(DEFAULTS.marker);
  if (Array.isArray(content)) {
    return content.some(
      (item) => item && item.type === 'text' && String(item.text || '').startsWith(DEFAULTS.marker)
    );
  }
  return false;
}

function contentChars(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const item of content) {
    if (typeof item === 'string') chars += item.length;
    else if (item && item.type === 'text') chars += String(item.text || '').length;
  }
  return chars;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => (item && item.type === 'text' ? String(item.text || '') : ''))
    .join('\n');
}

function contentImageCount(content) {
  if (!Array.isArray(content)) return 0;
  return content.filter((item) => item && IMAGE_TYPES.has(item.type)).length;
}

function fingerprint(content) {
  const serialised = typeof content === 'string' ? content : JSON.stringify(content);
  return crypto.createHash('sha1').update(serialised).digest('hex');
}

function collectToolUses(messages) {
  const map = new Map();
  for (const msg of messages) {
    if (Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        if (call?.id) map.set(call.id, call.function?.name || 'tool');
      }
    }
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block && block.type === 'tool_use' && block.id) {
        map.set(block.id, block.name || 'tool');
      }
    }
  }
  return map;
}

/** All tool results in order, with their location. Handles both shapes:
 *  Anthropic `tool_result` blocks and OpenAI `role: "tool"` messages. */
function collectToolResults(messages) {
  const refs = [];
  messages.forEach((msg, msgIndex) => {
    if (msg && msg.role === 'tool') {
      refs.push({
        msgIndex,
        blockIndex: -1,
        block: msg,
        toolUseId: msg.tool_call_id,
        openai: true,
      });
      return;
    }
    if (!Array.isArray(msg.content)) return;
    msg.content.forEach((block, blockIndex) => {
      if (block && block.type === 'tool_result') {
        refs.push({ msgIndex, blockIndex, block, toolUseId: block.tool_use_id, openai: false });
      }
    });
  });
  return refs;
}

function placeholderFor(block, toolName, opts, stats) {
  const chars = contentChars(block.content);
  const images = contentImageCount(block.content);
  const tokens = Math.ceil(chars / 4) + images * opts.imageTokenEstimate;
  stats.resultsElided++;
  if (images > 0) stats.imagesElided += images;

  const ref = typeof opts.onElide === 'function' ? opts.onElide(block.content) : null;
  const refSuffix = ref ? ` Full output: ${ref}.` : '';
  const imageSuffix =
    images > 0 ? ` Includes ${images} image(s) (~${images * opts.imageTokenEstimate} tokens).` : '';
  return (
    `${opts.marker} ${toolName} output, ${chars.toLocaleString('en-US')} chars ` +
    `(~${tokens.toLocaleString('en-US')} tokens). Re-run the tool if you need it again.` +
    `${imageSuffix}${refSuffix}]`
  );
}

function elideInputValue(value, opts, stats) {
  if (typeof value === 'string') {
    if (value.length < opts.minInputElideChars) return value;
    if (value.startsWith(opts.inputMarker)) return value;
    const ref = typeof opts.onElide === 'function' ? opts.onElide(value) : null;
    stats.inputsElided++;
    return `${opts.inputMarker} ${value.length.toLocaleString('en-US')} chars.${ref ? ` Full: ${ref}.` : ''}]`;
  }
  if (Array.isArray(value)) return value.map((item) => elideInputValue(item, opts, stats));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = elideInputValue(item, opts, stats);
    }
    return out;
  }
  return value;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'are', 'was',
  'were', 'you', 'your', 'can', 'will', 'would', 'should', 'please', 'into', 'then',
  'when', 'what', 'which', 'there', 'here', 'all', 'any', 'but', 'not', 'use', 'using',
  'keep', 'make', 'need', 'want', 'just', 'like', 'get', 'got', 'run', 'running',
]);

function taskTerms(text) {
  const words = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(words);
}

function findTaskAnchor(messages) {
  for (const msg of messages) {
    if (!msg || msg.role !== 'user') continue;
    if (Array.isArray(msg.content) && msg.content.some((b) => b && b.type === 'tool_result')) {
      continue;
    }
    const text = contentText(msg.content);
    if (text.trim()) return text;
  }
  return '';
}

function selectRelevant(messages, refs, keepFrom, opts) {
  const keep = new Set();
  if (!opts.keepRelevantResults || opts.keepRelevantResults <= 0) return keep;

  const anchor = opts.taskAnchor || findTaskAnchor(messages);
  const terms = taskTerms(anchor);
  if (terms.size === 0) return keep;

  const scored = [];
  for (let i = 0; i < keepFrom; i++) {
    const { block } = refs[i];
    if (alreadyElided(block)) continue;
    if (opts.keepErrors && isErrorResult(block)) continue;
    const words = taskTerms(contentText(block.content));
    let hits = 0;
    for (const term of terms) if (words.has(term)) hits++;
    const score = hits / terms.size;
    if (score >= opts.relevanceFloor) scored.push({ i, score });
  }

  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  for (const { i } of scored.slice(0, opts.keepRelevantResults)) keep.add(i);
  return keep;
}

/**
 * Prune stale tool exchanges from a message list.
 *
 * @param {Array<{role: string, content: any}>} messages
 * @param {object} [options] - see DEFAULTS; plus `onElide(content) -> string|null`
 * @returns {{messages: Array, stats: object}}
 */
function pruneContextMessages(messages, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages, stats: emptyStats() };
  }

  const stats = emptyStats();
  const clone = structuredClone(messages);
  const toolNames = collectToolUses(clone);
  const refs = collectToolResults(clone);

  const clock = refs.length;
  const phase = opts.bucketResults > 0 ? clock % opts.bucketResults : 0;
  const keep = Math.max(0, opts.keepRecentToolResults) + phase;
  const keepFrom = Math.max(0, clock - keep);
  const seen = new Map();
  const relevantKeep = selectRelevant(clone, refs, keepFrom, opts);

  for (let i = 0; i < refs.length; i++) {
    const { block, toolUseId } = refs[i];
    const chars = contentChars(block.content);
    const images = contentImageCount(block.content);
    if (chars === 0 && images === 0) continue;
    if (alreadyElided(block)) continue;

    const duplicateOf = opts.collapseDuplicates ? seen.get(fingerprint(block.content)) : null;
    if (duplicateOf && chars >= opts.minDuplicateChars && !(opts.keepErrors && isErrorResult(block))) {
      block.content = `[tool result identical to ${duplicateOf} (${chars.toLocaleString('en-US')} chars) — output unchanged]`;
      stats.duplicatesCollapsed++;
      continue;
    }

    if (i >= keepFrom) {
      seen.set(fingerprint(block.content), toolUseId);
      continue;
    }
    if (opts.keepErrors && isErrorResult(block)) continue;

    if (relevantKeep.has(i)) {
      seen.set(fingerprint(block.content), toolUseId);
      stats.resultsKeptRelevant++;
      continue;
    }

    const tooLarge = chars >= opts.minElideChars;
    const oldImage = opts.elideImages && images > 0;
    if (!tooLarge && !oldImage) {
      seen.set(fingerprint(block.content), toolUseId);
      continue;
    }

    const toolName = toolNames.get(toolUseId) || 'tool';
    if (
      typeof opts.shouldKeep === 'function' &&
      opts.shouldKeep({ block, toolName, index: i, total: refs.length })
    ) {
      seen.set(fingerprint(block.content), toolUseId);
      continue;
    }
    block.content = placeholderFor(block, toolName, opts, stats);
  }

  if (opts.elideToolUseInputs) {
    const resultIndexById = new Map(refs.map((ref, index) => [ref.toolUseId, index]));
    for (const msg of clone) {
      // OpenAI-shaped assistant turn.
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          const resultIndex = resultIndexById.get(call?.id);
          if (resultIndex === undefined || resultIndex >= keepFrom) continue;
          const args = call.function?.arguments;
          if (typeof args === 'string') {
            call.function.arguments = elideArguments(args, opts, stats);
          } else if (args && typeof args === 'object') {
            call.function.arguments = elideInputValue(args, opts, stats);
          }
        }
      }
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (!block || block.type !== 'tool_use' || !block.input) continue;
        const resultIndex = resultIndexById.get(block.id);
        if (resultIndex === undefined || resultIndex >= keepFrom) continue;
        block.input = elideInputValue(block.input, opts, stats);
      }
    }
  }

  if (opts.elideAssistantText) {
    const texts = [];
    for (const msg of clone) {
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block && block.type === 'text') texts.push(block);
      }
    }
    const keepTexts = Math.max(0, opts.keepRecentAssistantTexts);
    for (let i = 0; i < texts.length - keepTexts; i++) {
      const block = texts[i];
      const text = String(block.text || '');
      if (text.length < opts.minAssistantTextChars) continue;
      if (text.startsWith(opts.assistantTextMarker)) continue;
      const ref = typeof opts.onElide === 'function' ? opts.onElide(text) : null;
      block.text = `${opts.assistantTextMarker} ${text.length.toLocaleString('en-US')} chars.${ref ? ` Full: ${ref}.` : ''}]`;
      stats.assistantTextsElided++;
    }
  }

  stats.charsBefore = messagesChars(messages);
  stats.charsAfter = messagesChars(clone);
  stats.tokensBefore = messagesTokens(messages, opts.imageTokenEstimate);
  stats.tokensAfter = messagesTokens(clone, opts.imageTokenEstimate);
  stats.tokensSaved = stats.tokensBefore - stats.tokensAfter;
  stats.savingsPercent =
    stats.tokensBefore > 0 ? Math.round((stats.tokensSaved / stats.tokensBefore) * 1000) / 10 : 0;

  return { messages: clone, stats };
}

/**
 * Elide large strings inside a JSON-encoded tool_calls arguments string.
 * Falls back to the original string when it is not valid JSON.
 */
function elideArguments(raw, opts, stats) {
  if (raw.length < opts.minInputElideChars) return raw;
  if (raw.startsWith(opts.inputMarker)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return JSON.stringify(elideInputValue(parsed, opts, stats));
  } catch {
    const ref = typeof opts.onElide === 'function' ? opts.onElide(raw) : null;
    stats.inputsElided++;
    return `${opts.inputMarker} ${raw.length.toLocaleString('en-US')} chars.${ref ? ` Full: ${ref}.` : ''}]`;
  }
}

function blockTextChars(block) {
  if (!block || typeof block !== 'object') return 0;
  if (block.type === 'text') return String(block.text || '').length;
  if (block.type === 'tool_result') return contentChars(block.content);
  if (block.type === 'tool_use') return JSON.stringify(block.input || {}).length;
  if (typeof block.text === 'string') return block.text.length;
  return 0;
}

function messagesChars(messages) {
  let chars = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') chars += msg.content.length;
    else if (Array.isArray(msg.content)) {
      for (const block of msg.content) chars += blockTextChars(block);
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        chars += String(call?.function?.arguments ?? '').length;
      }
    }
  }
  return chars;
}

function messagesTokens(messages, imageTokenEstimate) {
  let tokens = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      tokens += Math.ceil(msg.content.length / 4);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        tokens += Math.ceil(blockTextChars(block) / 4);
        if (block.type === 'tool_result') {
          tokens += contentImageCount(block.content) * imageTokenEstimate;
        } else if (IMAGE_TYPES.has(block.type)) {
          tokens += imageTokenEstimate;
        }
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        tokens += Math.ceil(String(call?.function?.arguments ?? '').length / 4);
      }
    }
  }
  return tokens;
}

function emptyStats() {
  return {
    resultsElided: 0,
    duplicatesCollapsed: 0,
    imagesElided: 0,
    inputsElided: 0,
    assistantTextsElided: 0,
    resultsKeptRelevant: 0,
    charsBefore: 0,
    charsAfter: 0,
    tokensBefore: 0,
    tokensAfter: 0,
    tokensSaved: 0,
    savingsPercent: 0,
  };
}

module.exports = {
  pruneContextMessages,
  DEFAULTS,
};
