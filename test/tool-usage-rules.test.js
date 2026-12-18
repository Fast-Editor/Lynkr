/**
 * Tests for the tool usage rules injection (src/context/tool-usage-rules.js).
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { shouldInjectToolUsageRules, TOOL_USAGE_RULES } = require("../src/context/tool-usage-rules");

const base = { steps: 1, hasRequestTools: true, providerType: "openai", env: {} };

describe("tool usage rules", () => {
  it("injects on the first step of a tool request by default", () => {
    assert.equal(shouldInjectToolUsageRules(base), true);
  });

  it("skips later steps and requests without tools", () => {
    assert.equal(shouldInjectToolUsageRules({ ...base, steps: 2 }), false);
    assert.equal(shouldInjectToolUsageRules({ ...base, hasRequestTools: false }), false);
  });

  it("skips the databricks and azure-anthropic providers", () => {
    assert.equal(shouldInjectToolUsageRules({ ...base, providerType: "databricks" }), false);
    assert.equal(shouldInjectToolUsageRules({ ...base, providerType: "azure-anthropic" }), false);
  });

  it("is turned off by TOOL_USAGE_RULES_ENABLED=false", () => {
    assert.equal(shouldInjectToolUsageRules({ ...base, env: { TOOL_USAGE_RULES_ENABLED: "false" } }), false);
  });

  it("stays on for any other TOOL_USAGE_RULES_ENABLED value", () => {
    assert.equal(shouldInjectToolUsageRules({ ...base, env: { TOOL_USAGE_RULES_ENABLED: "true" } }), true);
    assert.equal(shouldInjectToolUsageRules({ ...base, env: { TOOL_USAGE_RULES_ENABLED: "" } }), true);
  });

  it("reads process.env when no env is passed", () => {
    const previous = process.env.TOOL_USAGE_RULES_ENABLED;
    try {
      process.env.TOOL_USAGE_RULES_ENABLED = "false";
      assert.equal(shouldInjectToolUsageRules({ steps: 1, hasRequestTools: true, providerType: "openai" }), false);
    } finally {
      if (previous === undefined) delete process.env.TOOL_USAGE_RULES_ENABLED;
      else process.env.TOOL_USAGE_RULES_ENABLED = previous;
    }
  });

  it("keeps the rule text unchanged", () => {
    assert.match(TOOL_USAGE_RULES, /IMPORTANT TOOL USAGE RULES:/);
    assert.match(TOOL_USAGE_RULES, /Maximum 2-3 tool calls per user request/);
  });
});
