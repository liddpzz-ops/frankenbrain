# FrankenBrain — Tech Steering

## Runtime

- Node.js **22 or newer**, ESM only. All source files use the `.mjs`
  extension; `package.json` (if present) sets `"type": "module"`, but
  explicit `.mjs` names make the module type obvious regardless.
- **Zero npm dependencies.** Only the Node standard library:
  - `node:http` — the gateway server and dashboard.
  - `node:fs/promises` — reading `providers.json`, appending the JSONL
    routing log.
  - `node:crypto` — any ids/tokens needed (e.g. request ids).
  - Global `fetch` — all outbound calls to real providers.
- No build step. `node server.mjs` runs the finished product.

## State and persistence

- Provider registry, health state, and in-flight request tracking are
  **in-memory** ( Maps in the process). Restarting resets state; that is
  acceptable for a demo gateway.
- Routing decisions (every attempt: timestamp, request id, chosen provider,
  why, outcome, latency) are appended to a **JSON-lines log file** at
  `logs/routing.jsonl`, one compact JSON object per line, fsync-free append
  via `fs.appendFile`. `logs/` is gitignored.
- Optional deep-dive per-request data may go in memory only and be exposed
  via the dashboard's API; the JSONL file is the durable record.

## File layout

```
server.mjs                 # entry point: loads config, starts http server
lib/router.mjs             # chat-completions endpoint logic, failover loop
lib/health.mjs             # periodic health checker, provider state machine
lib/adapters.mjs           # adapter interface + openai / bivia / demo adapters
lib/config.mjs             # registry loading + env-var key resolution
public/                    # dashboard: index.html, styles, small client JS
providers.example.json     # committed template; providers.json is gitignored
test/                      # smoke tests (node:test, node --test)
```

Conventions:

- Each `lib/*.mjs` module exports pure-ish functions and classes; the server
  wires them together. No module imports `server.mjs`.
- Configuration is read once at startup (registry) plus live via env at
  key-resolution time. Env vars named in the config are the ONLY source of
  API keys; if an env var is missing, that provider is registered but marked
  `no-key` (unhealthy, skipped in routing unless it's DemoBrain).
- Errors from provider calls are caught at the adapter boundary and
  normalized to `{ ok: false, status, message }`; the router decides retry.
- Tests use the built-in `node:test` runner and spawn the server on an
  ephemeral port. No test framework, no assertion library beyond
  `node:assert`.

## Dashboard

- Served from `public/` by the same `node:http` server (no static-file
  framework). Vanilla HTML/CSS/JS, no CDN dependencies — the dashboard must
  render offline. Frankenstein-lab theme: dark lab, green vital signs,
  brains on a shelf, an accessible "KILL THIS BRAIN" demo switch per brain.
- Dashboard data comes from JSON endpoints on the same server
  (e.g. `GET /api/brains`, `GET /api/routing-log`) — no separate frontend
  build.

## Security defaults

- Server binds `127.0.0.1` unless `HOST` env var says otherwise.
- Keys are read from env at call time, held in memory, and never written to
  logs or responses. Any `Authorization` header logging must redact.
- The JSONL log contains no request bodies or keys, only metadata.
