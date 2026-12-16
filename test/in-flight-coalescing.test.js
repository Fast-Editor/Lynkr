'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { InFlightCoalescer, canonicalKey } = require('../src/cache/in-flight');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('collapses concurrent identical calls into one provider call', async () => {
  const c = new InFlightCoalescer();
  const gate = deferred();
  let calls = 0;
  const fn = async () => {
    calls++;
    await gate.promise;
    return { ok: true, json: { text: 'hello' } };
  };

  const key = canonicalKey({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  const waiters = Array.from({ length: 10 }, () => c.run(key, fn));
  assert.strictEqual(calls, 1, 'provider called more than once');
  gate.resolve();
  const results = await Promise.all(waiters);

  assert.strictEqual(calls, 1);
  assert.strictEqual(c.stats.shared, 9);
  assert.ok(results.every((r) => r.json.text === 'hello'));
  // Each waiter gets its own body object.
  results[1].json.text = 'mutated';
  assert.strictEqual(results[2].json.text, 'hello');
});

test('does not merge different payloads', async () => {
  const c = new InFlightCoalescer();
  let calls = 0;
  const fn = async () => {
    calls++;
    return { ok: true, json: { n: calls } };
  };
  const a = canonicalKey({ model: 'm', temperature: 0.2 });
  const b = canonicalKey({ model: 'm', temperature: 0.9 });
  await Promise.all([c.run(a, fn), c.run(b, fn)]);
  assert.strictEqual(calls, 2);
});

test('ignores volatile fields and key order', () => {
  const a = canonicalKey({ model: 'm', messages: [{ role: 'user', content: 'x' }], metadata: { a: 1 } });
  const b = canonicalKey({ messages: [{ content: 'x', role: 'user' }], model: 'm', request_id: 'abc' });
  assert.strictEqual(a, b);
});

test('propagates failures to every waiter and allows a retry', async () => {
  const c = new InFlightCoalescer();
  const gate = deferred();
  let calls = 0;
  const failing = async () => {
    calls++;
    await gate.promise;
    throw new Error('provider down');
  };
  const key = canonicalKey({ model: 'm' });
  const p1 = c.run(key, failing);
  const p2 = c.run(key, failing);
  gate.reject(new Error('provider down'));

  const settled = await Promise.allSettled([p1, p2]);
  assert.ok(settled.every((s) => s.status === 'rejected'));
  assert.strictEqual(calls, 1);

  // Retry after settlement runs again.
  const retry = await c.run(key, async () => ({ ok: true }));
  assert.deepStrictEqual(retry, { ok: true });
  assert.strictEqual(calls, 1);
});

test('bounds the in-flight map', async () => {
  const c = new InFlightCoalescer({ maxEntries: 1 });
  const gate = deferred();
  const slow = () => gate.promise;
  const first = c.run('a', slow);
  const second = c.run('b', slow);
  assert.strictEqual(c.stats.bypassed, 1);
  gate.resolve('done');
  assert.deepStrictEqual(await Promise.all([first, second]), ['done', 'done']);
});
