'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { encodeSequence } = require('./delta-encoding');

function jestRun({ failures = [], suites = 12 } = {}) {
  const lines = [];
  for (let i = 0; i < suites; i++) {
    const failing = failures.some((f) => f.suite === i);
    lines.push(`${failing ? 'FAIL' : 'PASS'} src/module_${i}.test.js`);
    for (let j = 0; j < 3; j++) {
      const hit = failures.find((f) => f.suite === i && f.caseIndex === j);
      lines.push(`  ${hit ? '✕' : '✓'} handles case ${j} (${2 + j} ms)`);
    }
  }
  const failed = failures.length;
  lines.push('');
  lines.push(`Test Suites: ${suites - new Set(failures.map((f) => f.suite)).size} passed, ${suites} total`);
  lines.push(`Tests:       ${40 - failed} passed, ${failed} failed, 40 total`);
  lines.push('Snapshots:   0 total');
  lines.push('Time:        4.2 s');
  lines.push('Ran all test suites.');
  return lines.join('\n');
}

test('delta-encodes repeated test output and keeps failure evidence', () => {
  const runs = [
    jestRun(),
    jestRun(),
    jestRun({ failures: [{ suite: 2, caseIndex: 1 }] }),
    jestRun({ failures: [{ suite: 2, caseIndex: 1 }] }),
    jestRun(),
  ];

  const { results, stats } = encodeSequence(runs);

  assert.equal(results[0], runs[0], 'first run must stay full');
  assert.ok(stats.deltas >= 3, `expected >=3 deltas, got ${stats.deltas}`);
  assert.ok(stats.savingsPercent >= 70, `expected >=70% savings, got ${stats.savingsPercent}%`);

  assert.ok(results[2].includes('✕ handles case 1'), 'new failure line missing from delta');
  assert.ok(results[2].includes('FAIL src/module_2.test.js'), 'new failing suite missing from delta');

  assert.ok(
    results[4].includes('[removed lines that mattered]'),
    'removed failure evidence missing'
  );
  assert.ok(
    results[4].includes('✕ handles case 1'),
    'removed failing test line not preserved'
  );

  console.log(
    `[delta] ${stats.runs} runs: ${stats.originalChars} -> ${stats.encodedChars} chars ` +
      `(${stats.savingsPercent}% saved), ${stats.deltas} deltas / ${stats.fullResults} full`
  );
});

test('falls back to full text when outputs are unrelated', () => {
  const first = 'PASS everything\nTests: 40 passed\nRan all test suites.';
  const second = 'fatal: not a git repository (or any parent)\n' + 'x'.repeat(500);
  const { results, stats } = encodeSequence([first, second]);
  assert.equal(results[1], second);
  assert.equal(stats.rejectedForSimilarity, 1);
  assert.equal(stats.deltas, 0);
});

test('reports a no-change run compactly', () => {
  const run = jestRun();
  const { results, stats } = encodeSequence([run, run, run]);
  assert.equal(results[1], '[delta vs previous run]\n[No changes]');
  assert.equal(results[2], results[1]);
  assert.ok(stats.deltas >= 2);
  assert.ok(stats.savingsPercent > 60, `expected >60%, got ${stats.savingsPercent}%`);
});

test('is deterministic and caps preserved removed lines', () => {
  const before = jestRun({
    failures: Array.from({ length: 20 }, (_, i) => ({ suite: i % 5, caseIndex: i % 3 })),
  });
  const after = jestRun();
  const a = encodeSequence([before, after]);
  const b = encodeSequence([before, after]);
  assert.deepStrictEqual(a, b);

  const removed = a.results[1].split('[removed lines that mattered]')[1] || '';
  assert.ok(removed.trim().split('\n').filter(Boolean).length <= 10);
});
