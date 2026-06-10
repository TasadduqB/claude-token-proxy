// Token + cost accounting across the proxy's lifetime.
// "baseline" = what the client would have sent with no proxy and no caching.
// "effective" = cost-weighted tokens actually paid for upstream.

const PRICES = [
  // [pattern, input $/MTok, output $/MTok]
  [/opus-4-1|opus-4-0|claude-opus-4(?![.\d])/, 15, 75],
  [/opus/, 5, 25],
  [/sonnet/, 3, 15],
  [/haiku-3/, 0.8, 4],
  [/haiku/, 1, 5],
];
const CACHE_READ_MULT = 0.1; // cache reads cost 0.1x base input
const CACHE_WRITE_MULT = 1.25; // 5-minute cache writes cost 1.25x

function priceFor(model = '') {
  for (const [re, input, output] of PRICES) {
    if (re.test(model)) return { input, output };
  }
  return { input: 3, output: 15 }; // sonnet-class default
}

export class Stats {
  constructor() {
    this.startedAt = new Date().toISOString();
    this.requests = 0;
    this.cacheHits = 0;
    this.upstreamErrors = 0;

    // estimated (chars/4) tokens
    this.estBaselineInput = 0; // original request, every time, no caching
    this.estShapedInput = 0; // after trim/dedupe/whitespace
    this.savedByTrim = 0;
    this.savedByDedupe = 0;
    this.savedByWhitespace = 0;
    this.savedByExactCache = 0;

    // actual usage reported by the API
    this.actual = {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
    };

    this.baselineCostUSD = 0;
    this.effectiveCostUSD = 0;
  }

  recordCacheHit(meta, cachedResponse) {
    this.requests++;
    this.cacheHits++;
    const outTokens = cachedResponse?.usage?.output_tokens ?? 0;
    this.estBaselineInput += meta.estOriginal;
    this.savedByExactCache += meta.estOriginal + outTokens;

    const { input, output } = priceFor(cachedResponse?.model);
    this.baselineCostUSD += (meta.estOriginal * input + outTokens * output) / 1e6;
    // effective cost: zero - nothing went upstream
  }

  recordUpstream(meta, usage, model, ok = true) {
    this.requests++;
    if (!ok) this.upstreamErrors++;

    this.estBaselineInput += meta.estOriginal;
    this.estShapedInput += meta.estFinal;
    this.savedByTrim += meta.savedByTrim;
    this.savedByDedupe += meta.savedByDedupe;
    this.savedByWhitespace += meta.savedByWhitespace;

    const u = usage || {};
    const uncached = u.input_tokens ?? 0;
    const read = u.cache_read_input_tokens ?? 0;
    const write = u.cache_creation_input_tokens ?? 0;
    const out = u.output_tokens ?? 0;
    this.actual.input_tokens += uncached;
    this.actual.cache_read_input_tokens += read;
    this.actual.cache_creation_input_tokens += write;
    this.actual.output_tokens += out;

    const { input, output } = priceFor(model);
    // baseline: the ORIGINAL (unshaped) input at full price + output
    this.baselineCostUSD += (meta.estOriginal * input + out * output) / 1e6;
    // effective: what was actually billed
    this.effectiveCostUSD +=
      (uncached * input +
        read * input * CACHE_READ_MULT +
        write * input * CACHE_WRITE_MULT +
        out * output) /
      1e6;
  }

  snapshot() {
    const a = this.actual;
    // effective input tokens, cost-weighted so a cache read counts as 10%
    const effectiveInput =
      a.input_tokens + a.cache_read_input_tokens * CACHE_READ_MULT + a.cache_creation_input_tokens * CACHE_WRITE_MULT;
    const inputSavingsPct =
      this.estBaselineInput > 0
        ? Math.max(0, Math.min(100, (1 - effectiveInput / this.estBaselineInput) * 100))
        : 0;
    const costSavingsPct =
      this.baselineCostUSD > 0
        ? Math.max(0, Math.min(100, (1 - this.effectiveCostUSD / this.baselineCostUSD) * 100))
        : 0;

    return {
      startedAt: this.startedAt,
      requests: this.requests,
      exactCacheHits: this.cacheHits,
      exactCacheHitRate: this.requests ? +(this.cacheHits / this.requests * 100).toFixed(1) : 0,
      upstreamErrors: this.upstreamErrors,
      estimated: {
        baselineInputTokens: this.estBaselineInput,
        shapedInputTokens: this.estShapedInput,
        savedByTrim: this.savedByTrim,
        savedByDedupe: this.savedByDedupe,
        savedByWhitespace: this.savedByWhitespace,
        savedByExactCache: this.savedByExactCache,
      },
      actualUsage: { ...a },
      savings: {
        inputTokenSavingsPct: +inputSavingsPct.toFixed(2),
        costSavingsPct: +costSavingsPct.toFixed(2),
        baselineCostUSD: +this.baselineCostUSD.toFixed(4),
        effectiveCostUSD: +this.effectiveCostUSD.toFixed(4),
        savedUSD: +(this.baselineCostUSD - this.effectiveCostUSD).toFixed(4),
      },
      note: 'baseline = original requests at full input price with no caching; estimates use ~4 chars/token',
    };
  }
}
