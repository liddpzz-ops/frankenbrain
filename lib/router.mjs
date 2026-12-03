// lib/router.mjs — chat-completions endpoint logic, failover loop,
// OpenAI response building, JSONL route log appender.

import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getAdapter } from './adapters.mjs';
import { keyStatus } from './config.mjs';

const LOG_DIR = path.resolve(process.env.LOG_DIR || 'logs');
const LOG_FILE = path.join(LOG_DIR, 'routing.jsonl');
const CHAT_TIMEOUT_MS = 20000;

let logDirReady = null;
function ensureLogDir() {
  if (!logDirReady) {
    logDirReady = mkdir(LOG_DIR, { recursive: true }).catch((err) => {
      process.stderr.write(`[frankenbrain:router] cannot create log dir: ${err.message}\n`);
      logDirReady = null; // retry next append
    });
  }
  return logDirReady;
}

/** In-memory ring buffer of recent log events (for the dashboard API). */
const ringBuffer = [];
const RING_MAX = 500;
let onLogSink = null;

/** Server registers a sink so /api/routing-log can serve in-memory lines. */
export function setLogSink(fn) {
  onLogSink = fn;
}

function pushToRing(event) {
  ringBuffer.unshift(event); // newest first
  if (ringBuffer.length > RING_MAX) ringBuffer.length = RING_MAX;
}

/**
 * Append one event to logs/routing.jsonl (compact single-line JSON).
 * Also pushes to the in-memory ring buffer and calls the registered sink.
 * Never throws.
 */
export async function routeLog(event) {
  const line = JSON.stringify(event);
  await ensureLogDir();
  try {
    await appendFile(LOG_FILE, line + '\n');
  } catch (err) {
    process.stderr.write(`[frankenbrain:router] log append failed: ${err.message}\n`);
  }
  const ev = { ...event };
  pushToRing(ev);
  if (onLogSink) {
    try { onLogSink(ev); } catch { /* sink must not break logging */ }
  }
}

/** Read the in-memory ring buffer (newest first), capped at limit. */
export function getRecentLog(limit = 50) {
  return ringBuffer.slice(0, Math.max(1, Math.min(limit, RING_MAX)));
}

// ---------------------------------------------------------------------------

function nowIso() {
  return new Date().toISOString();
}

/**
 * Build the candidate walk list: registry order (already priority-ascending),
 * annotated with skip-reasons for ineligible providers.
 */
export function buildCandidates(registry, monitor) {
  const candidates = [];
  for (const desc of registry) {
    const rec = monitor ? monitor.states.get(desc.id) : null;
    let skipReason = null;
    if (rec && rec.killed) skipReason = 'killed';
    else if (rec && rec.state === 'no-key') skipReason = 'no-key';
    else if (rec && rec.state === 'unhealthy') skipReason = 'unhealthy';
    candidates.push({ desc, skipReason });
  }
  return candidates;
}

/**
 * Handle a (validated) chat-completions request.
 * Runs the failover loop and returns a complete result object; the server
 * is the only place that writes to the client socket.
 *
 * @param {object} body - parsed OpenAI-shaped request body
 * @param {object} ctx - { registry, monitor, requestId }
 * @returns {Promise<{ status: 200, body: object } | { status: 502, body: object }>}
 */
export async function handleChat(body, ctx) {
  const { registry, monitor } = ctx;
  const requestId = ctx.requestId || crypto.randomUUID();
  const messages = body.messages;
  const temperature = body.temperature;

  const candidates = buildCandidates(registry, monitor);
  let attempted = 0; // how many providers we actually called
  let blocked = false; // a higher-priority candidate was skipped or failed
  const failures = [];

  for (const { desc, skipReason } of candidates) {
    const model = pickModel(desc, body.model);

    if (skipReason) {
      blocked = true;
      await routeLog({
        type: 'route',
        ts: nowIso(),
        request: requestId,
        provider: desc.id,
        model,
        reason: skipReason,
        outcome: 'skipped',
        latencyMs: 0,
      });
      continue;
    }

    const reason = (attempted === 0 && !blocked) ? 'first-choice' : 'failover';
    blocked = true;
    const adapter = getAdapter(desc.kind);
    if (!adapter) {
      await routeLog({
        type: 'route', ts: nowIso(), request: requestId, provider: desc.id,
        model, reason, outcome: 'no-adapter', latencyMs: 0,
      });
      failures.push({ provider: desc.id, outcome: 'no-adapter' });
      attempted += 1;
      continue;
    }

    const ks = keyStatus(desc);
    if (ks === 'missing') {
      await routeLog({
        type: 'route', ts: nowIso(), request: requestId, provider: desc.id,
        model, reason, outcome: 'no-key', latencyMs: 0,
      });
      failures.push({ provider: desc.id, outcome: 'no-key' });
      attempted += 1;
      continue;
    }

    const apiKey = ks === 'keyless' ? undefined : process.env[desc.apiKeyEnv];
    const start = Date.now();
    let result;
    try {
      result = await adapter.chat(
        { desc, apiKey, timeoutMs: CHAT_TIMEOUT_MS },
        { model, messages, temperature },
      );
    } catch (err) {
      // The adapter boundary normally prevents this; belt-and-braces.
      result = { ok: false, status: 500, message: String(err && err.message).slice(0, 200) };
    }
    const latencyMs = Date.now() - start;
    attempted += 1;

    if (result && result.ok) {
      await routeLog({
        type: 'route', ts: nowIso(), request: requestId, provider: desc.id,
        model, reason, outcome: 'success', latencyMs,
      });
      return { status: 200, body: buildOpenAIResponse(result, model, requestId) };
    }

    await routeLog({
      type: 'route', ts: nowIso(), request: requestId, provider: desc.id,
      model, reason, outcome: result && result.status ? `error-${result.status}` : 'error',
      latencyMs,
    });
    failures.push({ provider: desc.id, outcome: result && result.status, message: result && result.message });
  }

  // Every candidate failed or was skipped.
  await routeLog({
    type: 'route',
    ts: nowIso(),
    request: requestId,
    provider: null,
    model: body.model || null,
    reason: 'all-providers-failed',
    outcome: 'all-providers-failed',
    latencyMs: 0,
  });

  return {
    status: 502,
    body: openAIError(
      'All providers failed. Every brain in the registry is down or killed.',
      'server_error',
    ),
  };
}

/** Requested model if the provider exposes it, else its preferred (first) model. */
function pickModel(desc, requestedModel) {
  if (requestedModel && desc.models.includes(requestedModel)) return requestedModel;
  return desc.models[0];
}

/** Build the OpenAI-shaped success response from a normalized adapter result. */
export function buildOpenAIResponse(result, model, requestId) {
  return {
    id: `chatcmpl-${(requestId || crypto.randomUUID()).replace(/-/g, '').slice(0, 24)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: result.content },
        finish_reason: 'stop',
      },
    ],
    usage: result.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

/** Build an OpenAI-shaped error object. */
export function openAIError(message, type = 'invalid_request_error') {
  return { error: { message, type } };
}
