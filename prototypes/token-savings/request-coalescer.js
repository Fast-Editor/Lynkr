'use strict';

/**
 * In-flight request coalescing (prototype).
 *
 * Lynkr's semantic cache only helps after a response has been stored. If two
 * identical requests arrive while the first is still in flight (retries,
 * duplicated tabs, parallel subagents, streaming reconnects), both pay for a
 * full provider call. This collapses them into one call and fans the result
 * out to every waiter.
 *
 * This is a strict exact-match optimisation: no similarity threshold, no
 * quality risk, no prompt rewriting. It composes with the semantic cache
 * (which handles completed-request reuse).
 *
 * @module prototypes/token-savings/request-coalescer
 */

const crypto = require('crypto');

// Fields that change the provider-visible prompt / sampling and therefore must
// be part of the key.
const KEY_FIELDS = [
  'model',
  'system',
  'messages',
  'tools',
  'tool_choice',
  'max_tokens',
  'temperature',
  'top_p',
  'stop_sequences',
  'thinking',
  'output_config',
  'response_format',
];

// Volatile or transport-only fields that must not split identical work.
const IGNORED_FIELDS = new Set([
  'stream',
  'metadata',
  'user',
  'request_id',
  'lynkr_request_id',
  'trace_id',
  'cache_control',
]);

function normalise(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normalise);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (IGNORED_FIELDS.has(key)) continue;
    if (value[key] === undefined) continue;
    out[key] = normalise(value[key]);
  }
  return out;
}

/** Replace image bytes with a content hash so keys stay small and stable. */
function normaliseMedia(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(normaliseMedia);

  if (value.type === 'image' && value.source) {
    const data = value.source.data || value.source.url || '';
    const digest = crypto.createHash('sha1').update(String(data)).digest('hex').slice(0, 16);
    const source = { ...value.source };
    delete source.data;
    delete source.url;
    return { type: 'image', source: normalise(source), hash: digest };
  }
  if (value.type === 'image_url' && value.image_url?.url) {
    const digest = crypto.createHash('sha1').update(value.image_url.url).digest('hex').slice(0, 16);
    return { type: 'image_url', hash: digest };
  }

  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (IGNORED_FIELDS.has(key)) continue;
    if (value[key] === undefined) continue;
    out[key] = normaliseMedia(value[key]);
  }
  return out;
}

/**
 * Deterministic key for an Anthropic/OpenAI-shaped request body.
 * @param {object} body
 * @returns {string}
 */
function coalescingKey(body) {
  const picked = {};
  for (const field of KEY_FIELDS) {
    if (body && body[field] !== undefined) picked[field] = body[field];
  }
  const canonical = JSON.stringify(normaliseMedia(normalise(picked)));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

class RequestCoalescer {
  constructor({ maxInFlight = 4096 } = {}) {
    this.inFlight = new Map();
    this.maxInFlight = maxInFlight;
    this.stats = { started: 0, joined: 0, completed: 0, failed: 0, evicted: 0 };
  }

  /**
   * Run `fn` once per key; concurrent callers with the same key share the
   * same promise (and therefore the same provider call).
   *
   * @param {string} key
   * @param {() => Promise<any>} fn
   * @returns {Promise<any>}
   */
  run(key, fn) {
    const existing = this.inFlight.get(key);
    if (existing) {
      this.stats.joined++;
      return existing;
    }

    this.stats.started++;
    const promise = Promise.resolve()
      .then(fn)
      .then(
        (result) => {
          this.stats.completed++;
          return result;
        },
        (error) => {
          this.stats.failed++;
          throw error;
        }
      )
      .finally(() => {
        // Only delete our own entry: a subsequent run may have replaced it
        // after a settle-then-retry sequence.
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    if (this.inFlight.size > this.maxInFlight) {
      // Defensive bound; entries normally clear on settle.
      const oldest = this.inFlight.keys().next().value;
      this.inFlight.delete(oldest);
      this.stats.evicted++;
    }
    return promise;
  }

  get size() {
    return this.inFlight.size;
  }
}

module.exports = {
  RequestCoalescer,
  coalescingKey,
  normalise,
  normaliseMedia,
};
