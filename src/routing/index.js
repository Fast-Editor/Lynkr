/**
 * Smart Routing Module
 *
 * Intelligent request routing based on complexity analysis.
 * Routes simple requests to local models (Ollama, llama.cpp)
 * and complex requests to cloud providers.
 *
 * @module routing
 */

const config = require('../config');
const logger = require('../logger');
const {
  analyzeComplexity,
  shouldForceLocal,
  shouldForceCloud,
  shouldForceReasoning,
  routingMetrics,
  analyzeWithEmbeddings,
} = require('./complexity-analyzer');

// Intelligent routing modules
const { getAgenticDetector, AGENT_TYPES } = require('./agentic-detector');
const { getModelTierSelector, TIER_DEFINITIONS } = require('./model-tiers');
const { getCostOptimizer } = require('./cost-optimizer');
const { analyzeRisk } = require('./risk-classifier');
const { scoreIntent, intentScoreMode } = require('./intent-score');

// Phase 3-6 routing modules
const { getKnnRouter } = require('./knn-router');
const { getBandit } = require('./bandit');
const { buildCandidates, buildContextVector, decide, stampPropensity } = require('./decide');
const { getShadowPolicy, compareAndLog: shadowCompareAndLog } = require('./shadow-mode');
const { chooseFastest } = require('./deadline');
const { applyTenantOverrides } = require('./tenant-policy');

// Telemetry modules
const telemetry = require('./telemetry');
const { scoreResponseQuality } = require('./quality-scorer');
const { getLatencyTracker } = require('./latency-tracker');

// Phase 1 modules
const contextValidator = require('./context-validator');
const { countPayloadTokens } = require('./tokenizer');

// Degradation registry — swallows silent fallbacks into a counted signal.
const degradation = require('./degradation');

// WS2.3 — de-escalation policy (evidence-gated tier demotion).
const deescalator = require('./deescalator');
try {
  const shadow = require('./shadow-mode');
  shadow.registerPolicy('deescalate-v1', deescalator.shadowDeescalate);
} catch (err) {
  // shadow-mode is optional here — the policy just won't be available
  logger.debug({ err: err.message }, '[Routing] Failed to register deescalate-v1 shadow policy');
}

// Local providers
const LOCAL_PROVIDERS = ['ollama', 'llamacpp', 'lmstudio'];

/**
 * Returns true when any message content block is an image.
 * Delegates to the central vision detector (covers base64/url/document/
 * tool_result-nested/Gemini inlineData). Kept as a thin wrapper for
 * backwards compatibility with existing call sites and tests.
 */
function _payloadHasImages(payload) {
  try {
    const { payloadNeedsVision } = require('./vision');
    return payloadNeedsVision(payload);
  } catch {
    const messages = payload?.messages;
    if (!Array.isArray(messages)) return false;
    return messages.some(msg => {
      const content = msg?.content;
      if (!Array.isArray(content)) return false;
      return content.some(block => block?.type === 'image' || block?.type === 'image_url');
    });
  }
}

/**
 * List of providers that currently have credentials configured.
 * Used by the Phase 1.2 cost-optimizer override to scope candidates.
 */
function _enabledProviders() {
  const out = [];
  if (config.databricks?.url && config.databricks?.apiKey) out.push('databricks');
  if (config.azureAnthropic?.endpoint && config.azureAnthropic?.apiKey) out.push('azure-anthropic');
  if (config.bedrock?.apiKey) out.push('bedrock');
  if (config.openrouter?.apiKey) out.push('openrouter');
  if (config.edenai?.apiKey) out.push('edenai');
  if (config.openai?.apiKey) out.push('openai');
  if (config.atlas?.apiKey) out.push('atlas');
  if (config.cheaperinference?.apiKey) out.push('cheaperinference');
  if (config.atmorouter?.apiKey) out.push('atmorouter');
  if (config.runcrate?.apiKey) out.push('runcrate');
  if (config.openscale?.apiKey) out.push('openscale');
  if (config.standardcompute?.apiKey) out.push('standardcompute');
  if (config.atlara?.apiKey) out.push('atlara');
  if (config.bf16?.apiKey) out.push('bf16');
  if (config.trustedrouter?.apiKey) out.push('trustedrouter');
  if (config.azureOpenAI?.endpoint && config.azureOpenAI?.apiKey) out.push('azure-openai');
  if (config.orcarouter?.apiKey) out.push('orcarouter');
  if (config.ollama?.endpoint) out.push('ollama');
  if (config.llamacpp?.endpoint) out.push('llamacpp');
  if (config.lmstudio?.endpoint) out.push('lmstudio');
  if (config.cursor?.enabled === true) out.push('cursor');
  return out;
}

/**
 * Check if a provider is local
 */
function isLocalProvider(provider) {
  return LOCAL_PROVIDERS.includes(provider);
}

/**
 * Check if fallback is enabled
 */
function isFallbackEnabled() {
  return config.modelProvider?.fallbackEnabled !== false;
}

/**
 * Get the configured fallback provider
 */
function getFallbackProvider() {
  return config.modelProvider?.fallbackProvider ?? 'databricks';
}

/**
 * Get the best available cloud provider
 * @param {Object} options - Options for provider selection
 * @param {number} options.toolCount - Number of tools in the request (for hybrid routing)
 * @param {boolean} options.useHybridRouting - Whether to use hybrid routing logic (default: false)
 */
function getBestCloudProvider() {
  // Standard priority order for cloud providers
  if (config.databricks?.url && config.databricks?.apiKey) return 'databricks';
  if (config.azureAnthropic?.endpoint && config.azureAnthropic?.apiKey) return 'azure-anthropic';
  if (config.bedrock?.apiKey) return 'bedrock';
  if (config.openrouter?.apiKey) return 'openrouter';
  if (config.edenai?.apiKey) return 'edenai';
  if (config.openai?.apiKey) return 'openai';
  if (config.atlas?.apiKey) return 'atlas';
  if (config.cheaperinference?.apiKey) return 'cheaperinference';
  if (config.atmorouter?.apiKey) return 'atmorouter';
  if (config.runcrate?.apiKey) return 'runcrate';
  if (config.openscale?.apiKey) return 'openscale';
  if (config.standardcompute?.apiKey) return 'standardcompute';
  if (config.atlara?.apiKey) return 'atlara';
  if (config.bf16?.apiKey) return 'bf16';
  if (config.trustedrouter?.apiKey) return 'trustedrouter';
  if (config.azureOpenAI?.endpoint && config.azureOpenAI?.apiKey) return 'azure-openai';
  if (config.orcarouter?.apiKey) return 'orcarouter';

  return getFallbackProvider();
}

/**
 * Get the best available local provider
 */
function getBestLocalProvider() {
  if (config.ollama?.endpoint) return 'ollama';
  if (config.llamacpp?.endpoint) return 'llamacpp';
  if (config.lmstudio?.endpoint) return 'lmstudio';

  return 'ollama';  // Default
}

/**
 * Determine the optimal provider based on request complexity
 *
 * This is the main routing function that implements all 4 phases:
 * - Phase 1: Basic scoring (tokens, tools, task type)
 * - Phase 2: Advanced classification (code complexity, reasoning)
 * - Phase 3: Metrics tracking
 * - Phase 4: Optional embeddings-based adjustment
 *
 * @param {Object} payload - Request payload
 * @param {Object} options - Routing options
 * @returns {Object} Routing decision with provider and metadata
 */
const sessionAffinity = require('./session-affinity');
const { evaluateSwitch: evaluateCacheSwitch } = require('./cache-switch-cost');

// ---------------------------------------------------------------------------
// WS1 — sticky sessions
//
// The wrapper below implements cache-aware sticky routing. Routing decisions
// happen once per session (persisted so process restarts don't lose the pin)
// and are re-evaluated only at explicit triggers: compaction, guard
// escalation (risk/context/vision), or an economic downgrade that beats the
// estimated cost of the cold-cache re-read.
// ---------------------------------------------------------------------------

const TIER_ORDER = ['SIMPLE', 'MEDIUM', 'COMPLEX', 'REASONING'];

function _tierPriority(tier) {
  const idx = TIER_ORDER.indexOf(tier);
  return idx < 0 ? -1 : idx;
}

/**
 * Run the cheap guards a pin must satisfy for the current turn:
 *   - Risk analysis: if `risk.level === 'high'`, the pin can't serve
 *     regardless of its model.
 *   - Context fit: pinned model's context window vs estimated prompt tokens.
 *   - Vision need: payload has images ⇒ pinned model must have vision.
 *
 * @param {object} payload
 * @param {{provider:string, model:string|null, tier:string|null}} pin
 * @returns {{ok:boolean, reason:string|null, risk:object|null, promptTokensEst:number|null}}
 */
function _runPinGuards(payload, pin) {
  let risk = null;
  try {
    risk = analyzeRisk(payload);
  } catch (err) {
    degradation.record('risk', err);
  }
  if (risk?.level === 'high') {
    return { ok: false, reason: 'risk', risk, promptTokensEst: null };
  }

  let promptTokensEst = null;
  try {
    if (pin.model) {
      promptTokensEst = countPayloadTokens(payload, pin.model);
      const ctxResult = contextValidator.validate(pin.model, promptTokensEst);
      if (!ctxResult.ok) {
        return { ok: false, reason: 'context', risk, promptTokensEst };
      }
    }
  } catch (err) {
    degradation.record('context_validate', err);
  }

  if (_payloadHasImages(payload)) {
    try {
      const { providerSupportsVision } = require('./vision');
      if (!providerSupportsVision(pin.provider, pin.model)) {
        return { ok: false, reason: 'vision', risk, promptTokensEst };
      }
    } catch (err) {
      degradation.record('vision_guard', err);
    }
  }

  return { ok: true, reason: null, risk, promptTokensEst };
}

/**
 * True when the fresh decision may replace the pin from a cost perspective.
 * The rule (per WS1 plan):
 *   - Fresh model must be strictly cheaper than the pin's model per
 *     cost-optimizer.estimateCost (per-1000-token estimate).
 *   - Estimated prompt tokens must be below LYNKR_SWITCH_MAX_PROMPT_TOKENS
 *     (default 20k) — beyond that the cold-cache re-read dominates the
 *     savings.
 *   - Fresh must be ≥25% cheaper.
 *
 * Returns false (i.e. suppress the switch) when either bound fails.
 *
 * @param {number|null} promptTokensEst
 * @param {string|null} pinModel
 * @param {string|null} freshModel
 * @returns {boolean}
 */
function _economicDowngradeAllowed(promptTokensEst, pinModel, freshModel) {
  if (!pinModel || !freshModel || pinModel === freshModel) return true;
  const maxPromptTokens = Number(process.env.LYNKR_SWITCH_MAX_PROMPT_TOKENS) || 20000;
  if (promptTokensEst != null && promptTokensEst >= maxPromptTokens) return false;
  try {
    const optimizer = getCostOptimizer();
    const pinCost = optimizer.estimateCost(pinModel, 1000);
    const freshCost = optimizer.estimateCost(freshModel, 1000);
    if (!pinCost?.totalEstimate || !freshCost?.totalEstimate) return true;
    return freshCost.totalEstimate <= pinCost.totalEstimate * 0.75;
  } catch (err) {
    degradation.record('cost_optimize', err);
    return true; // fail-open: if we can't compare, let the fresh decision through
  }
}

/**
 * Canonical routing-decision constructor. Every code path that returns a
 * routing decision MUST build it here — the previous ten hand-assembled
 * object literals had drifted (e.g. the non-tier agentic branch omitted
 * `model`; only session_pin carried the full telemetry field set), and the
 * reward pipeline requires `propensity` present on every decision it logs.
 * Defaults first, caller's fields override; unknown extras (e.g.
 * `_queryEmbedding`) pass through untouched.
 */
