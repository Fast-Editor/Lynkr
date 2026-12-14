'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { sanitizePayload } = require('../src/orchestrator');

const base = (overrides = {}) => ({
  model: 'claude-sonnet-4-5',
  max_tokens: 32000,
  messages: [{ role: 'user', content: 'hi' }],
  _forceProvider: 'azure-anthropic',
  ...overrides,
});

test('caps an oversized thinking budget', () => {
  const out = sanitizePayload(
    base({ thinking: { type: 'enabled', budget_tokens: 31999 } })
  );
  assert.strictEqual(out.thinking.budget_tokens, 8192);
});

test('leaves a budget below the cap untouched', () => {
  const out = sanitizePayload(base({ thinking: { type: 'enabled', budget_tokens: 2048 } }));
  assert.strictEqual(out.thinking.budget_tokens, 2048);
});

test('keeps the budget below max_tokens', () => {
  const out = sanitizePayload(
    base({ max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 31999 } })
  );
  assert.strictEqual(out.thinking.budget_tokens, 3072);
});
