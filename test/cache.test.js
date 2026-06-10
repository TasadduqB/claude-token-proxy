import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateText, estimateRequest } from '../src/tokens.js';
import { stableStringify, cacheKey, ResponseCache } from '../src/cache.js';

test('estimateText uses ~4 chars per token', () => {
  assert.equal(estimateText(''), 0);
  assert.equal(estimateText('abcd'), 1);
  assert.equal(estimateText('abcde'), 2);
});

test('estimateRequest covers system, messages and tools', () => {
  const tokens = estimateRequest({
    system: 'x'.repeat(400),
    messages: [{ role: 'user', content: 'y'.repeat(400) }],
    tools: [{ name: 'tool', input_schema: {} }],
  });
  assert.ok(tokens > 200);
});

test('stableStringify is key-order independent', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }));
});

test('cacheKey ignores the stream flag, changes with content', () => {
  const base = { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(cacheKey({ ...base, stream: true }), cacheKey({ ...base, stream: false }));
  assert.notEqual(cacheKey(base), cacheKey({ ...base, messages: [{ role: 'user', content: 'yo' }] }));
});

test('ResponseCache get/set roundtrip with LRU eviction', () => {
  const cache = new ResponseCache({ ttlMs: 60000, maxEntries: 2 });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.get('a'); // bump a
  cache.set('c', 3); // evicts b (least recently used)
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 3);
});

test('ResponseCache expires entries after ttl', async () => {
  const cache = new ResponseCache({ ttlMs: 10, maxEntries: 10 });
  cache.set('k', 'v');
  assert.equal(cache.get('k'), 'v');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(cache.get('k'), undefined);
});
