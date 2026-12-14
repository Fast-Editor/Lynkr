# Saving tokens Lynkr does not save yet

**Research report — 2026-12-14**

Scope: find token-reduction techniques that are *not already implemented* in
Lynkr, verify each against the codebase, and prototype the ones that can be
measured locally. The working assumption is that Lynkr is a gateway: any
technique must work on the request/response payload, not require changing the
client agent.

Companion code and measurements:
[`prototypes/token-savings/`](../prototypes/token-savings/README.md).

---

## Implementation status (this branch)

Shipped: #1 stale-exchange pruning (includes #5 images and stale `tool_use`
inputs), #4 in-flight coalescing, #6 delta encoding, #3 tool disclosure
(provider-neutral retrieval plus an in-loop `tool_search`), and the #2
`context_management` pass-through for the native Anthropic provider. Pruning
handles both Anthropic `tool_result` blocks and OpenAI `role: "tool"`
messages.

All token-saving switches are now **on by default** except caveman
(`CONTEXT_PRUNING_ENABLED`, `DELTA_TOOL_OUTPUT_ENABLED`,
`TOOL_DISCLOSURE_ENABLED`, `IN_FLIGHT_COALESCING_ENABLED`); set any to `false`
to disable. The thinking-budget cap (`THINKING_MAX_BUDGET_TOKENS=8192`) bounds
output tokens.

Deferred: OpenAI-only image downscaling (needs an image pipeline) and the
Anthropic-native `defer_loading` variant (the provider-neutral path covers it).

---

## TL;DR

| # | Technique | Status in Lynkr | Measured here | Effort | Recommendation |
|---|---|---|---|---|---|
| 1 | **Stale tool-exchange pruning** with `tee` references, cache-stable buckets, image elision, exact-duplicate collapse | **Missing.** History compression summarizes old turns but keeps a verbatim recent window of up to 60% of the model budget; `trimLoopMessages` drops whole messages by count with no placeholders | **71.6%** fewer tokens on a 12-turn late payload; **41.3%** fewer cumulative input tokens across the session | M | **Build first** — largest, provider-agnostic win |
| 2 | **Native context editing / compaction** (`context_management`, `clear_tool_uses_20250919`) | **Blocked.** `context_management` is silently deleted in `sanitizePayload`; no native clearing is used | Provider-side (doc-backed, not measurable without an API key) | S | **Cheap add** for Anthropic-family traffic; keep #1 as the universal path |
| 3 | **Progressive tool disclosure / tool search** | **Missing.** Only description compression and MCP dedup; every schema is sent every turn | **82.9%** fewer schema tokens on a 60-tool catalog; 58/58 recall@5 on synthetic lexical queries | L | **Build after #1**; biggest win for MCP-heavy users |
| 4 | **In-flight request coalescing** (single-flight) | **Missing.** Semantic cache only helps after a response is stored | 10 concurrent identical requests → **1 provider call** | S | **Build** — no quality risk |
| 5 | **Stale image pruning** | **Missing.** Images pass through every turn; only routing/capability checks exist | ~1,560–4,784 tokens per stale screenshot per turn (Anthropic tiers); elided in prototype #1 | S (inside #1) | **Include in #1** |
| 6 | **Delta-encoded repeated tool output** | **Dead code.** `distill.deltaRender` and the `previousResult` option exist, but no caller ever supplies it | 5 repeated jest runs: **71.3%** fewer chars than resending each run | S | **Wire after #1**, with a size/overlap gate |
| — | Thinking-block pruning | Not needed | Anthropic API already filters and bills only the blocks shown | — | **Do not build** (see §10) |