function buildDecision(fields = {}) {
  if (!fields.provider || !fields.method) {
    // Fail-open (routing must never throw on shape problems) but loud.
    logger.error({ keys: Object.keys(fields) }, '[Routing] buildDecision called without provider/method');
  }
  // WS2.3 repair: the telemetry record sites read `analysis.requestType`,
  // but nothing ever set that field — every routing_telemetry row recorded
  // request_type NULL (verified live: 4052/4052 rows), so the evidence-based
  // deescalator (keyed on tier + request_type) could never accumulate
  // demotion evidence. Derive it here at the canonical constructor, using
  // the SAME derivation the deescalator applies, so telemetry rows and
  // demotion queries group by identical values.
  let analysis = fields.analysis ?? null;
  if (analysis && typeof analysis === 'object' && analysis.requestType == null) {
    const requestType = analysis.breakdown?.taskType?.reason ?? analysis.taskType ?? null;
    if (requestType != null) analysis = { ...analysis, requestType };
  }
  return {
    model: null,
    tier: null,
    reason: null,
    score: null,
    // `analysis` is appended after the ...fields spread (requestType
    // derivation above); it defaults to null there.
    embeddingsResult: null,
    agenticResult: null,
    knnResult: null,
    costOptimized: false,
    risk: null,
    base_tier: null,
    escalations: [],
    escalation_source: null,
    pinned: false,
    switch_reason: null,
    propensity: 1.0,
    candidates: [{ provider: fields.provider, model: fields.model ?? null }],
    ...fields,
    analysis,
  };
}

/**
 * Cache-aware switch gate (Phases 2+3).
 *
 * Prices a DOWNWARD (cost-motivated) model change against the session's warm
 * prompt-cache prefix: inside the provider's cache TTL, the pin holds unless
 * the break-even math clears within the session's expected remaining turns.
 * A cold prefix (TTL elapsed — Phase 2) or absent cache state makes the
 * switch cache-free and it passes.
 *
 * Upward/lateral moves (guard escalations, risk, drift to a higher tier)
 * MUST NOT route through here — correctness beats cost, and the math can
 * never favor a pricier model anyway.
 *
 * @returns {object|null} evaluation result, or null when gating doesn't
 *   apply (same model, missing data, or evaluator failure — fail-open).
 */
function _cacheAwareSwitchGate(sessionId, pin, fresh, payload) {
  if (!sessionId || !pin?.model || !fresh?.model) return null;
  if (pin.provider === fresh.provider && pin.model === fresh.model) return null;
  try {
    const cacheState = sessionAffinity.getCacheState(sessionId);
    const currentTurns = Array.isArray(payload?.messages) ? payload.messages.length : 0;
    let expectedRemainingTurns = null;
    try {
      expectedRemainingTurns = telemetry.getExpectedRemainingTurns(currentTurns);
    } catch { /* sparse-data default applies */ }
    return evaluateCacheSwitch({
      cacheState,
      current: { provider: pin.provider, model: pin.model },
      target: { provider: fresh.provider, model: fresh.model },
      expectedRemainingTurns,
    });
  } catch (err) {
    degradation.record('cache_switch_cost', err);
    return null; // fail-open: gate must never block routing on an internal error
  }
}

/** Shape the gate result into the telemetry receipt (Phase 6). */
function _cacheDecisionReceipt(evaluation, decision) {
  if (!evaluation) return null;
  return {
    decision,
    reason: evaluation.reason,
    warmPrefixTokens: evaluation.warmPrefixTokens,
    breakEvenTurns: Number.isFinite(evaluation.breakEvenTurns)
      ? Number(evaluation.breakEvenTurns.toFixed(2))
      : evaluation.breakEvenTurns === Infinity ? -1 : null,
    projectedSwitchCostUsd: evaluation.switchOnceUsd,
    projectedStaySavingsUsd: evaluation.projectedStaySavingsUsd,
    expectedRemainingTurns: evaluation.expectedRemainingTurns,
  };
}

function _pinToDecision(pin, { reason, risk }) {
  return buildDecision({
    provider: pin.provider,
    model: pin.model,
    tier: pin.tier,
    method: 'session_pin',
    reason,
    risk: risk ?? null,
    pinned: true,
  });
}

/**
 * Stuck-loop recovery, boundary half. When a session had its pin dropped for
 * thrashing (stuck-detector), session-affinity holds a short-lived "avoid"
 * record for the stuck tier/model. This runs on the fresh (no_pin) route that
 * follows and, if fresh routing landed back on the same model, deterministically
 * forces a DIFFERENT one by walking the tier ladder — preferring escalation (a
 * cheap model stuck in a loop should move up), falling back to a distinct lower
 * tier when already at the top.
 *
 * Safe w.r.t. tool-call id linkage: this only runs at a no_pin boundary — a
 * fresh turn with no mid-exchange tool_use/tool_result pair to break. The
 * record is consumed one-shot so a single stuck episode forces at most one
 * change. If every configured tier maps to the same model (degenerate
 * single-model deployment) no change is possible and the loop-guard tool-turn
 * cap is the remaining backstop.
 *
 * @param {string} sessionId
 * @param {object} fresh - decision from _determineProviderSmartInner
 * @returns {object} possibly-rewritten decision
 */
function _applyStuckAvoid(sessionId, fresh) {
  const avoid = sessionAffinity.getAvoid(sessionId);
  if (!avoid) return fresh;
  // One-shot consume regardless of outcome.
  sessionAffinity.clearAvoid(sessionId);
  const avoidedModel = avoid.model;
  if (!avoidedModel || fresh?.model !== avoidedModel) {
    // Fresh routing already moved off the stuck model — nothing to force.
    return fresh;
  }
  try {
    const selector = getModelTierSelector();
    const freshTier = fresh.tier;
    const startIdx = TIER_ORDER.indexOf(freshTier);
    // Try more-capable tiers first, then less-capable, skipping any that map
    // back to the thrashing model.
    const order = [];
    for (let i = (startIdx >= 0 ? startIdx + 1 : 0); i < TIER_ORDER.length; i++) order.push(TIER_ORDER[i]);
    for (let i = (startIdx >= 0 ? startIdx - 1 : TIER_ORDER.length - 1); i >= 0; i--) order.push(TIER_ORDER[i]);
    for (const tier of order) {
      let alt;
      try { alt = selector.selectModel(tier, null); } catch { continue; }
      if (alt?.model && alt.model !== avoidedModel) {
        logger.warn({
          sessionId,
          fromTier: freshTier,
          toTier: tier,
          fromModel: avoidedModel,
          toModel: alt.model,
        }, '[Routing] Stuck-loop recovery — forcing model change off thrashing model');
        return {
          ...fresh,
          provider: alt.provider,
          model: alt.model,
          tier,
          pinned: false,
          switch_reason: 'stuck_loop_forced_change',
          escalation_source: 'stuck_loop',
          escalations: [
            ...(Array.isArray(fresh.escalations) ? fresh.escalations : []),
            { source: 'stuck_loop', fromTier: freshTier, toTier: tier, fromModel: avoidedModel, toModel: alt.model },
          ],
        };
      }
    }
    logger.info({ sessionId, avoidedModel, freshTier },
      '[Routing] Stuck-loop recovery — no distinct tier model available, leaving fresh decision (loop-guard remains the backstop)');
  } catch (err) {
    logger.debug({ err: err?.message, sessionId }, '[Routing] Stuck-loop forced change failed — using fresh decision');
  }
  return fresh;
}

/**
 * Provider routing with cache-aware session pinning.
 *
 * Fast path: when a session has a pin and the cheap guards pass, we skip
 * complexity analysis, kNN, and the bandit entirely and serve the pin.
 * Slow path: no pin, compaction, or a guard forces a re-decide.
 *
 * The pin evaluation itself lives in `checkSessionPin` so this path and the
 * OAuth intent path in `src/api/router.js` use the same trigger rules.
 * Gated by `LYNKR_STICKY_SESSIONS !== 'false'`.
 */
async function determineProviderSmart(payload, options = {}) {
  const pinCheck = checkSessionPin(payload, options);

  // Thread the session identity into fresh routing without mutating the
  // caller's options object. Used by the de-escalation holdout so a session
  // deterministically lands on one side of the holdout on every turn.
  options = pinCheck.sessionId ? { ...options, _sessionId: pinCheck.sessionId } : options;

  // Bypass (no session / forceProvider / feature-off) or no pin yet →
  // straight to fresh routing, then persist the outcome for the next turn.
  if (pinCheck.reason === 'bypass' || pinCheck.reason === 'no_pin') {
    const fresh = await _determineProviderSmartInner(payload, options);
    if (pinCheck.sessionId && fresh?.provider) {
      // Stuck-loop recovery (boundary half): if this session just had its pin
      // dropped for thrashing, force the fresh route off the stuck model.
      const decided = _applyStuckAvoid(pinCheck.sessionId, fresh);
      writeSessionPin(pinCheck.sessionId, decided, payload);
      return decided;
    }
    return fresh;
  }

  // Pin serves — either mid-tool-exchange (unconditional) or guards passed.
  if (pinCheck.serve) {
    // WS1.5 — upward-drift escape hatch. Only on guards_passed turns:
    // tool_history serves must NEVER switch (tool-call IDs break across
    // providers), and drift-checking them would risk exactly that.
    if (pinCheck.reason === 'guards_passed') {
      const drift = await checkPinScoreDrift(pinCheck.pin, payload);
      if (drift.drift) {
        logger.info({
          sessionId: pinCheck.sessionId,
          pinnedTier: pinCheck.pin.tier,
          freshScore: drift.freshScore,
          ceiling: drift.ceiling,
        }, '[Routing] Pin score drift — re-deciding');
        const fresh = await _determineProviderSmartInner(payload, options);
        fresh.pinned = false;
        fresh.switch_reason = 'score_drift';
        if (_tierPriority(fresh.tier) >= _tierPriority(pinCheck.pin.tier)) {
          writeSessionPin(pinCheck.sessionId, fresh, payload);
          return fresh;
        }
        // Fresh decision came back BELOW the pin on a drift re-decide —
        // that's a cost-motivated downgrade (deescalator/bandit inside the
        // fresh decision), so it must clear the cache break-even gate
        // (Phases 2+3) before abandoning the warm prefix.
        const gate = _cacheAwareSwitchGate(pinCheck.sessionId, pinCheck.pin, fresh, payload);
        if (gate && !gate.switchAllowed) {
          logger.info({
            sessionId: pinCheck.sessionId,
            pinModel: pinCheck.pin.model,
            freshModel: fresh.model,
            reason: gate.reason,
            breakEvenTurns: gate.breakEvenTurns,
            warmPrefixTokens: gate.warmPrefixTokens,
          }, '[Routing] Cache break-even holds pin — downgrade suppressed');
          const served = _pinToDecision(pinCheck.pin, { reason: 'cache_hold', risk: null });
          served._cacheDecision = _cacheDecisionReceipt(gate, 'hold');
          writeSessionPin(pinCheck.sessionId, pinCheck.pin, payload);
          return served;
        }
        if (gate) fresh._cacheDecision = _cacheDecisionReceipt(gate, 'switch');
        return fresh;
      }
    }
    const reasonLabel = pinCheck.reason === 'tool_history'
      ? 'tool_history_provider_pin'
      : 'guards_passed';
    logger.debug({
      sessionId: pinCheck.sessionId,
      provider: pinCheck.pin.provider,
      tier: pinCheck.pin.tier,
      reason: reasonLabel,
    }, '[Routing] Serving session pin');
    return _pinToDecision(pinCheck.pin, { reason: reasonLabel, risk: null });
  }

  // Pin exists but a trigger fired. Run fresh routing.
  const pin = pinCheck.pin;
  const fresh = await _determineProviderSmartInner(payload, options);
  fresh.pinned = false;

  // Compaction: prompt cache was reset upstream, so switching is free EXCEPT
  // when the switch would be to a cheaper model that doesn't pay for the
  // cold-cache re-read at the current prompt size. The economic guard only
  // fires on the compaction path — guard escalations are mandatory.
  if (pinCheck.reason === 'compaction') {
    fresh.switch_reason = 'compaction';
    // Compaction reset the provider-side prefix upstream (Phase 2: the
    // cache is cold by construction), so the break-even gate doesn't apply;
    // record the receipt so the dashboard can attribute the free switch.
    fresh._cacheDecision = {
      decision: 'switch',
      reason: 'compaction_cache_reset',
      warmPrefixTokens: 0,
      breakEvenTurns: 0,
      projectedSwitchCostUsd: null,
      projectedStaySavingsUsd: null,
      expectedRemainingTurns: null,
    };
    const promptTokensEst = _tryCountTokens(payload, pin.model || fresh.model);
    if (!_economicDowngradeAllowed(promptTokensEst, pin.model, fresh.model)) {
      logger.debug({
        sessionId: pinCheck.sessionId,
        pinModel: pin.model,
        freshModel: fresh.model,
        promptTokensEst,
      }, '[Routing] Economic downgrade suppressed — staying on pin');
      const served = _pinToDecision(pin, { reason: 'economic_suppressed', risk: null });
      writeSessionPin(pinCheck.sessionId, pin, payload);
      return served;
    }
    writeSessionPin(pinCheck.sessionId, fresh, payload);
    return fresh;
  }

  // Vision-only escalation: use the vision-capable model for THIS turn but
  // don't overwrite the pin — the next non-image turn should fall back to
  // the cheaper pinned model.
  if (pinCheck.reason === 'vision') {
    fresh.switch_reason = 'guard_escalation';
    logger.debug({
      sessionId: pinCheck.sessionId,
      pinModel: pin.model,
      freshModel: fresh.model,
    }, '[Routing] Vision guard fired — pinExempt, not re-pinning');
    return fresh;
  }

  // Risk/context escalation: re-pin upward when the fresh tier is at least
  // as capable as the pinned tier (typical) — downgrades from a guard fail
  // are rare and we leave the old pin alone in that case.
  fresh.switch_reason = 'guard_escalation';
  if (_tierPriority(fresh.tier) >= _tierPriority(pin.tier)) {
    writeSessionPin(pinCheck.sessionId, fresh, payload);
  }
  return fresh;
}

