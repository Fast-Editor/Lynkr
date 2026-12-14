'use strict';

/**
 * In-flight request coalescing (single-flight).
 *
 * The semantic cache only helps after a response has been stored. Two
 * identical requests that overlap in time (client retries, duplicated tabs,
 * reconnects, parallel subagents) both pay for a full completion. This module
 * collapses them: the first caller runs the provider call, the rest await the
 * same promise.
 *
 * Safety rules:
 *   - Keys are canonical (sorted object keys) and include the auth identity,
 *     so requests from different tenants never share a completion.
 *   - Volatile transport fields are ignored; anything that can change the
 *     generated text (model, messages, tools, sampling, thinking) is included.
 *   - Streaming responses are never coalesced (a stream can be consumed once).
 *   - A rejected call is removed immediately, so a retry starts fresh; all
 *     waiters see the same error.
 *   - Waiters get their own shallow copy of the response object (and a cloned
 *     JSON body) so downstream mutations cannot leak between requests.
 *
 * @module cache/in-flight
 */

const crypto = require('crypto');

// Fields that do not change the completion and would only split keys.
const VOLATILE_KEYS = new Set([
  'metadata',
  'request_id',
  'requestId',
  'id',
  'stream_options',
  'user',
]);

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    // Hash very long strings (file bodies, base64) instead of embedding them.
    if (typeof value === 'string' && value.length > 512) {
      return `"sha1:${crypto.createHash('sha1').update(value).digest('hex')}"`;
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => !VOLATILE_KEYS.has(k))
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function canonicalKey(payload, extra = {}) {
  const material = stableStringify({ payload, extra });
  return crypto.createHash('sha1').update(material).digest('hex');
}

function cloneResponse(response) {
  if (!response || typeof response !== 'object') return response;
  if (response.stream) return response; // never shared, see run()
  const copy = { ...response };
  if (response.json && typeof response.json === 'object') {
    try {
      copy.json = structuredClone(response.json);
    } catch {
      // Non-cloneable body: share it rather than fail the request.
      copy.json = response.json;
    }
  }
  return copy;
}

class InFlightCoalescer {
  constructor({ maxEntries = 1000 } = {}) {
    this.pending = new Map();
    this.maxEntries = maxEntries;
    this.stats = { runs: 0, shared: 0, providerCalls: 0, bypassed: 0 };
  }

  /**
   * Run `fn` once for every identical `key` that overlaps in time.
   *
   * @param {string} key - from canonicalKey()
   * @param {() => Promise<any>} fn
   * @returns {Promise<any>}
   */
  async run(key, fn) {
    const existing = this.pending.get(key);
    if (existing) {
      this.stats.shared++;
      return existing.then(cloneResponse);
    }

    this.stats.runs++;
    if (this.pending.size >= this.maxEntries) {
      // Do not let a burst grow unbounded: serve this one directly.
      this.stats.bypassed++;
      return fn();
    }

    this.stats.providerCalls++;
    const promise = (async () => {
      try {
        return await fn();
      } finally {
        // Deleted before waiters resume, so a failure never poisons a retry.
        this.pending.delete(key);
      }
    })();
    this.pending.set(key, promise);
    return promise;
  }

  get pendingCount() {
    return this.pending.size;
  }
}

let singleton = null;

function getInFlightCoalescer(options) {
  if (!singleton || options) singleton = new InFlightCoalescer(options);
  return singleton;
}

module.exports = {
  InFlightCoalescer,
  getInFlightCoalescer,
  canonicalKey,
  stableStringify,
};
