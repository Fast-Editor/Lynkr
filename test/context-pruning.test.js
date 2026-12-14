'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { pruneContextMessages } = require('../src/context/context-pruning');

function bigLog(label) {
  return `${label}: build output line\n`.repeat(120);
}

function build(n) {
  const messages = [{ role: 'user', content: 'Fix the auth token expiry bug in the middleware' }];
  for (let i = 0; i < n; i++) {
    const output = i === 1 ? `Traceback: token expiry in auth middleware\n${bigLog('auth')}` : bigLog(`noise${i}`);
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `Step ${i}` },
        { type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { cmd: i, body: 'x'.repeat(800) } },
      ],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: output }],
    });
  }
  return messages;
}

test('prunes stale results, keeps pairing and the recent window', () => {
  const messages = build(12);
  const { messages: out, stats } = pruneContextMessages(messages);

  const ids = new Set();
  const resultIds = [];
  for (const msg of out) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'tool_use') ids.add(block.id);
      if (block.type === 'tool_result') resultIds.push(block.tool_use_id);
    }
  }
  assert.strictEqual(resultIds.length, 12);
  for (const id of resultIds) assert.ok(ids.has(id), `orphan ${id}`);

  assert.ok(stats.resultsElided >= 3, `expected elisions, got ${stats.resultsElided}`);
  assert.ok(stats.inputsElided >= 1, 'expected stale tool_use inputs to be elided');
  assert.ok(stats.savingsPercent >= 30, `expected >=30%, got ${stats.savingsPercent}%`);

  // Last 4 results verbatim.
  const all = [];
  for (const msg of messages) if (Array.isArray(msg.content)) for (const b of msg.content) if (b.type === 'tool_result') all.push(b);
  const got = [];
  for (const msg of out) if (Array.isArray(msg.content)) for (const b of msg.content) if (b.type === 'tool_result') got.push(b);
  for (let i = all.length - 4; i < all.length; i++) assert.deepStrictEqual(got[i], all[i]);
});

test('is idempotent and deterministic', () => {
  const messages = build(12);
  const a = pruneContextMessages(messages);
  const b = pruneContextMessages(messages);
  assert.deepStrictEqual(a.messages, b.messages);
  const again = pruneContextMessages(a.messages);
  assert.strictEqual(again.stats.resultsElided, 0);
  assert.strictEqual(again.stats.inputsElided, 0);
  assert.deepStrictEqual(again.messages, a.messages);
});

test('keeps a stale result that matches the original task, stably', () => {
  const opts = { keepRelevantResults: 1 };
  const a = pruneContextMessages(build(12), opts);
  const b = pruneContextMessages(build(13), opts);
  const texts = (r) =>
    r.messages
      .filter((m) => Array.isArray(m.content))
      .flatMap((m) => m.content)
      .filter((x) => x.type === 'tool_result')
      .map((x) => String(x.content));

  assert.ok(a.stats.resultsKeptRelevant >= 1);
  const auth = texts(a).find((t) => t.includes('Traceback: token expiry'));
  assert.ok(auth && auth.includes('build output line'), 'task-relevant result was elided');
  // Same bucket -> identical prefix decisions.
  assert.deepStrictEqual(texts(a).slice(0, 8), texts(b).slice(0, 8));
});

test('prunes OpenAI-shaped tool messages and tool_calls arguments', () => {
  const big = 'build output line\n'.repeat(120);
  const messages = [{ role: 'user', content: 'run it' }];
  for (let i = 0; i < 8; i++) {
    messages.push({
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: `call_${i}`,
          type: 'function',
          function: {
            name: 'Bash',
            arguments: JSON.stringify({ command: `make ${i}`, script: 'x'.repeat(800) }),
          },
        },
      ],
    });
    messages.push({ role: 'tool', tool_call_id: `call_${i}`, content: big + i });
  }

  const { messages: out, stats } = pruneContextMessages(messages);
  assert.ok(stats.resultsElided >= 1, 'no tool message elided');
  assert.ok(stats.inputsElided >= 1, 'no tool_calls argument elided');

  const toolMsgs = out.filter((m) => m.role === 'tool');
  assert.ok(String(toolMsgs[0].content).startsWith('[tool result elided:'));
  assert.ok(String(toolMsgs[7].content).includes('build output line'), 'recent result changed');

  const calls = out.filter((m) => m.role === 'assistant').map((m) => m.tool_calls[0]);
  assert.ok(calls[0].function.arguments.includes('[input elided:'), 'stale input kept');
  assert.ok(calls[7].function.arguments.includes('x'.repeat(800)), 'recent input changed');
});

test('respects the size floor', () => {
  const messages = build(12);
  const { messages: out } = pruneContextMessages(messages, {
    minElideChars: 1e9,
    elideImages: false,
    collapseDuplicates: false,
    elideToolUseInputs: false,
  });
  assert.deepStrictEqual(out, messages);
});
