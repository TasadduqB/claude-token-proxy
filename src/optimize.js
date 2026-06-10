import crypto from 'node:crypto';
import { estimateText, estimateMessage, estimateContent, estimateRequest } from './tokens.js';

const CACHEABLE_TYPES = new Set(['text', 'tool_result', 'tool_use', 'image', 'document']);

/**
 * Run the full request-shaping pipeline on a Messages API body.
 * Order matters:
 *   1. whitespace  - deterministic, applied everywhere, keeps prefixes stable
 *   2. trim        - drop oldest turns over the budget (quantized cut points)
 *   3. dedupe      - collapse repeated large blocks inside the kept window
 *   4. promptCache - inject Anthropic cache_control breakpoints
 * Returns { body, meta } and never mutates the original.
 */
export function optimizeRequest(original, cfg) {
  const body = structuredClone(original);
  const meta = {
    estOriginal: estimateRequest(body),
    savedByWhitespace: 0,
    savedByTrim: 0,
    savedByDedupe: 0,
    trimmedMessages: 0,
    injectedCacheControl: false,
  };

  if (cfg.features.whitespace) applyWhitespace(body, meta);
  if (cfg.features.trim) applyTrim(body, meta, cfg);
  if (cfg.features.dedupe) applyDedupe(body, meta, cfg);
  if (cfg.features.promptCache) injectCacheControl(body, meta);

  meta.estFinal = estimateRequest(body);
  return { body, meta };
}

/* ------------------------------------------------------------------ */
/* text-block visitor                                                   */
/* ------------------------------------------------------------------ */

/**
 * Visit every plain-text payload in a message. cb(text) may return a
 * replacement string (or undefined to leave unchanged).
 */
export function visitMessageText(message, cb) {
  if (typeof message.content === 'string') {
    const next = cb(message.content);
    if (typeof next === 'string') message.content = next;
    return;
  }
  if (!Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      const next = cb(block.text);
      if (typeof next === 'string') block.text = next;
    } else if (block && block.type === 'tool_result') {
      if (typeof block.content === 'string') {
        const next = cb(block.content);
        if (typeof next === 'string') block.content = next;
      } else if (Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (inner && inner.type === 'text' && typeof inner.text === 'string') {
            const next = cb(inner.text);
            if (typeof next === 'string') inner.text = next;
          }
        }
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* 1. whitespace compression (conservative, lossless for meaning)      */
/* ------------------------------------------------------------------ */

export function compressWhitespace(text) {
  return text
    .replace(/[ \t]+$/gm, '') // strip trailing whitespace per line
    .replace(/\n{3,}/g, '\n\n'); // collapse 3+ blank lines to one blank line
}

function applyWhitespace(body, meta) {
  let saved = 0;
  const run = (text) => {
    const next = compressWhitespace(text);
    if (next.length < text.length) saved += estimateText(text) - estimateText(next);
    return next;
  };
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) visitMessageText(m, run);
  }
  if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        block.text = run(block.text);
      }
    }
  } else if (typeof body.system === 'string') {
    body.system = run(body.system);
  }
  meta.savedByWhitespace += saved;
}

/* ------------------------------------------------------------------ */
/* 2. history trimming                                                  */
/* ------------------------------------------------------------------ */

function messageHasToolResult(message) {
  return (
    Array.isArray(message.content) &&
    message.content.some((b) => b && b.type === 'tool_result')
  );
}

function applyTrim(body, meta, cfg) {
  const msgs = body.messages;
  if (!Array.isArray(msgs) || msgs.length <= cfg.trimKeepLast) return;

  const per = msgs.map(estimateMessage);
  const sysTokens = estimateContent(body.system) + (body.tools ? estimateText(JSON.stringify(body.tools)) : 0);
  const total = sysTokens + per.reduce((a, b) => a + b, 0);
  if (total <= cfg.trimBudgetTokens) return;

  // Hysteresis: cut down to a fraction of the budget so the cut point
  // stays stable for several turns (keeps Anthropic's prompt cache warm).
  const target = Math.max(1, Math.floor(cfg.trimBudgetTokens * cfg.trimTargetRatio));

  // Walk back from the end, keeping messages until the target is filled.
  let keepFrom = msgs.length;
  let acc = sysTokens;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const kept = msgs.length - keepFrom;
    if (kept >= cfg.trimKeepLast && acc + per[i] > target) break;
    acc += per[i];
    keepFrom = i;
  }

  // Quantize the cut point to anchor boundaries so it doesn't move every
  // turn (each move would invalidate the upstream prompt cache). Quantize
  // DOWN (keep more) - the hysteresis headroom absorbs the extra.
  if (cfg.trimAnchorEvery > 1) {
    keepFrom = keepFrom - (keepFrom % cfg.trimAnchorEvery);
  }
  if (keepFrom <= 0) return;

  // Boundary integrity: the first kept message must be a user message that
  // does NOT carry tool_result blocks (its tool_use partner may be dropped).
  while (
    keepFrom < msgs.length - 1 &&
    (msgs[keepFrom].role !== 'user' || messageHasToolResult(msgs[keepFrom]))
  ) {
    keepFrom++;
  }
  if (keepFrom <= 0 || keepFrom >= msgs.length) return;

  const dropped = msgs.slice(0, keepFrom);
  const droppedTokens = dropped.reduce((a, m) => a + estimateMessage(m), 0);
  body.messages = msgs.slice(keepFrom);

  // Tell the model that context was elided (few tokens, avoids confusion).
  const note = `[context note: ${dropped.length} earlier messages (~${droppedTokens} tokens) were trimmed to save context. The conversation continues below.]`;
  const first = body.messages[0];
  if (typeof first.content === 'string') {
    first.content = [{ type: 'text', text: note }, { type: 'text', text: first.content }];
  } else if (Array.isArray(first.content)) {
    first.content.unshift({ type: 'text', text: note });
  }

  meta.trimmedMessages = dropped.length;
  meta.savedByTrim += Math.max(0, droppedTokens - estimateText(note));
}

