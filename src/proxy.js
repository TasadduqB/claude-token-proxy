import { optimizeRequest } from './optimize.js';
import { cacheKey } from './cache.js';
import { estimateRequest } from './tokens.js';

const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
]);

export function filterRequestHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase()) || v === undefined) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  out['accept-encoding'] = 'identity'; // keep upstream bodies uncompressed for parsing/piping
  return out;
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* SSE accumulation: rebuild the final message from a streamed reply    */
/* ------------------------------------------------------------------ */

export function createSseAccumulator() {
  let buffer = '';
  let message = null;
  let done = false;

  function handleEvent(data) {
    let ev;
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    switch (ev.type) {
      case 'message_start':
        message = structuredClone(ev.message);
        message.content = message.content || [];
        break;
      case 'content_block_start':
        if (message) message.content[ev.index] = structuredClone(ev.content_block);
        break;
      case 'content_block_delta': {
        if (!message) break;
        const block = message.content[ev.index];
        if (!block) break;
        const d = ev.delta || {};
        if (d.type === 'text_delta') block.text = (block.text || '') + d.text;
        else if (d.type === 'thinking_delta') block.thinking = (block.thinking || '') + d.thinking;
        else if (d.type === 'signature_delta') block.signature = (block.signature || '') + d.signature;
        else if (d.type === 'input_json_delta') block._partial_json = (block._partial_json || '') + d.partial_json;
        break;
      }
      case 'message_delta':
        if (message) {
          Object.assign(message, ev.delta || {});
          if (ev.usage) message.usage = { ...message.usage, ...ev.usage };
        }
        break;
      case 'message_stop':
        if (message) {
          for (const block of message.content) {
            if (block && block._partial_json !== undefined) {
              try {
                block.input = block._partial_json ? JSON.parse(block._partial_json) : {};
              } catch {
                /* leave as-is */
              }
              delete block._partial_json;
            }
          }
          done = true;
        }
        break;
    }
  }

  return {
    push(chunkText) {
      buffer += chunkText;
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data:')) handleEvent(line.slice(5).trim());
        }
      }
    },
    get message() {
      return done ? message : null;
    },
    get usage() {
      return message?.usage ?? null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Cached responses: replay as JSON or synthesized SSE                  */
/* ------------------------------------------------------------------ */

export function writeCachedResponse(res, message, wantStream) {
  if (!wantStream) {
    const body = JSON.stringify(message);
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-claude-token-proxy': 'exact-cache-hit',
    });
    res.end(body);
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'x-claude-token-proxy': 'exact-cache-hit',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const shell = { ...message, content: [] };
  send('message_start', { type: 'message_start', message: shell });

  (message.content || []).forEach((block, index) => {
    if (block.type === 'text') {
      send('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'text', text: '' },
      });
      send('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: block.text || '' },
      });
    } else if (block.type === 'tool_use') {
      send('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      });
      send('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
      });
    } else if (block.type === 'thinking') {
      send('content_block_start', {
        type: 'content_block_start',
        index,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      });
      send('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: block.thinking || '' },
      });
      if (block.signature) {
        send('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'signature_delta', signature: block.signature },
        });
      }
    } else {
      send('content_block_start', { type: 'content_block_start', index, content_block: block });
    }
    send('content_block_stop', { type: 'content_block_stop', index });
  });

  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: message.stop_reason ?? 'end_turn', stop_sequence: message.stop_sequence ?? null },
    usage: { output_tokens: message.usage?.output_tokens ?? 0 },
  });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

/* ------------------------------------------------------------------ */
/* Main /v1/messages handler                                            */
/* ------------------------------------------------------------------ */