function _tryCountTokens(payload, model) {
  if (!model) return null;
  try {
    return countPayloadTokens(payload, model);
  } catch (err) {
    degradation.record('context_validate', err);
    return null;
  }
}

// WS1.5 — upward-drift margin. A pinned session re-decides when the latest
// user message scores this many points ABOVE the pinned tier's calibrated
// ceiling. 15 ≈ half a tier band: enough that score jitter on borderline
// messages doesn't thrash the pin, small enough that "Hi" → "refactor the
// whole repo" escapes a SIMPLE pin on the very turn the task escalates.
const PIN_DRIFT_MARGIN = Number(process.env.LYNKR_PIN_DRIFT_MARGIN) || 15;

/**
 * WS1.5 — detect upward complexity drift on a pinned session.
 *
 * WS1's re-decide triggers (compaction, risk, context, vision, economics)
 * all miss the most common real-world case: the session OPENED trivially
 * ("Hi" → pinned SIMPLE) and then the real task arrived ("plan a refactor
 * of the whole repo"). Nothing about that turn trips a guard, so the pin
 * held the session on the SIMPLE-tier model forever.
 *
 * This scores ONLY the latest user message (cheap heuristic pass — no
 * embeddings, no kNN, no bandit) and compares it against the pinned
 * tier's calibrated score ceiling. Exceeding ceiling + PIN_DRIFT_MARGIN
 * means the conversation has outgrown its pin → caller falls through to
 * full routing and re-pins upward.
 *
 * Deliberately one-directional: downward drift stays pinned (the economic
 * downgrade rule owns that case, where switching costs a cold cache read).
 *
 * @param {{tier:string|null}} pin
 * @param {object} payload — full request payload
 * @returns {Promise<{drift:boolean, freshScore:number|null, ceiling:number|null}>}
 */
async function checkPinScoreDrift(pin, payload) {
  const none = { drift: false, freshScore: null, ceiling: null };
  try {
    const tier = pin?.tier;
    if (!tier || tier === 'REASONING') return none; // already at the top
    const idx = _tierPriority(tier);
    if (idx < 0) return none;

    const msgs = payload?.messages;
    if (!Array.isArray(msgs)) return none;
    const lastUser = [...msgs].reverse().find(m => m?.role === 'user');
    if (!lastUser) return none;
    const rawText = typeof lastUser.content === 'string'
      ? lastUser.content
      : Array.isArray(lastUser.content)
        ? lastUser.content.filter(b => b?.type === 'text').map(b => b.text || '').join(' ')
        : '';
    const text = rawText.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    if (!text) return none; // tool-result-only turn etc. — nothing to score

    // Force-cloud patterns are absolute overrides ("refactor the entire
    // codebase", "security audit", "architecture review" — always cloud,
    // regardless of score). Full routing honours them, but a pinned turn
    // never reaches full routing — live incident (2026-07-07): "refactor
    // the entire codebase give me a plan" scored 28, missed the drift
    // threshold by 1, and rode a SIMPLE pin instead of force-routing to
    // cloud. Treat a force-cloud match on the TYPED text as drift so the
    // caller falls through to full routing, where the pattern fires
    // properly. (force_local is deliberately NOT checked here — downward
    // moves stay pinned per the economics rule.)
    if (shouldForceCloud({ messages: [{ role: 'user', content: text }] })) {
      return { drift: true, freshScore: 100, ceiling: null, forced: 'force_cloud' };
    }

    // Agentic-autonomous is a trigger of the same rank as force-cloud, and
    // its anchor score alone can't clear ceiling+margin — without this
    // escape, autonomous asks are trapped by any pin.
    try {
      const agentic = getAgenticDetector().detect(
        { messages: [{ role: 'user', content: text }], tools: payload.tools },
        { clientProfile: payload._clientProfile || null },
      );
      if (agentic?.agentType === 'AUTONOMOUS') {
        return { drift: true, freshScore: 100, ceiling: null, forced: 'agentic_autonomous' };
      }
    } catch { /* detector failure never blocks the pin path */ }

    // Heuristic-only score of the isolated message. Mirrors the intent
    // scorer's shape (single message + tools + client profile) so the
    // number is comparable to the score that produced the pin.
    // Pins hold anchor scores, so drift must use the same scorer or
    // ceiling+margin comparisons are meaningless.
    let freshScore = null;
    if (intentScoreMode() !== 'legacy') {
      // TaskBand: same judge context + memo identity as the fresh-decision
      // scoring of this ask (the router stamps these on the body) — drift
      // must compare scores produced from identical inputs.
      const intent = await scoreIntent({
        messages: [{ role: 'user', content: text }],
        _conversationContext: typeof payload?._conversationContext === 'string'
          ? payload._conversationContext : null,
        _taskAnchorHash: payload?._taskAnchorHash ?? null,
        _isContinuation: !!payload?._isContinuation,
      });
      if (intent && Number.isFinite(intent.score)) freshScore = intent.score;
    }
    if (freshScore === null) {
      const analysis = await analyzeComplexity({
        messages: [{ role: 'user', content: text }],
        tools: payload.tools,
        _clientProfile: payload._clientProfile,
      }, {});
      freshScore = analysis?.score;
    }
    if (typeof freshScore !== 'number') return none;

    // Calibrated ceiling for the pinned tier (falls back to defaults).
    const selector = getModelTierSelector();
    const ranges = selector.ranges || {};
    const ceiling = Array.isArray(ranges[tier]) ? ranges[tier][1]
      : TIER_DEFINITIONS[tier]?.range?.[1];
    if (typeof ceiling !== 'number') return none;

    return { drift: freshScore > ceiling + PIN_DRIFT_MARGIN, freshScore, ceiling };
  } catch (err) {
    degradation.record('tier_select', err);
    return none;
  }
}

/**
 * Sticky-session pin check used by both `determineProviderSmart` (full
 * pipeline) and the OAuth intent path in `src/api/router.js`. The two paths
 * decide provider differently but agree on WHEN to reuse a pin, so this
 * central function keeps that policy in one place.
 *
 * Returns:
 *   { serve: true,  pin, reason, sessionId }  — reuse the pinned decision
 *   { serve: false, pin?, reason?, sessionId } — run full routing
 *
 * Refreshes the pin's ts/messageCount on serve so an active session doesn't
 * TTL-expire mid-conversation. Never throws.
 *
 * @param {object} payload
 * @param {object} [options]
 * @returns {{serve:boolean, pin?:object, reason:string, sessionId:string|null}}
 */
function checkSessionPin(payload, options = {}) {
  const result = _checkSessionPinInner(payload, options);
  // Switch gate (switch-gate.js): hysteresis over the session's attributable
  // turn outcomes. Observe mode annotates; enforce mode drops the pin and
  // sets a floor so the fresh route that follows lands on the target tier.
  try {
    if (result && result.serve && result.pin && result.sessionId) {
      const gate = require('./switch-gate');
      const ring = require('./outcomes').ring(result.sessionId);
      const turns = Array.isArray(payload?.messages) ? payload.messages.filter((m) => m?.role === 'assistant').length : null;
      const g = gate.evaluate({ sessionId: result.sessionId, currentTier: result.pin.tier, ring, turn: turns, baseTier: result.pin.baseTier || result.pin.tier });
      result.gate = g;
      if (g.action !== 'stay') {
        logger.info({ sessionId: result.sessionId, action: g.action, target: g.target, reason: g.reason, enforced: g.enforced, pinnedTier: result.pin.tier }, g.enforced ? '[SwitchGate] switch enforced — pin dropped' : '[SwitchGate] would switch (observe)');
        if (g.enforced) {
          gate.commit(result.sessionId, g, turns);
          sessionAffinity.removePin(result.sessionId);
          return { serve: false, pin: result.pin, sessionId: result.sessionId, reason: `switch_gate_${g.action}`, gate: g };
        }
      }
    }
  } catch (err) {
    logger.debug({ err: err.message }, '[SwitchGate] evaluation failed (ignored)');
  }
  return result;
}

