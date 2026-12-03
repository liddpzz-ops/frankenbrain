// lib/health.mjs — periodic health checker, per-provider state machine.
// States: probing, healthy, unhealthy, no-key, killed.

import { keyStatus } from './config.mjs';
import { getAdapter as defaultGetAdapter } from './adapters.mjs';

const DEFAULT_INTERVAL_MS = 15000;
const DEFAULT_FAIL_THRESHOLD = 2;
const PROBE_TIMEOUT_MS = 5000;

function nowIso() {
  return new Date().toISOString();
}

/**
 * HealthMonitor
 *
 * @param {object} opts
 * @param {Array} opts.registry - frozen provider descriptors from loadRegistry()
 * @param {number} [opts.intervalMs] - probe interval (default 15000)
 * @param {number} [opts.failThreshold] - consecutive fails before unhealthy (default 2)
 * @param {(event: object) => void} [opts.onTransition] - callback for JSONL logging
 */
export class HealthMonitor {
  constructor({ registry, intervalMs, failThreshold, onTransition, getAdapter } = {}) {
    this.registry = registry || [];
    this.intervalMs = intervalMs || Number(process.env.HEALTH_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
    this.failThreshold = failThreshold || Number(process.env.HEALTH_FAIL_THRESHOLD) || DEFAULT_FAIL_THRESHOLD;
    this.onTransition = onTransition || null;
    this.getAdapter = getAdapter || defaultGetAdapter;
    this.intervalHandle = null;
    this.probing = false; // guard against overlapping cycles

    // Per-provider state, keyed by id.
    this.states = new Map();
    for (const desc of this.registry) {
      this.states.set(desc.id, {
        id: desc.id,
        state: 'probing',
        consecutiveFails: 0,
        lastLatencyMs: null,
        lastCheckedAt: null,
        killed: false,
      });
    }
  }

  /** Start the periodic probe cycle. Immediately runs the first cycle. */
  start() {
    if (this.intervalHandle) return;
    // Staggered first probes so one hang never delays others.
    this._runStaggeredCycle();
    this.intervalHandle = setInterval(() => this._runStaggeredCycle(), this.intervalMs);
  }

  stop() {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  /**
   * Runs one probe cycle, staggering providers so a hang never blocks others.
   */
  _runStaggeredCycle() {
    const providers = this.registry;
    providers.forEach((desc, i) => {
      setTimeout(() => {
        this._probeOne(desc).catch(() => {/* never throw */});
      }, i * 100); // 100ms stagger per provider
    });
  }

  /**
   * Probe one provider and apply state transitions.
   * Never throws.
   */
  async _probeOne(desc) {
    const rec = this.states.get(desc.id);
    if (!rec) return;

    // Operator states short-circuit, but env is re-checked for no-key recovery.
    if (rec.killed) {
      rec.lastCheckedAt = nowIso();
      return; // probes skipped
    }

    const ks = keyStatus(desc);
    if (ks === 'missing') {
      // env key missing -> no-key (unless already recorded, still re-checked each cycle)
      this._transition(desc.id, 'no-key', { reason: 'missing-env-key' });
      rec.lastCheckedAt = nowIso();
      return;
    }
    // keyStatus 'keyless' or 'present' -> run the probe

    const adapter = this.getAdapter(desc.kind);
    if (!adapter) {
      this._transition(desc.id, 'unhealthy', { reason: 'no-adapter' });
      rec.lastCheckedAt = nowIso();
      return;
    }

    const startTime = Date.now();
    let probeRes;
    try {
      probeRes = await adapter.probe({
        desc,
        apiKey: keyStatus(desc) === 'keyless' ? undefined : process.env[desc.apiKeyEnv],
        timeoutMs: PROBE_TIMEOUT_MS,
      });
    } catch (err) {
      probeRes = { ok: false, message: String(err && err.message) };
    }
    const latency = Date.now() - startTime;
    rec.lastLatencyMs = latency;
    rec.lastCheckedAt = nowIso();

    if (probeRes && probeRes.ok) {
      // One success clears the failure counter and restores healthy.
      rec.consecutiveFails = 0;
      if (rec.state !== 'healthy') this._transition(desc.id, 'healthy', { latency });
    } else {
      rec.consecutiveFails += 1;
      if (rec.consecutiveFails >= this.failThreshold && rec.state !== 'unhealthy') {
        this._transition(desc.id, 'unhealthy', {
          latency,
          consecutiveFails: rec.consecutiveFails,
          message: probeRes && probeRes.message,
        });
      }
    }
  }

  /**
   * Internal: apply a state transition and emit a JSONL health line.
   */
  _transition(id, newState, extra = {}) {
    const rec = this.states.get(id);
    if (!rec) return;
    const oldState = rec.state;
    rec.state = newState;
    if (newState === 'healthy') rec.consecutiveFails = 0;

    const event = {
      type: 'health',
      ts: nowIso(),
      provider: id,
      from: oldState,
      to: newState,
      ...extra,
    };
    if (this.onTransition) {
      try { this.onTransition(event); } catch { /* logging must never break the monitor */ }
    }
  }

  /** Snapshot of all states, registry order. */
  getStates() {
    return this.registry.map((d) => {
      const rec = this.states.get(d.id);
      return {
        id: d.id,
        state: rec ? rec.state : 'unknown',
        consecutiveFails: rec ? rec.consecutiveFails : null,
        lastLatencyMs: rec ? rec.lastLatencyMs : null,
        lastCheckedAt: rec ? rec.lastCheckedAt : null,
        killed: rec ? rec.killed : false,
      };
    });
  }

  /** Router eligibility: healthy or probing, not killed / no-key / unhealthy. */
  isEligible(id) {
    const rec = this.states.get(id);
    if (!rec) return false;
    if (rec.killed) return false;
    if (rec.state === 'no-key' || rec.state === 'unhealthy') return false;
    return rec.state === 'healthy' || rec.state === 'probing';
  }

  /** Set/clear the kill flag. Returns the effective state. */
  setKilled(id, killed) {
    const rec = this.states.get(id);
    if (!rec) return null;

    rec.killed = killed;
    if (killed) {
      this._transition(id, 'killed', { reason: 'dashboard-kill' });
    } else {
      // Revive: demo goes straight to healthy, real providers probe first.
      const desc = this.registry.find((d) => d.id === id);
      const ks = desc ? keyStatus(desc) : 'missing';
      if (ks === 'missing') {
        this._transition(id, 'no-key', { reason: 'missing-env-key' });
      } else if (desc && desc.kind === 'demo') {
        this._transition(id, 'healthy', { reason: 'revive-demo' });
      } else {
        this._transition(id, 'probing', { reason: 'revive' });
        // immediately re-probe
        const d = desc;
        setTimeout(() => this._probeOne(d).catch(() => {}), 10);
      }
    }
    return this.states.get(id).state;
  }
}