/* ------------------------------------------------------------------ */
/* 3. dedupe repeated large blocks                                      */
/* ------------------------------------------------------------------ */

function sha1(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function applyDedupe(body, meta, cfg) {
  const msgs = body.messages;
  if (!Array.isArray(msgs)) return;
  const seen = new Set();
  msgs.forEach((m, mi) => {
    const isLast = mi === msgs.length - 1;
    visitMessageText(m, (text) => {
      if (text.length < cfg.dedupeMinChars) return undefined;
      const h = sha1(text);
      if (!seen.has(h)) {
        seen.add(h);
        return undefined;
      }
      if (isLast) return undefined; // never rewrite the newest turn
      const marker = `[duplicate content omitted by proxy - identical to an earlier block in this conversation (sha1 ${h.slice(0, 10)}, ${text.length} chars)]`;
      meta.savedByDedupe += Math.max(0, estimateText(text) - estimateText(marker));
      return marker;
    });
  });
}

/* ------------------------------------------------------------------ */
/* 4. Anthropic prompt-cache breakpoint injection                       */
/* ------------------------------------------------------------------ */

export function hasCacheControl(body) {
  // cheap and robust - cache_control is a reserved key
  return JSON.stringify(body).includes('"cache_control"');
}

function markLastCacheableBlock(message) {
  if (typeof message.content === 'string') {
    if (!message.content) return false;
    message.content = [
      { type: 'text', text: message.content, cache_control: { type: 'ephemeral' } },
    ];
    return true;
  }
  if (!Array.isArray(message.content)) return false;
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i];
    if (block && CACHEABLE_TYPES.has(block.type)) {
      if (block.type === 'text' && !block.text) continue; // empty text not cacheable
      block.cache_control = { type: 'ephemeral' };
      return true;
    }
  }
  return false;
}

function injectCacheControl(body, meta) {
  // If the client already manages caching (e.g. Claude Code), don't interfere.
  if (hasCacheControl(body)) return;

  const MAX_BREAKPOINTS = 4;
  let used = 0;

  // 1. tools (changes rarely -> own breakpoint)
  if (Array.isArray(body.tools) && body.tools.length && used < MAX_BREAKPOINTS) {
    body.tools[body.tools.length - 1].cache_control = { type: 'ephemeral' };
    used++;
  }

  // 2. system prompt
  if (body.system && used < MAX_BREAKPOINTS) {
    if (typeof body.system === 'string') {
      if (body.system) {
        body.system = [
          { type: 'text', text: body.system, cache_control: { type: 'ephemeral' } },
        ];
        used++;
      }
    } else if (Array.isArray(body.system) && body.system.length) {
      const last = body.system[body.system.length - 1];
      if (last && last.type === 'text' && last.text) {
        last.cache_control = { type: 'ephemeral' };
        used++;
      }
    }
  }

  // 3. + 4. conversation: breakpoint on the last message (this turn writes
  // the whole prefix; the next turn reads it) and one a few messages back
  // as a fallback hit when the newest content changes (retries, edits).
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  if (msgs.length && used < MAX_BREAKPOINTS) {
    if (markLastCacheableBlock(msgs[msgs.length - 1])) used++;
  }
  if (msgs.length > 2 && used < MAX_BREAKPOINTS) {
    if (markLastCacheableBlock(msgs[msgs.length - 3])) used++;
  }

  meta.injectedCacheControl = used > 0;
}