function _checkSessionPinInner(payload, options = {}) {
  const sessionId = payload?._sessionId || null;
  const stickyEnabled = process.env.LYNKR_STICKY_SESSIONS !== 'false';
  if (!stickyEnabled || !sessionId || options.forceProvider) {
    return { serve: false, sessionId: null, reason: 'bypass' };
  }
  const pin = sessionAffinity.getPin(sessionId);
  if (!pin) return { serve: false, sessionId, reason: 'no_pin' };

  const messageCount = Array.isArray(payload?.messages) ? payload.messages.length : 0;
  // Opener-only conversations (≤2 messages) never consume pins either —
  // a visible pin may belong to a different conversation with the same
  // opener, and a full route on frame 1-2 costs one cached embed.
  if (messageCount <= 2) {
    return { serve: false, pin, sessionId, reason: 'opener_conversation' };
  }
  // Tool-less requests are harness side traffic (title generation,
  // summarization, memory extraction) replaying the conversation. They may
  // be SERVED from the pin but must not refresh its ts/messageCount — a
  // side request's message count includes wrapper turns, and persisting it
  // makes the next real turn look compacted (phantom re-route).
  const refreshOk = Array.isArray(payload?.tools) && payload.tools.length > 0;

  if (sessionAffinity.payloadHasToolHistory(payload)) {
    // Stuck-loop detection: the pinned model re-issuing the same tool call
    // (or the same text) over and over. Switching mid-exchange is forbidden
    // (tool-call IDs aren't provider-portable), so the intervention is the
    // same safe pattern as the embedded-text triggers below — serve the pin
    // this turn but DROP it, so the next turn boundary re-routes fresh.
    try {
      const { detectStuckLoop } = require('./stuck-detector');
      const stuck = detectStuckLoop(payload);
      if (stuck.stuck) {
        // Record the thrashing tier/model as negative affinity BEFORE dropping
        // the pin. Dropping alone only re-routes fresh next boundary; it does
        // not stop fresh routing from deterministically re-picking the same
        // stuck model. _applyStuckAvoid (no_pin path) consumes this to force a
        // different model. We still serve the pin THIS turn — switching
        // mid-tool-exchange would 400 on tool-call id linkage.
        sessionAffinity.recordAvoid(sessionId, { tier: pin.tier, model: pin.model });
        sessionAffinity.removePin(sessionId);
        logger.warn({
          sessionId,
          trigger: stuck.reason,
          repeats: stuck.repeats,
          signature: stuck.signature,
          pinnedTier: pin.tier,
          pinnedModel: pin.model,
        }, '[Routing] Stuck loop detected — pin dropped + model flagged, next boundary forces a different model');
        return { serve: true, pin, reason: 'tool_history_pin_dropped', sessionId };
      }
    } catch { /* never block the pin-serve path */ }
    // Text typed during a tool loop arrives merged with the pending
    // tool_result, where the pin serves unconditionally (id linkage forbids
    // switching mid-exchange). If that embedded text trips a trigger, drop
    // the pin so the next turn boundary re-routes.
    try {
      const { extractCleanUserText } = require('./intent-score');
      const lastMsg = payload.messages[payload.messages.length - 1];
      const embedded = extractCleanUserText({ messages: [lastMsg] });
      if (embedded) {
        const trippedForce = shouldForceCloud({ messages: [{ role: 'user', content: embedded }] });
        const agentic = trippedForce ? null : getAgenticDetector().detect(
          { messages: [{ role: 'user', content: embedded }], tools: payload.tools },
          { clientProfile: payload._clientProfile || null },
        );
        if (trippedForce || agentic?.agentType === 'AUTONOMOUS') {
          sessionAffinity.removePin(sessionId);
          logger.info({
            sessionId,
            trigger: trippedForce ? 'force_cloud' : 'agentic_autonomous',
            pinnedTier: pin.tier,
          }, '[Routing] Trigger text embedded in tool exchange — pin dropped, next boundary re-routes');
          return { serve: true, pin, reason: 'tool_history_pin_dropped', sessionId };
        }
      }
    } catch { /* never block the pin-serve path */ }
    // Context-overflow escape hatch. Every frame of a tool loop is an
    // unconditional pin serve, so a long agentic session could NEVER escape
    // to a larger-context model — the guards that check context fit only run
    // on non-tool turns, which a busy agent may not produce for hours (live
    // incident: an 884k-token session stayed pinned to a 128k model for 43
    // straight requests, with 93.7% of history amputated on every one).
    // Same safe pattern as the triggers above: serve the pin THIS turn
    // (tool-call IDs aren't provider-portable), drop it so the next boundary
    // re-routes — and fresh routing's context guard picks a model that fits.
    try {
      if (pin.model) {
        const promptTokensEst = countPayloadTokens(payload, pin.model);
        const ctxResult = contextValidator.validate(pin.model, promptTokensEst);
        if (!ctxResult.ok) {
          sessionAffinity.removePin(sessionId);
          logger.warn({
            sessionId,
            trigger: 'context_overflow',
            pinnedModel: pin.model,
            pinnedTier: pin.tier,
            promptTokensEst,
          }, '[Routing] Session outgrew pinned model\'s context window — pin dropped, next boundary re-routes to a context-capable model');
          return { serve: true, pin, reason: 'tool_history_pin_dropped', sessionId };
        }
      }
    } catch { /* never block the pin-serve path */ }
    // Vision escape hatch. Same safe pattern as context-overflow above: an
    // image arriving mid-tool-loop must not stay pinned to a text-only model
    // (upstream 400). Serve the pin THIS turn (tool-call IDs aren't portable),
    // drop it so the next boundary re-routes to a vision-capable model.
    try {
      if (_payloadHasImages(payload)) {
        const { providerSupportsVision } = require('./vision');
        if (!providerSupportsVision(pin.provider, pin.model)) {
          sessionAffinity.removePin(sessionId);
          logger.warn({
            sessionId,
            trigger: 'vision_mid_loop',
            pinnedModel: pin.model,
            pinnedProvider: pin.provider,
            pinnedTier: pin.tier,
          }, '[Routing] Image arrived mid-tool-loop on text-only pin — pin dropped, next boundary re-routes to vision-capable model');
          return { serve: true, pin, reason: 'tool_history_pin_dropped', sessionId };
        }
      }
    } catch { /* never block the pin-serve path */ }
    if (refreshOk) {
      sessionAffinity.setPin(sessionId, pin, {
        // Monotonic within a pin's lifetime: refreshes must never SHRINK the
        // recorded conversation size, or a short colliding session blinds
        // the new_conversation guard for everyone after it.
        messageCount: Math.max(messageCount, pin.messageCount ?? 0),
        promptTokensEst: pin.promptTokensEst,
        // We're inside payloadHasToolHistory(payload) — session has committed.
        hasToolHistory: true,
      });
    }
    return { serve: true, pin, reason: 'tool_history', sessionId };
  }

  const repin = sessionAffinity.shouldRepin(pin, payload);
  if (repin.repin) return { serve: false, pin, sessionId, reason: repin.reason };

  const guards = _runPinGuards(payload, pin);
  if (!guards.ok) return { serve: false, pin, sessionId, reason: guards.reason };

  // Tier-less pins (legacy cache-only rows predating the session_cache_state
  // split) must not drive tier decisions: drift math on a null tier never
  // fires, so serving them locks the session with no escalation path.
  // Exempted when ANY tool blocks exist anywhere in the payload: an
  // unresolved tool_use breaks if the provider switches, so provider
  // stickiness wins there (same safety rationale as the tool_history path
  // above, which returns before reaching this check).
  if (!pin.tier && !_payloadHasAnyToolBlocks(payload)) {
    return { serve: false, pin, sessionId, reason: 'tierless_pin' };
  }

  if (refreshOk) {
    sessionAffinity.setPin(sessionId, pin, {
      messageCount: Math.max(messageCount, pin.messageCount ?? 0),
      promptTokensEst: guards.promptTokensEst ?? pin.promptTokensEst,
      // setPin OR-merges with the existing pin's flag, so a plain-text turn
      // between tool exchanges keeps the sticky-true property.
      hasToolHistory: _payloadHasAnyToolBlocks(payload),
    });
  }
  return { serve: true, pin, reason: 'guards_passed', sessionId };
}

/** Whole-payload scan for tool_use/tool_result blocks. Unlike
 * sessionAffinity.payloadHasToolHistory (last message only), this checks
 * every message so we correctly flag sessions where the last frame is a
 * plain text turn but earlier turns carried tools. */
function _payloadHasAnyToolBlocks(payload) {
  const msgs = payload?.messages;
  if (!Array.isArray(msgs)) return false;
  for (const m of msgs) {
    if (!Array.isArray(m?.content)) continue;
    for (const b of m.content) {
      if (b?.type === 'tool_use' || b?.type === 'tool_result') return true;
    }
  }
  return false;
}

/**
 * Write-through helper: persist a fresh routing decision as the session's
 * new pin. No-op when sessionId is missing or the decision has no provider.
 *
 * Risk-forced decisions are NEVER pinned. Risk analysis runs on every turn
 * (both in `_runPinGuards` and inner routing), so escalating THIS turn is
 * already guaranteed without a pin — pinning it only creates a one-way
 * ratchet where a single phantom risk hit (live incidents: harness
 * suggestion-mode wrapper text, replayed repo transcripts) locks the whole
 * conversation onto the expensive tier. If the next turn is genuinely
 * risky, risk fires again then.
 *
 * @param {string|null} sessionId
 * @param {object} decision
 * @param {object} payload
 */
function writeSessionPin(sessionId, decision, payload) {
  if (!sessionId || !decision?.provider) return;
  const method = decision.method || '';
  if (method === 'risk' || method.startsWith('risk+') || decision.escalation_source === 'risk') {
    logger.debug({
      sessionId,
      provider: decision.provider,
      tier: decision.tier,
      method,
    }, '[Routing] Risk-forced decision — pin write skipped');
    return;
  }
  // Continuation-floored tiers are inherited, not scored — pinning one would
  // fossilize the floor past its decay window (same one-way ratchet as risk
  // above; the floor re-derives on every turn that still earns it).
  if (method.includes('+continuation_inherit')) {
    logger.debug({
      sessionId,
      provider: decision.provider,
      tier: decision.tier,
      method,
    }, '[Routing] Continuation-floored decision — pin write skipped');
    return;
  }
  const messageCount = Array.isArray(payload?.messages) ? payload.messages.length : 0;
  // Opener-only sessions (≤2 messages) never pin: a bare opener has nothing
  // to stabilize, and identical openers share a fingerprint for the 6h TTL,
  // so any pin written here leaks to unrelated sessions.
  if (messageCount <= 2) {
    logger.debug({ sessionId, tier: decision.tier, messageCount },
      '[Routing] Opener-only session — pin write skipped');
    return;
  }
  const promptTokensEst = _tryCountTokens(payload, decision.model);
  sessionAffinity.setPin(sessionId, decision, {
    messageCount,
    promptTokensEst,
    hasToolHistory: _payloadHasAnyToolBlocks(payload),
  });
}

