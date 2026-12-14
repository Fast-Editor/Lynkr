'use strict';

const assert = require('assert');
const { describe, it } = require('node:test');
const { pruneContext, createTeeStore } = require('./context-pruning');

// ---------------------------------------------------------------------------
// Synthetic, realistic agent transcript
// ---------------------------------------------------------------------------

const FILE_READ = Array.from({ length: 90 }, (_, i) =>
  `${String(i + 1).padStart(4, ' ')} |   const handler${i} = async (req, res) => { /* route ${i} */ };`
).join('\n');

const TEST_LOG = [
  'PASS test/unit/router.test.js (41 tests)',
  ...Array.from({ length: 120 }, (_, i) => `  ✓ handles payload variant ${i} (${2 + (i % 7)} ms)`),
  'FAIL test/unit/budget.test.js',
  '  ● over-budget payload is compressed',
  '    Expected 12000 to be less than 9000',
  'Tests: 1 failed, 161 passed, 162 total',
].join('\n');

const JSON_PAYLOAD = JSON.stringify(
  {
    items: Array.from({ length: 240 }, (_, i) => ({
      id: i,
      name: `resource-${i}`,
      status: i % 11 === 0 ? 'degraded' : 'healthy',
      metrics: { cpu: (i % 90) / 10, memory_mb: 128 + i, restarts: i % 3 },
      labels: { env: 'prod', region: ['us-east-1', 'eu-west-1'][i % 2] },
    })),
  },
  null,
  2
);

const GREP_OUTPUT = Array.from({ length: 220 }, (_, i) =>
  `src/context/file${i % 17}.js:${i + 1}:  const value${i} = compute(${i});`
).join('\n');

const GIT_DIFF = [
  'diff --git a/src/context/compression.js b/src/context/compression.js',
  ...Array.from({ length: 140 }, (_, i) => `+  // rewritten line ${i} with some explanatory prose`),
  ...Array.from({ length: 40 }, (_, i) => `-  // removed line ${i}`),
].join('\n');

const SMALL_OUTPUT = 'src/context/compression.js:42:  const total = 0;';

function imageBlock(label) {
  return {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: `FAKE_BASE64_${label}` },
  };
}

/**
 * Build conversation history turn by turn. Each turn is a tool-using exchange;
 * `history[t]` is the message list a provider would receive on the model call
 * that produces turn t's tool call.
 */
function buildTranscript() {
  const sizes = [
    ['Read', FILE_READ],
    ['Bash', TEST_LOG],
    ['mcp__infra__list_resources', JSON_PAYLOAD],
    ['Grep', GREP_OUTPUT],
    ['Bash', GIT_DIFF],
    ['Read', FILE_READ],
    ['Bash', SMALL_OUTPUT],
    ['Bash', TEST_LOG],
    ['Read', FILE_READ],
    ['Grep', GREP_OUTPUT],
    ['Bash', GIT_DIFF],
    ['Bash', TEST_LOG],
  ];

  const base = [
    { role: 'user', content: 'Refactor the compression pipeline and keep the tests green.' },
    { role: 'assistant', content: [{ type: 'text', text: 'I will inspect the compression module first.' }] },
    { role: 'user', content: 'Go ahead.' },
  ];

  const history = [base];
  let messages = structuredClone(base);

  sizes.forEach(([tool, output], i) => {
    const toolUseId = `toolu_${String(i + 1).padStart(3, '0')}`;
    const assistant = {
      role: 'assistant',
      content: [
        { type: 'text', text: `Step ${i + 1}: running ${tool}.` },
        { type: 'tool_use', id: toolUseId, name: tool, input: { step: i + 1 } },
      ],
    };
    const resultContent =
      i === 6
        ? SMALL_OUTPUT
        : i === 5
          ? [
              { type: 'text', text: 'Screenshot of the failing dashboard:' },
              imageBlock(`turn-${i}`),
            ]
          : i === 11
            ? [
                { type: 'text', text: 'Recent screenshot (must be kept):' },
                imageBlock(`recent-${i}`),
              ]
            : output;
    const user = {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: resultContent,
          ...(i === 7 ? { is_error: true } : {}),
        },
      ],
    };
    messages = [...messages, assistant, user];
    history.push(messages);
  });

  return history;
}

