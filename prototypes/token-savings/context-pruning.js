'use strict';

/**
 * Stale tool-exchange pruning (prototype).
 *
 * Gateway-side equivalent of Anthropic's `clear_tool_uses_20250919` context
 * editing, but provider-agnostic: it rewrites the message list Lynkr is about
 * to forward so that old, large tool results are replaced with a short
 * placeholder while the tool_use / tool_result pairing stays intact.
 *
 * Why this is not redundant with src/context/compression.js:
 *   - compression.js summarizes/truncates *text* of old tool results but keeps
 *     a snippet of every result; it never drops a whole exchange.
 *   - It summarizes the old window once the conversation exceeds 15 messages,
 *     but keeps a verbatim recent window of up to 60% of the model budget;
 *     nothing inside that window is pruned, and images are never touched.
 *   - This transform is budget-independent and cheap: it only rewrites
 *     results older than the last N exchanges and larger than a floor.
 *
 * Safety properties (asserted in the test):
 *   - tool_use blocks are never removed, so no orphan tool_results appear
 *     (their stale, large string inputs may be elided with a tee reference).
 *   - Error results are preserved by default.
 *   - The last N tool results are preserved verbatim.
 *   - The transform is deterministic and idempotent.
 *   - Full output is retained behind a `tee_<hash>` reference when a store
 *     callback is supplied (Lynkr already has one: `/tee/:id`).
 *
 * @module prototypes/token-savings/context-pruning
 */

const crypto = require('crypto');

const DEFAULTS = {
  // Number of most recent tool_result blocks to keep verbatim.
  keepRecentToolResults: 4,
  // Advance the elision frontier only every N tool results. A sliding window
  // would rewrite the cached prefix on every turn; bucketing keeps the pruned
  // prefix byte-identical between advances (same idea as the frozen boundary
  // in src/clients/prompt-cache-injection.js). 0 disables bucketing.
  bucketResults: 4,
  // Do not elide anything smaller than this; placeholders cost tokens too.
  minElideChars: 1200,
  // Keep failed tool results — they are cheap and usually still relevant.
  keepErrors: true,
  // Collapse exact-duplicate outputs onto the first intact occurrence.
  collapseDuplicates: true,
  // Do not replace duplicates smaller than this; the pointer costs tokens too.
  minDuplicateChars: 400,
  // Replace images inside old tool results with a text note.
  elideImages: true,
  // Conservative per-image token estimate (Anthropic standard tier caps at
  // 1,568 tokens per image; use 1,600 to avoid under-reporting).
  imageTokenEstimate: 1600,
  // Prefix used to recognise our own placeholders (idempotency).
  marker: '[tool result elided:',
  // Also elide large string values inside the inputs of stale tool_use calls
  // (e.g. the full file body of an old Write). Keys and the tool_use id stay.
  elideToolUseInputs: true,
  minInputElideChars: 400,
  inputMarker: '[input elided:',
  // Elide old assistant prose. Off by default: it can contain the plan the
  // model is still following. Enable per client profile.
  elideAssistantText: false,
  minAssistantTextChars: 2000,
  keepRecentAssistantTexts: 4,
  assistantTextMarker: '[assistant text elided:',
  // Optional integration hook: return true to keep a result verbatim even if
  // it is old and large (e.g. a file the current task is editing).
  shouldKeep: null,
  // Keep up to N stale results that are still relevant to the ORIGINAL task.
  // Scored against the first user message, never the latest one: a query-aware
  // decision would change every turn and break the frozen cache prefix.
  keepRelevantResults: 0,
  relevanceFloor: 0.15,
  // Override the anchor text used for relevance (defaults to the first user
  // message).
  taskAnchor: null,
};

const IMAGE_TYPES = new Set(['image', 'image_url', 'input_image']);

function estimateTokens(text) {
  // Same fallback Lynkr uses when js-tiktoken is unavailable.
  return Math.ceil(String(text || '').length / 4);
}

function isErrorResult(block) {
  if (!block || block.type !== 'tool_result') return false;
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
    else if (item && IMAGE_TYPES.has(item.type)) chars += 0; // counted as tokens below
  }
  return chars;
}

