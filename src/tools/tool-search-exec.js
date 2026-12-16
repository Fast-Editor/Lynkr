'use strict';

/**
 * Internal `tool_search` execution for progressive tool disclosure.
 *
 * Mirrors src/tools/web-search-exec.js: Lynkr resolves the call itself, appends
 * the assistant tool_use + user tool_result turns exactly as a client round
 * trip would, and continues the agent loop. The client never sees the
 * exchange. Unlike web_search there is no external backend: the catalog is the
 * request's own tool list, kept on `payload._toolCatalog` (stripped before
 * sending upstream by the client's internal-field scrubber).
 *
 * @module tools/tool-search-exec
 */

const logger = require('../logger');
const { selectTools, searchToolDefinition, toolName } = require('../context/tool-retrieval');

const SEARCH_TOOL_NAME = 'tool_search';

function isSearchCall(toolCall) {
  const name = String(toolCall?.function?.name ?? toolCall?.name ?? '').toLowerCase();
  return name === SEARCH_TOOL_NAME;
}

function parseInput(toolCall) {
  const raw = toolCall?.function?.arguments ?? toolCall?.input ?? {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return raw || {};
}

/**
 * True only when every call in the batch is a tool_search and a catalog is
 * available. Mixed batches fall through to the client, which owns the rest.
 */
function canResolveAll(toolCalls, catalog) {
  return (
    Array.isArray(toolCalls) &&
    toolCalls.length > 0 &&
    Array.isArray(catalog) &&
    catalog.length > 0 &&
    toolCalls.every(isSearchCall)
  );
}

/**
 * Execute a (pre-checked) tool_search batch and append the turns.
 *
 * @param {Array} toolCalls
 * @param {Array} messages - mutated in place (push only)
 * @param {Array} catalog - full tool list
 * @param {object} [options]
 * @param {Array} [options.tools] - current tool list, loaded schemas appended
 * @param {number} [options.topK=5]
 * @returns {{loaded: Array<string>}}
 */
function resolve(toolCalls, messages, catalog, options = {}) {
  const topK = options.topK ?? 5;
  const tools = Array.isArray(options.tools) ? options.tools : null;
  const loaded = [];
  const toolUseBlocks = [];
  const toolResultBlocks = [];

  for (const toolCall of toolCalls) {
    const input = parseInput(toolCall);
    const query = String(input.query || input.q || '');
    const { selected } = selectTools(catalog, query, { topK });

    const existing = new Set(
      (tools || []).map((tool) => toolName(tool).toLowerCase())
    );
    const names = [];
    for (const tool of selected) {
      const name = toolName(tool);
      if (!name) continue;
      names.push(name);
      if (!existing.has(name.toLowerCase())) {
        existing.add(name.toLowerCase());
        if (tools) tools.push(tool);
        loaded.push(name);
      }
    }

    toolUseBlocks.push({
      type: 'tool_use',
      id: toolCall.id,
      name: SEARCH_TOOL_NAME,
      input,
    });
    toolResultBlocks.push({
      type: 'tool_result',
      tool_use_id: toolCall.id,
      content:
        `Matching tools: ${names.join(', ') || 'none'}. ` +
        'Their schemas are now available in the tool list; call them directly.',
    });
  }

  messages.push({ role: 'assistant', content: toolUseBlocks });
  messages.push({ role: 'user', content: toolResultBlocks });
  return { loaded };
}

/** Last user message that is not a tool result. */
function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== 'user') continue;
    if (Array.isArray(msg.content) && msg.content.some((b) => b?.type === 'tool_result')) {
      continue;
    }
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .filter((b) => b?.type === 'text')
        .map((b) => String(b.text || ''))
        .join('\n');
    }
  }
  return '';
}

/**
 * Replace a request's tool list with the relevant subset plus tool_search.
 * Idempotent per payload; returns null when nothing was changed (already
 * applied, empty catalog, empty query, or no matches).
 *
 * @param {object} payload - sanitized request payload (mutated)
 * @param {object} [options]
 * @param {number} [options.topK=5]
 * @param {Array<string>} [options.coreTools]
 * @returns {{catalog: number, selected: number}|null}
 */
function applyInitialDisclosure(payload, options = {}) {
  if (!payload || !Array.isArray(payload.tools) || payload.tools.length === 0) return null;
  if (payload._toolCatalog) return null;

  const catalog = payload.tools;
  const alreadyHasSearch = catalog.some(
    (tool) => toolName(tool).toLowerCase() === SEARCH_TOOL_NAME
  );
  if (alreadyHasSearch) return null;

  const query = lastUserText(payload.messages);
  const { selected, fallback } = selectTools(catalog, query, {
    topK: options.topK ?? 5,
    coreTools: options.coreTools || [],
  });
  if (fallback || selected.length === 0 || selected.length >= catalog.length) {
    logger.debug({ catalog: catalog.length }, 'Tool disclosure skipped (no reduction)');
    return null;
  }

  payload._toolCatalog = catalog;
  payload.tools = [...selected, searchToolDefinition(selected, catalog.length)];
  return { catalog: catalog.length, selected: selected.length };
}

module.exports = {
  SEARCH_TOOL_NAME,
  isSearchCall,
  canResolveAll,
  resolve,
  applyInitialDisclosure,
  lastUserText,
};
