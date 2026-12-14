'use strict';

process.env.DELTA_TOOL_OUTPUT_ENABLED = 'true';

const test = require('node:test');
const assert = require('node:assert');
const { compressHistory } = require('../src/context/compression');

// Keep the first output under the 500-char compression floor so it is sent
// verbatim and becomes a complete delta base. (Larger outputs are truncated by
// Distill, and a delta against a truncated base is correctly rejected.)
function testOutput(extra) {
  const lines = ['PASS test/unit/a.test.js'];
  for (let i = 0; i < 60 && lines.join('\n').length < 480; i++) {
    lines.push(`  ✓ case ${i} (${i} ms)`);
  }
  if (extra) lines.push(extra);
  return lines.join('\n');
}

const FIRST = testOutput(null);
const SECOND = testOutput('  ✕ case 7 failed: expected 3 received 4 in budget.test.js');

test('fixtures are on the right side of the 500-char floor', () => {
  assert.ok(FIRST.length <= 500, `first too long: ${FIRST.length}`);
  assert.ok(SECOND.length > 500, `second too short: ${SECOND.length}`);
});

function buildMessages() {
  return [
    { role: 'user', content: 'task: run the test suite' },
    { role: 'assistant', content: [{ type: 'text', text: 'running the suite' }] },
    { role: 'user', content: 'go ahead' },
    // recent window starts here
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: FIRST }] },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'npm test' } }],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: SECOND }] },
    { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    { role: 'user', content: 'thanks' },
  ];
}

function toolResults(messages) {
  const out = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'tool_result') out.push(String(block.content));
    }
  }
  return out;
}

test('delta-encodes a repeated tool result against the previous sent text', () => {
  const out = compressHistory(buildMessages(), { keepRecentTurns: 6, deltaEnabled: true });
  const results = toolResults(out);

  assert.strictEqual(results.length, 2, 'tool results must not be dropped');
  assert.ok(results[1].length < SECOND.length, 'second result was not shortened');
  assert.ok(
    /\[(Added|Removed) \d+ lines\]/.test(results[1]) || results[1].includes('[No changes]'),
    `second result is not a delta: ${results[1].slice(0, 120)}`
  );
  assert.ok(results[1].includes('✕ case 7 failed'), 'changed line missing from the delta');});

test('does not delta when disabled', () => {
  const out = compressHistory(buildMessages(), { keepRecentTurns: 6, deltaEnabled: false });
  const results = toolResults(out);
  assert.strictEqual(results.length, 2);
  assert.ok(!/\[(Added|Removed) \d+ lines\]/.test(results[1]), 'delta applied while disabled');
});

test('does not delta across different tool targets', () => {
  const messages = buildMessages();
  messages[5].content[0].input = { command: 'npm run lint' };
  const out = compressHistory(messages, { keepRecentTurns: 6, deltaEnabled: true });
  const results = toolResults(out);
  assert.ok(!/\[(Added|Removed) \d+ lines\]/.test(results[1]), 'delta applied across targets');
});
