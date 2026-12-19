/**
 * Prompt cache key: requests that differ in a field that shapes the completion
 * must not collide.
 *
 * Found by building keys from sanitizePayload() output: with the default
 * provider, `stop_sequences`, `top_k` and `thinking` survive sanitising but
 * were not part of the key; for Ollama a string `system` survives as well.
 */

// The module builds its singleton on load; keep it from opening a SQLite file.
process.env.PROMPT_CACHE_ENABLED = "false";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const promptCache = require("../src/cache/prompt");
const { sanitizePayload } = require("../src/orchestrator");

// buildKey only needs `enabled`; no database is involved.
const cache = Object.create(Object.getPrototypeOf(promptCache));
cache.enabled = true;

const base = { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] };

function keyFor(extra) {
  return cache.buildKey(sanitizePayload({ ...base, ...extra }));
}

describe("prompt cache key", () => {
  it("is stable for the same payload", () => {
    assert.equal(keyFor({}), keyFor({}));
  });

  it("separates string system prompts kept by the payload", () => {
    const withSystem = (system) => cache.buildKey({ ...base, system });
    assert.notEqual(withSystem("You are a pirate"), withSystem("You are a poet"));
  });

  it("separates array system prompts", () => {
    const withSystem = (text) => cache.buildKey({ ...base, system: [{ type: "text", text }] });
    assert.notEqual(withSystem("You are a pirate"), withSystem("You are a poet"));
  });

  it("separates stop sequences", () => {
    assert.notEqual(keyFor({ stop_sequences: ["END"] }), keyFor({}));
    assert.notEqual(keyFor({ stop_sequences: ["END"] }), keyFor({ stop_sequences: ["STOP"] }));
  });

  it("separates top_k", () => {
    assert.notEqual(keyFor({ top_k: 1 }), keyFor({ top_k: 40 }));
  });

  it("separates extended thinking budgets", () => {
    const thinking = (budget_tokens) => ({ thinking: { type: "enabled", budget_tokens } });
    assert.notEqual(keyFor(thinking(2000)), keyFor({}));
    assert.notEqual(keyFor(thinking(2000)), keyFor(thinking(8000)));
  });

  it("does not depend on object key order inside the new fields", () => {
    const a = keyFor({ thinking: { type: "enabled", budget_tokens: 2000 } });
    const b = keyFor({ thinking: { budget_tokens: 2000, type: "enabled" } });
    assert.equal(a, b);
  });
});
