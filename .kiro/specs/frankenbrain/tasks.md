# FrankenBrain — Tasks

Ordered build sequence: registry+config → router → adapters → health
checker → server endpoints → dashboard → CLI → smoke tests. Each task is
done when its "Done when" condition holds and no earlier checkbox regressed.

## 1. Registry + config

- [x] 1.1 Create `providers.example.json` with the schema from
      `provider-onboarding.md`: one `openai` example (env var
      `OPENAI_API_KEY`), one `bivia` example (env var `BIVIA_API_KEY`),
      one `demo` entry (DemoBrain, `apiKeyEnv: null`), priorities 1/2/99.
- [x] 1.2 Implement `lib/config.mjs`: `loadRegistry()` reads
      `providers.json`, falls back to the built-in default registry
      (DemoBrain only) with a warning, validates required fields
      (id, baseUrl, apiKeyEnv, models, priority, kind), skips and warns on
      malformed entries, checks unique id/priority, returns frozen
      descriptors sorted by priority.
- [x] 1.3 Implement `resolveKey(desc)` in `lib/config.mjs`: reads
      `process.env[desc.apiKeyEnv]` at call time; returns `undefined` for
      unset vars and `apiKeyEnv: null`. Export a `keyStatus(desc)` helper
      (`'present' | 'missing' | 'keyless'`) the health monitor can use.
- [x] 1.4 Done when: `node -e` importing `lib/config.mjs` with and without
      `providers.json` present returns a valid sorted registry, and
      malformed entries are skipped with a stderr warning.

## 2. Router

- [x] 2.1 Implement the JSONL appender in `lib/router.mjs`
      (`routeLog(event)`): compact one-line JSON with timestamp, appended
      to `logs/routing.jsonl` via `fs.appendFile`, mkdir on boot.
- [x] 2.2 Implement candidate-list building: registry filtered by monitor
      eligibility (`healthy`/`probing`, not `killed`/`no-key`/`unhealthy`),
      priority-ascending, DemoBrain last by construction.
