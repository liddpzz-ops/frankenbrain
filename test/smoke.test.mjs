// test/smoke.test.mjs — smoke tests for FrankenBrain.
// Offline-only (no keys, no network). Spawns server on an ephemeral port.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, stopServer, req, writeProviders, readLog } from './helpers.mjs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// 8.2: Chat round-trip via DemoBrain
// ---------------------------------------------------------------------------

test('chat round-trip via DemoBrain returns 200 OpenAI-shaped response', async (t) => {
  const srv = await startServer();
  t.after(() => stopServer(srv));

  const res = await req(srv.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'Hello from the lab!' }],
  });

  assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${res.text}`);
  const b = res.body;
  assert.ok(b, 'body must be parsed JSON');
  assert.equal(b.object, 'chat.completion', 'object must be "chat.completion"');
  assert.ok(b.id && b.id.startsWith('chatcmpl-'), `id must start with chatcmpl-, got ${b.id}`);
  assert.ok(typeof b.created === 'number', 'created must be a number');
  assert.ok(typeof b.model === 'string' && b.model.length > 0, 'model must be a string');
  assert.ok(Array.isArray(b.choices) && b.choices.length > 0, 'choices must be a non-empty array');
  assert.ok(b.choices[0].message, 'choices[0].message must exist');
  assert.equal(b.choices[0].message.role, 'assistant', 'role must be assistant');
  assert.ok(typeof b.choices[0].message.content === 'string', 'content must be a string');
  assert.ok(b.usage, 'usage must be present');
  assert.ok(typeof b.usage.prompt_tokens === 'number', 'prompt_tokens must be a number');
  assert.ok(typeof b.usage.completion_tokens === 'number', 'completion_tokens must be a number');
  assert.ok(typeof b.usage.total_tokens === 'number', 'total_tokens must be a number');
});

// ---------------------------------------------------------------------------
// 8.3: Validation — missing/empty messages => 400
// ---------------------------------------------------------------------------

test('missing messages field returns 400 OpenAI-shaped error', async (t) => {
  const srv = await startServer();
  t.after(() => stopServer(srv));

  const res = await req(srv.port, 'POST', '/v1/chat/completions', {
    model: 'gpt-4o-mini',
    // no messages
  });

  assert.equal(res.status, 400, `Expected 400, got ${res.status}`);
  const b = res.body;
  assert.ok(b && b.error, 'must have error field');
  assert.ok(typeof b.error.message === 'string', 'error.message must be a string');
  assert.ok(typeof b.error.type === 'string', 'error.type must be a string');
});

test('empty messages array returns 400', async (t) => {
  const srv = await startServer();
  t.after(() => stopServer(srv));

  const res = await req(srv.port, 'POST', '/v1/chat/completions', { messages: [] });

  assert.equal(res.status, 400, `Expected 400, got ${res.status}`);
  assert.ok(res.body && res.body.error, 'must have error field');
});

test('malformed messages (not an array) returns 400', async (t) => {
  const srv = await startServer();
  t.after(() => stopServer(srv));

  const res = await req(srv.port, 'POST', '/v1/chat/completions', { messages: 'oops' });

  assert.equal(res.status, 400, `Expected 400, got ${res.status}`);
  assert.ok(res.body && res.body.error, 'must have error field');
});

// ---------------------------------------------------------------------------
// 8.4: Failover — first brain killed, second alive
// ---------------------------------------------------------------------------

test('failover: killed first brain, second brain serves the request', async (t) => {
  // We start with just DemoBrain (the default) and kill it,
  // but we can't have a second brain without actual stubs.
  // Instead: start with two demo entries; kill the first by id; second should serve.
  const tmpDir = (await import('node:os')).tmpdir();
  const { mkdtempSync } = await import('node:fs');
  const cwd = mkdtempSync(path.join(tmpDir, 'frankenbrain-fail-'));

  const providersPath = await writeProviders(cwd, [
    {
      id: 'demo-primary',
      baseUrl: 'demo://local',
      apiKeyEnv: null,
      models: ['demo-model-a'],
      priority: 1,
      kind: 'demo',
      label: 'Demo Primary',
    },
    {
      id: 'demo-secondary',
      baseUrl: 'demo://local',
      apiKeyEnv: null,
      models: ['demo-model-b'],
      priority: 2,
      kind: 'demo',
      label: 'Demo Secondary',
    },
  ]);

  const srv = await startServer({ providersPath });
  t.after(() => stopServer(srv));

  // Kill the primary brain.
  const killRes = await req(srv.port, 'POST', '/api/brains/demo-primary/kill');
  assert.equal(killRes.status, 200, `kill failed: ${killRes.text}`);

  // Chat should succeed via secondary.
  const chatRes = await req(srv.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'failover test' }],
  });
  assert.equal(chatRes.status, 200, `Expected 200 after failover, got ${chatRes.status}: ${chatRes.text}`);
  assert.equal(chatRes.body.model, 'demo-model-b', `Expected secondary model, got ${chatRes.body.model}`);

  // Log should contain a failover line.
  // Give the log file a moment to flush.
  await new Promise((r) => setTimeout(r, 300));
  const logs = await readLog(srv.cwd);
  const failoverLines = logs.filter((l) => l.type === 'route' && l.reason === 'failover');
  assert.ok(failoverLines.length > 0, 'routing log must contain at least one failover line');
});

// ---------------------------------------------------------------------------
// 8.5: All-fail => 502
// ---------------------------------------------------------------------------

test('all providers killed returns 502 OpenAI-shaped error', async (t) => {
  const tmpDir = (await import('node:os')).tmpdir();
  const { mkdtempSync } = await import('node:fs');
  const cwd = mkdtempSync(path.join(tmpDir, 'frankenbrain-allfail-'));

  const providersPath = await writeProviders(cwd, [
    {
      id: 'demo',
      baseUrl: 'demo://local',
      apiKeyEnv: null,
      models: ['demobrain-mini'],
      priority: 99,
      kind: 'demo',
      label: 'DemoBrain',
    },
  ]);

  const srv = await startServer({ providersPath });
  t.after(() => stopServer(srv));

  // Kill DemoBrain.
  const killRes = await req(srv.port, 'POST', '/api/brains/demo/kill');
  assert.equal(killRes.status, 200);

  const chatRes = await req(srv.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'will this fail?' }],
  });
  assert.equal(chatRes.status, 502, `Expected 502, got ${chatRes.status}`);
  assert.ok(chatRes.body && chatRes.body.error, 'must have error field');
  assert.ok(typeof chatRes.body.error.message === 'string', 'error.message must be string');

  // Log should contain the all-providers-failed line.
  await new Promise((r) => setTimeout(r, 300));
  const logs = await readLog(srv.cwd);
  const failLine = logs.find((l) => l.outcome === 'all-providers-failed');
  assert.ok(failLine, 'routing log must contain an all-providers-failed line');
});

// ---------------------------------------------------------------------------
// 8.6: Kill/revive API
// ---------------------------------------------------------------------------

test('kill/revive API: kill -> killed state, revive restores eligibility', async (t) => {
  const srv = await startServer(); // DemoBrain only
  t.after(() => stopServer(srv));

  // Find DemoBrain's id from the brains API.
  const brainsRes = await req(srv.port, 'GET', '/api/brains');
  assert.equal(brainsRes.status, 200);
  const demo = brainsRes.body.brains.find((b) => b.kind === 'demo');
  assert.ok(demo, 'DemoBrain must appear in /api/brains');
  const demoId = demo.id;

  // Kill it.
  const killRes = await req(srv.port, 'POST', `/api/brains/${demoId}/kill`);
  assert.equal(killRes.status, 200);
  assert.equal(killRes.body.killed, true);

  // Poll until killed shows up.
  let killed = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const r = await req(srv.port, 'GET', '/api/brains');
    const d = r.body.brains.find((b) => b.id === demoId);
    if (d && d.state === 'killed') { killed = true; break; }
  }
  assert.ok(killed, 'DemoBrain must show state "killed" after kill');

  // Revive.
  const reviveRes = await req(srv.port, 'POST', `/api/brains/${demoId}/revive`);
  assert.equal(reviveRes.status, 200);
  assert.equal(reviveRes.body.killed, false);

  // After revive, chat should work again.
  const chatRes = await req(srv.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'back from the dead' }],
  });
  assert.equal(chatRes.status, 200, `Expected 200 after revive, got ${chatRes.status}: ${chatRes.text}`);
});

// ---------------------------------------------------------------------------
// 8.7: Secrets — JSONL and dashboard output must not contain key material
// ---------------------------------------------------------------------------

test('secrets absent from routing log and dashboard', async (t) => {
  // Set a fake key; the system must not log or echo it.
  const fakeKey = 'sk-test-secret-12345';
  const srv = await startServer({
    env: { OPENAI_API_KEY: fakeKey },
  });
  t.after(() => stopServer(srv));

  // Make a chat request so the log has entries.
  await req(srv.port, 'POST', '/v1/chat/completions', {
    messages: [{ role: 'user', content: 'secret check' }],
  });

  // Give log a moment to flush.
  await new Promise((r) => setTimeout(r, 300));

  const logs = await readLog(srv.cwd);
  const logsText = JSON.stringify(logs);
  assert.ok(!logsText.includes(fakeKey), 'routing log must not contain the fake API key');
  assert.ok(!logsText.includes('Bearer'), 'routing log must not contain "Bearer"');

  // Check dashboard data API.
  const brainsRes = await req(srv.port, 'GET', '/api/brains');
  assert.ok(!brainsRes.text.includes(fakeKey), '/api/brains must not contain the fake API key');

  const logRes = await req(srv.port, 'GET', '/api/routing-log');
  assert.ok(!logRes.text.includes(fakeKey), '/api/routing-log must not contain the fake API key');
  assert.ok(!logRes.text.includes('Bearer'), '/api/routing-log must not contain "Bearer"');
});

// ---------------------------------------------------------------------------
// Extra: GET /v1/models returns list shape
// ---------------------------------------------------------------------------

test('/v1/models returns OpenAI list shape', async (t) => {
  const srv = await startServer();
  t.after(() => stopServer(srv));

  const res = await req(srv.port, 'GET', '/v1/models');
  assert.equal(res.status, 200);
  assert.equal(res.body.object, 'list');
  assert.ok(Array.isArray(res.body.data), 'data must be an array');
  assert.ok(res.body.data.length > 0, 'must have at least one model');
});

// ---------------------------------------------------------------------------
// Extra: 404 for unknown routes
// ---------------------------------------------------------------------------

test('unknown route returns 404', async (t) => {
  const srv = await startServer();
  t.after(() => stopServer(srv));

  const res = await req(srv.port, 'GET', '/api/nonexistent');
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------------
// Extra: static dashboard is served
// ---------------------------------------------------------------------------

test('GET / serves index.html (200)', async (t) => {
  const srv = await startServer();
  t.after(() => stopServer(srv));

  const res = await req(srv.port, 'GET', '/');
  assert.equal(res.status, 200, `Expected 200 from /, got ${res.status}`);
  assert.ok(res.text.includes('FrankenBrain'), 'page must contain "FrankenBrain"');
});