function contentImageCount(content) {
  if (!Array.isArray(content)) return 0;
  return content.filter((item) => item && IMAGE_TYPES.has(item.type)).length;
}

function fingerprint(content) {
  const serialised = typeof content === 'string' ? content : JSON.stringify(content);
  return crypto.createHash('sha1').update(serialised).digest('hex');
}

/** Collect tool_use ids -> name from the whole message list. */
function collectToolUses(messages) {
  const map = new Map();
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block && block.type === 'tool_use' && block.id) {
        map.set(block.id, block.name || 'tool');
      }
    }
  }
  return map;
}

/** All tool_result blocks in order, with their location. */
function collectToolResults(messages) {
  const refs = [];
  messages.forEach((msg, msgIndex) => {
    if (!Array.isArray(msg.content)) return;
    msg.content.forEach((block, blockIndex) => {
      if (block && block.type === 'tool_result') refs.push({ msgIndex, blockIndex, block });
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
  const imageSuffix = images > 0 ? ` Includes ${images} image(s) (~${images * opts.imageTokenEstimate} tokens).` : '';
  return (
    `${opts.marker} ${toolName} output, ${chars.toLocaleString('en-US')} chars ` +
    `(~${tokens.toLocaleString('en-US')} tokens). Re-run the tool if you need it again.` +
    `${imageSuffix}${refSuffix}]`
  );
}

/**
 * Rewrite a message list so that stale, large tool results and their images
 * are replaced with short placeholders.
 *
 * @param {Array<{role: string, content: any}>} messages
 * @param {object} [options]
 * @param {number} [options.keepRecentToolResults=4]
 * @param {number} [options.minElideChars=1200]
 * @param {boolean} [options.keepErrors=true]
 * @param {boolean} [options.elideImages=true]
 * @param {(content:any) => string|null} [options.onElide] - return a reference
 *   (e.g. `tee_ab12…`) to append to the placeholder.
 * @returns {{messages: Array, stats: object}}
 */
function pruneContext(messages, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!Array.isArray(messages)) {
    return { messages, stats: emptyStats() };
  }

  const stats = emptyStats();
  const clone = structuredClone(messages);
  const toolNames = collectToolUses(clone);
  const refs = collectToolResults(clone);

  // Freeze the frontier inside a bucket: the window grows by one result per
  // turn until the bucket rolls over, then the newly-stale results are elided
  // in one step. Deterministic from the message list, so repeats are stable.
  const clock = refs.length;
  const phase = opts.bucketResults > 0 ? clock % opts.bucketResults : 0;
  const keep = Math.max(0, opts.keepRecentToolResults) + phase;
  const keepFrom = Math.max(0, clock - keep);
  const seen = new Map();
  const relevantKeep = selectRelevant(clone, refs, keepFrom, opts);

  for (let i = 0; i < refs.length; i++) {
    const { block } = refs[i];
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
      // recent window stays verbatim, but its output fingerprints still count
      // as the first intact occurrence for later duplicates.
      seen.set(fingerprint(block.content), block.tool_use_id);
      continue;
    }
    if (opts.keepErrors && isErrorResult(block)) continue;

    if (relevantKeep.has(i)) {
      seen.set(fingerprint(block.content), block.tool_use_id);
      stats.resultsKeptRelevant++;
      continue;
    }

    const tooLarge = chars >= opts.minElideChars;
    const oldImage = opts.elideImages && images > 0;
    if (!tooLarge && !oldImage) {
      seen.set(fingerprint(block.content), block.tool_use_id);
      continue;
    }

    const toolName = toolNames.get(block.tool_use_id) || 'tool';
    if (
      typeof opts.shouldKeep === 'function' &&
      opts.shouldKeep({ block, toolName, index: i, total: refs.length })
    ) {
      seen.set(fingerprint(block.content), block.tool_use_id);
      continue;
    }
    block.content = placeholderFor(block, toolName, opts, stats);
  }

  stats.charsAfter = messagesChars(clone);
  stats.tokensAfter = messagesTokens(clone, opts.imageTokenEstimate);
  stats.charsBefore = messagesChars(messages);
  stats.tokensBefore = messagesTokens(messages, opts.imageTokenEstimate);
  stats.tokensSaved = stats.tokensBefore - stats.tokensAfter;
  stats.savingsPercent =
    stats.tokensBefore > 0 ? Math.round((stats.tokensSaved / stats.tokensBefore) * 1000) / 10 : 0;

  // Tool_use inputs of stale exchanges (same frontier as the results).
  if (opts.elideToolUseInputs) {
    const resultIndexById = new Map(refs.map((ref, index) => [ref.block.tool_use_id, index]));
    for (const msg of clone) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (!block || block.type !== 'tool_use' || !block.input) continue;
        const resultIndex = resultIndexById.get(block.id);
        // Unknown pairing: keep it. Recent exchange: keep it.
        if (resultIndex === undefined || resultIndex >= keepFrom) continue;
        block.input = elideInputValue(block.input, opts, stats);
      }
    }
  }

  // Old assistant prose (opt-in).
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
      const refSuffix = ref ? ` Full: ${ref}.` : '';
      block.text = `${opts.assistantTextMarker} ${text.length.toLocaleString('en-US')} chars.${refSuffix}]`;
      stats.assistantTextsElided++;
    }
  }

  // Recompute after the extra passes.
  stats.charsAfter = messagesChars(clone);
  stats.tokensAfter = messagesTokens(clone, opts.imageTokenEstimate);
  stats.tokensSaved = stats.tokensBefore - stats.tokensAfter;
  stats.savingsPercent =
    stats.tokensBefore > 0 ? Math.round((stats.tokensSaved / stats.tokensBefore) * 1000) / 10 : 0;

  return { messages: clone, stats };
}

