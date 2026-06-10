import http from 'node:http';
import { ResponseCache } from './cache.js';
import { Stats } from './stats.js';
import { createLogger } from './logger.js';
import { handleMessages, forwardRaw, readBody } from './proxy.js';

export function createServer(cfg) {
  const log = createLogger(cfg.logLevel);
  const cache = new ResponseCache({
    ttlMs: cfg.cacheTtlMs,
    maxEntries: cfg.cacheMaxEntries,
    dir: cfg.cacheDir,
    persist: cfg.persistCache,
  });
  const stats = new Stats();
  const ctx = { cfg, cache, stats, log };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;

      if (pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, cacheEntries: cache.size }));
        return;
      }

      if (pathname === '/stats' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(stats.snapshot(), null, 2));
        return;
      }

      if (pathname === '/cache/clear' && req.method === 'POST') {
        cache.clear();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, cleared: true }));
        return;
      }

      // The endpoint we optimize. count_tokens and everything else pass through.
      if (req.method === 'POST' && /^\/v1\/messages\/?$/.test(pathname)) {
        await handleMessages(req, res, ctx);
        return;
      }

      const raw = await readBody(req);
      await forwardRaw(req, res, raw, cfg);
    } catch (err) {
      log.error('request failed:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_internal_error', message: String(err) } }));
      } else {
        res.end();
      }
    }
  });

  return { server, cache, stats, log };
}
