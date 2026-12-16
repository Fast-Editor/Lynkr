'use strict';

/**
 * Progressive tool disclosure (prototype).
 *
 * Only the tools that matter for the current request are rendered into the
 * provider payload; everything else stays behind a small `tool_search` tool.
 * This is the gateway-side analogue of Anthropic's `defer_loading` /
 * tool-search-tool: schemas that are not loaded cost zero input tokens.
 *
 * The selector is deliberately dependency-free (BM25). The point of the
 * prototype is to measure the schema-token ceiling and the retrieval quality
 * of a cheap lexical baseline before Lynkr commits to an implementation.
 *
 * @module prototypes/token-savings/tool-disclosure
 */

const DEFAULTS = {
  // How many retrieved (non-core) tools to render per request. Anthropic's
  // tool search loads 3-5 per query; 5 is the upper end of that guidance.
  topK: 5,
  // Tools always rendered, regardless of the query.
  alwaysInclude: [],
  // Budget for the search-tool definition itself (kept tiny).
  searchToolName: 'tool_search',
};

function estimateTokens(value) {
  return Math.ceil(JSON.stringify(value).length / 4);
}

function tokenize(text) {
  return String(text || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

/** Index a tool on name, description and argument names/descriptions. */
function toolDocument(tool) {
  const parts = [tool.name, tool.description || ''];
  const schema = tool.input_schema || tool.parameters || {};
  const props = schema.properties || {};
  for (const [key, value] of Object.entries(props)) {
    parts.push(key);
    if (value && typeof value === 'object') {
      if (value.description) parts.push(value.description);
      if (value.enum) parts.push(value.enum.join(' '));
    }
  }
  const required = schema.required || [];
  if (required.length) parts.push(required.join(' '));
  return parts.join(' ');
}

/**
 * Build a BM25 index over tools.
 * @param {Array} tools
 */
function buildIndex(tools) {
  const docs = tools.map((tool) => {
    const tokens = tokenize(toolDocument(tool));
    const tf = new Map();
    for (const token of tokens) tf.set(token, (tf.get(token) || 0) + 1);
    return { tool, tokens, tf, length: tokens.length };
  });
  const df = new Map();
  for (const doc of docs) {
    for (const token of doc.tf.keys()) df.set(token, (df.get(token) || 0) + 1);
  }
  const avgLength = docs.reduce((sum, doc) => sum + doc.length, 0) / Math.max(1, docs.length);
  return { docs, df, avgLength, total: docs.length };
}

const K1 = 1.5;
const B = 0.75;

function bm25Score(index, doc, queryTokens) {
  let score = 0;
  for (const token of queryTokens) {
    const freq = doc.tf.get(token);
    if (!freq) continue;
    const df = index.df.get(token) || 0;
    const idf = Math.log(1 + (index.total - df + 0.5) / (df + 0.5));
    const denom = freq + K1 * (1 - B + (B * doc.length) / index.avgLength);
    score += idf * ((freq * (K1 + 1)) / denom);
  }
  return score;
}

function searchToolDefinition(name) {
  return {
    name,
    description:
      'Search the full tool catalog by natural-language query and load matching tools. ' +
      'Use this when no visible tool can perform the task. Returns up to 8 tool names; ' +
      'call the returned tool directly on the next turn.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What capability you need, in plain language.' },
      },
      required: ['query'],
    },
  };
}

/**
 * Select the tool subset for one request.
 *
 * @param {Array} tools - full catalog (Anthropic tool format)
 * @param {string} query - latest user text / task description
 * @param {object} [options]
 * @returns {{tools: Array, stats: object}}
 */
function selectTools(tools, query, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!Array.isArray(tools) || tools.length === 0) {
    return { tools: [], stats: emptyStats() };
  }

  const always = new Set(opts.alwaysInclude);
  const index = buildIndex(tools);
  const queryTokens = tokenize(query);

  const ranked = index.docs
    .filter((doc) => !always.has(doc.tool.name))
    .map((doc) => ({ tool: doc.tool, score: bm25Score(index, doc, queryTokens) }))
    .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));

  const core = tools.filter((tool) => always.has(tool.name));
  const retrieved = ranked.filter((entry) => entry.score > 0).slice(0, opts.topK).map((entry) => entry.tool);
  const selectedNames = new Set([...core, ...retrieved].map((tool) => tool.name));
  const selected = tools.filter((tool) => selectedNames.has(tool.name));
  const withSearch = [...selected, searchToolDefinition(opts.searchToolName)];

  const fullTokens = tools.reduce((sum, tool) => sum + estimateTokens(tool), 0);
  const selectedTokens = withSearch.reduce((sum, tool) => sum + estimateTokens(tool), 0);

  return {
    tools: withSearch,
    stats: {
      catalogSize: tools.length,
      selectedCount: selected.length,
      selectedNames: selected.map((tool) => tool.name),
      retrievedNames: retrieved.map((tool) => tool.name),
      searchToolIncluded: true,
      fullTokens,
      selectedTokens,
      tokensSaved: fullTokens - selectedTokens,
      savingsPercent:
        fullTokens > 0 ? Math.round((1 - selectedTokens / fullTokens) * 1000) / 10 : 0,
    },
  };
}

function emptyStats() {
  return {
    catalogSize: 0,
    selectedCount: 0,
    selectedNames: [],
    retrievedNames: [],
    searchToolIncluded: false,
    fullTokens: 0,
    selectedTokens: 0,
    tokensSaved: 0,
    savingsPercent: 0,
  };
}

module.exports = {
  selectTools,
  buildIndex,
  tokenize,
  toolDocument,
  searchToolDefinition,
  estimateTokens,
  DEFAULTS,
};