async function _determineProviderSmartInner(payload, options = {}) {
  const primaryProvider = config.modelProvider?.type ?? 'databricks';

  // Risk analysis runs orthogonally to complexity. We compute it once
  // up-front so it can short-circuit force_local and feed the tier
  // selector below. Even when tier routing is disabled we still surface
  // the signal for telemetry.
  let risk = null;
  try {
    risk = analyzeRisk(payload);
  } catch (err) {
    degradation.record('risk', err);
    risk = null;
  }

  // WS5.5 — hoist query-text + embedding capture to the top so every
  // decision-return path (static, risk-forced, force-local/cloud,
  // autonomous-agentic, kNN-driven main path) attaches `_queryEmbedding`
  // consistently. Without this, risk-forced short-circuits skip the kNN
  // block entirely and the feedback loop can never add those outcomes as
  // exemplars — which is exactly the path that most needs learning (e.g.
  // "encrypt" trigrams that keep landing high-risk on trivial prompts).
  // Extraction is cheap (string parse); embedding is one HTTP call to
  // Ollama (~200ms). Both are best-effort and fall through as null.
  let queryText = null;
  let queryEmbedding = null;
  if (config.routing?.knnEnabled !== false && process.env.LYNKR_KNN_ENABLED !== 'false') {
    try {
      const msgs = payload?.messages;
      const _harnessAsk = require('./harness-envelope').harnessAskFromPayload(payload);
      if (_harnessAsk) {
        queryText = _harnessAsk.text;
      } else {
        const lastMsg = Array.isArray(msgs) ? msgs[msgs.length - 1]?.content : null;
        queryText = typeof lastMsg === 'string' ? lastMsg
          : Array.isArray(lastMsg) ? lastMsg.filter(b => b?.type === 'text').map(b => b.text || '').join(' ')
          : null;
      }
      if (queryText) {
        queryEmbedding = await getKnnRouter().embed(queryText);
      }
    } catch (err) {
      degradation.record('knn', err);
    }
  }

  // If tier routing is disabled, use static configuration
  if (!config.modelTiers?.enabled) {
    return buildDecision({
      provider: primaryProvider,
      method: 'static',
      reason: 'tier_routing_disabled',
      risk,
      _queryEmbedding: queryEmbedding,
      _queryText: queryText,
    });
  }

  // High-risk requests jump straight to COMPLEX and skip the rest of
  // the analysis. This is independent of complexity score — a one-line
  // edit to auth/middleware.ts should never go to a local model.
  if (process.env.RISK_TIER_ESCALATION !== 'false' && risk?.level === 'high' && isFallbackEnabled()) {
    try {
      const selector = getModelTierSelector();
      // Config B (local → GLM → Claude): high-risk requests route to the
      // trusted provider (Claude) via REASONING, not the mid-tier GLM.
      // Security/auth/middleware changes belong on the governance path.
      const modelSelection = selector.selectModel('REASONING', null);
      const decision = buildDecision({
        provider: modelSelection.provider,
        model: modelSelection.model,
        tier: 'REASONING',
        method: 'risk',
        reason: 'high_risk_forced_tier',
        score: 100,
        risk,
        escalations: [{
          source: 'risk',
          fromTier: null,
          toTier: 'REASONING',
          fromModel: null,
          toModel: modelSelection.model,
        }],
        escalation_source: 'risk',
        _queryEmbedding: queryEmbedding,
        _queryText: queryText,
      });
      routingMetrics.record(decision);
      logger.debug({
        tier: 'REASONING',
        provider: decision.provider,
        instructionHits: risk.instructionHits,
        pathHits: risk.pathHits,
      }, '[Routing] High risk → forcing tier');
      return decision;
    } catch (err) {
      degradation.record('tier_select', err);
    }
  }

  // Quick check for force patterns
  if (shouldForceLocal(payload)) {
    // When tier routing is enabled, respect TIER_SIMPLE instead of blindly choosing local
    if (config.modelTiers?.enabled) {
      try {
        const selector = getModelTierSelector();
        const modelSelection = selector.selectModel('SIMPLE', null);
        const decision = buildDecision({
          provider: modelSelection.provider,
          model: modelSelection.model,
          tier: 'SIMPLE',
          method: 'force',
          reason: 'force_local_pattern',
          score: 0,
          risk,
          _queryEmbedding: queryEmbedding,
          _queryText: queryText,
        });
        routingMetrics.record(decision);
        return decision;
      } catch (err) {
        degradation.record('tier_select', err);
      }
    }
    const provider = getBestLocalProvider();
    const decision = buildDecision({
      provider,
      method: 'force',
      reason: 'force_local_pattern',
      score: 0,
      risk,
      _queryEmbedding: queryEmbedding,
      _queryText: queryText,
    });
    routingMetrics.record(decision);
    return decision;
  }

  // Force REASONING (Claude in config B) — checked before force_cloud.
  // Matches ultrathink/prove/security-audit/first-principles. Deterministic
  // routing to the top tier regardless of embedding score.
  if (shouldForceReasoning(payload) && isFallbackEnabled() && config.modelTiers?.enabled) {
    try {
      const selector = getModelTierSelector();
      const modelSelection = selector.selectModel('REASONING', null);
      const decision = buildDecision({
        provider: modelSelection.provider,
        model: modelSelection.model,
        tier: 'REASONING',
        method: 'force',
        reason: 'force_reasoning_pattern',
        score: 100,
        risk,
        _queryEmbedding: queryEmbedding,
        _queryText: queryText,
      });
      routingMetrics.record(decision);
      return decision;
    } catch (err) {
      degradation.record('tier_select', err);
    }
  }

  if (shouldForceCloud(payload) && isFallbackEnabled()) {
    // When tier routing is enabled, force-cloud means the COMPLEX tier's
    // configured model — NOT getBestCloudProvider()'s credential-priority
    // list. That list starts with databricks-if-credentialed, and installs
    // running pure tier routing carry DUMMY databricks values to pass
    // startup validation (live incident 2026-07-07: an "architecture
    // review" force-cloud routed to the dummy base http://localhost:8081 —
    // Lynkr proxying to itself — and hung). Mirrors the force_local branch,
    // which got the same tier-aware fix long ago.
    if (config.modelTiers?.enabled) {
      try {
        const selector = getModelTierSelector();
        const modelSelection = selector.selectModel('COMPLEX', null);
        const decision = buildDecision({
          provider: modelSelection.provider,
          model: modelSelection.model,
          tier: 'COMPLEX',
          method: 'force',
          reason: 'force_cloud_pattern',
          score: 100,
          risk,
          _queryEmbedding: queryEmbedding,
          _queryText: queryText,
        });
        routingMetrics.record(decision);
        return decision;
      } catch (err) {
        degradation.record('tier_select', err);
      }
    }
    const provider = getBestCloudProvider();
    const decision = buildDecision({
      provider,
      method: 'force',
      reason: 'force_cloud_pattern',
      score: 100,
      risk,
      _queryEmbedding: queryEmbedding,
      _queryText: queryText,
    });
    routingMetrics.record(decision);
    return decision;
  }

  // Full complexity analysis (pass workspace for code-graph integration)
  const useWeightedScoring = config.routing?.weightedScoring ?? false;
  const analysis = await analyzeComplexity(payload, { weighted: useWeightedScoring, workspace: options.workspace });

  // WS7 — replace the full-payload lexical score with the anchor score of
  // cleaned user text (payload-invariant). Envelope signals escalate via
  // triggers, never via this score. LYNKR_INTENT_SCORE_MODE=legacy opts out.
  let intentScored = false;
  try {
    const intent = await scoreIntent(payload);
    if (intent && Number.isFinite(intent.score)) {
      analysis.lexicalScore = analysis.score;
      analysis.score = intent.score;
      analysis.scoreMode = intent.mode; // 'anchor' | 'lexical' (clean-text fallback)
      analysis.anchorClass = intent.class ?? null;
      // Pure anchor score BEFORE classifier reconciliation — the Jev
      // override cap derives its base tier from this, so the judge can
      // never stack a second band on top of a reconcile lift.
      analysis.anchorScore = Number.isFinite(intent.anchorScore) ? intent.anchorScore : null;
      // Jev verdict rides alongside the score so the shortfall floor,
      // risk corroboration and telemetry can consume it downstream.
      // Null unless the Jev leg ran (pinned serves, side frames and
      // classifier skips leave no verdict — same as classifierResult).
      if (intent.jev && typeof intent.jev === 'object') analysis.jev = intent.jev;
      // How _reconcile disposed of the verdict ('down_capped' means a weak
      // context-fed downward verdict was floored at one band below the
      // anchor) — the override below must honor that gate, not re-apply
      // the raw verdict.
      analysis.reconciled = intent.reconciled ?? false;
      intentScored = true;
      logger.debug({
        score: intent.score,
        mode: intent.mode,
        class: intent.class,
        lexicalScore: analysis.lexicalScore,
      }, '[Routing] WS7 intent score');
    }
  } catch (err) {
    degradation.record('intent_score', err);
  }

  // Phase 4 embeddings adjustment: legacy path only — it reads the full
  // payload and would reintroduce envelope noise into an anchor score.
  let embeddingsResult = null;
  if (!intentScored && options.useEmbeddings !== false && config.ollama?.embeddingsModel) {
    try {
      embeddingsResult = await analyzeWithEmbeddings(payload);
      if (embeddingsResult?.adjustment) {
        analysis.score = Math.max(0, Math.min(100,
          analysis.score + embeddingsResult.adjustment
        ));
        analysis.embeddingsAdjustment = embeddingsResult.adjustment;
      }
    } catch (err) {
      degradation.record('embeddings', err);
    }
  }

  // Agentic workflow detection
  let agenticResult = null;
  if (config.routing?.agenticDetection !== false) {
    try {
      const detector = getAgenticDetector();
      // WS3.2 — thread the client profile so the detector subtracts the
      // harness's baseline tool loadout before scoring tool-count signals.
      const clientProfile = payload?._clientProfile
        || options.clientProfile
        || null;
      agenticResult = detector.detect(payload, { clientProfile });

      // Agentic boost: legacy mode only. In anchor mode the score must stay
      // payload-invariant; agentic escalation happens via minTier instead.
      if (agenticResult.isAgentic) {
        if (!intentScored) {
          analysis.score = Math.min(100, analysis.score + agenticResult.scoreBoost);
          analysis.agenticBoost = agenticResult.scoreBoost;
        }
        analysis.agentType = agenticResult.agentType;

        logger.debug({
          agentType: agenticResult.agentType,
          boost: agenticResult.scoreBoost,
          newScore: analysis.score,
        }, '[Routing] Agentic workflow detected, boosting score');

        // Force cloud for autonomous workflows. AUTONOMOUS carries
        // minTier=REASONING, but this early return used to bypass tier
        // mapping entirely and pick from getBestCloudProvider()'s
        // credential list — the same dormant landmine as the force-cloud
        // branch (dummy databricks credentials → self-proxy). When tier
        // routing is on, honour the agent type's declared minTier and
        // serve the REASONING tier's configured model.
        if (agenticResult.agentType === 'AUTONOMOUS' && isFallbackEnabled()) {
          if (config.modelTiers?.enabled) {
            try {
              const selector = getModelTierSelector();
              const modelSelection = selector.selectModel('REASONING', null);
              const decision = buildDecision({
                provider: modelSelection.provider,
                model: modelSelection.model,
                tier: 'REASONING',
                method: 'agentic',
                reason: 'autonomous_workflow',
                // Triggers present a score consistent with the tier they
                // force (like force_cloud/risk) — score-comparing consumers
                // (intent window decay, pin ceilings) would otherwise treat
                // a REASONING decision as trivial.
                score: 100,
                agenticResult,
                risk,
                _queryEmbedding: queryEmbedding,
                _queryText: queryText,
              });
              routingMetrics.record(decision);
              return decision;
            } catch (err) {
              degradation.record('tier_select', err);
            }
          }
          const provider = getBestCloudProvider();
          const decision = buildDecision({
            provider,
            method: 'agentic',
            reason: 'autonomous_workflow',
            score: 100, // trigger score matches forced tier — see comment above
            agenticResult,
            risk,
            _queryEmbedding: queryEmbedding,
            _queryText: queryText,
          });
          routingMetrics.record(decision);
          return decision;
        }
      }
    } catch (err) {
      degradation.record('agentic', err);
    }
  }

  // Tier-based model selection
  let selectedModel = null;
  let tier = null;
  // baseTier is the tier chosen by pure complexity analysis, before any
  // guard/override. escalations[] accumulates every deviation from base_tier
  // (agentic minTier, context, vision, kNN-ambiguous) for telemetry.
  let baseTier = null;
  const escalations = [];
  let _jevOverrode = false;
  let _jevCapChanged = false;
  let _jevCapBaseTier = null;
  if (config.modelTiers?.enabled) {
    try {
      const selector = getModelTierSelector();
      tier = selector.getTier(analysis.score);
      baseTier = tier;

      // Jev tier override: a high-confidence measured verdict replaces the
      // score-band tier in either direction (score bands stay the fallback
      // for Jev-null/low-confidence). Runs BEFORE agentic floors and risk
      // lifts so structural guarantees can still lift above the verdict —
      // never below it. Score is set to the tier midpoint so drift math,
      // badges and telemetry stay coherent with the decided tier.
      try {
        const { jevTierOverride } = require('./jev-router');
        // Cap base for upward verdicts: the stronger of the pure anchor
        // tier and any inherited continuation floor the request carries.
        // The judge may lift one band above THAT and no further (live bug:
        // uncapped verdicts catapulted follow-ups straight to REASONING).
        _jevCapBaseTier = Number.isFinite(analysis.anchorScore)
          ? selector.getTier(analysis.anchorScore)
          : baseTier;
        const _inheritedFloor = payload?._inheritedFloorTier;
        if (_inheritedFloor && (TIER_DEFINITIONS[_inheritedFloor]?.priority ?? -1)
          > (TIER_DEFINITIONS[_jevCapBaseTier]?.priority ?? -1)) {
          _jevCapBaseTier = _inheritedFloor;
        }
        const _jevArgs = {
          jevTier: analysis.jev?.tier,
          jevConfidence: analysis.jev?.confidence,
        };
        // 'down_capped' means _reconcile already floored this exact verdict
        // at one band below the anchor (weak, context-fed); the verdict sits
        // strictly below baseTier, so only the uncapped downward leg could
        // fire here — landing the full drop the reconcile gate prevented.
        const _downCapped = analysis.reconciled === 'down_capped';
        const _ov = _downCapped ? null : jevTierOverride(_jevArgs, baseTier, _jevCapBaseTier);
        // REASONING cap = the full range: the delta against it is exactly
        // "did the cap change the outcome" for the method/ledger marker.
        const _ovUncapped = _downCapped ? null : jevTierOverride(_jevArgs, baseTier, 'REASONING');
        if ((_ovUncapped?.tier ?? null) !== (_ov?.tier ?? null)) _jevCapChanged = true;
        if (_ov) {
          escalations.push({
            source: 'jev_override',
            fromTier: tier,
            toTier: _ov.tier,
            fromModel: null,
            toModel: null,
          });
          logger.debug({
            fromTier: tier,
            toTier: _ov.tier,
            jevConfidence: analysis.jev?.confidence ?? null,
          }, '[Routing] Jev tier override');
          tier = _ov.tier;
          if (typeof _ov.score === 'number') analysis.score = _ov.score;
          _jevOverrode = true;
        }
      } catch (err) {
        degradation.record('tier_select', err);
      }

      // Check if agentic detection requires a higher tier
      if (agenticResult?.minTier) {
        const agenticTierPriority = TIER_DEFINITIONS[agenticResult.minTier]?.priority || 0;
        const currentTierPriority = TIER_DEFINITIONS[tier]?.priority || 0;
        if (agenticTierPriority > currentTierPriority) {
          const fromTier = tier;
          tier = agenticResult.minTier;
          escalations.push({
            source: 'agentic_min_tier',
            fromTier,
            toTier: tier,
            fromModel: null,
            toModel: null,
          });
          logger.debug({ from: fromTier, to: tier }, '[Routing] Upgrading tier for agentic workflow');
        }
      }

      // Jev risk corroboration (escalate-only): a high Noul on auth /
      // secrets / production / destructive content lifts SIMPLE/MEDIUM one
      // band when the keyword analyzer stayed quiet. Never clears a keyword
      // hit (that path returned far above), never jumps two bands, never
      // fires without a verdict (fail-soft null skips silently). Mirrors the
      // kNN-ambiguous escalate pattern with a ledger entry.
      try {
        const { jevRiskLift } = require('./jev-router');
        const _lifted = jevRiskLift({ tier, risky: analysis.jev?.risky, riskLevel: risk?.level });
        if (_lifted) {
          escalations.push({
            source: 'jev_risk',
            fromTier: tier,
            toTier: _lifted,
            fromModel: null,
            toModel: null,
          });
          logger.debug({ fromTier: tier, toTier: _lifted, risky: analysis.jev.risky }, '[Routing] Jev risk corroboration — one-band lift');
          tier = _lifted;
        }
      } catch (err) {
        degradation.record('tier_select', err);
      }

      // Select model for the tier (will be applied after provider selection)
      analysis.tier = tier;
    } catch (err) {
      degradation.record('tier_select', err);
    }
  }

  // Apply routing decision based on tier config (TIER_* env vars take precedence
  // but Phase 1.2 lets the cost-optimizer pick a cheaper qualifying model when safe).
  let provider;
  let method = _jevOverrode ? 'tier_config+jev_override' : 'tier_config';
  if (_jevCapChanged) method += '+jev_override_capped';
  let costOptimized = false;

  const selector = getModelTierSelector();
  const modelSelection = selector.selectModel(tier, null);

  provider = modelSelection.provider;
  selectedModel = modelSelection.model;
  logger.debug({ tier, provider, model: selectedModel }, '[Routing] Using tier config');

  // Item 1 — capability-decoupled shortfall matching (HyDRA port).
  // Shadow-computes whenever possible (weighted mode only); serves only when
  // config/model-capabilities.json has enabled:true. Never overrides risk-high (returned earlier
  // upstream), static mode (tier null), or legacy scorer mode. Downstream
  // guards (de-escalation, context, vision, kNN, bandit, deadline, tenant)
  // still run after and dominate — shortfall only replaces the tier_config pick.
  let shortfallInfo = null;
  try {
    if (tier && config.modelTiers?.enabled && risk?.level !== 'high'
      && analysis?.mode === 'weighted' && analysis?.breakdown) {
      const { buildRequirementVector } = require('./capabilities');
      const sf = require('./shortfall');
      const _structuralReq = buildRequirementVector({ dimensions: analysis.breakdown, agenticResult });
      const _lifted = sf.liftRequirement(_structuralReq, { anchorScore: analysis.anchorScore, jev: analysis.jev });
      const req = _lifted.req;
      // Candidates constrained to the user's TIER_* (same eligibility rule
      // as the bandit in decide.js) with tier labels attached for capability
      // resolution. Dedupe identical provider:model keeping the highest tier.
      const seen = new Map();
      for (const t of ['SIMPLE', 'MEDIUM', 'COMPLEX', 'REASONING']) {
        for (const m of selector.getModelsForTier(t)) {
          const key = `${m.provider}:${m.model}`;
          const prev = seen.get(key);
          if (!prev || (TIER_DEFINITIONS[t]?.priority || 0) > (TIER_DEFINITIONS[prev.tier]?.priority || 0)) {
            seen.set(key, { provider: m.provider, model: m.model, tier: t });
          }
        }
      }
      let registry = null;
      try { registry = require('./model-registry').getModelRegistrySync(); } catch { registry = null; }
      let optimizer = null;
      try { optimizer = require('./cost-optimizer').getCostOptimizer(); } catch { optimizer = null; }
      const candidates = [...seen.values()].map((c) => {
        let cost = Number.POSITIVE_INFINITY; // unknown price never wins on cheapness
        try {
          const info = registry?.getCost?.(c.model);
          if (info && !info.unknown) {
            const est = optimizer?.estimateCost?.(c.model, 1000);
            cost = Number.isFinite(est?.totalEstimate)
              ? est.totalEstimate
              : (Number(info.input) || 0) + (Number(info.output) || 0);
          }
        } catch { /* keep Infinity */ }
        return { ...c, cost };
      });
      const result = sf.selectByShortfall(req, candidates);
      if (result) {
        // Serve-path selection is bounded to ONE band above the legacy tier
        // (same philosophy as the Jev one-band-up cap): capability estimates
        // are soft evidence and must not buy multi-band jumps in one turn.
        // The uncapped result above still shadow-logs what shortfall wanted.
        const _tierLadder = ['SIMPLE', 'MEDIUM', 'COMPLEX', 'REASONING'];
        const _legacyIdx = Math.max(0, _tierLadder.indexOf(tier));
        const _capTier = _tierLadder[Math.min(_legacyIdx + 1, _tierLadder.length - 1)];
        const serveResult = sf.selectByShortfall(req, candidates, { maxTier: _capTier }) || result;
        // Humility gate: if the LEGACY pick's capabilities resolved to pure
        // tier ignorance ('tier'/'tier-fallback' — we know nothing about the
        // configured model), an "incapable" verdict is unfalsifiable; never
        // serve an escalation from it (the composer-2.5 → grok incident).
        const _legacyRow = (result.shortfalls || []).find(
          (r) => r.provider === provider && r.model === selectedModel
        );
        const _legacyBlind = /^tier/.test(String(_legacyRow?.source || ''));
        const _serveEscalates = (_tierLadder.indexOf(serveResult.selected.tier) > _legacyIdx);
        const agreed = serveResult.selected.provider === provider && serveResult.selected.model === selectedModel;
        shortfallInfo = {
          req,
          structuralReq: _structuralReq,
          lift: _lifted.lift.applied,
          tau: result.tau,
          selected: serveResult.selected,
          wanted: result.selected,
          agreed,
          legacy: { provider, model: selectedModel, tier },
        };
        logger.debug({
          req,
          structuralReq: _structuralReq,
          lift: _lifted.lift.applied,
          tau: result.tau,
          legacy: `${tier}:${provider}:${selectedModel}`,
          shortfall: `${result.selected.tier}:${result.selected.provider}:${result.selected.model}`,
          served: `${serveResult.selected.tier}:${serveResult.selected.provider}:${serveResult.selected.model}`,
          legacyCapSource: _legacyRow?.source || null,
          agreed,
        }, '[Routing] Shortfall shadow compare');
        if (sf.isEnabled() && !agreed && !(_legacyBlind && _serveEscalates)) {
          const fromTier = tier;
          const fromModel = selectedModel;
          provider = serveResult.selected.provider;
          selectedModel = serveResult.selected.model;
          tier = serveResult.selected.tier;
          analysis.tier = tier;
          method = method + '+shortfall';
          if ((TIER_DEFINITIONS[tier]?.priority || 0) > (TIER_DEFINITIONS[fromTier]?.priority || 0)) {
            escalations.push({
              source: 'shortfall',
              fromTier,
              toTier: tier,
              fromModel,
              toModel: selectedModel,
            });
          }
          logger.info({ from: `${fromTier}:${fromModel}`, to: `${tier}:${selectedModel}` }, '[Routing] Shortfall override');
        }
      }
    }
  } catch (err) {
    degradation.record('shortfall', err);
  }

  // Jev shortfall floor: a high-confidence Jev tier is a measured verdict,
  // not a heuristic guess — cheapest-covering must not demote below it.
  // Floor target is the stronger of (scored legacy pick, Jev verdict):
  // score-derived highs are never talked down by the judge, and judged
  // highs are never talked down by the price optimizer (see jevFloorTarget).
  // De-escalation below still runs after this, so evidence gates apply like
  // any other decision.
  try {
    const { jevFloorTarget } = require('./jev-router');
    const _floorArgs = shortfallInfo && shortfallInfo.legacy
      ? {
        selectedTier: tier,
        legacyTier: shortfallInfo.legacy.tier,
        jevTier: analysis.jev?.tier,
        jevConfidence: analysis.jev?.confidence,
      }
      : null;
    // Same cap as the override above: the judged floor can't hold a tier
    // more than one band above the anchor/inherited-floor base.
    const _floorTier = _floorArgs ? jevFloorTarget(_floorArgs, _jevCapBaseTier) : null;
    if (_floorArgs) {
      const _floorUncapped = jevFloorTarget(_floorArgs, null);
      if ((_floorUncapped ?? null) !== (_floorTier ?? null)
        && !method.includes('+jev_override_capped')) {
        method = method + '+jev_override_capped';
      }
    }
    if (_floorTier) {
      const _floorSel = selector.selectModel(_floorTier, null);
      if (_floorSel && _floorSel.provider && _floorSel.model) {
        const _fromTier = tier;
        const _fromModel = selectedModel;
        provider = _floorSel.provider;
        selectedModel = _floorSel.model;
        tier = _floorTier;
        analysis.tier = tier;
        method = method + '+jev_floor_hold';
        escalations.push({
          source: 'jev_floor',
          fromTier: _fromTier,
          toTier: tier,
          fromModel: _fromModel,
          toModel: selectedModel,
        });
        logger.info({
          from: `${_fromTier}:${_fromModel}`,
          to: `${tier}:${selectedModel}`,
          jevConfidence: analysis.jev?.confidence ?? null,
        }, '[Routing] Jev floor hold — shortfall demotion refused');
      }
    }
  } catch (err) {
    degradation.record('shortfall', err);
  }

  // WS2.3 — evidence-based de-escalation.
  //
  // The check is intentionally gated by evidence, not a feature flag: the
  // deescalator only returns a lower tier when the lower tier has >=30
  // rows of this request_type at avg quality >=70 with error rate <5% in
  // the last 7 days. On a fresh install with no telemetry, this never
  // fires. On a mature install with proven data, it demotes safely.
  //
  // Never applied when risk=high (upstream forces COMPLEX) or when any
  // upward escalation has already fired (agentic minTier, context, vision,
  // kNN) — those signals dominate.
  let demotedFrom = null;
  if (risk?.level !== 'high' && escalations.length === 0) {
    try {
      const requestType = analysis?.breakdown?.taskType?.reason
        ?? analysis?.taskType
        ?? null;
      const demoted = deescalator.suggestDemotion({
        tier,
        requestType,
        analysis,
      });
      if (demoted && demoted !== tier) {
        // Percentage holdout (LYNKR_DEESCALATION_HOLDOUT_PCT, default 10):
        // a deterministic slice of sessions is served at the original tier
        // even though the evidence supports demotion. Their telemetry rows
        // (method '+deescalation_holdout') are the running baseline that
        // proves demoted sessions aren't quietly doing worse.
        if (deescalator.isHeldOut(options._sessionId)) {
          method = method + '+deescalation_holdout';
          logger.debug({
            tier,
            wouldDemoteTo: demoted,
            requestType,
          }, '[Routing] De-escalation — evidence supports demotion, session held out as baseline');
        } else {
          const demotedSelection = selector.selectModel(demoted, null);
          logger.debug({
            from: `${tier}:${provider}:${selectedModel}`,
            to: `${demoted}:${demotedSelection.provider}:${demotedSelection.model}`,
            requestType,
          }, '[Routing] De-escalation — demoting tier on evidence');
          demotedFrom = tier;
          provider = demotedSelection.provider;
          selectedModel = demotedSelection.model;
          tier = demoted;
          method = method + '+deescalated';
        }
      }
    } catch (err) {
      degradation.record('tier_select', err);
    }
  }

  // Phase 1.2 — cost-optimizer override.
  // Only kick in when:
  //  - feature flag EXPLICITLY enabled with LYNKR_COST_OPTIMIZE=true (default OFF)
  //  - risk level is not high (high-risk keeps the explicitly-configured model)
  //  - the optimizer finds a meaningfully cheaper qualifying model
  //
  // Default changed to OFF (2026-07-20): the optimizer silently overrides
  // explicit TIER_* config with the cheapest model in the tier pool, which
  // surprised operators who expected their tier settings to be authoritative
  // (e.g. TIER_REASONING=azure-anthropic:claude-opus-4.7 was being swapped
  // for openrouter:deepseek/deepseek-reasoner — which was also a typo that
  // 400'd upstream). Opt-in only.
  const costOptimizeEnabled = process.env.LYNKR_COST_OPTIMIZE === 'true'
    && config.routing?.costOptimize !== false;
  if (costOptimizeEnabled && risk?.level !== 'high') {
    try {
      const optimizer = getCostOptimizer();
      const availableProviders = _enabledProviders();
      const cheapest = optimizer.findCheapestForTier(tier, availableProviders);
      if (cheapest && cheapest.model && cheapest.model !== selectedModel) {
        const current = optimizer.estimateCost(selectedModel, 1000);
        const candidate = optimizer.estimateCost(cheapest.model, 1000);
        if (candidate.totalEstimate > 0 && candidate.totalEstimate < current.totalEstimate * 0.75) {
          logger.debug({
            tier,
            from: `${provider}:${selectedModel}`,
            to: `${cheapest.provider}:${cheapest.model}`,
            savedPerK: (current.totalEstimate - candidate.totalEstimate).toFixed(6),
          }, '[Routing] Cost-optimizer override');
          provider = cheapest.provider;
          selectedModel = cheapest.model;
          method = 'tier_config+cost_optimized';
          costOptimized = true;
        }
      }
    } catch (err) {
      degradation.record('cost_optimize', err);
    }
  }

  // Phase 1.3 — context window validation. If estimated tokens exceed the
  // selected model's context (with response headroom), escalate to a
  // context-capable model regardless of tier.
  try {
    const estimatedTokens = countPayloadTokens(payload, selectedModel);
    const ctxResult = contextValidator.validate(selectedModel, estimatedTokens);
    if (!ctxResult.ok) {
      const capable = selector.findContextCapable(estimatedTokens, tier);
      if (capable) {
        const fromTier = tier;
        const fromModel = selectedModel;
        logger.info({
          from: `${provider}:${selectedModel}`,
          to: `${capable.provider}:${capable.model}`,
          required: estimatedTokens,
          oldContext: ctxResult.context,
          newContext: capable.context,
        }, '[Routing] Context window escalation');
        provider = capable.provider;
        selectedModel = capable.model;
        if (capable.tier) tier = capable.tier;
        method = method + '+context_escalated';
        escalations.push({
          source: 'context',
          fromTier,
          toTier: tier,
          fromModel,
          toModel: selectedModel,
        });
      } else {
        logger.warn({
          model: selectedModel,
          required: estimatedTokens,
          available: ctxResult.context,
        }, '[Routing] No context-capable fallback — request may fail upstream');
      }
    }
  } catch (err) {
    degradation.record('context_validate', err);
  }

  // Phase 1.4 — vision capability guard.
  // If the payload contains image content blocks but the selected
  // provider/model combo cannot carry vision, swap to the cheapest
  // vision-capable model at or above the current tier. Prevents silent
  // upstream failures. Uses per-provider gate, not registry flag alone.
  if (_payloadHasImages(payload)) {
    try {
      const { providerSupportsVision } = require('./vision');
      if (!providerSupportsVision(provider, selectedModel)) {
        const visionModel = selector.findVisionCapable(tier);
        if (visionModel) {
          const fromTier = tier;
          const fromModel = selectedModel;
          logger.info({
            from: `${provider}:${selectedModel}`,
            to: `${visionModel.provider}:${visionModel.model}`,
            tier: visionModel.tier,
          }, '[Routing] Vision guard — upgrading to vision-capable model');
          provider = visionModel.provider;
          selectedModel = visionModel.model;
          if (visionModel.tier !== tier) tier = visionModel.tier;
          method = method + '+vision_guard';
          escalations.push({
            source: 'vision_guard',
            fromTier,
            toTier: tier,
            fromModel,
            toModel: selectedModel,
          });
        } else {
          logger.warn({ model: selectedModel }, '[Routing] Vision guard — no vision-capable model found, request may fail');
        }
      }
    } catch (err) {
      degradation.record('vision_guard', err);
    }
  }

  // Phase 3.1 — kNN routing hint.
  // If the index has enough entries, query it with the last user message.
  // A high-confidence kNN suggestion overrides the heuristic selection.
  //
  // WS5.5 — capture the query embedding at decision time so the feedback
  // path can turn a conclusive outcome into a new kNN exemplar without
  // paying for a second embedding call. The embedding is only computed
  // once regardless of whether the kNN query runs (sparse index / no
  // embedder → we skip the search but still keep the embedding for later
  // add() from feedback).
  // queryText + queryEmbedding are already captured at the top of the
  // function (WS5.5). Reuse them here so we don't re-embed the same text
  // — router.embed() is cache-backed but the extra call is still wasteful.
  let knnResult = null;
  if (config.routing?.knnEnabled !== false && queryEmbedding) {
    try {
      const router = getKnnRouter();
      knnResult = await router.query(queryText);
      {
        // Confidence thresholds (env-configurable; defaults 0.7 high / 0.4 low):
        const KNN_HIGH = Number.parseFloat(process.env.LYNKR_KNN_CONFIDENCE_HIGH) || 0.7;
        const KNN_LOW  = Number.parseFloat(process.env.LYNKR_KNN_CONFIDENCE_LOW)  || 0.4;
        if (knnResult && process.env.LYNKR_KNN_ENABLED === 'false') {
          knnResult = null;
        }
        if (knnResult && knnResult.model) {
          try {
            const _sel = getModelTierSelector();
            const _allowed = new Set();
            for (const _t of TIER_ORDER) for (const _m of (_sel.getModelsForTier(_t) || [])) _allowed.add(`${_m.provider}:${_m.model}`);
            const _pick = `${knnResult.provider}:${knnResult.model}`;
            if (_allowed.size > 0 && !_allowed.has(_pick)) {
              logger.info({ pick: _pick, confidence: knnResult.confidence?.toFixed?.(3) }, '[Routing] kNN pick not in configured tiers — ignored');
              knnResult = { ...knnResult, model: null, provider: null };
            }
          } catch (err) {
            logger.debug({ err: err?.message }, '[Routing] kNN tier validation failed — pick ignored');
            knnResult = { ...knnResult, model: null, provider: null };
          }
        }
        if (knnResult && knnResult.confidence > KNN_HIGH && knnResult.model && knnResult.model !== selectedModel) {
          // High confidence — trust kNN's model recommendation directly.
          logger.debug({
            from: `${provider}:${selectedModel}`,
            to: `${knnResult.provider}:${knnResult.model}`,
            confidence: knnResult.confidence.toFixed(3),
          }, '[Routing] kNN override');
          provider = knnResult.provider;
          selectedModel = knnResult.model;
          method = method + '+knn';
        } else if (knnResult && knnResult.confidence > KNN_LOW && knnResult.confidence <= KNN_HIGH) {
          // Ambiguous signal — neighbors are split, we can't trust any single
          // model recommendation. Historically this always escalated one tier
          // "for safety", but that's a one-way ratchet: on a system where
          // cheap tiers are NOT failing, the bump is pure over-provisioning.
          //
          // Evidence-based leash: escalate only when telemetry shows
          // underProvisionedPct >= 2% (cheap tiers actually failing lately).
          // Otherwise keep the current tier. Fail-open to legacy escalation
          // if telemetry lookup itself fails, so we never regress safety.
          let shouldEscalate = false;
          try {
            const acc = telemetry.getRoutingAccuracy?.();
            const under = acc?.underProvisionedPct ?? 0;
            shouldEscalate = under >= 2;
          } catch (err) {
            degradation.record('knn', err);
            shouldEscalate = true;
          }

          if (!shouldEscalate) {
            method = method + '+knn_ambiguous_kept';
            logger.debug({
              tier,
              provider,
              model: selectedModel,
              confidence: knnResult.confidence.toFixed(3),
            }, '[Routing] kNN ambiguous — leash held, keeping tier');
          } else {
            const TIER_ORDER = ['SIMPLE', 'MEDIUM', 'COMPLEX', 'REASONING'];
            const currentIdx = TIER_ORDER.indexOf(tier);
            if (currentIdx >= 0 && currentIdx < TIER_ORDER.length - 1) {
              const upgradedTier = TIER_ORDER[currentIdx + 1];
              try {
                const upgraded = selector.selectModel(upgradedTier, null);
                const fromTier = tier;
                const fromModel = selectedModel;
                logger.debug({
                  from: `${tier}:${provider}:${selectedModel}`,
                  to: `${upgradedTier}:${upgraded.provider}:${upgraded.model}`,
                  confidence: knnResult.confidence.toFixed(3),
                }, '[Routing] kNN ambiguous — escalating tier for safety');
                provider = upgraded.provider;
                selectedModel = upgraded.model;
                tier = upgradedTier;
                method = method + '+knn_ambiguous_escalate';
                escalations.push({
                  source: 'knn_ambiguous',
                  fromTier,
                  toTier: tier,
                  fromModel,
                  toModel: selectedModel,
                });
              } catch (err) {
                degradation.record('knn', err);
              }
            }
          }
        }
      }
    } catch (err) {
      degradation.record('knn', err);
    }
  }

  // Phase 4.1 — LinUCB bandit intra-tier selection.
  // When there are two candidates (heuristic vs kNN), the bandit picks the
  // one with the highest estimated UCB score for the current context.
  //
  // WS4.2 — capture propensity + candidates + context so the outcome row can
  // support off-policy evaluation. banditContext is stashed on the decision
  // (underscored → won't leak through headers, see WS4.2 verification).
  //
  // The candidate-building / context-vector / pick logic lives in decide.js
  // so the off-policy evaluator can replay it against logged rows.
  let banditResult = null;
  if (config.routing?.banditEnabled !== false && knnResult && knnResult.model) {
    try {
      const allCandidates = buildCandidates(
        { provider, model: selectedModel },
        { provider: knnResult.provider, model: knnResult.model },
      );
      const ctx = buildContextVector({ analysis, payload, options, risk, agenticResult });
      banditResult = decide(tier, allCandidates, ctx);
      if (banditResult && banditResult.model !== selectedModel) {
        logger.debug({
          from: `${provider}:${selectedModel}`,
          to: `${banditResult.provider}:${banditResult.model}`,
          ucb: banditResult.ucb?.toFixed(4),
          explored: banditResult.explored,
          propensity: banditResult.propensity,
        }, '[Routing] Bandit override');
        provider = banditResult.provider;
        selectedModel = banditResult.model;
        method = method + (banditResult.explored ? '+bandit_explore' : '+bandit');
      }
    } catch (err) {
      degradation.record('bandit', err);
    }
  }

  // Phase 6.3 — deadline-aware fastest-model selection.
  // Payload carries _deadlineMs injected by the orchestrator from the
  // LYNKR-Deadline-Ms request header.
  const deadlineMs = payload?._deadlineMs ?? null;
  if (deadlineMs) {
    try {
      const fastest = chooseFastest([{ provider, model: selectedModel }], deadlineMs);
      if (fastest && fastest.model !== selectedModel) {
        logger.debug({
          from: `${provider}:${selectedModel}`,
          to: `${fastest.provider}:${fastest.model}`,
          deadlineMs,
        }, '[Routing] Deadline override');
        provider = fastest.provider;
        selectedModel = fastest.model;
        method = method + '+deadline';
      }
    } catch (err) {
      degradation.record('deadline', err);
    }
  }

  // Phase 6.1 — per-tenant policy overrides.
  // tenantPolicy comes from options (threaded from Express res.locals via
  // orchestrator → databricks → here).
  if (options.tenantPolicy) {
    try {
      const overridden = applyTenantOverrides(
        { provider, model: selectedModel, tier, method },
        options.tenantPolicy,
      );
      if (overridden && overridden.model !== selectedModel) {
        logger.debug({
          from: `${provider}:${selectedModel}`,
          to: `${overridden.provider}:${overridden.model}`,
        }, '[Routing] Tenant override');
        provider = overridden.provider;
        selectedModel = overridden.model;
        method = overridden.method;
      }
    } catch (err) {
      degradation.record('tenant', err);
    }
  }

  // Switch-gate floor: an enforced escalation set a per-session floor; the
  // fresh route must not land below it.
  try {
    const _sid = payload?._sessionId || options?._sessionId || null;
    const _floor = _sid ? require('./switch-gate').floor(_sid) : null;
    if (_floor && (TIER_DEFINITIONS[_floor]?.priority ?? -1) > (TIER_DEFINITIONS[tier]?.priority ?? -1)) {
      const _fsel = selector.selectModel(_floor, null);
      if (_fsel && _fsel.provider && _fsel.model) {
        escalations.push({ source: 'switch_gate_floor', fromTier: tier, toTier: _floor, fromModel: selectedModel, toModel: _fsel.model });
        tier = _floor; provider = _fsel.provider; selectedModel = _fsel.model; analysis.tier = tier; method = method + '+gate_floor';
      }
    }
  } catch (err) {
    degradation.record('switch_gate', err);
  }
  // Declarative decision engine (config/routing.json). Observe mode records
  // what it would do; enforce mode adopts its tier when it differs.
  let engineInfo = null;
  try {
    const engine = require('./decisions');
    engineInfo = await engine.evaluate({
      payload, analysis, risk, agenticResult,
      legacy: { tier, provider, model: selectedModel },
      sessionId: payload?._sessionId || options?._sessionId || null,
      prevTurns: payload?._sessionId ? require('./outcomes').ring(payload._sessionId) : [],
    });
    if (engineInfo && engineInfo.mode === 'enforce' && engineInfo.tier && engineInfo.tier !== tier) {
      const _esel = selector.selectModel(engineInfo.tier, null);
      if (_esel && _esel.provider && _esel.model) {
        escalations.push({ source: `decision:${engineInfo.decision}`, fromTier: tier, toTier: engineInfo.tier, fromModel: selectedModel, toModel: _esel.model });
        logger.info({ decision: engineInfo.decision, from: `${tier}:${selectedModel}`, to: `${engineInfo.tier}:${_esel.model}` }, '[Routing] Decision engine override');
        tier = engineInfo.tier; provider = _esel.provider; selectedModel = _esel.model;
        analysis.tier = tier; method = method + '+decision';
      }
    } else if (engineInfo && !engineInfo.agreesWithLegacy) {
      logger.info({ decision: engineInfo.decision, engineTier: engineInfo.tier, legacyTier: tier }, '[Routing] Decision engine disagrees (observe mode)');
    }
  } catch (err) {
    degradation.record('decisions', err);
  }
  const decision = buildDecision({
    provider,
    model: selectedModel,
    tier,
    method,
    reason: analysis.recommendation,
    score: analysis.score,
    threshold: analysis.threshold,
    mode: analysis.mode,
    analysis,
    embeddingsResult,
    agenticResult,
    costOptimized,
    risk,
    knnResult,
    base_tier: baseTier,
    escalations,
    shortfall: shortfallInfo,
    // Upward escalations take precedence in the source label; a demotion is
    // only surfaced when nothing else escalated (guarded by the wire above,
    // but re-checked here for clarity).
    escalation_source: escalations[0]?.source
      ?? (demotedFrom ? 'deescalation' : null),
    demoted_from: demotedFrom,
  });

  if (engineInfo) decision.engine = engineInfo;
  // WS4.2 — propensity/candidates for off-policy evaluation from telemetry.
  // Collapse rule lives in decide.js (stampPropensity): if a deterministic
  // downstream override (deadline / tenant) swapped the served model out of
  // the bandit's candidate set — or the bandit never ran — the row collapses
  // to propensity=1.0 with a single candidate. _banditContext is underscored
  // so it never leaks to response headers; the feedback path consumes it to
  // call bandit.update().
  stampPropensity(decision, { provider, model: selectedModel }, banditResult);

  // WS5.5 — attach the query embedding + raw query text so the feedback
  // path can turn conclusive outcomes into new kNN exemplars without
  // re-embedding. Underscored so it doesn't leak into headers or JSON
  // serialisation of the decision.
  decision._queryEmbedding = queryEmbedding;
  decision._queryText = queryText;

  // Phase 4.4 — shadow-mode policy comparison (fire-and-forget).
  const shadowFn = getShadowPolicy();
  if (shadowFn) {
    setImmediate(() =>
      shadowCompareAndLog({ payload, activeDecision: decision, shadowFn }).catch(() => {})
    );
  }

  // Phase 3: Record metrics
  routingMetrics.record(decision);

  logger.debug(
    {
      provider,
      score: analysis.score,
      threshold: analysis.threshold,
      recommendation: analysis.recommendation,
      taskType: analysis.breakdown?.taskType?.reason,
      toolCount: payload?.tools?.length ?? 0,
    },
    'Smart routing decision'
  );

  return decision;
}