/**
 * Recursively replace large strings inside a tool_use input with placeholders.
 * Object keys and short values (paths, flags) are preserved, so the model still
 * knows what the call was for.
 */
function elideInputValue(value, opts, stats) {
  if (typeof value === 'string') {
    if (value.length < opts.minInputElideChars) return value;
    if (value.startsWith(opts.inputMarker)) return value;
    const ref = typeof opts.onElide === 'function' ? opts.onElide(value) : null;
    stats.inputsElided++;
    return `${opts.inputMarker} ${value.length.toLocaleString('en-US')} chars.${ref ? ` Full: ${ref}.` : ''}]`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => elideInputValue(item, opts, stats));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = elideInputValue(item, opts, stats);
    }
    return out;
  }
  return value;
}

/**
 * Pick up to `keepRelevantResults` stale results that still match the original
 * task. The anchor is the first user message (stable for the whole session),
 * so the kept set does not change between turns and the cached prefix stays
 * byte-identical. Returns a Set of result indices to keep verbatim.
 */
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

/** First user message that is not a tool result: the original task. */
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

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => (item && item.type === 'text' ? String(item.text || '') : ''))
    .join('\n');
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
  }
  return chars;
}

/**
 * Structural token estimate: text at chars/4, every image at a flat estimate.
 * Avoids counting base64 image payload as text.
 */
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
        } else if (block.type === 'image' || block.type === 'image_url' || block.type === 'input_image') {
          tokens += imageTokenEstimate;
        }
        if (block.type === 'tool_use' && block.input) {
          tokens += Math.ceil(JSON.stringify(block.input).length / 4);
        }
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

/**
 * Deterministic in-memory tee store, mirroring src/context/tool-result-compressor
 * (`sha1` -> 16 hex chars). The real integration should call `teeStore()`.
 */
function createTeeStore(maxEntries = 500) {
  const store = new Map();
  return {
    put(content) {
      const serialised = typeof content === 'string' ? content : JSON.stringify(content);
      const id = 'tee_' + crypto.createHash('sha1').update(serialised).digest('hex').slice(0, 16);
      if (!store.has(id) && store.size >= maxEntries) {
        store.delete(store.keys().next().value);
      }
      store.set(id, content);
      return id;
    },
    get(id) {
      return store.get(id);
    },
    get size() {
      return store.size;
    },
  };
}

module.exports = {
  pruneContext,
  createTeeStore,
  estimateTokens,
  DEFAULTS,
};
