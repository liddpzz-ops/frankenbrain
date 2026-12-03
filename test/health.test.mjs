// test/health.test.mjs — unit tests for HealthMonitor.
// Uses in-process fake adapters, no network, no env vars.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HealthMonitor } from '../lib/health.mjs';

function makeDesc(id, kind = 'demo', apiKeyEnv = null) {
  return Object.freeze({
    id,
    baseUrl: 'demo://local',
    apiKeyEnv,
    models: [id + '-model'],
    priority: 1,
    kind,
    label: id,
    healthPath: null,
    notes: null,
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------

test('monitor: single demo probe success → healthy', async () => {
  const desc = makeDesc('brain-a');
  const transitions = [];

  const monitor = new HealthMonitor({
    registry: [desc],
    intervalMs: 50,
    failThreshold: 2,
    onTransition: (ev) => transitions.push(ev),
    getAdapter: () => ({ probe: async () => ({ ok: true }) }),
  });
  monitor.start();
  await sleep(300);
  monitor.stop();

  assert.ok(transitions.some((t) => t.to === 'healthy'), 'must transition to healthy');
});

test('monitor: 2 consecutive probe failures → unhealthy', async () => {
  const desc = makeDesc('brain-b');
  const transitions = [];
  let callCount = 0;

  const monitor = new HealthMonitor({
    registry: [desc],
    intervalMs: 50,
    failThreshold: 2,
    onTransition: (ev) => transitions.push(ev),
    getAdapter: () => ({
      probe: async () => {
        callCount++;
        return { ok: false, status: 500, message: 'down' };
      },
    }),
  });
  monitor.start();
  await sleep(300);
  monitor.stop();

  assert.ok(callCount >= 2, 'must have been probed at least twice');
  assert.ok(transitions.some((t) => t.to === 'unhealthy'), 'must transition to unhealthy');
});

test('monitor: success after unhealthy → healthy', async () => {
  const desc = makeDesc('brain-c');
  const transitions = [];
  let callCount = 0;

  const monitor = new HealthMonitor({
    registry: [desc],
    intervalMs: 50,
    failThreshold: 2,
    onTransition: (ev) => transitions.push(ev),
    getAdapter: () => ({
      probe: async () => {
        callCount++;
        // fail first 3 times, then succeed
        if (callCount <= 3) return { ok: false, status: 500, message: 'down' };
        return { ok: true };
      },
    }),
  });
  monitor.start();
  await sleep(500);
  monitor.stop();

  const toHealthy = transitions.filter((t) => t.to === 'healthy');
  assert.ok(toHealthy.length > 0, 'must recover to healthy after a success');
});

test('monitor: unset env var → no-key state', async () => {
  // desc with apiKeyEnv pointing to an unset env var
  const desc = makeDesc('brain-nokey', 'openai', 'FB_TEST_FAKE_KEY_UNSET_XYZ');
  delete process.env['FB_TEST_FAKE_KEY_UNSET_XYZ'];
  const transitions = [];

  const monitor = new HealthMonitor({
    registry: [desc],
    intervalMs: 50,
    failThreshold: 2,
    onTransition: (ev) => transitions.push(ev),
    getAdapter: () => ({ probe: async () => ({ ok: true }) }),
  });
  monitor.start();
  await sleep(300);
  monitor.stop();

  assert.ok(transitions.some((t) => t.to === 'no-key'), 'must transition to no-key');
});

test('monitor: kill sets state to killed, probes are skipped', async () => {
  const desc = makeDesc('brain-kill');
  let probeCount = 0;
  const transitions = [];

  const monitor = new HealthMonitor({
    registry: [desc],
    intervalMs: 50,
    failThreshold: 2,
    onTransition: (ev) => transitions.push(ev),
    getAdapter: () => ({ probe: async () => { probeCount++; return { ok: true }; } }),
  });
  monitor.start();
  await sleep(100);
  const probeBeforeKill = probeCount;
  monitor.setKilled(desc.id, true);
  await sleep(300);
  monitor.stop();

  const probesAfterKill = probeCount - probeBeforeKill;
  assert.ok(transitions.some((t) => t.to === 'killed'), 'must have killed transition');
  // Probes after kill should be zero or at most 1 (one already in-flight when kill happened)
  assert.ok(probesAfterKill <= 1, `no probes after kill, got ${probesAfterKill}`);
});

test('monitor: revive demo → immediately healthy', async () => {
  const desc = makeDesc('demo', 'demo', null);
  const transitions = [];

  const monitor = new HealthMonitor({
    registry: [desc],
    intervalMs: 50,
    failThreshold: 2,
    onTransition: (ev) => transitions.push(ev),
    getAdapter: () => ({ probe: async () => ({ ok: true }) }),
  });
  monitor.start();
  await sleep(100);
  monitor.setKilled(desc.id, true);
  await sleep(50);
  monitor.setKilled(desc.id, false);
  await sleep(50);
  monitor.stop();

  const reviveTransition = transitions.filter((t) => t.reason === 'revive-demo');
  assert.ok(reviveTransition.length > 0, 'demo revive must transition immediately to healthy');
  assert.equal(reviveTransition[0].to, 'healthy');
});

test('monitor: isEligible reflects state correctly', async () => {
  const desc = makeDesc('brain-elig');
  const monitor = new HealthMonitor({
    registry: [desc],
    intervalMs: 100000, // don't auto-probe in this test
    failThreshold: 2,
    getAdapter: () => ({ probe: async () => ({ ok: true }) }),
  });

  const rec = monitor.states.get(desc.id);
  rec.state = 'probing';
  assert.equal(monitor.isEligible(desc.id), true);

  rec.state = 'healthy';
  assert.equal(monitor.isEligible(desc.id), true);

  rec.state = 'unhealthy';
  assert.equal(monitor.isEligible(desc.id), false);

  rec.state = 'no-key';
  assert.equal(monitor.isEligible(desc.id), false);

  rec.state = 'healthy';
  rec.killed = true;
  assert.equal(monitor.isEligible(desc.id), false);
});

test('monitor: JSONL transition events are emitted', async () => {
  const desc = makeDesc('brain-log');
  const events = [];

  const monitor = new HealthMonitor({
    registry: [desc],
    intervalMs: 50,
    failThreshold: 2,
    onTransition: (ev) => events.push(ev),
    getAdapter: () => ({ probe: async () => ({ ok: true }) }),
  });
  monitor.start();
  await sleep(300);
  monitor.stop();

  assert.ok(events.length > 0, 'must emit at least one JSONL event');
  for (const ev of events) {
    assert.equal(ev.type, 'health');
    assert.ok(ev.ts, 'event must have ts');
    assert.ok(ev.provider, 'event must have provider');
    assert.ok(ev.to, 'event must have to state');
  }
});