/**
 * Get routing headers to include in response
 * Phase 3: Expose routing decision to clients
 */
function getRoutingHeaders(decision) {
  const headers = {
    'X-Lynkr-Routing-Method': decision.method || 'unknown',
    'X-Lynkr-Provider': decision.provider || 'unknown',
  };

  if (typeof decision.score === 'number') {
    headers['X-Lynkr-Complexity-Score'] = String(decision.score);
  }

  if (decision.threshold) {
    headers['X-Lynkr-Complexity-Threshold'] = String(decision.threshold);
  }

  if (decision.reason) {
    headers['X-Lynkr-Routing-Reason'] = decision.reason;
  }

  // Tier and model headers
  if (decision.tier) {
    headers['X-Lynkr-Tier'] = decision.tier;
  }

  if (decision.model) {
    headers['X-Lynkr-Model'] = decision.model;
    // Served-model context window (workweave pattern): the client can't know
    // the real window behind a virtual model name when tier routing serves
    // different models per request — this header is the authoritative per-
    // turn answer, intended as the client's compaction budget. Omitted (never
    // guessed) when the registry doesn't know the model.
    const { contextWindowFor } = require('./model-registry');
    const contextWindow = contextWindowFor(decision.model);
    if (contextWindow) {
      headers['X-Lynkr-Context-Window'] = String(contextWindow);
    }
  }

  if (decision.agenticResult?.isAgentic) {
    headers['X-Lynkr-Agentic'] = decision.agenticResult.agentType;
  }

  if (decision.costOptimized) {
    headers['X-Lynkr-Cost-Optimized'] = 'true';
  }

  // Tier-aware fallback surfacing (never silent).
  if (decision.fallback) {
    headers['X-Lynkr-Fallback'] = 'true';
    if (decision.fromTier) headers['X-Lynkr-Fallback-From-Tier'] = decision.fromTier;
    if (decision.servedTier) headers['X-Lynkr-Served-Tier'] = decision.servedTier;
    if (decision.fallbackDirection) headers['X-Lynkr-Fallback-Direction'] = decision.fallbackDirection;
  }

  if (decision.risk?.level) {
    headers['X-Lynkr-Risk'] = decision.risk.level;
    const hits = Array.from(new Set([
      ...(decision.risk.instructionHits || []),
      ...(decision.risk.pathHits || []),
    ]));
    if (hits.length > 0) {
      // Header values are ASCII-only; comma-join the first few hits.
      headers['X-Lynkr-Risk-Hits'] = hits.slice(0, 8).join(',');
    }
  }

  return headers;
}

