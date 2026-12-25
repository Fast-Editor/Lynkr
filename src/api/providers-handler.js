/**
 * Provider Discovery Endpoints
 *
 * Implements cc-relay-style /v1/models and /v1/providers endpoints.
 * Dynamically discovers configured providers from .env configuration.
 *
 * @module api/providers-handler
 */

const express = require("express");
const config = require("../config");
const logger = require("../logger");
const { getHealthTracker } = require("../observability/health-tracker");
const { getCircuitBreakerRegistry } = require("../clients/circuit-breaker");

const router = express.Router();

/**
 * Get all configured providers with their models
 * Reads from config (which comes from .env) to discover what's available.
 * OrcaRouter's model list is a live capability-filtered catalog fetch
 * (authoritative when the account key works), with a verified seed fallback.
 */
async function getConfiguredProviders() {
  const providers = [];

  // Check Databricks
  if (config.databricks?.url && config.databricks?.apiKey) {
    providers.push({
      name: "databricks",
      type: "databricks",
      baseUrl: config.databricks.baseUrl,
      enabled: true,
      models: [
        { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
        { id: "claude-opus-4.5", name: "Claude Opus 4.5" },
        { id: config.modelProvider?.defaultModel || "databricks-claude-sonnet-4-5", name: "Default Model" }
      ]
    });
  }

  // Check AWS Bedrock
  if (config.bedrock?.apiKey) {
    const bedrockModels = [
      { id: config.bedrock.modelId, name: "Configured Model" }
    ];

    // Add common Bedrock models if using Claude
    if (config.bedrock.modelId?.includes("claude")) {
      bedrockModels.push(
        { id: "anthropic.claude-3-5-sonnet-20241022-v2:0", name: "Claude 3.5 Sonnet v2" },
        { id: "anthropic.claude-3-opus-20240229-v1:0", name: "Claude 3 Opus" },
        { id: "anthropic.claude-3-haiku-20240307-v1:0", name: "Claude 3 Haiku" }
      );
    }

    providers.push({
      name: "bedrock",
      type: "aws-bedrock",
      baseUrl: `https://bedrock-runtime.${config.bedrock.region}.amazonaws.com`,
      enabled: true,
      models: bedrockModels
    });
  }

  // Check Azure Anthropic
  if (config.azureAnthropic?.endpoint && config.azureAnthropic?.apiKey) {
    providers.push({
      name: "azure-anthropic",
      type: "azure-anthropic",
      baseUrl: config.azureAnthropic.endpoint,
      enabled: true,
      models: [
        { id: "claude-3-5-sonnet", name: "Claude 3.5 Sonnet" },
        { id: "claude-opus-4.5", name: "Claude Opus 4.5" }
      ]
    });
  }

  // Check Azure OpenAI
  if (config.azureOpenAI?.endpoint && config.azureOpenAI?.apiKey) {
    providers.push({
      name: "azure-openai",
      type: "azure-openai",
      baseUrl: config.azureOpenAI.endpoint,
      enabled: true,
      models: [
        { id: config.azureOpenAI.deployment || "gpt-4o", name: "Configured Deployment" },
        { id: "gpt-4o", name: "GPT-4o" },
        { id: "gpt-4-turbo", name: "GPT-4 Turbo" }
      ]
    });
  }

  // Check OpenAI
  if (config.openai?.apiKey) {
    providers.push({
      name: "openai",
      type: "openai",
      baseUrl: config.openai.endpoint || "https://api.openai.com/v1",
      enabled: true,
      models: [
        { id: config.openai.model || "gpt-4o", name: "Configured Model" },
        { id: "gpt-4o", name: "GPT-4o" },
        { id: "gpt-4o-mini", name: "GPT-4o Mini" },
        { id: "gpt-4-turbo", name: "GPT-4 Turbo" }
      ]
    });
  }

  // Check Atlas Cloud (OpenAI-compatible Chat Completions)
  if (config.atlas?.apiKey) {
    providers.push({
      name: "atlas",
      type: "atlas-cloud",
      baseUrl: config.atlas.endpoint || "https://api.atlascloud.ai/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.atlas.model || "qwen/qwen3.8-max", name: "Configured Model" },
      ]
    });
  }

  // Check Cheaper Inference (OpenAI-compatible Chat Completions)
  if (config.cheaperinference?.apiKey) {
    providers.push({
      name: "cheaperinference",
      type: "cheaper-inference",
      baseUrl: config.cheaperinference.endpoint || "https://api.cheaperinference.com/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.cheaperinference.model || "gpt-5.4-mini", name: "Configured Model" },
      ]
    });
  }

  // Check AtmoRouter (OpenAI-compatible Chat Completions)
  if (config.atmorouter?.apiKey) {
    providers.push({
      name: "atmorouter",
      type: "atmorouter",
      baseUrl: config.atmorouter.endpoint || "https://atmorouter.dev/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.atmorouter.model || "cbcn/glm-5.3", name: "Configured Model" },
      ]
    });
  }

  // Check Runcrate (OpenAI-compatible Chat Completions)
  if (config.runcrate?.apiKey) {
    providers.push({
      name: "runcrate",
      type: "runcrate",
      baseUrl: config.runcrate.endpoint || "https://api.runcrate.ai/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.runcrate.model || "deepseek-ai/DeepSeek-V4.1-Flash", name: "Configured Model" },
      ]
    });
  }

  // Check OpenScale (OpenAI-compatible Chat Completions)
  if (config.openscale?.apiKey) {
    providers.push({
      name: "openscale",
      type: "openscale",
      baseUrl: config.openscale.endpoint || "https://api.openscale.so/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.openscale.model || "deepseek/deepseek-v4.1-flash", name: "Configured Model" },
      ]
    });
  }

  // Check Standard Compute (OpenAI-compatible Chat Completions)
  if (config.standardcompute?.apiKey) {
    providers.push({
      name: "standardcompute",
      type: "standardcompute",
      baseUrl: config.standardcompute.endpoint || "https://api.stdcmpt.com/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.standardcompute.model || "StandardCompute", name: "Configured Model" },
      ]
    });
  }

  // Check Atlara (OpenAI-compatible Chat Completions)
  if (config.atlara?.apiKey) {
    providers.push({
      name: "atlara",
      type: "atlara",
      baseUrl: config.atlara.endpoint || "https://api.atlara.ai/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.atlara.model || "DeepSeek-V4.1-Flash", name: "Configured Model" },
      ]
    });
  }

  // Check bf16.ai (OpenAI-compatible Chat Completions)
  if (config.bf16?.apiKey) {
    providers.push({
      name: "bf16",
      type: "bf16",
      baseUrl: config.bf16.endpoint || "https://api.bf16.ai/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.bf16.model || "bf16/auto", name: "Configured Model" },
      ]
    });
  }

  // Check TrustedRouter (OpenAI-compatible Chat Completions)
  if (config.trustedrouter?.apiKey) {
    providers.push({
      name: "trustedrouter",
      type: "trustedrouter",
      baseUrl: config.trustedrouter.endpoint || "https://api.trustedrouter.com/v1/chat/completions",
      enabled: true,
      models: [
        { id: config.trustedrouter.model || "deepseek/deepseek-v4-flash", name: "Configured Model" },
        { id: "anthropic/claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
        { id: "openai/gpt-5.4", name: "GPT-5.4" },
        { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash" },
        { id: "x-ai/grok-4.7", name: "Grok 4.7" },
        { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
        { id: "qwen/qwen4-max", name: "Qwen4 Max" },
        { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
        { id: "z-ai/glm-5.3", name: "GLM 5.3" },
        { id: "mistralai/mistral-large-4", name: "Mistral Large 4" },
        { id: "meta-llama/llama-4-maverick", name: "Llama 4 Maverick" },
        { id: "minimax/minimax-m4", name: "MiniMax M4" },
      ]
    });
  }

  // Check OpenRouter
  if (config.openrouter?.apiKey) {
    providers.push({
      name: "openrouter",
      type: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      enabled: true,
      models: [
        { id: config.openrouter.model || "openai/gpt-4o-mini", name: "Configured Model" },
        { id: "anthropic/claude-3.5-sonnet", name: "Claude 3.5 Sonnet" },
        { id: "openai/gpt-4o", name: "GPT-4o" },
        { id: "openai/gpt-4o-mini", name: "GPT-4o Mini" },
        { id: "nvidia/nemotron-3-nano-30b-a3b:free", name: "Nemotron 3 Nano (Free)" }
      ]
    });
  }

  // Check Eden AI (OpenAI-compatible gateway, EU/GDPR)
  if (config.edenai?.apiKey) {
    providers.push({
      name: "edenai",
      type: "edenai",
      baseUrl: "https://api.edenai.run/v3",
      enabled: true,
      models: [
        { id: config.edenai.model || "openai/gpt-4o-mini", name: "Configured Model" },
        { id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
        { id: "openai/gpt-4o", name: "GPT-4o" },
        { id: "openai/gpt-4o-mini", name: "GPT-4o Mini" },
        { id: "google/gemini-2.5-flash", name: "Gemini 2.5 Flash" }
      ]
    });
  }

  // Check Ollama
  if (config.ollama?.endpoint) {
    providers.push({
      name: "ollama",
      type: "ollama",
      baseUrl: config.ollama.endpoint,
      enabled: true,
      models: [
        { id: config.ollama.model || "qwen2.5-coder:7b", name: "Configured Model" }
      ]
    });
  }

  // Check llama.cpp
  if (config.llamacpp?.endpoint) {
    providers.push({
      name: "llamacpp",
      type: "llama.cpp",
      baseUrl: config.llamacpp.endpoint,
      enabled: true,
      models: [
        { id: config.llamacpp.model || "default", name: "Loaded Model" }
      ]
    });
  }

  // Check LM Studio
  if (config.lmstudio?.endpoint) {
    providers.push({
      name: "lmstudio",
      type: "lm-studio",
      baseUrl: config.lmstudio.endpoint,
      enabled: true,
      models: [
        { id: config.lmstudio.model || "default", name: "Loaded Model" }
      ]
    });
  }

  // Check Z.AI (Zhipu)
  if (config.zai?.apiKey) {
    providers.push({
      name: "zai",
      type: "zhipu-ai",
      baseUrl: config.zai.endpoint || "https://api.z.ai/api/anthropic",
      enabled: true,
      models: [
        { id: config.zai.model || "GLM-4.7", name: "Configured Model" },
        { id: "GLM-4.7", name: "GLM-4.7 (Claude equivalent)" },
        { id: "GLM-4.5-Air", name: "GLM-4.5-Air (Haiku equivalent)" },
        { id: "GLM-4-Plus", name: "GLM-4-Plus" }
      ]
    });
  }

  // Check Moonshot AI (Kimi)
  if (config.moonshot?.apiKey) {
    providers.push({
      name: "moonshot",
      type: "moonshot-ai",
      baseUrl: config.moonshot.endpoint || "https://api.moonshot.ai/v1",
      enabled: true,
      models: [
        { id: config.moonshot.model || "kimi-k2-turbo-preview", name: "Configured Model" },
        { id: "kimi-k2-turbo-preview", name: "Kimi K2 Turbo Preview" },
      ]
    });
  }

  // Check Baidu Qianfan (ERNIE)
  if (config.baidu?.apiKey) {
    providers.push({
      name: "baidu",
      type: "baidu-qianfan",
      baseUrl: config.baidu.endpoint || "https://qianfan.baidubce.com/v2/chat/completions",
      enabled: true,
      models: [
        { id: config.baidu.model || "ernie-4.5-turbo-128k", name: "Configured Model" },
        { id: "ernie-4.5-turbo-128k", name: "ERNIE 4.5 Turbo 128K" },
        { id: "ernie-x1.1", name: "ERNIE X1.1 (reasoning)" },
      ]
    });
  }

  // Check Fireworks AI (serverless open models)
  if (config.fireworks?.apiKey) {
    providers.push({
      name: "fireworks",
      type: "fireworks-ai",
      baseUrl: config.fireworks.endpoint || "https://api.fireworks.ai/inference/v1",
      enabled: true,
      models: [
        { id: config.fireworks.model || "accounts/fireworks/models/kimi-k2-instruct-0905", name: "Configured Model" },
        { id: "accounts/fireworks/models/kimi-k2-instruct-0905", name: "Kimi K2 Instruct" },
        { id: "accounts/fireworks/models/glm-5p2", name: "GLM 5.2" },
        { id: "accounts/fireworks/models/deepseek-v3p1", name: "DeepSeek V3.1" },
      ]
    });
  }

  // Check OrcaRouter (OpenAI-compatible gateway). The model list is the live
  // capability-filtered catalog (text chat) — authoritative when discovery
  // succeeds, verified seed otherwise. Never a hand-written example list.
  if (config.orcarouter?.apiKey) {
    try {
      const { getOrcaChatModels } = require("../clients/orcarouter-catalog");
      const { models, source, degraded } = await getOrcaChatModels(config.orcarouter, { capability: "chat" });
      providers.push({
        name: "orcarouter",
        type: "orcarouter",
        baseUrl: `${config.orcarouter.apiBaseUrl || "https://api.orcarouter.ai"}/v1`,
        enabled: true,
        catalog_source: source,
        catalog_degraded: degraded,
        models: models.map(m => ({ id: m.id, name: m.name || m.id })),
      });
    } catch (err) {
      logger.debug({ err: err.message }, "OrcaRouter provider discovery failed — omitting from /v1/models");
    }
  }

  // Check Vertex AI (Google Cloud)
  if (config.vertex?.projectId) {
    const region = config.vertex.region || "us-east5";
    providers.push({
      name: "vertex",
      type: "google-vertex-ai",
      baseUrl: `https://${region}-aiplatform.googleapis.com`,
      enabled: true,
      models: [
        { id: config.vertex.model || "claude-sonnet-4-5@20250514", name: "Configured Model" },
        { id: "claude-sonnet-4-5@20250514", name: "Claude Sonnet 4.5" },
        { id: "claude-opus-4-5@20250514", name: "Claude Opus 4.5" },
        { id: "claude-haiku-4-5@20251001", name: "Claude Haiku 4.5" },
        { id: "claude-3-5-sonnet@20241022", name: "Claude 3.5 Sonnet" }
      ]
    });
  }

  return providers;
}

/**
 * Get the primary (active) provider based on MODEL_PROVIDER
 */
function getPrimaryProvider() {
  return config.modelProvider?.type || "databricks";
}

/**
 * GET /v1/models
 *
 * Anthropic-compatible model listing endpoint (cc-relay style).
 * Lists all available models from all configured providers.
 */
router.get("/models", async (req, res) => {
  try {
    const providers = await getConfiguredProviders();
    const primaryProvider = getPrimaryProvider();
    const timestamp = Math.floor(Date.now() / 1000);

    // Collect all models from all providers
    const allModels = [];
    const seenModelIds = new Set();

    for (const provider of providers) {
      for (const model of provider.models) {
        // Avoid duplicates
        const uniqueKey = `${provider.name}:${model.id}`;
        if (seenModelIds.has(uniqueKey)) continue;
        seenModelIds.add(uniqueKey);

        allModels.push({
          id: model.id,
          object: "model",
          created: timestamp,
          owned_by: provider.type,
          provider: provider.name,
          // Mark primary provider's models
          is_primary: provider.name === primaryProvider
        });
      }
    }

    logger.debug({
      providerCount: providers.length,
      modelCount: allModels.length,
      primaryProvider
    }, "Listed models (Anthropic format)");

    res.json({
      object: "list",
      data: allModels
    });

  } catch (error) {
    logger.error({ error: error.message }, "Error listing models");
    res.status(500).json({
      error: {
        type: "server_error",
        message: error.message || "Failed to list models"
      }
    });
  }
});

/**
 * GET /v1/providers
 *
 * Provider listing endpoint (cc-relay style).
 * Lists all configured providers with their metadata and models.
 */
router.get("/providers", async (req, res) => {
  try {
    const providers = await getConfiguredProviders();
    const primaryProvider = getPrimaryProvider();
    const fallbackProvider = config.modelProvider?.fallbackProvider;

    // Transform to cc-relay response format
    const providerInfo = providers.map(provider => ({
      name: provider.name,
      type: provider.type,
      base_url: provider.baseUrl,
      models: provider.models.map(m => m.id),
      active: provider.enabled,
      is_primary: provider.name === primaryProvider,
      is_fallback: provider.name === fallbackProvider
    }));

    logger.debug({
      providerCount: providerInfo.length,
      primaryProvider,
      fallbackProvider
    }, "Listed providers");

    res.json({
      object: "list",
      data: providerInfo,
      primary: primaryProvider,
      fallback: fallbackProvider || null,
      fallback_enabled: config.modelProvider?.fallbackEnabled || false
    });

  } catch (error) {
    logger.error({ error: error.message }, "Error listing providers");
    res.status(500).json({
      error: {
        type: "server_error",
        message: error.message || "Failed to list providers"
      }
    });
  }
});

/**
 * GET /v1/providers/:name
 *
 * Get details for a specific provider.
 */
router.get("/providers/:name", async (req, res) => {
  try {
    const providerName = req.params.name.toLowerCase();
    const providers = await getConfiguredProviders();
    const provider = providers.find(p => p.name === providerName);

    if (!provider) {
      return res.status(404).json({
        error: {
          type: "not_found",
          message: `Provider '${providerName}' not found or not configured`
        }
      });
    }

    const primaryProvider = getPrimaryProvider();
    const fallbackProvider = config.modelProvider?.fallbackProvider;

    res.json({
      name: provider.name,
      type: provider.type,
      base_url: provider.baseUrl,
      models: provider.models,
      active: provider.enabled,
      is_primary: provider.name === primaryProvider,
      is_fallback: provider.name === fallbackProvider
    });

  } catch (error) {
    logger.error({ error: error.message }, "Error getting provider details");
    res.status(500).json({
      error: {
        type: "server_error",
        message: error.message || "Failed to get provider details"
      }
    });
  }
});

/**
 * GET /v1/config
 *
 * Get current configuration summary (without sensitive data).
 */
router.get("/config", async (req, res) => {
  try {
    const providers = await getConfiguredProviders();

    res.json({
      model_provider: config.modelProvider?.type || "databricks",
      fallback_provider: config.modelProvider?.fallbackProvider || null,
      fallback_enabled: config.modelProvider?.fallbackEnabled || false,
      tier_routing_enabled: config.modelTiers?.enabled || false,
      configured_providers: providers.map(p => p.name),
      memory_enabled: config.memory?.enabled || false,
      smart_tool_selection: config.smartToolSelection?.enabled || false
    });

  } catch (error) {
    logger.error({ error: error.message }, "Error getting config");
    res.status(500).json({
      error: {
        type: "server_error",
        message: error.message || "Failed to get configuration"
      }
    });
  }
});

/**
 * GET /v1/health/providers
 *
 * Provider health summary endpoint.
 * Returns real-time health metrics for all configured providers.
 */
router.get("/health/providers", (req, res) => {
  try {
    const healthTracker = getHealthTracker();
    const registry = getCircuitBreakerRegistry();

    // Get circuit breaker states
    const circuitBreakerStates = {};
    const allBreakers = registry.getAll();
    for (const breaker of allBreakers) {
      circuitBreakerStates[breaker.name] = breaker.state;
    }

    // Get all provider health
    const providerHealth = healthTracker.getAllHealth(circuitBreakerStates);

    res.json({
      object: "health_summary",
      providers: providerHealth,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    logger.error({ error: error.message }, "Error getting provider health");
    res.status(500).json({
      error: {
        type: "server_error",
        message: error.message || "Failed to get provider health"
      }
    });
  }
});

/**
 * GET /v1/health/providers/:name
 *
 * Detailed health metrics for a specific provider.
 */
router.get("/health/providers/:name", (req, res) => {
  try {
    const providerName = req.params.name.toLowerCase();
    const healthTracker = getHealthTracker();
    const registry = getCircuitBreakerRegistry();

    // Get circuit breaker state for this provider
    const allBreakers = registry.getAll();
    const breakerState = allBreakers.find((b) => b.name === providerName);
    const circuitState = breakerState?.state || "CLOSED";

    // Get detailed metrics
    const metrics = healthTracker.getProviderMetrics(providerName);
    const status = healthTracker.getStatus(providerName, circuitState);

    res.json({
      name: providerName,
      status,
      circuit_state: circuitState,
      ...metrics,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    logger.error({ error: error.message }, "Error getting provider health details");
    res.status(500).json({
      error: {
        type: "server_error",
        message: error.message || "Failed to get provider health details"
      }
    });
  }
});

// ============================================================================
// Routing Telemetry Endpoints
// ============================================================================

const telemetry = require("../routing/telemetry");
const { getLatencyTracker } = require("../routing/latency-tracker");

/**
 * GET /v1/routing/stats
 *
 * Aggregated routing telemetry statistics.
 */
router.get("/routing/stats", (req, res) => {
  try {
    const since = req.query.since ? Number(req.query.since) : undefined;
    const until = req.query.until ? Number(req.query.until) : undefined;
    const stats = telemetry.getStats({ since, until });

    // Degradation counts are always available (in-memory), even when there's
    // zero telemetry data yet — surface them regardless of the stats branch.
    const degradation = require("../routing/degradation").getCounts();

    if (!stats) {
      return res.json({
        object: "routing_stats",
        data: { degradation },
        message: "No telemetry data available",
      });
    }

    // Merge latency tracker percentiles
    const latencyTracker = getLatencyTracker();
    const latencyStats = {};
    for (const [provider, pStats] of latencyTracker.getAllStats()) {
      latencyStats[provider] = pStats;
    }

    res.json({
      object: "routing_stats",
      data: { ...stats, latencyPercentiles: latencyStats, degradation },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error: error.message }, "Error getting routing stats");
    res.status(500).json({ error: { type: "server_error", message: error.message } });
  }
});

/**
 * GET /v1/routing/stats/:provider
 *
 * Per-provider routing telemetry.
 */
router.get("/routing/stats/:provider", (req, res) => {
  try {
    const provider = req.params.provider.toLowerCase();
    const since = req.query.since ? Number(req.query.since) : undefined;
    const stats = telemetry.getProviderStats(provider, { since });

    if (!stats) {
      return res.json({ object: "provider_routing_stats", data: null, message: `No data for ${provider}` });
    }

    const latencyTracker = getLatencyTracker();
    const latency = latencyTracker.getStats(provider);

    res.json({
      object: "provider_routing_stats",
      provider,
      data: { ...stats, latency },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error: error.message }, "Error getting provider routing stats");
    res.status(500).json({ error: { type: "server_error", message: error.message } });
  }
});

/**
 * GET /v1/routing/telemetry
 *
 * Raw telemetry records (most recent first).
 */
router.get("/routing/telemetry", (req, res) => {
  try {
    const filters = {
      provider: req.query.provider,
      tier: req.query.tier,
      since: req.query.since ? Number(req.query.since) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 100,
    };
    const records = telemetry.query(filters);

    res.json({ object: "telemetry_list", data: records, count: records.length });
  } catch (error) {
    logger.error({ error: error.message }, "Error querying telemetry");
    res.status(500).json({ error: { type: "server_error", message: error.message } });
  }
});

/**
 * GET /v1/routing/accuracy
 *
 * Routing accuracy analysis (over/under-provisioned percentages).
 */
router.get("/routing/accuracy", (req, res) => {
  try {
    const since = req.query.since ? Number(req.query.since) : undefined;
    const accuracy = telemetry.getRoutingAccuracy({ since });

    res.json({
      object: "routing_accuracy",
      data: accuracy,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error: error.message }, "Error getting routing accuracy");
    res.status(500).json({ error: { type: "server_error", message: error.message } });
  }
});

// ── Admin: Hot Reload Config + Reset Circuit Breakers ─────────────────

router.post("/admin/reload", (req, res) => {
  try {
    config.reloadConfig();
    const registry = getCircuitBreakerRegistry();
    const states = registry.getAll();
    res.json({
      object: "admin_reload",
      status: "ok",
      reloaded: [
        "modelTiers",
        "apiKeys",
        "providerSettings",
        "circuitBreakers",
      ],
      circuitBreakers: states.map(s => ({ name: s.name, state: s.state })),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error({ error: error.message }, "Admin reload failed");
    res.status(500).json({ error: { type: "server_error", message: error.message } });
  }
});

router.post("/admin/circuit-breakers/reset", (req, res) => {
  try {
    const provider = req.query.provider || req.body?.provider;
    const registry = getCircuitBreakerRegistry();

    if (provider) {
      const breaker = registry.breakers?.get(provider);
      if (breaker) {
        breaker.reset();
        res.json({ object: "circuit_breaker_reset", provider, status: "reset" });
      } else {
        res.status(404).json({ error: { message: `No circuit breaker for provider: ${provider}` } });
      }
    } else {
      registry.resetAll();
      const states = registry.getAll();
      res.json({
        object: "circuit_breaker_reset",
        provider: "all",
        status: "reset",
        breakers: states.map(s => ({ name: s.name, state: s.state })),
      });
    }
  } catch (error) {
    logger.error({ error: error.message }, "Circuit breaker reset failed");
    res.status(500).json({ error: { type: "server_error", message: error.message } });
  }
});

module.exports = router;