The single most important design rule: **any history rewrite must be frozen in
buckets**. A pruning window that slides every turn mutates the prompt prefix
and destroys provider prompt-cache hits. The prototype advances the elision
frontier only every 4 tool results and is byte-identical in between
(`context-pruning.js`, asserted by a test). This follows Lynkr's existing
`stable_hierarchy` cache strategy and the CAPC result that query-aware,
prefix-changing compression can cost *more* than caching
([arXiv:2607.15516](https://arxiv.org/abs/2607.15516)).

---

## 1. Method and constraints

What was done:

1. Inventoried every token-related feature in `src/` (compressor, TOON/GCF,
   Distill, history compression, budget enforcement, loop trim, prompt-cache
   injection, semantic cache, tool dedup/description compression, caveman,
   Headroom/LLMLingua).
2. For each candidate, searched for the mechanism in `src/` before calling it
   a gap. Several plausible ideas were already covered and were dropped or
   narrowed.
3. Re-ran the existing RTK compressor against synthetic outputs to establish
   the baseline (below).
4. Built three dependency-free prototypes and tests under
   `prototypes/token-savings/`. They run without `node_modules`.

Constraints of this environment:

- No `node`/`npm` on `PATH`; tests run under Electron's embedded Node
  v24.22.1 (`ELECTRON_RUN_AS_NODE=1 ...`).
- `node_modules` is absent. The repo's own test file
  `test/token-reduction.test.js` cannot import in this environment because
  `src/clients/resilience.js` requires `cockatiel` (not installed). The
  compressor itself was exercised directly instead.
- No live Lynkr server, `.env`, or provider credentials, so end-to-end billed
  token counts were not measurable. All numbers are payload-level estimates
  using `chars / 4`, the same fallback Lynkr uses when `js-tiktoken` is
  unavailable (`src/routing/tokenizer.js`).

Baseline: the existing RTK compressor works (fresh run):

```text
grep 600 matches        36059 ->   9020 (75%)
pytest 500 tests         1918 ->   1918 (below the 2,000-char COMPLEX gate)
jest 60 suites           3419 ->   1257 (63%)
git diff 300 lines      12274 ->    411 (97%)
git status (<2KB)          71 ->     71 (not compressed)
json                    28639 ->    136 (100%)
logs                    27079 ->    865 (97%)
tsc                      3708 ->    522 (86%)
```

So this report is not about re-implementing RTK. It is about the layers above
it: what stays in history, what schemas are sent, and duplicate work.

---

## 2. What Lynkr already does (and why the candidates are still gaps)

| Mechanism | Where | Behaviour | Why it doesn't cover the candidate |
|---|---|---|---|
| RTK tool-result compression | `src/context/tool-result-compressor.js:1500` | Pattern compressors for tests/git/grep/JSON/logs/lint, 30% cut gate, `tee_*` pointer | Rewrites each result but keeps a compressed version of **every** result forever; images untouched |
| Distill dedup/delta | `src/context/distill.js`; applied in `src/context/compression.js:122` | Structural similarity + delta rendering | Applied to the **old** window only; no exact-hash duplicate collapse across the live window |
| Delta rendering (repeated output) | `src/context/distill.js:120`, `src/context/compression.js:382` | `deltaRender` and the `previousResult` option exist, but no caller ever passes it — the path is dead | Repeated outputs are compressed independently; unchanged lines are resent every run |
| History compression | `src/context/compression.js:36`, `:543`, `src/context/budget.js:92` | Above 15 messages, summarizes the old window into one recap and keeps a verbatim recent window sized to 60% of the model token budget (fallback: 100K warn / 180K max) | Prunes only what falls outside the recent window. Inside it, every tool result and image is resent verbatim; no per-result elision or `tee` reference |
| Loop trim | `src/orchestrator/index.js:1538`, `:3296` | Above `LYNKR_MAX_LOOP_MESSAGES` (default 40), keeps head + current task + tail | Count-based, not size-based; drops messages abruptly with no placeholder/tee; 40 huge results can still be enormous |
| Prompt cache injection | `src/clients/prompt-cache-injection.js:21` | 4 stable breakpoints: tools, system, frozen boundary, rolling tail | Already sophisticated — but any new history rewrite must not move the frozen bytes |
| Semantic cache | `src/cache/semantic.js:62` | 0.92 cosine, 1 h TTL, post-response | Nothing suppresses two identical requests that are **in flight at the same time** |
| Tool schema handling | `src/prompts/system.js:64`, `src/context/tool-dedup.js:54` | Optional description compression + MCP supersede dedup | Full catalog is still sent every turn; no retrieval, no deferral |
| Native context editing | `src/orchestrator/index.js:86–94`, `:1115` | `context_management` is **dropped** from every sanitized payload | No `clear_tool_uses`/`clear_thinking`, and client-supplied edits never reach the API |
| Caveman / output limits | `src/context/caveman.js`, `src/orchestrator/index.js:983` | Terse-output injection; default `max_tokens` 16384 | Output-side; orthogonal to this study |
| Headroom / LLMLingua | `src/headroom/*` | Optional sidecar, ML compression, off by default | Already available; not worth a native reimplementation |

---

## 3. Finding 1 — Stale tool-exchange pruning (highest value)

### What it is

Replace *old, large* tool results with a short placeholder, while keeping the
`tool_use` block and the `tool_result` block in place so the transcript stays
valid. The full output stays retrievable through Lynkr's existing `tee` store.
This is the provider-agnostic version of Anthropic's
`clear_tool_uses_20250919` context edit.

Placeholder shape:

```text
[tool result elided: Bash output, 27,079 chars (~6,770 tokens). Re-run the tool if you need it again. Full output: tee_483b1d81a1c64d83.]
```

### Why the existing layers don't do it

- RTK preserves a compressed version of every result; it never drops one.
- History compression summarizes the old window, but the recent window is
  deliberately kept verbatim and can be as large as 60% of the model context
  budget (`RECENT_BUDGET_FRACTION = 0.6`). That is where long agent sessions
  accumulate large tool results and screenshots; nothing in that window is
  pruned, and images are never touched.
- `trimLoopMessages` deletes whole messages by count; the model loses the fact
  that a tool ran, gets no reference, and mid-history can vanish even when the
  request is nowhere near the token budget.

### Prototype and measurements

`prototypes/token-savings/context-pruning.js` implements:

- keep the last N results verbatim (default 4);
- elide older results above 1,200 chars;
- keep error results;
- elide images inside old results (counted at 1,600 tokens each);
- collapse exact-duplicate outputs onto the first intact result;
- elide large string values inside the inputs of stale `tool_use` calls
  (e.g. the full body of an old `Write`), keeping the block, its id, its name,
  the keys, and short values such as file paths;
- optionally elide old assistant prose (`elideAssistantText`, off by default);
- keep up to N stale results still relevant to the **original task**
  (`keepRelevantResults`, off by default) — scored against the first user
  message, never the latest one, so the kept set cannot change between turns;
- deterministic `tee_<sha1>` reference via an injected store;
- a **bucketed frontier** (`bucketResults: 4`) so the pruned prefix is
  byte-stable between advances;
- an idempotent, non-mutating transform (`structuredClone`).

Synthetic transcript: 12 tool exchanges (file reads, jest log, 240-row JSON,
220-line grep, git diff, one error, one screenshot), 34,808 tokens at the last
turn. Latest-payload result:

```text
[pruning] latest payload: 34808 -> 9869 tokens (71.6% saved), elided 6 results / 1 images
```

Tool inputs are a second, independent payload: a 12-turn transcript of
`Write` calls with an 80-line file body each measures

```text
[pruning] tool_use input elision: 8 inputs, 20897 -> 8737 tokens (58.2% saved)
```

(8 stale inputs elided; the last 4 inputs stay byte-identical, and every
placeholder carries a `tee` reference to the original body). Old assistant
prose is the third class; it is opt-in because it may contain the plan the
model is still following.

Recency is the wrong sole criterion when an early result is still on topic.
The relevance option keeps the top-N stale results matching the original task
instead of eliding them. It is anchored on the *first* user message on
purpose: a latest-message score would flip between turns, rewrite the prefix,
and lose the cache (the CAPC failure mode again). The test asserts the kept
set is identical across consecutive turns and after the latest message
changes.

Cumulative billed input (sum of the payload at every turn, which is how agent
loops actually pay):

```text
turn  2: 2740 -> 2740
turn  3: 18418 -> 18418
...
turn  9: 27979 -> 6634
turn 10: 31119 -> 9774
turn 11: 33190 -> 9801
turn 12: 34808 -> 9869
session total: 271993 -> 159630 (41.3% saved)
```

The gap between 71.6% and 41.3% is deliberate: bucketing holds elisions back
early to keep the cache prefix stable. A sliding window scores 52.2%
cumulative but rewrites the prefix on every turn, which is a bad trade once
prompt caching is live (cache reads cost ~0.1× input; invalidating them
repeatedly costs ~1.25× on the rewrite).

**Baseline honesty.** These numbers are measured against an untransformed
history, not against Lynkr's whole pipeline. On a 200K-token model the
34.8K-token synthetic session fits inside the budget-driven recent window
(60% ≈ 120K tokens), so `compressHistory` returns it unchanged at step 1 and
the isolated measurement is the realistic increment. On smaller models or
much longer sessions the existing summarizer already removes most old turns,
and the incremental saving applies only inside the verbatim recent window.
Read the figures as "savings available inside the recent window", not as
"savings on top of every existing compressor".

### Integration point

`src/orchestrator/index.js:1974`, immediately after
`compressToolResults(...)` and before the provider client injects
`cache_control`. Use the existing `teeStore` in
`src/context/tool-result-compressor.js:20` via `onElide`. Then either remove
or raise `LYNKR_MAX_LOOP_MESSAGES`'s count-based trim (`:1538`) — this pass is
size- and age-aware, and preserves the message structure.

### Guardrails

- Never elide the last N results or failed results.
- Never elide a result whose file path is named in the latest user message;
  expose `shouldKeep` for this (already in the prototype).
- Keep `tool_use`/`tool_result` pairing intact: elide inputs, never the block
  or its id. The tests assert no orphans and that tool names and short input
  values (paths, flags) survive.
- The existing `tee` cache is **5 minutes / 200 entries** (`TEE_TTL_MS`,
  `TEE_MAX_SIZE` in `tool-result-compressor.js:17–18`). Pruned references must
  outlive a long agent session: raise the TTL for prune-generated entries or
  back them with the file store (`src/stores/file-store.js`) so a reference
  does not dead-end.
- Log `resultsElided`, `tokensSaved`, and `tee` hit rate.
- Feature-flag it (`CONTEXT_PRUNING_ENABLED`) and default on only for
  coding-agent client profiles, mirroring `toolResultCompressionAllowed`
  (`src/orchestrator/index.js:3332`).

### Risk

Medium: dropping a result the model still needs degrades quality. Mitigations
above (recent window, errors, task-file pinning, tee reference, re-run hint)
keep the failure mode recoverable. Measure with the repo's benchmark tasks
before defaulting on.

---

## 4. Finding 2 — Native context editing / compaction (cheap provider win)

Anthropic's API can do part of Finding 1 server-side:

- `context_management` with `clear_tool_uses_20250919` clears old tool
  results when a trigger (default 100,000 input tokens) is reached, keeping the
  N most recent uses. `clear_at_least` guarantees enough tokens are cleared to
  justify the cache invalidation.
- `clear_thinking_20251015` does the same for thinking blocks.
- Beta header: `context-management-2025-06-27`.
- A separate server-side **compaction** (`compact_20260112`) summarizes older
  context at a token threshold; it cannot be combined with
  `context_management` on the same request.

Lynkr currently **strips** the field instead of using it. `context_management`
is in `DROP_KEYS` (`src/orchestrator/index.js:86–94`), applied unconditionally
at `:1115`, so a client that sends Anthropic's context-editing config has it
silently deleted. There is no `clear_tool_uses` or `clear_thinking` handling
anywhere.

Integration: for Anthropic-family providers only, either pass
`context_management` through in `sanitizePayload`, or inject it from Lynkr's
own policy, and add the beta header where `anthropic-beta` is assembled
(`src/clients/databricks.js` around line 421). Keep dropping it for providers
that do not support the beta. Do not inject if the incoming request already
carries `context_management` or `compaction`. Do not combine it with the
client-side prune on the same request until measured; start with one path per
provider.

Effort: S. Risk: beta API, provider-specific, cache invalidation. The
`clear_at_least` parameter is the guardrail. This is worth doing because it is
a few dozen lines, but it does not replace Finding 1 for OpenRouter, Ollama,
Bedrock-via-Converse, or any non-Anthropic provider.

---

## 5. Finding 3 — Progressive tool disclosure (biggest MCP win)

### What it is

Send only the tools relevant to the current request; keep the rest behind a
small `tool_search` tool. Anthropic's native version uses
`defer_loading: true` plus `tool_search_tool_bm25_20251119` /
`tool_search_tool_regex_20251119`. Deferred tools are excluded from the
system-prompt prefix, so prompt caching is preserved; at least one tool must
stay non-deferred, and a deferred tool cannot carry `cache_control`
(would 400).

Anthropic's docs claim a typical 5-server MCP setup consumes ~55K tokens of
definitions and that tool search reduces that by **over 85%**, loading 3–5
tools per request. It also states that selection accuracy degrades past 30–50
tools, so this is a quality win as well as a token win.

### Why it is a gap

Lynkr sends every tool schema on every request. `compressToolDescriptions`
shortens descriptions and `dedupeTools` removes superseded built-ins, but
neither reduces the *number* of schemas. There is no `defer_loading`, no
`tool_search`, and no retrieval index.

### Prototype and measurements

`prototypes/token-savings/tool-disclosure.js` builds a BM25 index over tool
names, descriptions, argument names, and argument descriptions; always keeps a
core set (4 filesystem tools); retrieves top-5; appends a compact
`tool_search` schema.

60-tool catalog across 15 servers (GitHub, Slack, Postgres, Sentry, Grafana,
Splunk, filesystem, browser, Jira, Notion, Stripe, Kubernetes, Datadog,
Linear, PagerDuty):

```text
[tool-search] catalog: 60 tools, 4730 schema tokens
[tool-search] selected: 9 tools + search, 807 tokens (82.9% saved)
[tool-search] recall@5: 58/58 (100%), mean schema savings 83.2%
```

Honest caveats:

- The catalog is leaner than real MCP servers (~79 tokens/tool). Real schemas
  with examples and nested objects are larger, so the absolute saving grows;
  the percentage stays roughly `1 - (core + k + search) / catalog`.
- The 58 queries were written with vocabulary shared with the descriptions.
  Real paraphrases will do worse. A production implementation should use
  embeddings or a hybrid, and log retrieval misses. A pure BM25 baseline is a
  floor, not the final design.
- The prototype measures only the schema payload, not the extra round trip
  when the model searches.

### Integration point

`src/orchestrator/index.js:1682` (after description compression) and `:1987`
(after `applyToolDedup`), before the provider client injects `cache_control`.

Two implementation tiers:

1. **Anthropic-native (fast):** add the tool-search tool and set
   `defer_loading` on non-core tools; put the tool cache breakpoint on a
   non-deferred tool.
2. **Provider-neutral (larger):** retrieve top-k before sending and add a
   `tool_search`/`load_tools` tool. On providers that cannot expand
   `tool_reference` blocks, loading a new tool needs a follow-up request; make
   the search result instruct the model to call the tool on the next turn.

### Guardrails

- Always keep 3–5 core tools so simple tasks never pay a search round trip.
- Fall back to the full catalog when retrieval returns nothing or the query is
  empty.
- Keep tool order deterministic and namespaced (`github_*`, `k8s_*`) so cache
  prefixes and retrieval stay stable.
- Never defer the tool-search tool itself.

### Risk

High if retrieval misses; medium overall. The quality risk is bounded by the
fallback and by keeping core tools visible. This is the largest engineering
item in the report (L).

---

## 6. Finding 4 — In-flight request coalescing (single-flight)

Lynkr's semantic cache is post-completion. Two identical requests that overlap
(retries, duplicated tabs, parallel subagents, reconnects) both pay. A
single-flight map keyed by the canonical request body collapses them.

Prototype: `prototypes/token-savings/request-coalescer.js`.

```text
[coalescer] 10 concurrent identical requests -> 1 provider call(s)
```

Details that matter:

- Key includes model, system, messages, tools, tool choice, max tokens,
  temperature/top_p, stop sequences, thinking/output config; ignores
  `stream`, `metadata`, `request_id`, and object key order.
- Image bytes are SHA-1-hashed so keys stay small and identical images match.
- The promise is removed on settle, so a failure does not poison later
  retries; all waiters see the same error.
- Defensive bound on in-flight entries.

Integration: `src/orchestrator/index.js:3221–3261`, around the semantic cache
lookup and `runAgentLoop`. If the response path is fully aggregated (it
appears to be: `loopResult.response.body` is returned), fan-out is trivial.
If raw SSE is passed through, either coalesce only non-streaming requests or
buffer and replay the stream to each waiter.

Effort: S. Risk: low. The only observable difference is that two identical
requests share one completion, which is the intent. Do not coalesce requests
with different auth/tenant scopes; include tenant in the key if needed.

---

## 7. Finding 5 — Stale image pruning

Two separate questions:

1. **Resizing** images: on Claude's standard tier a 4K screenshot is already
   downscaled and billed at ~1,560 tokens; on the high-resolution tier the cap
   is ~4,784. Pre-resizing does not reduce Anthropic billed tokens below those
   caps. It does reduce request bytes and latency, and it matters for
   providers that bill actual tiles (OpenAI). Not a token win on Anthropic.
2. **Leaving old images in history**: every subsequent turn re-sends and
   re-bills each image's visual tokens. A 12-turn session with one screenshot
   per turn pays for all previous screenshots every turn. The Files API tip in
   Anthropic's vision docs says exactly this: base64 images in history
   "significantly increase request size and latency as the conversation
   grows."

The prototype's `elideImages` option replaces images inside old tool results
with a text note and keeps the most recent N. In the synthetic transcript that
removed 1 old screenshot (~1,600 tokens/turn thereafter). The same pass can be
extended to downscale images for OpenAI-tiled providers, where pixels are
billed directly.

Integration: same pass as Finding 1. Guardrail: keep images from the last N
turns and any image referenced by the current task; never strip images from
`tool_result` blocks that are part of the active turn.

---

## 8. Finding 6 — Delta-encode repeated tool output (implemented but dead)

### What it is

When the same tool target runs repeatedly — tests after every edit, `tsc`,
`grep`, `git status`, re-reading a file — send the first output in full and
each later output as only the lines that changed. The previous output is still
in the transcript, so the model can interpret the delta. Important removed
lines (a failure that disappeared) are kept verbatim.

### Why it is a gap

The surprising part is that Lynkr already has the code:

- `src/context/distill.js:120` implements `deltaRender(previous, current)`;
- `src/context/compression.js:382` documents `options.previousResult` and
  passes it into `compressToolResult` at `:412`;
- **no caller ever supplies it.** `grep -rn "previousResult" src` returns only
  the parameter and its use; `compressHistory` calls
  `compressToolResults(msg)` with no options. The delta path is dead code.

RTK compresses each result independently, so it cannot know that this run's
output is 95% identical to the previous run's. Distill dedup collapses
duplicate messages in the **old** window; it does not delta-encode the recent
window, which is exactly where an edit/test loop lives.

### Prototype and measurements

`prototypes/token-savings/delta-encoding.js` wraps the real
`distill.deltaRender` and adds the safety it lacks:

- always compute the diff, then gate on line overlap and actual size;
- require the delta to be at least 30% smaller than the full text;
- preserve removed lines matching `fail|error|exception|✕|panic|fatal`
  (max 10), because `deltaRender` only emits `[Removed N lines]`;
- fall back to full text on unrelated outputs;
- always keep the first result of a sequence in full.

Five sequential jest runs of a 12-suite / 40-test output, where one test starts
failing and then clears:

```text
[delta] 5 runs: 6935 -> 1988 chars (71.3% saved), 4 deltas / 1 full
```

Tests assert: first run is byte-identical; a new failure line appears in the
delta; the removed failing line is preserved when it clears; unrelated output
falls back; a no-change run becomes `[delta vs previous run]\n[No changes]`;
the output is deterministic; removed-line preservation is capped at 10.

### Two flaws in the existing helper (why a wrapper is needed)

1. **`structuralSimilarity` is Jaccard over the set of *unique* lines.** In a
   repetitive log, 12 identical `PASS …` prefixes collapse to one line, so a
   small change can score below the 0.8 floor even when the outputs are nearly
   identical. Its default 0.3 is fine for deciding whether to diff in a
   summarizer; it is not a safe gate for replacing a tool result. The wrapper
   diffs with threshold 0 and gates on `1 − (added+removed) / uniqueLines`.
2. **Removed lines are only counted.** For test output, a disappearing `FAIL`
   line is often the most important fact in the diff. The wrapper re-adds
   matching removed lines. A production fix should improve `deltaRender`
   itself, or use a real line diff that preserves order and multiplicity.

Set-based diffing also ignores line order and duplicate counts. Do not use it
for outputs where multiplicity matters (e.g. a log where the same error appears
100 times and then 101); fall back to full text there.

### Integration point

`src/context/compression.js:122` (`compressHistory`'s recent window) and
`:315` (`compressToolResults`). Thread `previousResult` only when the current
`tool_use` has the same tool name **and** the same target (command string, file
path, URL) as an earlier call. Prefer the most recent uncompressed occurrence.
Start with raw-to-delta; leave small deltas uncompressed and let RTK compress
the first full result and any fallback. Measure combined RTK+delta before
enabling, because RTK already cuts a jest log ~63% and the two interact.

### Interaction with pruning (Finding 1)

A delta is only interpretable while its base is present. When pruning is on:

- never elide a result that is the base of a live delta, or
- keep the most recent full result per tool target and make deltas
  self-contained (`[3 lines changed; 1 removed failure]` plus the changed
  lines), or
- run delta encoding only inside the recent window and reset the base when the
  window advances.

Feature-flag it (`DELTA_TOOL_OUTPUT_ENABLED`), coding profiles only. Never
delta error results or different tool targets.

### Risk

Medium-low. The model may need the unchanged context to reason, and a set-based
diff can hide a change in line multiplicity. The similarity/size gates, the
important-removed preservation, and the full-text fallback keep failures
recoverable. The synthetic sequence is a best case: real edit/test loops change
more lines. Measure on the repo's benchmark traces before defaulting on.

---

## 9. Output tokens

Output is the expensive side (Anthropic prices it ~5× input), and most of the
work above only reduces input. What Lynkr already has and what is worth adding:

| Lever | Status | Notes |
|---|---|---|
| `max_tokens` default 16,384 + provider floors | Present | `src/orchestrator/index.js:983`, `src/clients/databricks.js:621` |
| Thinking budget pass-through | Present | Client's `thinking.budget_tokens` went upstream unchanged |
| **Thinking budget cap (8,192)** | **Added** | `THINKING_MAX_BUDGET_TOKENS`; only lowers, keeps budget < `max_tokens`. Clients such as Claude Code attach 31,999 to every request |
| OpenRouter reasoning effort mapping | Present | `src/clients/databricks.js:867` |
| Brevity instruction (caveman) | Present, off | Deliberately left off |
| Token-efficient tool use beta | **Not worth adding** | Anthropic documents it as a no-op on Claude 4+ (it targeted Sonnet 3.7); max 70%, ~14% average |
| Per-route `max_tokens` calibration | Recommended | Set from observed P99 output length, not the model maximum; log truncations (`stop_reason: max_tokens`) |
| Stop sequences / assistant prefill | Recommended (client-side) | Both are request fields; Lynkr forwards them for the Anthropic path but only converts them for Ollama/Bedrock |
| Structured output instead of prose | Recommended (client-side) | Fewer filler tokens; also avoids retry cost on parse errors |
| "Do not restate tool output" instruction | Recommended, behavior-changing | Like caveman it alters every response; keep opt-in |

The thinking cap is the only default-on output change: it bounds a hidden cost
without touching normal answer length. On newer adaptive-thinking models
`budget_tokens` is ignored (depth is steered by `effort`), so the cap is a
no-op there and a real bound on older models.

---

## 10. Rejected ideas (negative results worth recording)

### Thinking-block pruning — do not build

A plausible idea is to drop old `thinking`/`redacted_thinking` blocks to save
input tokens. Anthropic's docs say the opposite is unnecessary:

> "You don't need to prune old thinking yourself. Pass all thinking blocks
> back in multi-turn conversations, and the API automatically filters them,
> keeps the blocks needed to preserve the model's reasoning, and bills input
> tokens only for the blocks actually shown to Claude."

Within an assistant turn, tool-use continuity requires passing thinking
blocks back unmodified; dropping them between two kept blocks is rejected.
Client-side pruning would save request bytes, not billed tokens, and risks a
400. If cache behavior needs changing, use the native
`clear_thinking_20251015` strategy instead.

### Anthropic image downscaling for tokens — do not build for this reason

See §7: the API caps visual tokens per image. Resize for latency/bandwidth,
not for Anthropic token savings. OpenAI's tile billing is the exception.

### LLMLingua-style model compression — already available, not worth native work

Headroom ships an optional LLMLingua path (`src/headroom/*`), disabled by
default and requiring a large sidecar image. CAPC also shows that
query-aware compression invalidates prefix caches, making the economics
worse than they look. If Lynkr wants model-based compression later, the
sidecar is the right boundary.

### Prompt-cache breakpoints — already strong

`src/clients/prompt-cache-injection.js` implements a stable hierarchy
(tools → system → frozen boundary → rolling tail), with a deterministic
frozen boundary shared with the distiller. This is better than the common
"system_and_3" pattern and should not be rewritten; new compression must
respect it.

### Semantic caching — already present

`src/cache/semantic.js` covers paraphrased repeats at 0.92 cosine. The only
remaining gap is in-flight coalescing (Finding 4).

### LongCodeZip-style code compression — watch list

LongCodeZip ([arXiv:2510.00446](https://arxiv.org/abs/2510.00446)) does
function-level ranking plus token-level perplexity compression for code
contexts. It needs a scoring model at request time and overlaps with RTK's
file-skeleton shaping. High effort, unclear incremental gain over Finding 1;
revisit only if code-heavy workloads remain dominant after pruning.

### Code execution / programmatic tool calling — architectural, not a drop-in

Anthropic reports 150K → 2K tokens (98.7%) for MCP workflows where the model
writes code that calls tools and only the final result enters context. This is
a client-runtime change (sandbox, tool bindings), not a gateway transform.
Worth tracking, not worth building into Lynkr now.

---

## 11. Bugs and observability gaps found while verifying

These are not new techniques, but they distort the numbers used to justify
token work:

1. **Tool-result metrics double-count compressed results.**
   `metrics.totalToolResults++` happens both in `recordMetric`
   (`src/context/tool-result-compressor.js:54`) and in the per-block scan
   (`:1517`). In a fresh probe, 7 results were reported as 10. Fix: increment
   only in the scan, or only in `recordMetric`, not both.

2. **`savingsPercent` measures only compressed blocks.**
   `getMetrics()` computes `1 - tokensAfter / tokensOriginal` over compressed
   results only (`:71`), so it reports 97% even when most results were left
   untouched. Rename to `compressedBlockSavingsPercent` or add
   `totalScannedTokens` and a true overall ratio.

3. **`TOOL_RESULT_COMPRESSION_ENABLED` is undocumented.**
   The kill switch exists at `src/config/index.js:846` but is absent from
   `.env.example` and `documentation/`. Operators cannot discover it.

4. **The compression gate is char-based, not token-based.** `COMPLEX: 2000`
   (`src/context/tool-result-compressor.js:1452`) skipped a 1,918-char pytest
   log in the probe while a 3,419-char jest log compressed 63%. That is the
   intended "don't bother below ~500 tokens" trade, not a missing compressor
   (pytest is registered at `:1300`). Worth knowing when reading benchmark
   numbers: short tool outputs are deliberately untouched.

---

## 12. Recommended roadmap

| Phase | Work | Effort | Expected impact | Quality guardrail |
|---|---|---|---|---|
| 1 | Fix metrics double-count; document the kill switch | S | Trustworthy baselines | Existing tests |
| 2 | Ship stale-exchange pruning behind `CONTEXT_PRUNING_ENABLED`, replacing count-based loop trim for coding profiles | M | 40–70% less history in long agent sessions | Keep last 4, errors, task files; tee refs; bucket frontier |
| 3 | Wire delta encoding of repeated tool output behind `DELTA_TOOL_OUTPUT_ENABLED` (same tool target only) | S | ~70% on repeated test/lint/grep runs in edit loops | Overlap + size gates; preserve removed failures; full-text fallback; no deltas for errors or different targets |
| 4 | Add native `context_management` for Anthropic providers | S | Provider-side version of phase 2 for Anthropic traffic | `clear_at_least`; skip if client supplied edits |
| 5 | Add in-flight coalescing | S | Eliminates duplicate concurrent calls | Tenant-aware key; settle cleanup |
| 6 | Progressive tool disclosure, Anthropic-native first, then provider-neutral retrieval | L | 80%+ schema-token reduction for 10+ tools; better selection accuracy | Core tools always visible; full-catalog fallback; retrieval miss logging |
| 7 | OpenAI-only image downscaling (not Anthropic) | M | Real tile-token savings on OpenAI vision | Keep recent/task images; quality check on text-heavy screenshots |

Sequencing rationale: phases 1–2 are measurable locally and independent of
provider features. Phase 3 reuses the same recent-window plumbing as phase 2
and must be designed with it (a delta's base cannot be pruned). Phase 4 is
cheap but only helps one provider family. Phase 5 is nearly free. Phase 6 is
the largest project and should follow phase 2 so the two prefix rewrites are
designed together (both must respect the bucketed cache frontier).

---

## 13. Evidence appendix

All commands were run from the repo root with Electron's embedded Node:

```bash
ELECTRON_RUN_AS_NODE=1 "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)" \
  prototypes/token-savings/run-all.js
```

Result:

```text
=== context-pruning.test.js ===
[pruning] latest payload: 34808 -> 9869 tokens (71.6% saved), elided 6 results / 1 images
[pruning] session total: 271993 -> 159630 (41.3% saved)
✔ stale tool-exchange pruning (12.4ms)
=== tool-disclosure.test.js ===
[tool-search] catalog: 60 tools, 4730 schema tokens
[tool-search] selected: 9 tools + search, 807 tokens (82.9% saved)
[tool-search] recall@5: 58/58 (100%), mean schema savings 83.2%
✔ progressive tool disclosure (15.1ms)
=== request-coalescer.test.js ===
[coalescer] 10 concurrent identical requests -> 1 provider call(s)
✔ in-flight request coalescing (51.0ms)
=== delta-encoding.test.js ===
[delta] 5 runs: 6935 -> 1988 chars (71.3% saved), 4 deltas / 1 full
✔ delta-encoded repeated tool output
4/4 prototype suites passed
```

Prototype invariants asserted by the tests:

- no orphaned `tool_result` blocks after pruning;
- last N results and error results are byte-identical;
- old images removed, recent image kept;
- second pass is a no-op (idempotent);
- two runs produce identical placeholders (deterministic `tee` ids);
- the elided prefix is identical for consecutive turns inside a bucket and
  advances only at the bucket boundary;
- exact duplicates collapse onto the first intact result;
- different prompts/sampling parameters never coalesce; failures propagate to
  all waiters and allow a retry;
- image bytes are hashed, not embedded in the coalescing key;
- delta encoding keeps the first run full, preserves removed failure lines,
  falls back on unrelated output, caps preserved lines, and is deterministic.

Gap verification commands:

```bash
grep -rn "context_management\|clear_tool_uses\|clear_thinking" src --include=*.js
# one hit: "context_management" in DROP_KEYS (src/orchestrator/index.js:90),
# i.e. Lynkr deletes the field instead of forwarding or honoring it

grep -rn "coalesc\|in-flight\|inflight\|singleflight" src --include=*.js
# no request-coalescing hits (only unrelated comment/unrelated fetch coalescing)

grep -rn "defer_loading\|tool_search\|programmatic\|allowed_callers" src --include=*.js
# only a comment in src/clients/responses-format.js; no implementation

grep -rn "image" src/context/compression.js src/context/budget.js
# no image pruning/elision
```

---

## 14. Sources

- Anthropic, *Context editing* — `clear_tool_uses_20250919`,
  `clear_thinking_20251015`, `clear_at_least`, cache interaction:
  <https://platform.claude.com/docs/en/build-with-claude/context-editing>
- Anthropic, *Tool search tool* — `defer_loading`, BM25/regex variants,
  55K-token / >85% claim, custom `tool_reference` search, cache constraints:
  <https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool>
- Anthropic, *Prompt caching* — breakpoints, 5 m/1 h TTL, read/write pricing:
  <https://platform.claude.com/docs/en/build-with-claude/prompt-caching>
- Anthropic, *Thinking* — API filters prior-turn thinking and bills only
  blocks shown; preservation rules:
  <https://platform.claude.com/docs/en/build-with-claude/thinking>
- Anthropic, *Vision* — 28×28 patches, 1,568 / 4,784 token caps, Files API
  note about resending base64 images every turn:
  <https://platform.claude.com/docs/en/build-with-claude/vision>
- Anthropic, *Code execution with MCP* — 150K → 2K tokens (98.7%):
  <https://www.anthropic.com/engineering/code-execution-with-mcp>
- Anthropic, *Advanced tool use* — tool search and programmatic tool calling:
  <https://www.anthropic.com/research/advanced-tool-use>
- Song, *Cache-Aware Prompt Compression: A Two-Tier Cost Model for LLM API
  Caching* (2026) — query-aware compression invalidates prefix caches; CAPC
  cheapest in 16/16 configs, 49% mean savings over cache-only, 51.7% cost
  reduction on a 94K-token schema prefix:
  <https://arxiv.org/abs/2607.15516>
- *Beyond Token Savings: A Systematic Study of Context Compression in LLM
  Agents* (2026) — design space of compression primitives/triggers/depth:
  <https://arxiv.org/abs/2609.32961>
- LongCodeZip (ASE 2025) — function-level ranking + token-level code
  compression: <https://arxiv.org/abs/2510.00446>
- Lynkr code: `src/context/tool-result-compressor.js`,
  `src/context/compression.js`, `src/context/distill.js`,
  `src/context/tool-dedup.js`, `src/context/budget.js`,
  `src/clients/prompt-cache-injection.js`, `src/cache/semantic.js`,
  `src/orchestrator/index.js`, `src/prompts/system.js`,
  `documentation/token-optimization.md`.
- Prototypes: `prototypes/token-savings/` (`context-pruning.js`,
  `tool-disclosure.js`, `request-coalescer.js`, `delta-encoding.js`, and their
  tests; run with `run-all.js`).
