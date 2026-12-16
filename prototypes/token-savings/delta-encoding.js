'use strict';

/**
 * Delta-encoded repeated tool output (prototype).
 *
 * Lynkr already contains a delta renderer: `distill.deltaRender(previous,
 * current)` (`src/context/distill.js:120`). `compressToolResults` accepts a
 * `previousResult` option (`src/context/compression.js:382`), but no caller
 * ever supplies it — `grep -rn "previousResult" src` finds only the parameter
 * and its use. So iterative agents resend a full (possibly RTK-compressed)
 * test log, grep, or file read on every turn instead of the lines that
 * changed.
 *
 * This wrapper adds the two things missing before it is safe to turn on:
 *   1. a high similarity floor (a loose set-diff at similarity 0.3 is not
 *      enough to replace a tool result), and
 *   2. preservation of removed lines that look like failures/errors, because
 *      `deltaRender` only reports "[Removed N lines]" and would otherwise
 *      hide a test that stopped failing (or a new error disappearing).
 *
 * The first result of a sequence is always sent in full; each later result is
 * encoded against the immediately previous one, which is still present in the
 * transcript. If anything looks unsafe, it falls back to the full text.
 *
 * @module prototypes/token-savings/delta-encoding
 */

const Module = require('module');
const path = require('path');

// `distill` only needs the logger. Stub it so this runs without node_modules.
function loadDistill() {
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (
      request === '../logger' &&
      parent &&
      typeof parent.filename === 'string' &&
      parent.filename.endsWith(path.join('src', 'context', 'distill.js'))
    ) {
      return { debug() {}, info() {}, warn() {}, error() {} };
    }
    return original.call(this, request, parent, isMain);
  };
  try {
    return require('../../src/context/distill');
  } finally {
    Module._load = original;
  }
}

const { deltaRender } = loadDistill();

const DEFAULTS = {
  // Line-overlap floor, computed from deltaRender's added/removed counts over
  // the unique-line counts. The built-in 0.3 is for *deciding whether to diff*
  // in a summarizer; it is far too permissive when the output replaces a tool
  // result the model may rely on.
  similarityThreshold: 0.5,
  // A delta must actually be smaller than the full text to be used.
  minSavings: 0.3,
  // Removed lines matching this are shown in full, not just counted.
  importantRemoved: /(fail|error|exception|✕|✖|✗|panic|fatal)/i,
  maxImportantRemoved: 10,
};

function encodeSequence(results, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  if (!Array.isArray(results) || results.length === 0) {
    return { results: [], stats: emptyStats() };
  }

  const encoded = [];
  const stats = emptyStats();
  let previous = null;

  for (const [i, current] of results.entries()) {
    const text = String(current ?? '');
    stats.originalChars += text.length;
    stats.runs++;

    if (i === 0 || previous === null) {
      encoded.push(text);
      stats.fullResults++;
      stats.encodedChars += text.length;
      previous = text;
      continue;
    }

    const delta = deltaRender(previous, text, {
      // Always compute the diff, then apply our own gate. `deltaRender`'s
      // built-in similarity is a set-of-unique-lines Jaccard, which badly
      // under-scores repetitive logs (12 identical "PASS" prefixes collapse
      // to one line).
      similarityThreshold: 0,
    });

    const lineOverlap = delta.isDelta
      ? 1 -
        (delta.addedCount + delta.removedCount) /
          Math.max(1, uniqueLineCount(previous) + uniqueLineCount(text))
      : 0;

    const removedImportant = delta.isDelta
      ? removedImportantLines(previous, text, opts)
      : [];

    const rendered = delta.isDelta
      ? renderDelta(delta, removedImportant)
      : text;

    const savings = text.length > 0 ? 1 - rendered.length / text.length : 0;
    if (delta.isDelta && lineOverlap >= opts.similarityThreshold && savings >= opts.minSavings) {
      encoded.push(rendered);
      stats.deltas++;
      stats.encodedChars += rendered.length;
      stats.removedImportant += removedImportant.length;
    } else {
      encoded.push(text);
      stats.fullResults++;
      stats.encodedChars += text.length;
      if (lineOverlap < opts.similarityThreshold) stats.rejectedForSimilarity++;
      else stats.rejectedForSize++;
    }
    previous = text;
  }

  stats.savingsPercent =
    stats.originalChars > 0
      ? Math.round((1 - stats.encodedChars / stats.originalChars) * 1000) / 10
      : 0;
  return { results: encoded, stats };
}

function uniqueLineCount(text) {
  return new Set(
    String(text)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  ).size;
}

function removedImportantLines(previous, current, opts) {
  const prevLines = String(previous).split('\n');
  const curr = new Set(String(current).split('\n'));
  return prevLines
    .filter((line) => !curr.has(line) && opts.importantRemoved.test(line))
    .slice(0, opts.maxImportantRemoved);
}

function renderDelta(delta, removedImportant) {
  let out = '[delta vs previous run]\n';
  out += delta.result;
  if (removedImportant.length > 0) {
    out += `\n[removed lines that mattered]\n${removedImportant.join('\n')}`;
  }
  return out;
}

function emptyStats() {
  return {
    runs: 0,
    deltas: 0,
    fullResults: 0,
    rejectedForSimilarity: 0,
    rejectedForSize: 0,
    removedImportant: 0,
    originalChars: 0,
    encodedChars: 0,
    savingsPercent: 0,
  };
}

module.exports = {
  encodeSequence,
  DEFAULTS,
  // exposed for tests
  _loadDistill: loadDistill,
};
