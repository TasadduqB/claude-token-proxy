# claude-token-proxy

A local, zero-dependency Node.js proxy that sits between any Claude CLI/client and the Anthropic API and aggressively cuts token spend — **up to ~99% on repetitive, long-session workloads** — without changing how you use the CLI.

```
Claude CLI ──► claude-token-proxy (localhost) ──► api.anthropic.com
                 │
                 ├─ 1. exact response cache      (identical request → 100% saved)
                 ├─ 2. Anthropic prompt caching   (cached input reads billed at 10%)
                 ├─ 3. history trimming           (token budget + stable cut points)
                 ├─ 4. content deduplication      (repeated blobs collapsed)
                 └─ 5. whitespace compression     (lossless cleanup)
```

## Quick start

```bash
git clone <this-repo> && cd claude-token-proxy
npm start              # listens on http://127.0.0.1:8082
```

Point your CLI at it (works with Claude Code and any client honoring `ANTHROPIC_BASE_URL`):

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8082
claude
```

Watch live savings:

```bash
curl http://127.0.0.1:8082/stats
```

No dependencies, no build step. Requires Node ≥ 18.17.

## How the savings stack up

| Layer | Mechanism | Typical saving |
|---|---|---|
| Exact response cache | Identical request (same model/system/messages/tools) is answered locally, never hits the API. Streaming requests are replayed as synthesized SSE. | **100%** of input *and* output on a hit (retries, re-runs, repeated questions) |
| Anthropic prompt caching | Injects up to 4 `cache_control: {type:"ephemeral"}` breakpoints (last tool, system prompt, last message, fallback 2 messages back). Cached prefix reads are billed at **0.1×** input price. | **90%** on the cached share of input — usually the vast majority of a long session |
| History trimming | Estimated-token budget (default 24k). Oldest turns are dropped with hysteresis (cut to 60% of budget) and quantized cut points (every 8 messages) so the upstream prompt cache stays warm between trims. Tool_use/tool_result pairs are never orphaned; a one-line context note is prepended. | 50–90% on sessions that outgrow the budget |
| Deduplication | Identical text/tool_result blocks ≥ 400 chars (same file read twice, repeated logs) are replaced with a short reference marker. The newest turn is never rewritten. | Workload dependent |
| Whitespace compression | Trailing whitespace stripped, 3+ blank lines collapsed. Deterministic and prefix-stable. | 1–5% |

**Honest math on the "99%" claim.** Output tokens are only saved by the exact cache. The headline number applies to *input cost* on input-heavy sessions, which is where almost all tokens go in long CLI conversations:

- Naive client, 100-turn session, full history resent each turn at full price = baseline.
- With trimming, each request sends ≤ 24k estimated tokens instead of an ever-growing history (often 100k+ late in a session).
- Of those, ~95% is a stable prefix read from Anthropic's cache at 0.1×.
- Effective input cost ≈ `24k × (0.95 × 0.1 + 0.05 × 1.25)` ≈ 3.8k token-equivalents vs a 120k baseline → **~97%**, and it keeps climbing as the session grows. Identical re-asks and retries are **100%** saved. Short, novel, one-shot prompts save little — there is nothing to cache or trim.

Numbers verified against [Anthropic's prompt caching docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching): cache reads 0.1×, 5-minute cache writes 1.25×, max 4 breakpoints, 5-min TTL refreshed free on every hit.

## Endpoints

| Route | Purpose |
|---|---|
| `POST /v1/messages` | Optimized + forwarded (streaming and non-streaming) |
| anything else under `/v1/*` | Transparent passthrough (`count_tokens`, `models`, …) |
| `GET /stats` | Cumulative token/cost savings report |
| `GET /healthz` | Liveness + cache entry count |
| `POST /cache/clear` | Drop the local response cache |

Responses carry `x-claude-token-proxy: forwarded` or `exact-cache-hit`.

## Configuration (environment variables)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8082` | Listen port |
| `HOST` | `127.0.0.1` | Bind address (localhost only by default — keep it that way) |
| `ANTHROPIC_UPSTREAM` | `https://api.anthropic.com` | Upstream API base |
| `EXACT_CACHE` | `1` | Local exact-match response cache |
| `PROMPT_CACHE` | `1` | Inject Anthropic `cache_control` breakpoints |
| `TRIM` | `1` | History trimming |
| `DEDUPE` | `1` | Duplicate-block collapsing |
| `WHITESPACE` | `1` | Whitespace compression |
| `TRIM_BUDGET_TOKENS` | `24000` | Start trimming above this estimated input size |
| `TRIM_TARGET_RATIO` | `0.6` | Hysteresis: trim down to `budget × ratio` |
| `TRIM_KEEP_LAST` | `8` | Never trim below this many recent messages |
| `TRIM_ANCHOR_EVERY` | `8` | Quantize cut points to keep the upstream prompt cache warm |
| `DEDUPE_MIN_CHARS` | `400` | Minimum block size considered for dedupe |
| `CACHE_TTL_MS` | `600000` | Exact-cache entry lifetime (10 min) |
| `CACHE_MAX_ENTRIES` | `500` | Exact-cache LRU capacity |
| `CACHE_DIR` | `~/.claude-token-proxy` | Persistence directory |
| `PERSIST_CACHE` | `1` | Persist the response cache across restarts |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `quiet` |

Disable any layer with `0`, e.g. `TRIM=0 npm start`.

## Sample `/stats` output

```json
{
  "requests": 142,
  "exactCacheHits": 17,
  "exactCacheHitRate": 12.0,
  "estimated": {
    "baselineInputTokens": 4812330,
    "shapedInputTokens": 1240551,
    "savedByTrim": 3402117,
    "savedByDedupe": 88410,
    "savedByWhitespace": 11202,
    "savedByExactCache": 401220
  },
  "actualUsage": {
    "input_tokens": 41203,
    "cache_read_input_tokens": 1100240,
    "cache_creation_input_tokens": 99108,
    "output_tokens": 88240
  },
  "savings": { "inputTokenSavingsPct": 94.1, "costSavingsPct": 92.7, "savedUSD": 13.41 }
}
```

## Design notes

- **Auth passthrough.** The proxy never stores or logs credentials. `x-api-key` / `authorization` headers are forwarded only to the configured upstream. Binds to `127.0.0.1` by default.
- **Client-managed caching respected.** If a request already contains `cache_control` (Claude Code does this itself), breakpoint injection is skipped entirely.
- **Trim correctness.** The kept window always starts with a plain user message — never an orphaned `tool_result` whose `tool_use` partner was dropped — and the newest turn always survives.
- **Prefix stability.** Trimming uses hysteresis + quantized cut points specifically so consecutive requests share a byte-identical prefix, which is what Anthropic's cache keys on.
- **Exact-cache caveat.** Claude responses are nondeterministic at default temperature; a cache hit replays the *previous* answer for a byte-identical request within the TTL. That is the point (retries, accidental re-runs), but lower `CACHE_TTL_MS` or set `EXACT_CACHE=0` if you want fresh sampling every time.
- **Token estimates** use the ~4 chars/token heuristic for budgeting; all billing-grade numbers in `/stats` come from real API `usage` fields.

## Development

```bash
npm test    # 17 tests: unit (tokens, cache, optimizer) + e2e against a mock upstream
```

Source layout:

```
src/
  index.js     CLI entry + banner
  server.js    HTTP routing (/v1/messages, /stats, /healthz, passthrough)
  proxy.js     forwarding, SSE accumulation, cached-SSE synthesis
  optimize.js  whitespace → trim → dedupe → cache_control pipeline
  cache.js     LRU+TTL response cache with disk persistence
  stats.js     token + cost accounting
  tokens.js    chars/4 estimators
  config.js    env-driven configuration
```

## Limitations

- Output tokens are unaffected except on exact-cache hits — no proxy can compress what the model generates.
- One-shot, novel prompts see minimal savings; the wins come from sessions and repetition.
- Aggressive trim budgets can remove context the model still needs; tune `TRIM_BUDGET_TOKENS` to your workflow.
- Anthropic's prompt cache requires a model-dependent minimum cacheable prefix (512–4096 tokens); tiny prompts simply aren't cached (no error, no penalty).

MIT