- [x] 2.3 Implement the failover loop: for each candidate, select the
      model (requested if in the provider's `models`, else its first),
      call the adapter with `AbortSignal.timeout`, log a `route` line per
      attempt (`reason: first-choice | failover`), stop at first success.
- [x] 2.4 Implement response building: OpenAI-shaped 200 object
      (`id: chatcmpl-…`, `created`, `model`, `choices`, `usage`) from the
      adapter's normalized result.
- [x] 2.5 Implement the all-failed path: 502 with an OpenAI-shaped error
      object, final log line `outcome: all-providers-failed`.
- [x] 2.6 Done when: against stub adapters the loop tries in priority
      order, logs each attempt, returns on first success, and produces the
      correct 502 only when every stub fails.

## 3. Adapters

- [x] 3.1 Implement the adapter boundary wrapper: converts throws to
      `{ ok: false, status, message }`, truncates messages to 200 chars,
      redacts anything matching a key-shaped value.
- [x] 3.2 Implement `openaiAdapter`: `chat` POSTs
      `${baseUrl}/chat/completions` with `Authorization: Bearer`,
      `content-type: application/json`, translate response to
      `{ content, usage }`; `probe` GETs the model list (2xx ⇒ alive).
      Missing key ⇒ `{ ok: false, reason: 'no-key' }` without network.
- [x] 3.3 Implement `biviaAdapter`: same interface; per Bivia's docs
      translate the OpenAI request body to Bivia's shape and their auth
      scheme (e.g. `X-Api-Key` header), and map their response back to
      `{ content, usage }`; `probe` uses their cheapest endpoint.
- [x] 3.4 Implement `demoAdapter`: `chat` returns a deterministic
      plausible assistant reply derived from the last user message, with
      100–400 ms artificial latency and fake usage; `probe` resolves
      `true` (health monitor applies the `killed` check).
- [x] 3.5 Register all three in the adapter map keyed by `kind`.
- [x] 3.6 Done when: each adapter unit-checked with a stubbed `fetch`
      (mock via injected fetcher or local test server) — success,
      non-2xx, timeout, missing-key all return the correct shape.

## 4. Health checker

- [x] 4.1 Implement `HealthMonitor` in `lib/health.mjs`: per-provider
      record `{ state, consecutiveFails, lastLatencyMs, lastCheckedAt,
      killed }`, `start()`/`stop()` of the interval
      (`HEALTH_INTERVAL_MS`, default 15000), staggered per-provider
      probes with 5s timeouts so one hang never delays others.
- [x] 4.2 Implement transitions: 2 consecutive failures ⇒ `unhealthy`;
      one success ⇒ `healthy` and counter reset; env key missing ⇒
      `no-key` (re-checked each cycle, auto-recovers on export); kill
      flag ⇒ `killed`, probes skipped; revive ⇒ `probing` (demo: straight
      to `healthy`).
- [x] 4.3 Log every transition as a `{"type":"health", ...}` JSONL line.
- [x] 4.4 Expose `getStates()`, `isEligible(id)`, `setKilled(id, bool)`
      for the router and the API endpoints.
- [x] 4.5 Done when: a script driving the monitor with fake adapters shows
      probe-fail ×2 → `unhealthy`, success → `healthy`, unset key →
      `no-key`, and the JSONL lines exist.

## 5. Server endpoints

- [x] 5.1 Implement `server.mjs`: `http.createServer`, bind
      `HOST || 127.0.0.1`, `PORT || 8000`, wire config + monitor + router,
      start the health interval, graceful SIGINT shutdown.
- [x] 5.2 `POST /v1/chat/completions`: 1 MB body cap, JSON parse, validate
      `messages` (400 OpenAI-shaped on bad input), hand to the router,
      write the buffered result only once (failover invariant).
- [x] 5.3 `GET /v1/models`: union of models across the registry
      (OpenAI list shape).
- [x] 5.4 `GET /api/brains`, `POST /api/brains/:id/kill`,
      `POST /api/brains/:id/revive`, `GET /api/routing-log?limit=`
      (in-memory ring buffer, newest first).
- [x] 5.5 Static serving of `public/` (index.html plus assets, correct
      content types, no traversal).
- [x] 5.6 Done when: curl round-trip against DemoBrain returns a 200
      OpenAI-shaped body; bad body returns 400; unknown route returns 404.

## 6. Dashboard

- [x] 6.1 `public/index.html` + CSS: Frankenstein-lab theme, dark lab,
      brain cards on a shelf, no external assets.
- [x] 6.2 Brain cards driven by `GET /api/brains` (3s poll): id, label,
      kind, state (color-coded: green healthy, red killed, grey no-key,
      amber probing), current model, last latency, last checked.
- [x] 6.3 Kill switch per brain as a real accessible `<button>`
      ("KILL THIS BRAIN" / "REVIVE"), calling the kill/revive endpoints;
      DemoBrain always gets a revive so the demo can't be bricked.
- [x] 6.4 Death/failover flash animation on state change and on new
      `failover` lines in the routing-log panel (`GET /api/routing-log`,
      3s poll, last 50).
- [x] 6.5 Done when: with the server running offline (no keys), the
      dashboard shows DemoBrain alive, killing it reflects within one
      poll, and chat requests route through it again after revive.

## 7. CLI

- [x] 7.1 Create `cli.mjs` with subcommands `add`, `list`, `check`
      (stdlib only, manual flag parsing).
- [x] 7.2 `add <id> --kind --base-url --api-key-env --models --priority`:
      validates (unique id, known kind, unique priority, non-empty
      models, env-var-looking name), appends to `providers.json`
      (create if absent, 2-space JSON, existing entries preserved);
      invalid input exits non-zero without writing.
- [x] 7.3 On success, print the onboarding checklist (probe, real call,
      quota note) from `provider-onboarding.md`.
- [x] 7.4 `list`: read-only table (id, kind, priority, env var, model
      count). `check <id>`: one immediate probe, prints state.
- [x] 7.5 Done when: add → restart server → dashboard shows the brain;
      duplicate id rejected; list reflects the file.

## 8. Smoke tests

- [x] 8.1 `test/` with `node:test`: spawn `server.mjs` on an ephemeral
      port; offline-only fixtures (no network, no keys).
- [x] 8.2 Chat round-trip via DemoBrain: 200, OpenAI shape, usage present.
- [x] 8.3 Validation: missing/empty `messages` ⇒ 400 OpenAI-shaped error.
- [x] 8.4 Failover: with two demo-type stubs (first killed/failing,
      second alive), request succeeds via the second and the JSONL records
      a `failover` line.
- [x] 8.5 All-fail: kill every provider ⇒ 502 OpenAI-shaped error, final
      `all-providers-failed` log line.
- [x] 8.6 Kill/revive API: POST kill, poll `/api/brains` shows `killed`,
      revive restores eligibility.
- [x] 8.7 Secrets: grep the JSONL and dashboard output for the words
      "Bearer" and any env var value — assert absent.
- [x] 8.8 Done when: `node --test test/` passes green on a machine with
      no network access.

## Definition of done (whole project)

All boxes above checked, plus: `node server.mjs` works with zero keys and
no internet (DemoBrain chat + full dashboard + kill switch), the routing
log proves the failover story, and the repo contains no key values and no
`node_modules`.
