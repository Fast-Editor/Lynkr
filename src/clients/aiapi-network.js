/**
 * AI API (aiapi.network) model list and endpoint helpers.
 *
 * GET /v1/models needs the key and returns every kind of model with a `type`
 * (text, image, video, audio, embeddings), so chat pickers keep `text` only.
 *
 * @module clients/aiapi-network
 */

const config = require("../config");
const logger = require("../logger");

const MODELS_TIMEOUT_MS = 5000;
const MODELS_TTL_MS = 5 * 60 * 1000;

let cache = null; // { key, fetchedAt, models }

/**
 * URL of another path on the configured API. Derived from the chat endpoint so
 * the key is only ever sent to the host the user configured.
 */
function apiUrl(path) {
  return config.aiapiNetwork.endpoint.replace(/\/chat\/completions\/?$/, "") + path;
}

/**
 * Text models the configured key can use, with the configured model first.
 * Falls back to the configured model alone when the list cannot be read.
 * @returns {Promise<Array<{id: string, name: string}>>}
 */
async function listTextModels() {
  const { apiKey, model } = config.aiapiNetwork;
  const url = apiUrl("/models");
  const key = `${url} ${apiKey}`;
  let live = [];

  if (cache?.key === key && Date.now() - cache.fetchedAt < MODELS_TTL_MS) {
    live = cache.models;
  } else {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { data } = await res.json();
      live = data
        .filter((m) => m.type === "text")
        .map((m) => ({ id: m.id, name: m.name || m.id }));
      cache = { key, fetchedAt: Date.now(), models: live };
    } catch (err) {
      logger.warn({ err: err.message }, "AI API (aiapi.network) model list failed, showing the configured model only");
    }
  }

  return [
    { id: model, name: "Configured Model" },
    ...live.filter((m) => m.id !== model),
  ];
}

module.exports = { apiUrl, listTextModels };
