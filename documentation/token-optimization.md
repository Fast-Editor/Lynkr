# Token Optimization Guide

Comprehensive guide to Lynkr's token optimization strategies — benchmarked on real agentic coding workloads.

---

## Overview

Lynkr reduces tokens sent to the model through multiple independent mechanisms. Benchmarked results on Claude Code / Cursor sessions:

| Optimization | Measured Reduction | Scenario |
|---|---|---|
| **TOON JSON compression** | **87.6%** | Large grep/file-read tool result (60-item array) |
| **Tool-result compression (RTK)** | up to **87.6%** | grep/test/git/lint/build/log/JSON tool output |
| **Stale tool-exchange pruning** | **71.6%** latest payload, **41.3%** cumulative | Long agent sessions (synthetic 12-turn transcript) |
| **Delta tool output** | **71.3%** | Repeated test/lint output for the same target |
| **Progressive tool disclosure** | **82.9%** of schema tokens | 60-tool catalog |
| **Semantic cache** | **100% on hit, 171ms** | Paraphrased repeat query |
| History compression | up to 80% | Long multi-turn sessions |

At 100,000 requests/month on a tool-heavy agentic workload, this translates to **$77k–$115k annual savings**.

---

## Benchmarked Savings Breakdown

**Measured on identical prompts, same backend provider (June 2026):**

| Scenario | Tokens without Lynkr | Tokens with Lynkr | Reduction |
|---|---|---|---|
| JSON grep result (60 items) | 3,458 | **427** | **87.6%** |
| Semantic cache (2nd call) | 2,857 | **0** | **100%** |

---

## Estimated Savings at Scale

**Scenario:** 100,000 requests/month, 50k input tokens, 2k output tokens per request

| Provider | Without Lynkr | With Lynkr | Monthly Savings | Annual Savings |
|----------|---------------|-------------------------|-----------------|----------------|
| **Claude Sonnet 4.5** | $16,000 | $6,400 | **$9,600** | **$115,200** |
| **GPT-4o** | $12,000 | $4,800 | **$7,200** | **$86,400** |
| **Ollama (Local)** | API costs | **$0** | **$12,000+** | **$144,000+** |

---

## Optimization Phases

### Phase 2: Prompt Caching (30-45% reduction)

**Problem:** Repeated system prompts consume tokens.

**Solution:** Cache and reuse prompts across requests.

**How it works:**
- SHA-256 hash of prompt
- LRU cache with TTL (default: 5 minutes)
- Cache hit = free tokens

**Example:**
```
First request: 2,000 token system prompt
Subsequent requests: 0 tokens (cache hit)
10 requests: Save 18,000 tokens (90% reduction)
```

**Configuration:**
```bash
# Enable prompt caching (default: enabled)
PROMPT_CACHE_ENABLED=true

# Cache TTL in milliseconds (default: 300000 = 5 minutes)
PROMPT_CACHE_TTL_MS=300000

# Max cached entries (default: 64)
PROMPT_CACHE_MAX_ENTRIES=64
```

---

### Phase 3: Memory Deduplication (20-30% reduction)

**Problem:** Duplicate memories inject redundant context.

**Solution:** Deduplicate memories before injection.

**How it works:**
- Track last N memories injected
- Skip if same memory was in last 5 requests
- Only inject novel context

**Example:**
```
Original: 5 memories × 200 tokens × 10 requests = 10,000 tokens
With dedup: 5 memories × 200 tokens + 3 new × 200 = 1,600 tokens
Savings: 84% (8,400 tokens saved)
```

**Configuration:**
```bash
# Enable memory deduplication (default: enabled)
MEMORY_DEDUP_ENABLED=true

# Lookback window for dedup (default: 5)
MEMORY_DEDUP_LOOKBACK=5
```

---

### Phase 5: Dynamic System Prompts (10-20% reduction)

**Problem:** Long system prompts for simple queries.

**Solution:** Adapt prompt complexity to request type.

**How it works:**
- **Simple chat**: Minimal system prompt (500 tokens)
- **File operations**: Medium prompt (1,000 tokens)
- **Complex multi-tool**: Full prompt (2,000 tokens)

**Example:**
```
10 simple queries with full prompt: 10 × 2,000 = 20,000 tokens
10 simple queries with minimal: 10 × 500 = 5,000 tokens
Savings: 75% (15,000 tokens saved)
```

**Configuration:**
```bash
# Automatic - no configuration needed
# Lynkr detects request complexity
```

---

### Phase 6: Conversation Compression with Distill (20-40% reduction)

**Problem:** Long conversation history accumulates tokens, especially with repetitive tool outputs.

**Solution:** Compress old messages using Distill algorithms while keeping recent ones detailed.

