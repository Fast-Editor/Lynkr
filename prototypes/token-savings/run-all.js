'use strict';

/**
 * Run every token-savings prototype test and print a compact summary.
 *
 * Usage (no system Node required):
 *   ELECTRON_RUN_AS_NODE=1 "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)" \
 *     prototypes/token-savings/run-all.js
 */

const { spawnSync } = require('child_process');
const path = require('path');

const TESTS = [
  'context-pruning.test.js',
  'tool-disclosure.test.js',
  'request-coalescer.test.js',
  'delta-encoding.test.js',
];

let failed = 0;
for (const test of TESTS) {
  const file = path.join(__dirname, test);
  console.log(`\n=== ${test} ===`);
  const result = spawnSync(process.execPath, [file], {
    stdio: 'inherit',
    env: process.env,
  });
  if (result.status !== 0) failed++;
}

console.log(`\n${TESTS.length - failed}/${TESTS.length} prototype suites passed`);
process.exit(failed === 0 ? 0 : 1);