/**
 * Get routing statistics
 * Phase 3: Metrics access
 */
function getRoutingStats() {
  const base = routingMetrics.getStats() || {};
  let escalations = null;
  try {
    escalations = telemetry.getEscalationStats?.() ?? null;
  } catch (err) {
    degradation.record('tenant', err); // reuse a bucket; not worth a new one
  }
  return {
    ...base,
    degradation: degradation.getCounts(),
    escalations,
  };
}

module.exports = {
  // Main routing function
  determineProviderSmart,

  // WS1: sticky-session pin helpers (shared with OAuth intent path)
  checkSessionPin,
  writeSessionPin,
  // WS1.5: upward-drift detection for pinned sessions
  checkPinScoreDrift,

  // Canonical decision constructor — every routing decision must be built
  // through this (see the anti-drift shape test in test/routing.test.js).
  buildDecision,

  // WS1: test-only internals (exercised by test/sticky-routing.test.js)
  _internals: {
    economicDowngradeAllowed: _economicDowngradeAllowed,
    runPinGuards: _runPinGuards,
    tierPriority: _tierPriority,
  },

  // Helpers
  isFallbackEnabled,
  getFallbackProvider,
  getBestCloudProvider,
  getBestLocalProvider,
  isLocalProvider,

  // Phase 3: Headers and metrics
  getRoutingHeaders,
  getRoutingStats,

  // Re-export analyzer for direct access
  analyzeComplexity: require('./complexity-analyzer').analyzeComplexity,
  analyzeRisk,

  // Intelligent routing modules
  getAgenticDetector,
  getModelTierSelector,
  getCostOptimizer,
  AGENT_TYPES,
  TIER_DEFINITIONS,

  // Phase 3-6 modules
  getKnnRouter,
  getBandit,
  getShadowPolicy,
  shadowCompareAndLog,
  chooseFastest,
  applyTenantOverrides,

  // Telemetry
  telemetry,
  scoreResponseQuality,
  getLatencyTracker,

  // WS2.3 — de-escalation
  deescalator,
};
