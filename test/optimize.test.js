import { test } from 'node:test';
import assert from 'node:assert/strict';
import { optimizeRequest, compressWhitespace, hasCacheControl } from '../src/optimize.js';
import { loadConfig } from '../src/config.js';
import { estimateRequest } from '../src/tokens.js';

const cfg = (overrides = {}) => {
  const c = loadConfig({});
  return { ...c, ...overrides, features: { ...c.features, ...(overrides.features || {}) } };
};

test('whitespace compression strips trailing spaces and excess blank lines', () => {
  assert.equal(compressWhitespace('a   \nb\n\n\n\n\nc'), 'a\nb\n\nc');
});

test('original request body is never mutated', () => {
  const body = {
    model: 'claude-sonnet-4-5',
    system: 'sys',
    messages: [{ role: 'user', content: 'hello' }],
  };
  const frozen = JSON.stringify(body);
  optimizeRequest(body, cfg());
  assert.equal(JSON.stringify(body), frozen);
});

test('trim drops oldest turns over budget and prepends a context note', () => {
  const messages = [];
  for (let i = 0; i < 40; i++) {
    messages.push({ role: 'user', content: `question ${i} ` + 'x'.repeat(2000) });
    messages.push({ role: 'assistant', content: `answer ${i} ` + 'y'.repeat(2000) });
  }
  messages.push({ role: 'user', content: 'final question' });
  const body = { model: 'claude-sonnet-4-5', messages };

  const { body: out, meta } = optimizeRequest(body, cfg({ trimBudgetTokens: 8000 }));
  assert.ok(meta.trimmedMessages > 0, 'should trim messages');
  assert.ok(out.messages.length < messages.length);
  assert.equal(out.messages[0].role, 'user', 'kept window must start with a user message');
  const firstBlock = out.messages[0].content[0];
  assert.match(firstBlock.text, /trimmed to save context/);
  assert.ok(estimateRequest(out) < estimateRequest(body));
  // newest turn always survives
  const last = out.messages[out.messages.length - 1];
  const lastText = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
  assert.match(lastText, /final question/);
});

test('trim never leaves an orphan tool_result at the window start', () => {
  const messages = [];
  for (let i = 0; i < 30; i++) {
    messages.push({ role: 'user', content: `q${i} ` + 'x'.repeat(1500) });
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `t${i}`, name: 'run', input: { cmd: 'ls'.repeat(400) } }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'out '.repeat(500) }],
    });
    messages.push({ role: 'assistant', content: `a${i} ` + 'y'.repeat(1500) });
  }
  messages.push({ role: 'user', content: 'final' });
  const { body: out, meta } = optimizeRequest(
    { model: 'claude-sonnet-4-5', messages },
    cfg({ trimBudgetTokens: 6000 }),
  );
  assert.ok(meta.trimmedMessages > 0);
  const first = out.messages[0];
  assert.equal(first.role, 'user');
  const hasToolResult =
    Array.isArray(first.content) && first.content.some((b) => b.type === 'tool_result');
  assert.equal(hasToolResult, false, 'first kept message must not contain tool_result');
});

test('trim is a no-op under budget', () => {
  const body = {
    model: 'claude-sonnet-4-5',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'how are you' },
    ],
  };
  const { body: out, meta } = optimizeRequest(body, cfg());
  assert.equal(meta.trimmedMessages, 0);
  assert.equal(out.messages.length, 3);
});

test('dedupe replaces repeated large blocks but never the newest turn', () => {
  const bigBlob = 'const x = 42;\n'.repeat(100); // ~1400 chars
  const body = {
    model: 'claude-sonnet-4-5',
    messages: [
      { role: 'user', content: bigBlob }, // first occurrence -> kept
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [{ type: 'text', text: bigBlob }] }, // duplicate, not last
      { role: 'assistant', content: 'ok again' },
      { role: 'user', content: bigBlob }, // duplicate, IS last -> untouched
    ],
  };
  const { body: out, meta } = optimizeRequest(body, cfg({ features: { trim: false } }));
  assert.ok(meta.savedByDedupe > 0);
  assert.match(out.messages[2].content[0].text, /duplicate content omitted by proxy/);
  const last = out.messages[4];
  const lastText = typeof last.content === 'string' ? last.content : last.content[0].text;
  assert.ok(lastText.includes('const x = 42;'), 'newest turn left intact');
});

test('prompt-cache injection adds at most 4 breakpoints in the right places', () => {
  const body = {
    model: 'claude-sonnet-4-5',
    system: 'You are a helpful assistant.',
    tools: [{ name: 'a', input_schema: {} }, { name: 'b', input_schema: {} }],
    messages: [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' },
      { role: 'assistant', content: 'four' },
      { role: 'user', content: 'five' },
    ],
  };
  const { body: out } = optimizeRequest(body, cfg());
  const count = (JSON.stringify(out).match(/"cache_control"/g) || []).length;
  assert.ok(count >= 1 && count <= 4, `breakpoints in range, got ${count}`);
  // last tool marked, not the first
  assert.ok(out.tools[1].cache_control);
  assert.equal(out.tools[0].cache_control, undefined);
  // system converted to block form and marked
  assert.ok(Array.isArray(out.system) && out.system[0].cache_control);
  // last message carries a breakpoint so the next turn reads the whole prefix
  const lastMsg = out.messages[out.messages.length - 1];
  assert.ok(JSON.stringify(lastMsg).includes('cache_control'));
});

test('prompt-cache injection skips requests that already use cache_control', () => {
  const body = {
    model: 'claude-sonnet-4-5',
    system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'hi' }],
  };
  assert.ok(hasCacheControl(body));
  const { body: out } = optimizeRequest(body, cfg());
  const count = (JSON.stringify(out).match(/"cache_control"/g) || []).length;
  assert.equal(count, 1, 'client-managed caching left untouched');
});
