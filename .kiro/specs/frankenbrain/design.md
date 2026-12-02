# FrankenBrain — Design

## Architecture

One process, one `node:http` server, no framework:

```
                    ┌────────────────────────────────────────────┐
 client ──POST──▶   │ server.mjs                                 │
 /v1/chat/          │  - request body validation                 │
 completions        │  - static file serving for public/          │
                    │  - /api/brains, /api/routing-log, /api/kill │
                    └──────┬──────────────────────┬──────────────┘
                           │                      │
                    ┌──────▼──────┐         ┌──────▼───────┐
                    │ router.mjs  │         │ health.mjs   │
                    │ failover    │◀─reads──│ state machine│
                    │ loop, model │         │ interval     │
                    │ selection   │         │ probe cycle  │
                    └──────┬──────┘         └──────┬───────┘
                           │ calls                │ probes
                    ┌──────▼────────────────────────▼───────┐
                    │ adapters.mjs (openai | bivia | demo)  │
                    └──────┬───────────────────────────────┘
                           │ fetch (openai, bivia) / in-process (demo)
                     external providers

  config.mjs ── providers.json + env vars ──▶ provider contexts
  router.mjs ── every attempt ──▶ logs/routing.jsonl (JSONL appender)
```

Components:

- **`lib/config.mjs`** — `loadRegistry()` reads `providers.json` (or the
  built-in default: DemoBrain only), validates entries (skip + warn on
  malformed), and returns frozen provider descriptors. `resolveKey(desc)`
  reads `process.env[desc.apiKeyEnv]` at call time; returns `undefined`
  when unset or `apiKeyEnv` is null.
- **`lib/adapters.mjs`** — adapter map keyed by `kind`. Each adapter owns
  URL building, auth scheme, body translation, and its own probe.
- **`lib/health.mjs`** — a `HealthMonitor` class holding per-provider
  state, running probes on an interval, enforcing the failure threshold,
  and exposing `getStates()`, `isEligible(id)`, `setKilled(id, boolean)`.
- **`lib/router.mjs`** — `handleChat(body, ctx)` runs the failover loop and
  builds the OpenAI response; `routeLog(event)` appends to the JSONL.
- **`server.mjs`** — wiring: load config, create monitor, create router,
  start `http.createServer`, route URLs, serve `public/`.

## Data flow of a chat request

1. `server.mjs` receives `POST /v1/chat/completions`. It reads and
   JSON-parses the body (limit 1 MB). Parse failure → OpenAI-shaped 400.
2. Validation: `messages` must be a non-empty array of
   `{role, content}`. Failures → 400 `{ error: { message, type } }`.
   A request id (`crypto.randomUUID()`) is assigned here and threaded
   through everything logged for this request.
3. `router.handleChat` builds the candidate list: registry sorted by
   ascending `priority`, filtered to states eligible for routing
   (`healthy`, `probing`, or `killed=false` healthy at request time —
   concretely: `healthy` or `probing`, and not `killed`, `no-key`,
   `unhealthy`). DemoBrain is the last entry by construction.
4. For each candidate, in order:
   a. Pick the model: requested `model` if the provider's `models` includes
      it, else the provider's first model.
   b. Call `adapter.chat(ctx, { model, messages })` with a per-provider
      timeout (default 20s, AbortController).
   c. Log a `route` line: timestamp, request id, provider id, model,
      reason (`first-choice` for the first tried, `failover` afterwards),
      outcome, latency ms.
   d. On success: build the OpenAI response object (`id`
      `chatcmpl-<random>`, `created` epoch seconds, `model` = provider
      model, `choices`, `usage` from the adapter), return 200. No further
      providers are called.
   e. On failure (`{ ok: false, ... }` or thrown, which the adapter
      boundary converts): record the failure, continue to the next
      candidate. The client has received nothing so far — the response is
      only written after a success or after all candidates fail.
5. If all candidates failed (only possible if DemoBrain is also killed or
   erroring): 502 OpenAI-shaped error, and the log carries the final
   `all-providers-failed` outcome.

