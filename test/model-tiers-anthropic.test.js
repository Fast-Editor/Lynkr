const assert = require("assert");
const { describe, it } = require("node:test");
const path = require("path");

const tiers = require(path.join(__dirname, "../config/model-tiers.json")).tiers;

// Anthropic API model IDs that return 404 (retired). See
// https://docs.anthropic.com/en/docs/about-claude/model-deprecations
const RETIRED_ANTHROPIC_PREFIXES = [
  "claude-instant",
  "claude-2",
  "claude-3-",
  "claude-opus-4-20250514",
  "claude-sonnet-4-20250514",
  "claude-opus-4-1",
  "claude-sonnet-4-5",
];

describe("config/model-tiers.json", () => {
  it("prefers only Anthropic models that the API still serves", () => {
    for (const [tier, def] of Object.entries(tiers)) {
      for (const model of def.preferred?.anthropic || []) {
        const retired = RETIRED_ANTHROPIC_PREFIXES.find((p) => model.startsWith(p));
        assert.strictEqual(retired, undefined, `${tier}: ${model} is retired`);
      }
    }
  });
});
