#!/usr/bin/env node
import { loadConfig } from './config.js';
import { createServer } from './server.js';

const cfg = loadConfig();
const { server, log } = createServer(cfg);

server.listen(cfg.port, cfg.host, () => {
  const base = `http://${cfg.host}:${cfg.port}`;
  const on = (flag) => (flag ? 'on' : 'off');
  console.log(`
  claude-token-proxy listening on ${base}
  upstream: ${cfg.upstream}

  layers: exact-cache=${on(cfg.features.exactCache)}  prompt-cache=${on(cfg.features.promptCache)}  trim=${on(cfg.features.trim)} (budget ${cfg.trimBudgetTokens} tok)  dedupe=${on(cfg.features.dedupe)}  whitespace=${on(cfg.features.whitespace)}

  Point your Claude CLI at the proxy:

    export ANTHROPIC_BASE_URL=${base}
    claude

  Live savings:   curl ${base}/stats
  Clear cache:    curl -X POST ${base}/cache/clear
`);
});

process.on('SIGINT', () => {
  log.info('shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
});
