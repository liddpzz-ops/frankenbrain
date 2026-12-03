#!/usr/bin/env node
// server.mjs — entry point: loads config, starts http server.
// Binds HOST || 127.0.0.1, PORT || 8000. Serves the OpenAI-compatible
// gateway, the JSON data API, and the dashboard from public/.

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { loadRegistry } from './lib/config.mjs';
import { HealthMonitor } from './lib/health.mjs';
import { handleChat, routeLog, openAIError, getRecentLog } from './lib/router.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const BODY_LIMIT = 1024 * 1024; // 1 MB

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 8000;

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const registry = await loadRegistry();

const monitor = new HealthMonitor({
  registry,
  onTransition: (event) => { routeLog(event); },
});

const routerCtx = { registry, monitor };

const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (err) {
    process.stderr.write(`[frankenbrain:server] unhandled: ${err && err.stack}\n`);
    if (!res.headersSent) {
      sendJSON(res, 500, openAIError('Internal gateway error.', 'server_error'));
    } else {
      res.end();
    }
  }
});

// ---------------------------------------------------------------------------
// Router (URL dispatch)
// ---------------------------------------------------------------------------

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'POST' && pathname === '/v1/chat/completions') {
    return chatCompletions(req, res);
  }
  if (req.method === 'GET' && pathname === '/v1/models') {
    return listModels(res);
  }
  if (req.method === 'GET' && pathname === '/api/brains') {
    return listBrains(res);
  }
  const killMatch = pathname.match(/^\/api\/brains\/([a-z0-9-]+)\/(kill|revive)$/);
  if (req.method === 'POST' && killMatch) {
    return toggleBrain(res, killMatch[1], killMatch[2] === 'kill');
  }
  if (req.method === 'GET' && pathname === '/api/routing-log') {
    return routingLog(res, url);
  }
  if (req.method === 'GET' && (pathname === '/' || pathname.startsWith('/api'))) {
    if (pathname === '/' || pathname === '/index.html') return serveStatic('index.html', res);
    return sendJSON(res, 404, openAIError('Not found.', 'not_found'));
  }
  if (req.method === 'GET') {
    return serveStatic(pathname, res);
  }
  return sendJSON(res, 404, openAIError('Not found.', 'not_found'));
}

// ---------------------------------------------------------------------------
// POST /v1/chat/completions
// ---------------------------------------------------------------------------

async function chatCompletions(req, res) {
  const requestId = crypto.randomUUID();

  let raw;
  try {
    raw = await readBody(req, BODY_LIMIT);
  } catch (err) {
    return sendJSON(res, err.limitExceeded ? 413 : 400,
      openAIError(err.limitExceeded ? 'Request body too large.' : 'Could not read request body.', 'invalid_request_error'));
  }

  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return sendJSON(res, 400, openAIError('Invalid JSON in request body.', 'invalid_request_error'));
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJSON(res, 400, openAIError('Request body must be a JSON object.', 'invalid_request_error'));
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return sendJSON(res, 400, openAIError('"messages" is required and must be a non-empty array.', 'invalid_request_error'));
  }
  for (const m of body.messages) {
    if (!m || typeof m !== 'object' || typeof m.role !== 'string' ||
        !(typeof m.content === 'string' || m.content === null || Array.isArray(m.content))) {
      return sendJSON(res, 400, openAIError('Each message must be an object with "role" and "content".', 'invalid_request_error'));
    }
  }

  const result = await handleChat(body, { ...routerCtx, requestId });
  sendJSON(res, result.status, result.body);
}

// ---------------------------------------------------------------------------
// GET /v1/models — union of models across the registry
// ---------------------------------------------------------------------------

function listModels(res) {
  const seen = new Map();
  for (const desc of registry) {
    for (const m of desc.models) seen.set(m, (seen.get(m) || 0) + 1);
  }
  sendJSON(res, 200, {
    object: 'list',
    data: [...seen.keys()].map((id) => ({
      id,
      object: 'model',
      owned_by: 'frankenbrain',
    })),
  });
}

// ---------------------------------------------------------------------------
// GET /api/brains
// ---------------------------------------------------------------------------

function listBrains(res) {
  const states = new Map(monitor.getStates().map((s) => [s.id, s]));
  const brains = registry.map((desc) => {
    const s = states.get(desc.id) || {};
    return {
      id: desc.id,
      label: desc.label || desc.id,
      kind: desc.kind,
      state: s.state || 'unknown',
      models: desc.models,
      currentModel: desc.models[0],
      lastLatencyMs: s.lastLatencyMs ?? null,
      lastCheckedAt: s.lastCheckedAt ?? null,
      killed: !!s.killed,
      priority: desc.priority,
    };
  });
  sendJSON(res, 200, { brains, ts: new Date().toISOString() });
}

// ---------------------------------------------------------------------------
// POST /api/brains/:id/kill | /revive
// ---------------------------------------------------------------------------

function toggleBrain(res, id, kill) {
  if (!monitor.states.has(id)) {
    return sendJSON(res, 404, openAIError(`Unknown brain "${id}".`, 'not_found'));
  }
  const state = monitor.setKilled(id, kill);
  sendJSON(res, 200, { id, killed: kill, state });
}

// ---------------------------------------------------------------------------
// GET /api/routing-log?limit=N
// ---------------------------------------------------------------------------

function routingLog(res, url) {
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 500));
  sendJSON(res, 200, { events: getRecentLog(limit) });
}

// ---------------------------------------------------------------------------
// Static serving of public/
// ---------------------------------------------------------------------------

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function serveStatic(pathname, res) {
  const rel = pathname.replace(/^\/+/, '');
  if (!rel) return serveStatic('index.html', res);

  const target = path.resolve(PUBLIC_DIR, rel);
  // No traversal outside public/.
  if (!target.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJSON(res, 404, openAIError('Not found.', 'not_found'));
  }

  let info;
  try {
    info = await stat(target);
    if (info.isDirectory()) {
      const idx = path.join(target, 'index.html');
      await stat(idx);
      return sendFile(idx, res);
    }
  } catch {
    return sendJSON(res, 404, openAIError('Not found.', 'not_found'));
  }
  return sendFile(target, res);
}

async function sendFile(filePath, res) {
  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch {
    sendJSON(res, 404, openAIError('Not found.', 'not_found'));
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('body too large');
        err.limitExceeded = true;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJSON(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  res.end(data);
}

// ---------------------------------------------------------------------------
// Start / graceful shutdown
// ---------------------------------------------------------------------------

server.listen(PORT, HOST, () => {
  const addr = server.address();
  process.stdout.write(`[frankenbrain] listening on http://${addr.address}:${addr.port}\n`);
  process.stdout.write(`[frankenbrain] ${registry.length} brain(s) on the shelf: ${registry.map((d) => d.id).join(', ')}\n`);
  monitor.start();
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stdout.write(`\n[frankenbrain] ${signal} received, shutting down…\n`);
  monitor.stop();
  server.close(() => {
    process.stdout.write('[frankenbrain] closed.\n');
    process.exit(0);
  });
  // Force exit if connections linger.
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

export { server, monitor, registry };
