'use strict';

/**
 * Tool retrieval for progressive tool disclosure.
 *
 * Sends only the tools relevant to the current request and keeps the rest
 * behind an internal `tool_search` tool. This module is the retrieval core:
 * a small BM25 index over tool names, descriptions, argument names and
 * argument descriptions. It is pure and provider-agnostic.
 *
 * Why: every tool schema is resent on every turn, and Anthropic's docs note
 * that tool-selection accuracy degrades past 30-50 tools
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool).
 * Selecting a focused subset saves schema tokens and improves selection.
 *
 * @module context/tool-retrieval
 */

const K1 = 1.2;
const B = 0.75;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'then',
  'tool', 'tools', 'use', 'using', 'used', 'call', 'calls', 'api', 'a', 'an',
  'to', 'of', 'in', 'on', 'is', 'are', 'it', 'its', 'by', 'as', 'or', 'be',
]);

function toolName(tool) {
  return String(tool?.name || tool?.function?.name || '');
}

function toolDescription(tool) {
  return String(tool?.description || tool?.function?.description || '');
}

function toolSchema(tool) {
  return tool?.input_schema || tool?.function?.parameters || tool?.parameters || {};
}

/** Split identifiers and prose into lowercase terms. */
function tokenize(text) {
  return String(text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

/** Flatten a JSON schema's property names and descriptions into text. */
function schemaText(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 4) return '';
  const parts = [];
  if (typeof schema.description === 'string') parts.push(schema.description);
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [name, prop] of Object.entries(schema.properties)) {
      parts.push(name);
      if (prop && typeof prop === 'object') {
        if (typeof prop.description === 'string') parts.push(prop.description);
        if (prop.type) parts.push(String(prop.type));
        if (prop.items) parts.push(schemaText(prop.items, depth + 1));
        if (prop.properties) parts.push(schemaText(prop, depth + 1));
      }
    }
  }
  if (Array.isArray(schema.required)) parts.push(schema.required.join(' '));
  return parts.join(' ');
}

/**
 * Build a BM25 index over a tool catalog.
 *
 * @param {Array<Object>} tools
 * @returns {{documents: Array, df: Map<string,number>, avgLength: number, size: number}}
 */
function buildIndex(tools) {
  const documents = (Array.isArray(tools) ? tools : []).map((tool) => {
    const terms = tokenize(
      [toolName(tool), toolDescription(tool), schemaText(toolSchema(tool))].join(' ')
    );
    const tf = new Map();
    for (const term of terms) tf.set(term, (tf.get(term) || 0) + 1);
    return { tool, tf, length: terms.length };
  });

  const df = new Map();
  for (const doc of documents) {
    for (const term of doc.tf.keys()) df.set(term, (df.get(term) || 0) + 1);
  }
  const avgLength =
    documents.length > 0
      ? documents.reduce((sum, doc) => sum + doc.length, 0) / documents.length
      : 0;

  return { documents, df, avgLength, size: documents.length };
}

function idf(index, term) {
  const n = index.size;
  const df = index.df.get(term) || 0;
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

/**
 * Rank the catalog for a query.
 *
 * @param {Object} index - from buildIndex()
 * @param {string} query
 * @returns {Array<{tool: Object, score: number}>}
 */
function rankTools(index, query) {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || index.size === 0) return [];

  const scored = [];
  for (const doc of index.documents) {
    let score = 0;
    for (const term of terms) {
      const tf = doc.tf.get(term);
      if (!tf) continue;
      const norm = 1 - B + B * (doc.length / (index.avgLength || 1));
      score += idf(index, term) * ((tf * (K1 + 1)) / (tf + K1 * norm));
    }
    if (score > 0) scored.push({ tool: doc.tool, score });
  }
  return scored.sort((a, b) => b.score - a.score);
}

/**
 * Select the tools to send for a query.
 *
 * Always keeps `coreTools` (matched by name, case-insensitive) plus the top-k
 * ranked tools, de-duplicated by name. Falls back to the full catalog when the
 * query is empty or nothing matches, so a simple request is never penalized.
 *
 * @param {Array<Object>} tools
 * @param {string} query
 * @param {object} [options]
 * @param {number} [options.topK=5]
 * @param {Array<string>} [options.coreTools]
 * @returns {{selected: Array<Object>, scores: Array, fallback: boolean}}
 */
function selectTools(tools, query, options = {}) {
  const topK = Math.max(1, options.topK ?? 5);
  const coreNames = new Set((options.coreTools || []).map((n) => n.toLowerCase()));
  const list = Array.isArray(tools) ? tools : [];
  if (list.length === 0) return { selected: [], scores: [], fallback: false };

  const index = buildIndex(list);
  const ranked = rankTools(index, query);
  if (ranked.length === 0) {
    return { selected: list.slice(), scores: [], fallback: true };
  }

  const byName = new Map(list.map((tool) => [toolName(tool).toLowerCase(), tool]));
  const picked = new Map();

  // Core tools first, in catalog order, so the prefix is deterministic.
  for (const tool of list) {
    const name = toolName(tool).toLowerCase();
    if (coreNames.has(name)) picked.set(name, tool);
  }
  for (const { tool } of ranked) {
    if (picked.size >= topK + coreNames.size) break;
    const name = toolName(tool).toLowerCase();
    if (!picked.has(name)) picked.set(name, tool);
  }

  // Preserve catalog order for a stable prompt prefix.
  const selected = list.filter((tool) => picked.has(toolName(tool).toLowerCase()));
  return { selected, scores: ranked.slice(0, topK), fallback: false };
}

/**
 * The `tool_search` tool definition in the same shape as the catalog.
 *
 * @param {Array<Object>} tools - existing catalog (to detect the format)
 * @param {number} [catalogSize]
 * @returns {Object}
 */
function searchToolDefinition(tools, catalogSize) {
  const openaiShape = Array.isArray(tools) && tools.some((t) => t?.type === 'function');
  const description =
    `Search the full tool catalog${catalogSize ? ` (${catalogSize} tools)` : ''} by keyword. ` +
    'Returns matching tool schemas, which then become callable. Use it when the tool you need is not in the current list.';
  const parameters = {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What you need the tool to do.' },
    },
    required: ['query'],
  };
  if (openaiShape) {
    return {
      type: 'function',
      function: { name: 'tool_search', description, parameters },
    };
  }
  return { name: 'tool_search', description, input_schema: parameters };
}

module.exports = {
  buildIndex,
  rankTools,
  selectTools,
  searchToolDefinition,
  tokenize,
  toolName,
};
