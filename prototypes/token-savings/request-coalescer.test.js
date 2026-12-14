'use strict';

const assert = require('assert');
const { describe, it } = require('node:test');
const { RequestCoalescer, coalescingKey } = require('./request-coalescer');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function body(overrides = {}) {
  return {
    model: 'claude-sonnet-4-6',
    max_tokens: 4096,
    messages: [
      { role: 'user', content: 'Review the compression changes in src/context/compression.js' },
    ],
    tools: [{ name: 'read_file', description: 'Read a file', input_schema: { type: 'object' } }],
    ...overrides,
  };
}

describe('in-flight request coalescing', () => {
  it('collapses concurrent identical requests into one provider call', async () => {
    const coalescer = new RequestCoalescer();
    let calls = 0;
    const provider = async () => {
      calls++;
      await sleep(25);
      return { id: 'msg_1', usage: { input_tokens: 12000, output_tokens: 400 } };
    };

    const key = coalescingKey(body());
    const results = await Promise.all(
      Array.from({ length: 10 }, () => coalescer.run(key, provider))
    );

    console.log(`[coalescer] 10 concurrent identical requests -> ${calls} provider call(s)`);
    assert.strictEqual(calls, 1);
    assert.strictEqual(results.length, 10);
    for (const result of results) assert.deepStrictEqual(result, results[0]);
    assert.deepStrictEqual(coalescer.stats, {
      started: 1,
      joined: 9,
      completed: 1,
      failed: 0,
      evicted: 0,
    });
    assert.strictEqual(coalescer.size, 0, 'in-flight map must clear after settle');
  });

  it('does not merge different prompts or sampling parameters', async () => {
    const coalescer = new RequestCoalescer();
    let calls = 0;
    const provider = async () => {
      calls++;
      await sleep(10);
      return calls;
    };

    const variants = [
      body(),
      body({ messages: [{ role: 'user', content: 'Different task' }] }),
      body({ temperature: 0.7 }),
      body({ max_tokens: 8192 }),
    ];
    const keys = variants.map(coalescingKey);
    assert.strictEqual(new Set(keys).size, 4, 'each variant needs its own key');

    await Promise.all(variants.map((variant, i) => coalescer.run(keys[i], provider)));
    assert.strictEqual(calls, 4);
    assert.strictEqual(coalescer.stats.joined, 0);
  });

  it('ignores volatile transport fields and object key order', () => {
    const a = body({ stream: true, metadata: { request_id: 'abc' } });
    const b = {
      tools: body().tools,
      messages: body().messages,
      max_tokens: 4096,
      model: 'claude-sonnet-4-6',
      stream: true,
      metadata: { request_id: 'xyz' },
    };
    assert.strictEqual(coalescingKey(a), coalescingKey(b));
  });

  it('hashes images instead of keying on base64 bytes', () => {
    const image = (data) => ({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
        { type: 'text', text: 'What is wrong with this screenshot?' },
      ],
    });
    const one = coalescingKey(body({ messages: [image('AAAA')] }));
    const same = coalescingKey(body({ messages: [image('AAAA')] }));
    const different = coalescingKey(body({ messages: [image('BBBB')] }));
    assert.strictEqual(one, same);
    assert.notStrictEqual(one, different);
  });

  it('propagates failures to every waiter and allows a retry', async () => {
    const coalescer = new RequestCoalescer();
    let calls = 0;
    const failing = async () => {
      calls++;
      await sleep(10);
      throw new Error('upstream 529');
    };

    const key = coalescingKey(body());
    const settled = await Promise.allSettled(
      Array.from({ length: 4 }, () => coalescer.run(key, failing))
    );
    assert.strictEqual(calls, 1);
    assert.ok(settled.every((r) => r.status === 'rejected' && /529/.test(r.reason.message)));
    assert.strictEqual(coalescer.size, 0);
    assert.strictEqual(coalescer.stats.failed, 1);

    const retried = await coalescer.run(key, async () => {
      calls++;
      return 'ok';
    });
    assert.strictEqual(retried, 'ok');
    assert.strictEqual(calls, 2);
    assert.strictEqual(coalescer.stats.started, 2);
  });
});