function billedTokens(history, options, tee) {
  let total = 0;
  const perTurn = [];
  for (const messages of history) {
    const { stats } = pruneContext(messages, {
      ...options,
      onElide: tee ? (content) => tee.put(content) : undefined,
    });
    total += stats.tokensAfter;
    perTurn.push({ before: stats.tokensBefore, after: stats.tokensAfter });
  }
  return { total, perTurn };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('stale tool-exchange pruning', () => {
  it('cuts a late-turn payload by at least 30% and keeps invariants', () => {
    const history = buildTranscript();
    const tee = createTeeStore();
    const latest = history[history.length - 1];
    const { messages, stats } = pruneContext(latest, { onElide: (c) => tee.put(c) });

    console.log(
      `[pruning] latest payload: ${stats.tokensBefore} -> ${stats.tokensAfter} tokens ` +
        `(${stats.savingsPercent}% saved), elided ${stats.resultsElided} results / ${stats.imagesElided} images`
    );
    assert.ok(stats.savingsPercent >= 30, `expected >=30% savings, got ${stats.savingsPercent}%`);
    assert.ok(stats.resultsElided >= 3, `expected several elisions, got ${stats.resultsElided}`);

    // 1. Every tool_result still has a matching tool_use (no orphans).
    const toolUseIds = new Set();
    const resultIds = [];
    for (const msg of messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block.type === 'tool_use') toolUseIds.add(block.id);
        if (block.type === 'tool_result') resultIds.push(block.tool_use_id);
      }
    }
    for (const id of resultIds) {
      assert.ok(toolUseIds.has(id), `orphan tool_result ${id}`);
    }
    assert.strictEqual(resultIds.length, 12, 'no tool_result may be dropped');

    // 2. The last 4 results are verbatim.
    const allResults = [];
    for (const msg of latest) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) if (block.type === 'tool_result') allResults.push(block);
    }
    const prunedResults = [];
    for (const msg of messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) if (block.type === 'tool_result') prunedResults.push(block);
    }
    for (let i = allResults.length - 4; i < allResults.length; i++) {
      assert.deepStrictEqual(prunedResults[i], allResults[i], `recent result ${i} was modified`);
    }

    // 3. Error results survive.
    const errorIndex = 7;
    assert.deepStrictEqual(prunedResults[errorIndex], allResults[errorIndex], 'error result was elided');

    // 4. Placeholders carry a tee reference and the full output is recoverable.
    const elided = prunedResults.filter((b) => String(b.content).startsWith('[tool result elided:'));
    assert.ok(elided.length > 0);
    for (const block of elided) {
      const match = /Full output: (tee_[0-9a-f]{16})\./.exec(block.content);
      assert.ok(match, `missing tee ref in: ${block.content}`);
      assert.ok(tee.get(match[1]), 'tee store lost the original payload');
    }

    // 5. Old image gone, recent image kept.
    const text = JSON.stringify(messages);
    assert.ok(!text.includes('FAKE_BASE64_turn-5'), 'old image bytes still present');
    assert.ok(text.includes('FAKE_BASE64_recent-11'), 'recent image was wrongly removed');
  });

  it('is deterministic and idempotent', () => {
    const history = buildTranscript();
    const latest = history[history.length - 1];
    const a = pruneContext(latest, { onElide: (c) => createTeeStore().put(c) });
    const b = pruneContext(latest, { onElide: (c) => createTeeStore().put(c) });
    assert.deepStrictEqual(a.messages, b.messages, 'output differs between runs');

    const second = pruneContext(a.messages, { onElide: (c) => createTeeStore().put(c) });
    assert.strictEqual(second.stats.resultsElided, 0, 'second pass elided more results');
    assert.deepStrictEqual(second.messages, a.messages, 'second pass changed the payload');
  });

  it('respects minElideChars', () => {
    const history = buildTranscript();
    const latest = history[history.length - 1];
    const { messages, stats } = pruneContext(latest, {
      minElideChars: 100000,
      elideImages: false,
      collapseDuplicates: false,
    });
    assert.strictEqual(stats.resultsElided, 0, 'nothing should pass a 100k-char floor');
    assert.deepStrictEqual(messages, latest);
  });

  it('collapses exact duplicate outputs onto the first intact result', () => {
    const copy = 'identical boot log line\n'.repeat(60);
    const messages = [
      { role: 'user', content: 'check the service twice' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_a', name: 'Bash', input: {} }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: copy }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_b', name: 'Bash', input: {} }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_b', content: copy }] },
    ];

    const { messages: out, stats } = pruneContext(messages, { keepRecentToolResults: 4 });
    assert.strictEqual(stats.duplicatesCollapsed, 1);
    const second = out[4].content[0].content;
    assert.ok(second.includes('identical to toolu_a'), `got: ${second}`);
    assert.ok(!second.includes('identical boot log line'), 'duplicate body was not removed');
  });

  it('keeps the pruned prefix stable between bucket advances', () => {
    const output = 'line of build output\n'.repeat(80);
    const historyAt = (n) => {
      const messages = [
        { role: 'user', content: 'run the build repeatedly' },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      ];
      for (let i = 0; i < n; i++) {
        messages.push({
          role: 'assistant',
          content: [{ type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { i } }],
        });
        messages.push({
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: output }],
        });
      }
      return messages;
    };

    const resultsAt = (n) => {
      const { messages } = pruneContext(historyAt(n));
      const out = [];
      for (const msg of messages) {
        if (!Array.isArray(msg.content)) continue;
        for (const block of msg.content) if (block.type === 'tool_result') out.push(block.content);
      }
      return out;
    };

    const nine = resultsAt(9);
    const ten = resultsAt(10);
    const eleven = resultsAt(11);
    // All three live in the same bucket: the elided prefix must be identical.
    assert.deepStrictEqual(nine.slice(0, 4), ten.slice(0, 4));
    assert.deepStrictEqual(ten.slice(0, 4), eleven.slice(0, 4));
    assert.ok(!String(nine[4]).startsWith('[tool result elided:'), 'frontier advanced inside a bucket');
    assert.ok(!String(eleven[7]).startsWith('[tool result elided:'), 'frontier advanced inside a bucket');

    // Rolling into the next bucket elides the accumulated results at once.
    const twelve = resultsAt(12);
    assert.deepStrictEqual(eleven.slice(0, 4), twelve.slice(0, 4));
    for (let i = 4; i < 8; i++) {
      assert.ok(String(twelve[i]).startsWith('[tool result elided:'), `result ${i} not elided at bucket roll`);
    }
  });

  it('elides stale tool_use inputs and, opt-in, old assistant text', () => {
    const FILE_BODY = Array.from(
      { length: 80 },
      (_, i) => `export function fn${i}() { return ${i}; }`
    ).join('\n');
    const ANALYSIS = 'I inspected the module and traced the handler. '.repeat(160);

    const build = (n) => {
      const messages = [
        { role: 'user', content: 'Refactor the module.' },
        { role: 'assistant', content: [{ type: 'text', text: ANALYSIS }] },
      ];
      for (let i = 0; i < n; i++) {
        messages.push({
          role: 'assistant',
          content: [
            { type: 'text', text: `Step ${i}: writing file ${i}.` },
            {
              type: 'tool_use',
              id: `toolu_${i}`,
              name: 'Write',
              input: { file_path: `src/file${i}.js`, content: FILE_BODY },
            },
          ],
        });
        messages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: `toolu_${i}`,
              content: `Wrote ${FILE_BODY.length} bytes to src/file${i}.js`,
            },
          ],
        });
      }
      return messages;
    };

    const messages = build(12);
    const tee = createTeeStore();
    const { messages: out, stats } = pruneContext(messages, {
      onElide: (c) => tee.put(c),
    });

    const inputs = [];
    for (const msg of out) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) if (block.type === 'tool_use') inputs.push(block);
    }

    console.log(
      `[pruning] tool_use input elision: ${stats.inputsElided} inputs, ` +
        `${stats.tokensBefore} -> ${stats.tokensAfter} tokens (${stats.savingsPercent}% saved)`
    );
    assert.ok(stats.inputsElided >= 4, `expected several input elisions, got ${stats.inputsElided}`);

    // Metadata stays; only the large string value is replaced.
    assert.strictEqual(inputs[0].id, 'toolu_0');
    assert.strictEqual(inputs[0].name, 'Write');
    assert.strictEqual(inputs[0].input.file_path, 'src/file0.js');
    assert.ok(inputs[0].input.content.startsWith('[input elided:'));

    // Recoverable through the tee store.
    const match = /Full: (tee_[0-9a-f]{16})\./.exec(inputs[0].input.content);
    assert.ok(match, 'missing tee ref in input placeholder');
    assert.strictEqual(tee.get(match[1]), FILE_BODY);

    // Most recent input is untouched.
    assert.strictEqual(inputs[inputs.length - 1].input.content, FILE_BODY);

    // Assistant text is kept by default…
    const firstText = out.find(
      (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'text' && b.text === ANALYSIS)
    );
    assert.ok(firstText, 'default pruning modified assistant text');

    // …and elided only when opted in, keeping the most recent texts.
    const opted = pruneContext(messages, {
      elideAssistantText: true,
      keepRecentAssistantTexts: 4,
      onElide: (c) => tee.put(c),
    });
    const texts = [];
    for (const msg of opted.messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) if (block.type === 'text') texts.push(block.text);
    }
    assert.strictEqual(opted.stats.assistantTextsElided, 1);
    assert.ok(texts[0].startsWith('[assistant text elided:'), `got: ${texts[0].slice(0, 40)}`);
    assert.ok(
      texts.slice(-4).every((t) => !t.startsWith('[assistant text elided:')),
      'recent assistant text was elided'
    );

    // Both new passes are idempotent.
    const again = pruneContext(out, { onElide: (c) => tee.put(c) });
    assert.strictEqual(again.stats.inputsElided, 0);
    assert.deepStrictEqual(again.messages, out);

    const againOpted = pruneContext(opted.messages, {
      elideAssistantText: true,
      onElide: (c) => tee.put(c),
    });
    assert.strictEqual(againOpted.stats.assistantTextsElided, 0);
    assert.deepStrictEqual(againOpted.messages, opted.messages);
  });

  it('keeps stale results relevant to the original task, stably across turns', () => {
    const AUTH =
      'Traceback: token expiry in auth middleware\n' +
      'stack frame auth/middleware.js:42\n'.repeat(40);
    const NOISE = 'webpack build output chunk '.repeat(60);

    const build = (n, lastUser = 'continue') => {
      const messages = [
        { role: 'user', content: 'Fix the auth token expiry bug in the middleware' },
      ];
      for (let i = 0; i < n; i++) {
        const output = i === 1 ? AUTH : `${NOISE}${i}`;
        messages.push({
          role: 'assistant',
          content: [{ type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { i } }],
        });
        messages.push({
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: output }],
        });
      }
      messages.push({ role: 'user', content: lastUser });
      return messages;
    };

    const run = (messages, options = {}) => {
      const { messages: out, stats } = pruneContext(messages, {
        keepRelevantResults: 1,
        ...options,
      });
      const results = [];
      for (const msg of out) {
        if (!Array.isArray(msg.content)) continue;
        for (const block of msg.content) if (block.type === 'tool_result') results.push(block.content);
      }
      return { results, stats };
    };

    const a = run(build(12));
    assert.ok(a.stats.resultsKeptRelevant >= 1, 'nothing was kept for relevance');
    assert.strictEqual(a.results[1], AUTH, 'task-relevant result was elided');
    assert.ok(
      String(a.results[0]).startsWith('[tool result elided:'),
      'unrelated result should still be elided'
    );

    // Same bucket: the decision must not move between turns.
    const b = run(build(13));
    assert.deepStrictEqual(a.results.slice(0, 8), b.results.slice(0, 8));

    // Anchored on the task, not the latest message.
    const c = run(build(13, 'now optimize the database connection pool'));
    assert.deepStrictEqual(b.results.slice(0, 8), c.results.slice(0, 8));

    // Off by default.
    const d = run(build(12), { keepRelevantResults: 0 });
    assert.strictEqual(d.stats.resultsKeptRelevant, 0);
    assert.ok(String(d.results[1]).startsWith('[tool result elided:'));
  });

  it('measures cumulative billed input across the whole session', () => {
    const history = buildTranscript();
    const tee = createTeeStore();
    const withTee = billedTokens(history, {}, tee);
    const without = billedTokens(
      history,
      { minElideChars: Infinity, elideImages: false, collapseDuplicates: false },
      null
    );
    const pct = Math.round((1 - withTee.total / without.total) * 1000) / 10;

    console.log('[pruning] cumulative billed input tokens by turn:');
    history.forEach((_, i) => {
      const before = without.perTurn[i].before;
      const after = withTee.perTurn[i].after;
      if (i >= 2) console.log(`  turn ${String(i).padStart(2)}: ${before} -> ${after}`);
    });
    console.log(`[pruning] session total: ${without.total} -> ${withTee.total} (${pct}% saved)`);

    assert.ok(pct >= 35, `expected >=35% cumulative savings, got ${pct}%`);
  });
});
