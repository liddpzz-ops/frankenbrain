# FrankenBrain — Requirements

## R1. Chat completions endpoint

**User story.** As a developer with OpenAI-shaped client code, I want to
point my client at FrankenBrain's `POST /v1/chat/completions` and get a
normal OpenAI chat-completions response, so I don't rewrite my app for each
free provider.

**Acceptance criteria.**

- AC1. `POST /v1/chat/completions` accepts an OpenAI-shaped body: `model`
  (optional), `messages` (required, array of `{role, content}`),
  `temperature` (optional, passed through when the provider supports it).
- AC2. With a healthy provider, the response is HTTP 200 with the OpenAI
  response object: `id`, `object: "chat.completion"`, `created`,
  `model` (the actual provider model used), `choices[0].message`
  (`role: "assistant"`, `content`), and `usage`.
- AC3. If `messages` is missing, empty, or malformed, the response is 400
  with an OpenAI-shaped error object `{ error: { message, type } }`.
- AC4. Unknown `model` values don't fail the request; the router substitutes
  the preferred model of the selected provider and reports it in
  `response.model`.
- AC5. `GET /v1/models` returns the union of models across registered
  providers (nice-to-have; the client contract above is the must-have).
- AC6. The endpoint never leaks provider error bodies, provider hostnames in
  error paths, or Authorization headers to the client.

## R2. Provider registry

**User story.** As the operator, I want to configure my collected free tiers
in one `providers.json` file, so adding or removing a brain needs no code
change.

**Acceptance criteria.**

- AC1. Registry is loaded at startup from `providers.json`; if the file is
  absent, the gateway still starts using the built-in default registry
  (DemoBrain only) and logs a warning.
- AC2. Each entry carries `id`, `baseUrl`, `apiKeyEnv`, `models`,
  `priority`, `kind` (`openai | bivia | demo`); entries missing required
  fields are skipped at load with a warning naming the entry.
- AC3. API keys are resolved from the env var named by `apiKeyEnv` at call
  time; the key value never appears in logs, the routing log, or responses.
- AC4. `providers.example.json` is committed as the schema reference and
  contains env-var names only.
- AC5. Changing the registry takes effect on server restart (hot reload is
  not required).

## R3. Health checks

**User story.** As the operator, I want the gateway to know which brains
are alive before a request arrives, so requests don't queue behind dead
providers.

**Acceptance criteria.**

- AC1. On startup and then on a fixed interval (default 15s, configurable
  via `HEALTH_INTERVAL_MS`), each provider is probed via its adapter's
  `probe()`.
- AC2. Each brain has a state: `probing`, `healthy`, `unhealthy`,
  `no-key` (env var missing), `killed` (dashboard kill switch, real
  providers only — DemoBrain can also be killed for the demo and revived).
- AC3. State transitions are logged to `logs/routing.jsonl` as
  `{"type":"health", ...}` lines.
- AC4. A provider that fails N consecutive probes (default 2) moves to
  `unhealthy`; one successful probe returns it to `healthy` (DemoBrain
  returns to healthy automatically when revived).
- AC5. Probe failures and timeouts (per-adapter timeout, default 5s) do not
  throw or block other probes.

## R4. Failover

**User story.** As a client, I want a dead provider to be invisible: my
request succeeds via the next healthy brain, so I never retry by hand.

**Acceptance criteria.**

- AC1. On each request, providers are tried in ascending `priority` order
  among states `healthy` (and `probing` counts as eligible for the first
  attempt window).
- AC2. If a provider call fails (network error, non-2xx, timeout,
  malformed provider response), the router retries with the next eligible
  provider; total client-visible latency is bounded by a per-provider
  timeout.
- AC3. When the first provider succeeds, no other provider is called.
- AC4. Every attempt (success or failure) is written to the routing log
  with: timestamp, request id, provider id, model, reason
  (`first-choice | failover | no-key | killed`), outcome, latency ms.
- AC5. If and only if every provider (including DemoBrain) failed, the
  client receives 502 with an OpenAI-shaped error; given DemoBrain, this
  should be unreachable in practice.
- AC6. Killing a provider via the dashboard immediately routes traffic away
  from it without a server restart.