The failover invariant (nothing written to the client before a success)
is guaranteed by buffering: the router returns a complete result object,
and `server.mjs` is the only place that writes to the socket.

## Health state machine

Per provider, `HealthMonitor` keeps
`{ state, consecutiveFails, lastLatencyMs, lastCheckedAt, killed }`:

```
            ┌──────────┐  probe ok   ┌─────────┐
   start ──▶│ probing  │────────────▶│ healthy │◀──────┐
            └────┬─────┘             └────┬────┘       │ probe ok
                 │ probe fail (x2)        │ probe fail  │
                 ▼                        ▼             │
            ┌──────────┐  probe ok  ┌────────────┐     │
            │unhealthy │───────────▶| (healthy)  │─────┘
            └──────────┘            └────────────┘

  any state ── apiKeyEnv unset ──▶ no-key (probes skipped; re-checked each
                                  cycle so exporting the var revives it)
  any state ── dashboard kill ──▶ killed (probes skipped; traffic skipped)
  killed   ── dashboard revive ─▶ probing (DemoBrain: healthy immediately)
```

Rules:

- Probes run on `HEALTH_INTERVAL_MS` (default 15000), staggered per
  provider, each with its own timeout (default 5000). One provider's
  hanging probe never delays another (Promise + per-probe timer).
- A provider needs `HEALTH_FAIL_THRESHOLD` (default 2) consecutive probe
  failures to go `unhealthy`; one success clears the counter.
- `no-key` and `killed` are operator/demo states: they short-circuit
  routing eligibility, and the monitor keeps polling the env var so both
  recover automatically (revive button / `export`).
- Health transitions append `{"type":"health", ...}` lines to the JSONL.

## Adapter interface

```js
// adapters.mjs exports: getAdapter(kind) -> adapter | undefined
// An adapter is a plain object:

export const openaiAdapter = {
  kind: 'openai',
  // ctx: { desc, apiKey, timeoutMs }   (desc = frozen registry entry)
  async chat(ctx, { model, messages, temperature }) {
    // fetch(`${ctx.desc.baseUrl}/chat/completions`, {
    //   method: 'POST',
    //   headers: { 'content-type': 'application/json',
    //              authorization: `Bearer ${ctx.apiKey}` },
    //   body: JSON.stringify({ model, messages, temperature }),
    //   signal: AbortSignal.timeout(ctx.timeoutMs),
    // })
    // -> { ok: true, content, usage }  |  { ok: false, status, message }
  },
  async probe(ctx) {
    // GET the model list; 2xx => true. 401 => false with 'no-key' hint.
  },
};

export const biviaAdapter = { /* same shape, translated bodies, own auth scheme */ };
export const demoAdapter  = { /* chat: in-process, deterministic reply;
                                 probe: resolves true unless killed */ };
```

Contract rules (enforced by the router, trusted from adapters):

- Adapters **return** `{ ok: false, status, message }`; the adapter boundary
  (a wrapper in `adapters.mjs` around every adapter call) converts any
  throw into that shape so the router never sees an exception.
- `message` is log-safe: no keys, no Authorization values, no response
  dumps (truncate to ~200 chars).
- The router maps the normalized `{ content, usage }` to the OpenAI
  response; adapters never see or build the client contract.
- Adding a kind = one new adapter object + one line in the map; the router
  and health checker are untouched.

## Dashboard data API

- `GET /api/brains` — array of `{ id, label, kind, state, models,
  lastLatencyMs, lastCheckedAt, killed, priority }`, derived from monitor +
  registry.
- `POST /api/brains/:id/kill` and `POST /api/brains/:id/revive` — toggles
  the `killed` flag; affects routing eligibility immediately (the router
  reads the flag at candidate-list build time).
- `GET /api/routing-log?limit=50` — last N parsed lines of
  `logs/routing.jsonl` (kept in memory as a ring buffer, newest first).

## Security notes

- Bind `127.0.0.1` unless `HOST` is set. No gateway auth (non-goal), so
  localhost-only is the protection.
- JSONL contains metadata only; the request body and message content never
  reach the log.
- Env keys are read per call, never cached to disk, never echoed.
