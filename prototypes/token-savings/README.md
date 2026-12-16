# Token-savings prototypes

Runnable, dependency-free evidence for the techniques proposed in
[`docs/token-savings-research.md`](../../docs/token-savings-research.md).

| File | What it demonstrates | Measured result |
|---|---|---|
| `context-pruning.js` / `.test.js` | Elide stale tool results + images with `tee` references, cache-stable bucket frontier, exact-duplicate collapse, stale tool_use inputs, opt-in old assistant text, task-anchored relevance retention | 71.6% fewer tokens on a 12-turn late payload; 41.3% fewer cumulative input tokens across the session; 58.2% additionally on stale Write inputs |
| `tool-disclosure.js` / `.test.js` | BM25 top-k tool selection + `tool_search` schema vs sending a 60-tool catalog | 82.9% fewer schema tokens; 58/58 recall@5 on the synthetic query set |
| `request-coalescer.js` / `.test.js` | Single-flight exact duplicate requests | 10 concurrent identical requests → 1 provider call |
| `delta-encoding.js` / `.test.js` | Delta-encode repeated tool output using Lynkr's own (currently uncalled) `distill.deltaRender` | 5 repeated jest runs: 6,935 → 1,988 chars (71.3% saved), 4 deltas / 1 full |

Run everything (no system Node required on this machine):

```bash
ELECTRON_RUN_AS_NODE=1 "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)" \
  prototypes/token-savings/run-all.js
```

Token counts use `chars / 4`, which is Lynkr's own fallback when
`js-tiktoken` is unavailable (`src/routing/tokenizer.js`). The figures are
payload-shape estimates, not provider-billed token counts.

These are prototypes: they are not wired into `src/` and do not import Lynkr
modules, so they run without `node_modules`.
