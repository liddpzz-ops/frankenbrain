// test/adapters.test.mjs — unit checks for the adapter boundary.
// Uses a stubbed global fetch; no network, no keys.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { openaiAdapter, biviaAdapter, demoAdapter, getAdapter } from '../lib/adapters.mjs';

const realFetch = globalThis.fetch;

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------------------
// openaiAdapter
// ---------------------------------------------------------------------------

test('openaiAdapter.chat success translates to { content, usage }', async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://api.example/v1/chat/completions');
    assert.match(init.headers.authorization, /^Bearer sk-test/);
    assert.equal(init.headers['content-type'], 'application/json');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'gpt-4o-mini');
    assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }]);
    return jsonResponse(200, {
      choices: [{ message: { role: 'assistant', content: 'Hello!' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  };

  const res = await openaiAdapter.chat(
    { desc: { baseUrl: 'https://api.example/v1' }, apiKey: 'sk-test-key', timeoutMs: 2000 },
    { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
  );

  assert.equal(res.ok, true);
  assert.equal(res.content, 'Hello!');
  assert.equal(res.usage.total_tokens, 5);
});

test('openaiAdapter.chat non-2xx returns { ok: false, status }', async () => {
  globalThis.fetch = async () => jsonResponse(500, { error: 'boom' });
  const res = await openaiAdapter.chat(
    { desc: { baseUrl: 'https://api.example/v1' }, apiKey: 'sk-test', timeoutMs: 2000 },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 500);
});

test('openaiAdapter.chat timeout returns { ok: false, status 408 }', async () => {
  const abortErr = new Error('The operation was aborted');
  abortErr.name = 'AbortError';
  globalThis.fetch = async () => { throw abortErr; };
  const res = await openaiAdapter.chat(
    { desc: { baseUrl: 'https://api.example/v1' }, apiKey: 'sk-test', timeoutMs: 100 },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 408);
});

test('openaiAdapter.chat missing key returns no-key without network', async () => {
  let called = false;
  globalThis.fetch = async () => { called = true; return jsonResponse(200, {}); };
  const res = await openaiAdapter.chat(
    { desc: { baseUrl: 'https://api.example/v1' }, apiKey: undefined, timeoutMs: 2000 },
    { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
  );
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-key');
  assert.equal(called, false, 'must not touch the network without a key');
});

test('openaiAdapter.probe: 2xx model list means healthy', async () => {
  globalThis.fetch = async (url) => {
    assert.equal(url, 'https://api.example/v1/models');
    return jsonResponse(200, { data: [] });
  };
  const res = await openaiAdapter.probe(
    { desc: { baseUrl: 'https://api.example/v1' }, apiKey: 'sk-test', timeoutMs: 2000 },
  );
  assert.equal(res.ok, true);
});

// ---------------------------------------------------------------------------
// biviaAdapter
// ---------------------------------------------------------------------------

test('biviaAdapter.chat translates request shape and X-Api-Key auth', async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://api.bivia.example/v1/chat');
    assert.equal(init.headers['x-api-key'], 'bivia-key-1');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'bivia-chat-1');
    assert.equal(body.query, 'what is the weather');
    assert.deepEqual(body.context, [{ role: 'system', text: 'be brief' }]);
    return jsonResponse(200, {
      result: { text: 'Sunny.', tokens: { input: 7, output: 3 } },
    });
  };

  const res = await biviaAdapter.chat(
    { desc: { baseUrl: 'https://api.bivia.example/v1' }, apiKey: 'bivia-key-1', timeoutMs: 2000 },
    {
      model: 'bivia-chat-1',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'what is the weather' },
      ],
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.content, 'Sunny.');
  assert.equal(res.usage.prompt_tokens, 7);
  assert.equal(res.usage.completion_tokens, 3);
  assert.equal(res.usage.total_tokens, 10);
});

test('biviaAdapter.chat non-2xx returns { ok: false, status }', async () => {
  globalThis.fetch = async () => jsonResponse(429, { error: 'quota' });
  const res = await biviaAdapter.chat(
    { desc: { baseUrl: 'https://api.bivia.example/v1' }, apiKey: 'k', timeoutMs: 2000 },
    { model: 'm', messages: [{ role: 'user', content: 'x' }] },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 429);
});

test('biviaAdapter.chat missing key returns no-key', async () => {
  globalThis.fetch = async () => { throw new Error('must not be called'); };
  const res = await biviaAdapter.chat(
    { desc: { baseUrl: 'https://api.bivia.example/v1' }, apiKey: undefined, timeoutMs: 2000 },
    { model: 'm', messages: [{ role: 'user', content: 'x' }] },
  );
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-key');
});

test('biviaAdapter.probe uses the status endpoint', async () => {
  globalThis.fetch = async (url) => {
    assert.equal(url, 'https://api.bivia.example/v1/status');
    return jsonResponse(200, { ok: true });
  };
  const res = await biviaAdapter.probe(
    { desc: { baseUrl: 'https://api.bivia.example/v1' }, apiKey: 'k', timeoutMs: 2000 },
  );
  assert.equal(res.ok, true);
});

// ---------------------------------------------------------------------------
// demoAdapter
// ---------------------------------------------------------------------------

test('demoAdapter.chat returns a deterministic plausible reply with usage', async () => {
  const messages = [{ role: 'user', content: 'hello lab' }];
  const a = await demoAdapter.chat({}, { messages });
  const b = await demoAdapter.chat({}, { messages });

  assert.equal(a.ok, true);
  assert.equal(a.content, b.content, 'reply must be deterministic');
  assert.ok(a.content.length > 0);
  assert.ok(a.usage.total_tokens > 0);
});

test('demoAdapter.chat echoes the user message', async () => {
  const a = await demoAdapter.chat({}, {
    messages: [{ role: 'user', content: 'revive the monster' }],
  });
  assert.ok(a.content.includes('revive the monster'));
});

test('demoAdapter.probe resolves ok', async () => {
  const res = await demoAdapter.probe({});
  assert.equal(res.ok, true);
});

// ---------------------------------------------------------------------------
// adapter map
// ---------------------------------------------------------------------------

test('adapter map registers all three kinds', () => {
  assert.equal(getAdapter('openai'), openaiAdapter);
  assert.equal(getAdapter('bivia'), biviaAdapter);
  assert.equal(getAdapter('demo'), demoAdapter);
  assert.equal(getAdapter('nope'), undefined);
});

// ---------------------------------------------------------------------------
// boundary: thrown errors are converted and redacted
// ---------------------------------------------------------------------------

test('adapter boundary converts throws to { ok: false } with truncated message', async () => {
  globalThis.fetch = async () => { throw new Error('ECONNRESET at ' + 'x'.repeat(500)); };
  const res = await openaiAdapter.chat(
    { desc: { baseUrl: 'https://api.example/v1' }, apiKey: 'k', timeoutMs: 2000 },
    { model: 'm', messages: [{ role: 'user', content: 'x' }] },
  );
  assert.equal(res.ok, false);
  assert.ok(res.message.length <= 200, 'message must be truncated to 200 chars');
});