export async function handleMessages(req, res, { cfg, cache, stats, log }) {
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return forwardRaw(req, res, raw, cfg); // not JSON we understand - pass through untouched
  }

  const wantStream = body.stream === true;
  const key = cacheKey(body);

  // Layer 1: exact-match local response cache (100% saved on hit)
  if (cfg.features.exactCache) {
    const hit = cache.get(key);
    if (hit) {
      const meta = { estOriginal: estimateRequest(body) };
      stats.recordCacheHit(meta, hit);
      log.info(
        `cache HIT  ${body.model ?? ''}  saved ~${meta.estOriginal} input tok + ${hit.usage?.output_tokens ?? 0} output tok`,
      );
      writeCachedResponse(res, hit, wantStream);
      return;
    }
  }

  // Layers 2-5: shape the request, then forward
  const { body: optBody, meta } = optimizeRequest(body, cfg);

  let upstream;
  try {
    upstream = await fetch(cfg.upstream + req.url, {
      method: 'POST',
      headers: filterRequestHeaders(req.headers),
      body: JSON.stringify(optBody),
    });
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_upstream_error', message: String(err) } }));
    stats.recordUpstream(meta, null, body.model, false);
    return;
  }

  const responseHeaders = {};
  upstream.headers.forEach((v, k) => {
    if (!HOP_BY_HOP.has(k) && k !== 'content-encoding') responseHeaders[k] = v;
  });
  responseHeaders['x-claude-token-proxy'] = 'forwarded';

  if (!upstream.ok) {
    const text = await upstream.text();
    res.writeHead(upstream.status, responseHeaders);
    res.end(text);
    stats.recordUpstream(meta, null, body.model, false);
    log.info(`upstream ${upstream.status} ${text.slice(0, 200)}`);
    return;
  }

  const isSse = (upstream.headers.get('content-type') || '').includes('text/event-stream');

  if (isSse) {
    res.writeHead(upstream.status, responseHeaders);
    const acc = createSseAccumulator();
    const decoder = new TextDecoder();
    try {
      for await (const chunk of upstream.body) {
        acc.push(decoder.decode(chunk, { stream: true }));
        res.write(chunk);
      }
    } catch {
      /* client or upstream closed mid-stream */
    }
    res.end();
    const finalMessage = acc.message;
    if (finalMessage && cfg.features.exactCache) cache.set(key, finalMessage);
    stats.recordUpstream(meta, acc.usage, body.model, true);
    logShaping(log, body.model, meta, acc.usage);
  } else {
    const text = await upstream.text();
    res.writeHead(upstream.status, responseHeaders);
    res.end(text);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON body */
    }
    if (json && json.type === 'message' && cfg.features.exactCache) cache.set(key, json);
    stats.recordUpstream(meta, json?.usage, body.model, true);
    logShaping(log, body.model, meta, json?.usage);
  }
}

function logShaping(log, model, meta, usage) {
  const pct =
    meta.estOriginal > 0 ? Math.round((1 - meta.estFinal / meta.estOriginal) * 100) : 0;
  const cacheInfo = usage
    ? ` | upstream: in=${usage.input_tokens ?? 0} cacheRead=${usage.cache_read_input_tokens ?? 0} cacheWrite=${usage.cache_creation_input_tokens ?? 0} out=${usage.output_tokens ?? 0}`
    : '';
  log.info(
    `forward    ${model ?? ''}  est ${meta.estOriginal}->${meta.estFinal} tok (${pct >= 0 ? '-' : '+'}${Math.abs(pct)}% shaped, trimmed ${meta.trimmedMessages ?? 0} msgs)${cacheInfo}`,
  );
}

/* ------------------------------------------------------------------ */
/* Generic passthrough for every other /v1/* endpoint                   */
/* ------------------------------------------------------------------ */

export async function forwardRaw(req, res, rawBody, cfg) {
  let upstream;
  try {
    upstream = await fetch(cfg.upstream + req.url, {
      method: req.method,
      headers: filterRequestHeaders(req.headers),
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : rawBody,
    });
  } catch (err) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_upstream_error', message: String(err) } }));
    return;
  }
  const headers = {};
  upstream.headers.forEach((v, k) => {
    if (!HOP_BY_HOP.has(k) && k !== 'content-encoding') headers[k] = v;
  });
  res.writeHead(upstream.status, headers);
  if (upstream.body) {
    try {
      for await (const chunk of upstream.body) res.write(chunk);
    } catch {
      /* stream interrupted */
    }
  }
  res.end();
}