## R5. Routing log

**User story.** As the operator, I want a durable record of every routing
decision, so I can prove the failover story to judges and debug which
provider is flaky.

**Acceptance criteria.**

- AC1. Every routing attempt and health transition appends one compact JSON
  line to `logs/routing.jsonl`.
- AC2. Lines are self-describing: `{"type":"route"|"health", ...}` with
  ISO-8601 timestamp, request id, provider id, model, reason, outcome,
  latency.
- AC3. No line contains API keys, full request bodies, or message content
  (metadata only).
- AC4. The dashboard can read the last N lines via `GET /api/routing-log`.

## R6. Dashboard with kill switch

**User story.** As a demo operator (e.g. a judge), I want a Frankenstein-lab
web page showing all brains with vital signs and a "KILL THIS BRAIN" switch,
so I can show failover live.

**Acceptance criteria.**

- AC1. Served at `/` from `public/` by the same server; works fully offline
  (no CDN, no external assets).
- AC2. Each registered brain appears as a card: id, label, kind, state,
  current model, last latency, last-checked time.
- AC3. Each real brain has a kill switch; toggling it sets state `killed`
  and traffic routes around it. Reviving returns it to `probing`/`healthy`.
  DemoBrain's switch exists and killing it succeeds too, but a "revive"
  action is always available so the demo can never be bricked.
- AC4. The page polls `GET /api/brains` (default every 3s) and updates in
  place; a flash animation marks the moment a brain dies or fails over.
- AC5. Recent routing-log events are visible in a panel, updated from
  `GET /api/routing-log`.
- AC6. The page uses accessible controls (real `<button>`s, keyboard
  operable) and honest state colors (green alive, red killed, grey no-key).

## R7. DemoBrain offline mode

**User story.** As a judge with zero API keys and possibly no internet, I
want to run the whole gateway and see real chat responses, so I can evaluate
it end to end.

**Acceptance criteria.**

- AC1. DemoBrain is registered by default with `kind: "demo"`, no network
  and no key; its `chat` returns a deterministic, plausible assistant reply
  (echoing/templating from the last user message) with a small artificial
  latency.
- AC2. With no other providers configured, a `POST /v1/chat/completions`
  round-trips via DemoBrain and returns a fully OpenAI-shaped 200.
- AC3. `probe()` for DemoBrain always resolves `healthy` (unless killed).
- AC4. DemoBrain is last in priority order; if any healthy real provider
  exists it is preferred, and DemoBrain is the guaranteed fallback.
- AC5. The offline story (start server, chat, dashboard, kill switch) works
  with the network interface blocked.

## R8. Add-provider CLI

**User story.** As an operator, I want a `node cli.mjs add <id> --kind ...
  --base-url ... --api-key-env ... --models ... --priority ...` command, so
  I can onboard a provider without hand-editing JSON.

**Acceptance criteria.**

- AC1. `node cli.mjs add <id>` with the flags above appends a valid entry
  to `providers.json` (creating the file if absent, preserving existing
  entries and formatting as 2-space JSON).
- AC2. It validates: unique id, known kind, priority unique, models list
  non-empty, `api-key-env` looks like an env var name. Invalid input exits
  non-zero with a clear message and writes nothing.
- AC3. After an add, running `node server.mjs` picks up the provider (no
  other step needed), and the CLI prints the onboarding checklist
  (health probe, real call, quota note) from
  `provider-onboarding.md` as next steps.
- AC4. `node cli.mjs list` prints the registry (id, kind, priority, env-var
  name, model count) read-only, and `node cli.mjs check <id>` performs one
  immediate probe (read-only).
- AC5. The CLI is pure Node stdlib, reads/writes only `providers.json`, and
  never stores key values.

## Global constraints

- Zero npm dependencies; Node 22+ only; ESM `.mjs` files.
- No secrets committed to the repo (enforced by `.gitignore` for
  `providers.json`, `.env`, `logs/`).
- Client-visible API stays OpenAI-shaped in all outcomes, including errors.
- All acceptance criteria above must hold with the network offline
  (via DemoBrain) except obviously network-dependent ones (real probes).
