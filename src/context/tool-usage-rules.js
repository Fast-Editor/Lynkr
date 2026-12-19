/**
 * Tool Usage Rules
 *
 * Appends a short "summarize tool results, don't loop" instruction to the
 * system prompt for backends that tend to call the same tool over and over or
 * never answer after a tool result. It is injected on the first step of a
 * request, only when the request carries tools, and never for the Databricks
 * or Azure Anthropic providers.
 *
 * The rules include a hard "Maximum 2-3 tool calls per user request" cap. That
 * is right for small models that loop, but it cuts agentic clients (Claude
 * Code, Codex, gateways in front of capable models) off mid-task. Set
 * TOOL_USAGE_RULES_ENABLED=false to stop injecting the rules.
 *
 * @module context/tool-usage-rules
 */

const TOOL_USAGE_RULES = `

IMPORTANT TOOL USAGE RULES:
- After receiving tool results, you MUST provide a text response summarizing the results for the user.
- Do NOT call the same tool repeatedly with the same or similar parameters.
- If a tool returns results, use those results to answer the user's question.
- If a tool fails or returns unexpected results, explain this to the user instead of retrying.
- Maximum 2-3 tool calls per user request. After that, provide your best answer based on available information.
`;

const EXEMPT_PROVIDERS = new Set(["databricks", "azure-anthropic"]);

/**
 * Whether the tool usage rules belong in this request's system prompt.
 * @param {object} opts
 * @param {number} opts.steps - orchestrator step (rules go in on step 1 only)
 * @param {boolean} opts.hasRequestTools - request carries tool definitions
 * @param {string} [opts.providerType] - resolved provider type
 * @param {object} [opts.env] - environment (defaults to process.env)
 * @returns {boolean}
 */
function shouldInjectToolUsageRules({ steps, hasRequestTools, providerType, env = process.env }) {
  if (env.TOOL_USAGE_RULES_ENABLED === "false") return false;
  return steps === 1 && Boolean(hasRequestTools) && !EXEMPT_PROVIDERS.has(providerType);
}

module.exports = { shouldInjectToolUsageRules, TOOL_USAGE_RULES };
