import os from 'node:os';
import path from 'node:path';

const bool = (v, d) =>
  v === undefined || v === '' ? d : !['0', 'false', 'no', 'off'].includes(String(v).toLowerCase());

const num = (v, d) => {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

export function loadConfig(env = process.env) {
  return {
    port: num(env.PORT, 8082),
    host: env.HOST || '127.0.0.1',
    upstream: (env.ANTHROPIC_UPSTREAM || 'https://api.anthropic.com').replace(/\/+$/, ''),

    features: {
      exactCache: bool(env.EXACT_CACHE, true), // local response cache (identical requests)
      promptCache: bool(env.PROMPT_CACHE, true), // inject Anthropic cache_control breakpoints
      trim: bool(env.TRIM, true), // history trimming to a token budget
      dedupe: bool(env.DEDUPE, true), // collapse repeated large content blocks
      whitespace: bool(env.WHITESPACE, true), // conservative whitespace compression
    },

    // Trimming
    trimBudgetTokens: num(env.TRIM_BUDGET_TOKENS, 24000), // start trimming above this (estimated)
    trimTargetRatio: num(env.TRIM_TARGET_RATIO, 0.6), // hysteresis: cut down to budget*ratio
    trimKeepLast: num(env.TRIM_KEEP_LAST, 8), // never trim below this many messages
    trimAnchorEvery: num(env.TRIM_ANCHOR_EVERY, 8), // quantize cut points so prompt cache stays warm

    // Dedupe
    dedupeMinChars: num(env.DEDUPE_MIN_CHARS, 400),

    // Exact response cache
    cacheTtlMs: num(env.CACHE_TTL_MS, 10 * 60 * 1000),
    cacheMaxEntries: num(env.CACHE_MAX_ENTRIES, 500),
    cacheDir: env.CACHE_DIR || path.join(os.homedir(), '.claude-token-proxy'),
    persistCache: bool(env.PERSIST_CACHE, true),

    logLevel: env.LOG_LEVEL || 'info', // debug | info | quiet
  };
}
