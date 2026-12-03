// FrankenBrain dashboard client. Vanilla JS, no external assets, offline.
// Polls /api/brains and /api/routing-log every 3s.

'use strict';

const POLL_MS = 3000;
const brainShelf = document.getElementById('brain-shelf');
const logBody = document.getElementById('routing-log-body');
const gatewayStatus = document.getElementById('gateway-status');
const footerModels = document.getElementById('footer-models');

// Track previous states so we can flash on changes.
const prevStates = new Map(); // id -> state
let firstBrainsLoad = true;

// ---------------------------------------------------------------------------
// Brain shelf
// ---------------------------------------------------------------------------

async function fetchBrains() {
  const res = await fetch('/api/brains', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return data.brains || [];
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const sec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (sec < 2) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  return `${Math.floor(sec / 3600)}h ago`;
}

function createBrainCard(brain) {
  const card = document.createElement('article');
  card.className = 'brain-card';
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', `${brain.label}, ${brain.state}`);

  const stateBlock = `
    <div class="brain-state state-${brain.state}">
      <span class="state-dot" aria-hidden="true"></span>
      <span class="state-text">${brain.state}</span>
    </div>`;

  card.innerHTML = `
    <div class="brain-title">
      <span class="brain-id">${escapeHtml(brain.id)}</span>
      <span class="brain-kind">${escapeHtml(brain.kind)}</span>
    </div>
    <div class="brain-label">${escapeHtml(brain.label || brain.id)}</div>
    ${stateBlock}
    <dl class="brain-meta">
      <dt>Model</dt><dd class="brain-model">${escapeHtml(brain.currentModel || '?')}</dd>
      <dt>Latency</dt><dd>${brain.lastLatencyMs !== null && brain.lastLatencyMs !== undefined ? brain.lastLatencyMs + ' ms' : '—'}</dd>
      <dt>Checked</dt><dd>${timeAgo(brain.lastCheckedAt)}</dd>
      <dt>Priority</dt><dd>${brain.priority}</dd>
    </dl>
    <div class="brain-actions"></div>
  `;

  const actions = card.querySelector('.brain-actions');
  actions.appendChild(createToggleButton(brain));
  return card;
}

function createToggleButton(brain) {
  const btn = document.createElement('button');
  const killed = !!brain.killed || brain.state === 'killed';
  btn.type = 'button';
  btn.className = killed ? 'revive-btn' : 'kill-btn';
  btn.textContent = killed ? '⚡ REVIVE' : '💀 KILL THIS BRAIN';
  btn.setAttribute('aria-pressed', killed ? 'true' : 'false');
  btn.addEventListener('click', () => toggleBrain(brain.id, killed));
  return btn;
}

async function toggleBrain(id, killed) {
  const action = killed ? 'revive' : 'kill';
  try {
    const res = await fetch(`/api/brains/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
    });
    if (!res.ok) {
      console.error(`${action} failed: HTTP ${res.status}`);
      return;
    }
    // Immediate refresh for snappy UI.
    await refreshBrains();
  } catch (err) {
    console.error(`${action} request failed:`, err);
  }
}

async function refreshBrains() {
  let brains;
  try {
    brains = await fetchBrains();
  } catch (err) {
    gatewayStatus.textContent = 'Lab offline — is the server running?';
    return;
  }

  const anyAlive = brains.some((b) => b.state === 'healthy');
  gatewayStatus.textContent = anyAlive
    ? `Lab operational — ${brains.filter((b) => b.state === 'healthy').length}/${brains.length} brains alive`
    : '⚠ All brains dead!';

  brainShelf.innerHTML = '';
  for (const brain of brains) {
    const card = createBrainCard(brain);

    // Flash on state change (not on first load).
    const prev = prevStates.get(brain.id);
    if (!firstBrainsLoad && prev && prev !== brain.state) {
      const died = ['killed', 'unhealthy'].includes(brain.state);
      card.classList.add(died ? 'flash-died' : 'flash-alive');
    }
    prevStates.set(brain.id, brain.state);

    brainShelf.appendChild(card);
  }
  firstBrainsLoad = false;

  if (brains.length === 0) {
    brainShelf.innerHTML = '<p class="loading">No brains on the shelf.</p>';
  }
}

// ---------------------------------------------------------------------------
// Routing log
// ---------------------------------------------------------------------------

async function fetchRoutingLog() {
  const res = await fetch('/api/routing-log?limit=50', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return data.events || [];
}

function renderRoutingLog(events) {
  logBody.innerHTML = '';
  if (events.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td colspan="6" class="loading">No routing events yet.</td>';
    logBody.appendChild(tr);
    return;
  }

  let sawFailover = false;
  for (const ev of events) {
    if (ev.reason === 'failover') sawFailover = true;
    const tr = document.createElement('tr');
    const ts = ev.ts ? new Date(ev.ts).toLocaleTimeString() : '—';
    const outcome = ev.outcome || '—';
    tr.innerHTML = `
      <td>${escapeHtml(String(ts))}</td>
      <td>${escapeHtml(ev.provider || '—')}</td>
      <td>${escapeHtml(ev.model || '—')}</td>
      <td class="reason-${escapeHtml(String(ev.reason || '—'))}">${escapeHtml(String(ev.reason || '—'))}</td>
      <td class="outcome-${escapeHtml(String(outcome))}">${escapeHtml(String(outcome))}</td>
      <td>${ev.latencyMs !== undefined ? ev.latencyMs + 'ms' : '—'}</td>
    `;

    // Flash rows that show a failover event (death/failover animation).
    if (ev.reason === 'failover' || ev.outcome === 'all-providers-failed') {
      tr.classList.add('log-row-flash');
    }
    logBody.appendChild(tr);
  }

  if (sawFailover) {
    // Brief visual cue on the log panel that a failover happened.
    const table = document.getElementById('routing-log-table');
    table.classList.remove('log-row-flash');
  }
}

async function refreshRoutingLog() {
  try {
    const events = await fetchRoutingLog();
    renderRoutingLog(events);
  } catch (err) {
    // Table stays as-is; server may be restarting.
  }
}

// ---------------------------------------------------------------------------
// Models (footer info)
// ---------------------------------------------------------------------------

async function refreshModels() {
  try {
    const res = await fetch('/v1/models', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const ids = (data.data || []).map((m) => m.id);
    if (ids.length > 0) {
      footerModels.textContent = `Models: ${ids.join(', ')}`;
    }
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Utils
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

refreshBrains();
refreshRoutingLog();
refreshModels();

setInterval(() => {
  refreshBrains();
  refreshRoutingLog();
}, POLL_MS);
