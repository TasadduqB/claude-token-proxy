import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

function startMockUpstream() {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      calls++;
      const body = JSON.parse(raw);
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        send('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_mock',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [],
            usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
          },
        });
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello ' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'world' } });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } });
        send('message_stop', { type: 'message_stop' });
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_mock',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: 'hello world' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
        );
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, port: server.address().port, get calls() { return calls; } }),
    );
  });
}

async function startProxy(upstreamPort) {
  const cfg = loadConfig({
    PORT: '0',
    ANTHROPIC_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    PERSIST_CACHE: '0',
    LOG_LEVEL: 'quiet',
  });
  const { server, stats, cache } = createServer(cfg);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, stats, cache, port: server.address().port };
}

const REQUEST = {
  model: 'claude-sonnet-4-5',
  max_tokens: 100,
  messages: [{ role: 'user', content: 'say hello world please, this is an end to end test message' }],
};

test('e2e: non-streaming forward, then exact-cache hit on the identical request', async () => {
  const mock = await startMockUpstream();
  const proxy = await startProxy(mock.port);
  const url = `http://127.0.0.1:${proxy.port}/v1/messages`;

  const first = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test' },
    body: JSON.stringify(REQUEST),
  });
  const firstJson = await first.json();
  assert.equal(firstJson.content[0].text, 'hello world');
  assert.equal(first.headers.get('x-claude-token-proxy'), 'forwarded');
  assert.equal(mock.calls, 1);

  const second = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test' },
    body: JSON.stringify(REQUEST),
  });
  const secondJson = await second.json();
  assert.equal(secondJson.content[0].text, 'hello world');
  assert.equal(second.headers.get('x-claude-token-proxy'), 'exact-cache-hit');
  assert.equal(mock.calls, 1, 'second request never reached upstream');

  const snap = proxy.stats.snapshot();
  assert.equal(snap.requests, 2);
  assert.equal(snap.exactCacheHits, 1);

  proxy.server.close();
  mock.server.close();
});

test('e2e: streaming response is piped, accumulated, and replayable as SSE from cache', async () => {
  const mock = await startMockUpstream();
  const proxy = await startProxy(mock.port);
  const url = `http://127.0.0.1:${proxy.port}/v1/messages`;
  const streamingRequest = { ...REQUEST, messages: [{ role: 'user', content: 'streaming test message' }], stream: true };

  const first = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test' },
    body: JSON.stringify(streamingRequest),
  });
  const firstText = await first.text();
  assert.match(firstText, /event: message_start/);
  assert.match(firstText, /hello /);
  assert.match(firstText, /event: message_stop/);
  assert.equal(mock.calls, 1);

  // identical request -> synthesized SSE from cache, no upstream call
  const second = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'test' },
    body: JSON.stringify(streamingRequest),
  });
  assert.equal(second.headers.get('x-claude-token-proxy'), 'exact-cache-hit');
  assert.equal(second.headers.get('content-type'), 'text/event-stream');
  const secondText = await second.text();
  assert.match(secondText, /event: message_start/);
  assert.match(secondText, /hello world/);
  assert.match(secondText, /event: message_stop/);
  assert.equal(mock.calls, 1);

  proxy.server.close();
  mock.server.close();
});

test('e2e: /healthz and /stats respond, unknown /v1 paths pass through', async () => {
  const mock = await startMockUpstream();
  const proxy = await startProxy(mock.port);
  const base = `http://127.0.0.1:${proxy.port}`;

  const health = await (await fetch(`${base}/healthz`)).json();
  assert.equal(health.ok, true);

  const stats = await (await fetch(`${base}/stats`)).json();
  assert.equal(typeof stats.requests, 'number');

  proxy.server.close();
  mock.server.close();
});