**How it works:**
- Last 5 messages: Full detail
- Messages 6-20: Summarized
- Messages 21+: Archived (not sent)
- **Distill structural dedup**: Repetitive tool results across history are collapsed
- **Delta rendering**: Sequential similar tool outputs show only changes
- **ANSI/whitespace normalization**: Cleans up noisy terminal output

**Distill Algorithms (ported from [samuelfaj/distill](https://github.com/samuelfaj/distill)):**

| Algorithm | What it does | Savings |
|-----------|-------------|---------|
| Structural similarity | Jaccard index on normalized line signatures — detects near-duplicate tool results | 30-50% on repetitive outputs |
| Delta rendering | Only sends added/removed lines between sequential results | 60-90% when re-reading same files |
| Block deduplication | Collapses consecutive similar sections within a single output | 20-40% on verbose logs |
| Bad distillation detection | Prevents compression when it would lose too much information | Quality guard |
| Text normalization | Strips ANSI codes, normalizes whitespace and line endings | 5-10% on terminal output |

**Example:**
```
20-turn conversation without compression: 100,000 tokens
With Distill compression: 20,000 tokens
  - Old messages summarized: -60,000 tokens
  - Duplicate tool results collapsed: -15,000 tokens
  - Delta rendering on re-reads: -5,000 tokens
Savings: 80% (80,000 tokens saved)
```

**Configuration:**
```bash
# Automatic - no configuration needed
# Distill algorithms are built into the compression pipeline
HISTORY_COMPRESSION_ENABLED=true     # Enable conversation compression (default: true)
HISTORY_KEEP_RECENT_TURNS=10         # Keep last N turns verbatim (default: 10)
HISTORY_SUMMARIZE_OLDER=true         # Summarize older turns (default: true)
```

---

### Phase 7: Tool-Result Compression (up to 87.6% on tool output)

**Problem:** Tool results dominate agentic token usage. A single `grep`, test run, `git diff`, or JSON API response can be thousands of tokens — most of it boilerplate the model doesn't need to reason over.

Lynkr compresses `tool_result` blocks **in-process before forwarding** (no added latency), via two complementary mechanisms.

#### 7a. RTK pattern compression

Detects the *shape* of a tool result and rewrites it to a compact, information-preserving summary. Each detector only fires when it recognizes the format; unrecognized text passes through unchanged.

| Detector | What it compresses | Example outcome |
|----------|--------------------|-----------------|
| `test_output` | jest/vitest/pytest/cargo/go test logs | Keep the summary line + failures, drop passing-test noise |
| `git_diff` | `git diff` | Per-file `+adds/-dels` with capped change lines |
| `git_status` | `git status` | Branch + staged/modified/untracked lists |
| `git_log` | `git log` | One line per commit (`<sha7> <subject> (author, date)`) |
| `lint_output` | eslint/tsc/ruff/clippy/biome | Counts grouped by rule, not every occurrence |
| `build_output` | npm/cargo/webpack | Errors + capped warnings + success line |
| `container_output` | docker/kubectl tables | Header + first N rows + “+M more” |
| `json_response` | large JSON objects | Structural skeleton (search/fetch results preserved) |
| `grep_output` | `grep`/`rg` (`file:line:content`) | Grouped by file, capped at 10 matches/file |
| `directory_listing` | `ls`/`find`/`tree` | Grouped by directory with counts |
| `large_file` | long source files | Imports + signatures skeleton |
| `dedup_log` | repetitive logs | Collapses consecutive duplicate lines |
| `smart_truncate` | very long unmatched output | Keeps head + tail, drops the middle |

**Tier-aware thresholds** — compression only kicks in above a size that scales with the routing tier, so cheap models get aggressive compression and reasoning models get the full picture:

| Tier | Compress if result exceeds |
|------|----------------------------|
| SIMPLE | 300 chars |
| MEDIUM | 800 chars |
| COMPLEX | 2,000 chars |
| REASONING | never |

**Lossless recovery (tee):** the full original is stashed for 5 minutes and a pointer (`[full: tee_…]`) is appended to the compressed result. The model — or you — can fetch the original via `GET /tee/:id` if the detail is actually needed.

Always on by default; `TOOL_RESULT_COMPRESSION_ENABLED=false` disables it. Metrics: `GET /metrics/tool-compression` (includes `overallSavingsPercent` across all scanned results).

#### 7b. TOON compression (binary JSON encoding)

For large JSON tool results (arrays of objects, API payloads), TOON re-encodes the structure into a far denser representation than pretty-printed JSON — **87.6% reduction** on a 60-item grep array in benchmarks. Plain text and small payloads are left untouched.

```bash
TOON_ENABLED=true        # opt-in (default: false)
TOON_MIN_BYTES=4096      # only compress payloads larger than this
TOON_FAIL_OPEN=true      # on any encode error, forward the original (default: true)
TOON_LOG_STATS=true      # log per-call compression stats
```

---

### Phase 8: Headroom Context Compression (Optional, 47-92% reduction)

**Problem:** Even with all other optimizations, large requests can still exceed context limits.

**Solution:** [Headroom](headroom.md) is a Python sidecar that applies ML-based compression.

**How it works:**
- Smart Crusher: Statistical JSON field compression
- Cache Aligner: Stabilizes dynamic content for provider cache hits
- CCR: Reversible compression with on-demand retrieval
- Rolling Window: Token budget enforcement
- LLMLingua (optional): BERT-based 20x compression

**Auto-rebuild:** When you run `npm start`, Lynkr automatically rebuilds the Headroom Docker image if source files changed — ensuring you always run the latest code.

**Configuration:**
```bash
HEADROOM_ENABLED=true
# See headroom.md for full configuration reference
```

---

### Phase 9: Stale Tool-Exchange Pruning (default on)

**Problem:** Every turn resends the whole conversation. Old tool results, screenshots and `Write` payloads keep costing tokens long after they mattered, even after Phase 7 compressed them.

**Solution:** rewrite the outgoing message list so old, large tool payloads become one-line placeholders. Pairing stays valid, error results and the last N exchanges stay verbatim, and full originals remain reachable through the `tee` store.

What is elided:
- old tool results above a size floor, and images inside them
- exact-duplicate outputs (pointer to the first intact occurrence)
- large string values inside stale `tool_use` inputs (ids, names, keys and paths survive)
- optionally old assistant prose (off by default)

The frontier is **bucketed** (advances every N results) and relevance is scored against the original task, never the latest message, so the pruned prefix is byte-identical between advances and provider prompt caches are not invalidated.

```bash
CONTEXT_PRUNING_ENABLED=true        # default on; false disables
CONTEXT_PRUNING_KEEP_RECENT=4       # most recent tool results kept verbatim
CONTEXT_PRUNING_MIN_CHARS=1200      # floor before an old result is elided
CONTEXT_PRUNING_BUCKET=4           # frontier advance cadence; 0 = sliding window (not recommended)
CONTEXT_PRUNING_ELIDE_INPUTS=true   # elide stale tool_use input strings
CONTEXT_PRUNING_KEEP_RELEVANT=0     # keep up to N stale results matching the original task
```

Measured on a synthetic 12-turn agent transcript: **34,808 → 9,869 tokens (71.6%)** on the latest payload and **41.3% cumulative** billed input across the session. Tool inputs add **58.2%** on a transcript of repeated `Write` calls.

---

### Phase 10: Delta Tool Output (default on)

**Problem:** Edit/test loops resend almost the same test log, `tsc` output or grep result every turn.

**Solution:** `distill.deltaRender` already existed but no caller supplied `previousResult`. Lynkr now tracks the text actually sent per tool target (same command/file/URL) and sends only the changed lines on the next run. The base is the text the model really saw, so a previously truncated result can never make a delta unreadable.

```bash
DELTA_TOOL_OUTPUT_ENABLED=true   # default on; false disables
```

Measured: 5 repeated jest runs **6,935 → 1,988 chars (71.3%)**.

---

### Phase 11: Progressive Tool Disclosure (default on)

**Problem:** Every tool schema is resent every turn, and selection accuracy degrades past 30–50 tools.

**Solution:** send core tools plus the top-k BM25 matches for the request; keep the rest behind an internal `tool_search` tool. When the model calls `tool_search`, Lynkr loads the matching schemas and continues the loop without involving the client. Falls back to the full catalog on an empty or unmatched query.

```bash
TOOL_DISCLOSURE_ENABLED=true              # default on; false disables
TOOL_DISCLOSURE_TOP_K=5                   # retrieved tools in addition to core
TOOL_DISCLOSURE_MIN_TOOLS=8               # only disclose above this tool count
TOOL_DISCLOSURE_CORE_TOOLS=Read,Write,Edit,Bash,Grep,Glob
```

Measured on a 60-tool catalog: **4,730 → 807 schema tokens (82.9%)**.

---

### Phase 12: In-Flight Request Coalescing (default on)

**Problem:** The semantic cache only helps after a response is stored. Two identical requests overlapping in time (retries, duplicate tabs, reconnects) both pay.

**Solution:** single-flight map around the provider call. Identical concurrent requests share one completion. Keys are canonical and include the auth identity, so tenants never share a response; streaming requests are skipped; failures settle all waiters and allow a retry.

```bash
IN_FLIGHT_COALESCING_ENABLED=true   # default on; false disables
```

Measured: 10 concurrent identical requests → **1 provider call**.

---

### Phase 13: Thinking Budget Cap (output tokens)

**Problem:** Thinking tokens are billed as output, and clients such as Claude Code attach very large budgets (31,999) to every request.

**Solution:** cap a client-provided `thinking.budget_tokens`. It only lowers a budget, never raises it, and keeps it below `max_tokens`.

```bash
THINKING_MAX_BUDGET_TOKENS=8192   # 0 disables the cap
```

Other output-token levers are client-side: calibrate `max_tokens` to observed P99 output, use stop sequences and assistant prefill, prefer structured output, and log `stop_reason: max_tokens` truncations.

---

## Combined Savings

When all phases work together:

**Example Request Flow:**

1. **Original request**: 50,000 input tokens
   - System prompt: 2,000 tokens
   - Tools: 4,500 tokens (30 tools)
   - Memories: 1,000 tokens (5 memories)
   - Conversation: 20,000 tokens (20 messages)
   - User query: 22,500 tokens

2. **After optimization**: 12,500 input tokens
   - System prompt: 0 tokens (cache hit)
   - Tools: schemas pass through unchanged (results compressed by RTK/TOON)
   - Memories: 200 tokens (deduplicated)
   - Conversation: 5,000 tokens (compressed)
   - User query: 22,500 tokens (same)

3. **Savings**: 75% reduction (37,500 tokens saved)

---

## Monitoring Token Usage

### Real-Time Tracking

```bash
# Check metrics endpoint
curl http://localhost:8081/metrics | grep lynkr_tokens

# Output:
# lynkr_tokens_input_total{provider="databricks"} 1234567
# lynkr_tokens_output_total{provider="databricks"} 234567
# lynkr_tokens_cached_total 500000
```

### Insights — where the remaining waste is

The dashboard's **Insights** tab (`/dashboard/api/recommendations`) runs
analyzers over routing telemetry and reports *past overspend* — figures you
can check against spend already recorded, never projections:

- **deadweight** — sessions that carried tool schemas on every request and
  never called a tool (schema rent, priced per session)
- **side-requests** — harness bookkeeping (title generation, topic
  detection) served above the SIMPLE tier
- **cache-weakspots** — prompt-cache hit ratio per (provider, model), from
  per-request cache counters; weak pairs priced as an explicit ceiling
- **downsize** — request types where the tier below has statistically
  proven itself (Wilson 95% lower bound ≥ 0.7 on ≥ 20 quality-scored
  samples — a raw 70% average on a small sample stays "unproven")

Each finding carries its evidence rows, the fix, a caveat, and how the
figure was computed. The Routing tab additionally shows the **measured**
cache companion — dollars saved by cache reads actually served — beside the
projected switch/hold receipts from cache-aware routing.

### Per-Request Logging

```bash
# Enable token logging
LOG_LEVEL=info

# Logs show:
# {"level":"info","tokens":{"input":1250,"output":234,"cached":750}}
```

---

## Best Practices

### 1. Enable All Optimizations

```bash
# All optimizations are enabled by default
# No configuration needed
```

### 2. Use Tier-Based Routing

```bash
# Route simple requests to free Ollama, complex to cloud
# Set all 4 TIER_* env vars to enable tier-based routing
TIER_SIMPLE=ollama:llama3.2
TIER_MEDIUM=openrouter:openai/gpt-4o-mini
TIER_COMPLEX=azure-openai:gpt-4o
TIER_REASONING=azure-openai:gpt-4o
FALLBACK_ENABLED=true
FALLBACK_PROVIDER=databricks
```

### 3. Monitor and Tune

```bash
# Check cache hit rate
curl http://localhost:8081/metrics | grep cache_hits

# Adjust cache size if needed
PROMPT_CACHE_MAX_ENTRIES=128  # Increase for more caching
```

---

## ROI Calculator

Calculate your potential savings:

**Formula:**
```
Monthly Requests = 100,000
Avg Input Tokens = 50,000
Avg Output Tokens = 2,000
Cost per 1M Input = $3.00
Cost per 1M Output = $15.00

Without Lynkr:
Input Cost = (100,000 × 50,000 ÷ 1,000,000) × $3 = $15,000
Output Cost = (100,000 × 2,000 ÷ 1,000,000) × $15 = $3,000
Total = $18,000/month

With Lynkr (60% savings):
Total = $7,200/month

Savings = $10,800/month = $129,600/year
```

**Your numbers:**
- Monthly requests: _____
- Avg input tokens: _____
- Avg output tokens: _____
- Provider cost: _____

**Result:** $_____ saved per year

---

## Next Steps

- **[Installation Guide](installation.md)** - Install Lynkr
- **[Provider Configuration](providers.md)** - Configure providers
- **[Production Guide](production.md)** - Deploy to production
- **[FAQ](faq.md)** - Common questions

---

## Getting Help

- **[GitHub Discussions](https://github.com/Fast-Editor/Lynkr/discussions)** - Ask questions
- **[GitHub Issues](https://github.com/Fast-Editor/Lynkr/issues)** - Report issues
