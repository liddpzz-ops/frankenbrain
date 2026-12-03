# FrankenBrain 🧠⚡

> **One OpenAI-compatible endpoint. Many free AI brains. Zero downtime when one dies.**
>
> FrankenBrain stitches together free AI providers that were never designed to
> work together — different base URLs, different auth schemes, different model
> names — into a single creature. Your client talks to one URL; FrankenBrain
> picks the brain, and if one brain dies (401, timeout, quota exhausted) it
> moves to the next one without failing your request.
>
> Built for **Kiroween 2026** — category **Frankenstein** (Best Student Project
> track). Built entirely with **Kiro** (spec-driven development, see
> `.kiro/specs/frankenbrain/`).

## Demo

```
$ node server.mjs
[frankenbrain] listening on http://127.0.0.1:8000
[frankenbrain] 3 brain(s) on the shelf: oneai, groq, demo

$ curl http://127.0.0.1:8000/v1/chat/completions \
    -H 'content-type: application/json' \
    -d '{"messages":[{"role":"user","content":"hello"}],"model":"deepseek-v4.1-flash:free"}'
{"id":"chatcmpl-...","object":"chat.completion","model":"deepseek-v4.1-flash:free",
 "choices":[{"message":{"role":"assistant","content":"..."},"finish_reason":"stop"}]}
```

Open the dashboard at **http://127.0.0.1:8000/** — a Frankenstein-lab view of every
brain: alive/dead status, latency, and a **kill switch** per brain. Kill the
brain that is answering, re-send the same request, and watch the creature keep
answering from the next brain. That is the whole demo, in under a minute.

## Why this exists

Free AI APIs are scattered: every provider has its own key, its own quota, and
its own way of dying quietly at 2 AM. FrankenBrain is the answer for anyone
who lives on free tiers:

- **One endpoint** — any OpenAI-compatible client works unchanged
  (`POST /v1/chat/completions`, `GET /v1/models`).
- **Automatic failover** — providers are tried in priority order; a dead brain
  is skipped, never retried blindly, and the request only fails when *every*
  brain is down.
- **Health monitoring** — each provider is probed on a cheap endpoint
  (`GET /models`, `GET /status`), never a completion call, so probes never
  burn quota. Two consecutive probe failures mark a brain unhealthy.
- **DemoBrain** — a built-in offline brain that answers locally with no key
  and no network, so the app always works: for judges, for demos, for
  recording the video when the internet is down.
- **No lock-in, no database** — Node 22 standard library only, zero
  dependencies, zero `node_modules`. State is in-memory plus a local JSONL
  routing log.

## Quick start

```bash
# Node >= 22 required. No install step — there are no dependencies.
git clone https://github.com/liddpzz-ops/frankenbrain.git frankenbrain
cd frankenbrain

# 1. Run with DemoBrain only (works offline, no keys at all)
node server.mjs
# Dashboard: http://127.0.0.1:8000/

# 2. Add a real free provider (example: One AI free tier)
node cli.mjs add oneai --kind openai \
  --base-url https://api.oneaiapikey.com/v1 \
  --api-key-env ONEAI_API_KEY \
  --models deepseek-v4.1-flash:free --priority 1 --label "One AI (free tier)"
export ONEAI_API_KEY=<your key>   # key lives in the environment, never in the repo
node server.mjs

# 3. Check a provider's health without spending quota
node cli.mjs check oneai
```

Copy `.env.example` to `.env` (gitignored) or export variables in your shell.
`providers.json` is also gitignored — it holds *names* of env vars, never key
values. `providers.example.json` shows the file shape.

## How it works

```
Client (any OpenAI-compatible app)
        │  POST /v1/chat/completions
        ▼
┌─────────────── FrankenBrain ───────────────┐
│  server.mjs      HTTP + validation + JSON │
│  lib/router.mjs  priority walk + failover │
│  lib/health.mjs  probe loop, 5 states     │
│  lib/adapters.mjs openai / bivia / demo   │
│  lib/config.mjs  frozen registry, env keys│
│  public/         lab dashboard + kill UI  │
└───────────────────────────────────────────┘
        │           │           │
   Provider A   Provider B   DemoBrain (offline)
  (priority 1) (priority 2)  (priority 99, always last)
```

**Failover rules** (in priority order, first healthy brain wins):

1. Killed brains (via the dashboard kill switch) are skipped.
2. Brains with a missing API key (`no-key`) are skipped — a missing key is a
   configuration state, not an outage.
3. Unhealthy brains (2 failed probes in a row) are skipped.
4. A brain that errors mid-request (401/403/429/5xx/timeout) is logged and
   the router moves to the next brain.
5. Only when every brain fails does the client get a `502` OpenAI-shaped
   error.

Every routing decision is appended to `logs/routing.jsonl` (provider, model,
latency, outcome) and shown live on the dashboard. API keys are redacted at
the adapter boundary — they never reach a log, a response, or the dashboard.

## Providers

Any OpenAI-compatible endpoint works out of the box (`kind: openai`). The
Bivia decision API is wrapped by a dedicated adapter (`kind: bivia`) that
translates OpenAI messages into Bivia's `{ query, context, model }` shape.
Adding a provider takes about a minute with the CLI (`node cli.mjs add ...`),
which validates the entry and prints an onboarding checklist (registry →
health probe → real chat call → quota note → DemoBrain parity).

Free providers verified working with this gateway during the build:
One AI (`deepseek-v4.1-flash:free`), Groq, Sandbase
(`deepseek-v4.1-flash:free`), Bivia. Bring your own keys; the gateway
never stores them.

## Tests

```bash
node --test            # 33 tests, all passing (Node 24)
```

The suite covers adapters (success / non-2xx / timeout / missing key),
the health state machine (probe → healthy → unhealthy → revive, kill),
and end-to-end smoke tests against a live server: chat round-trip,
`kill → 502 → revive → 200`, malformed requests, and a secrets-absent
check on the routing log and dashboard responses.

## Project layout

```
frankenbrain/
├── server.mjs            HTTP entry point (binds 127.0.0.1:8000 by default)
├── cli.mjs               provider management: add / list / check
├── lib/
│   ├── config.mjs        provider registry + env-var key resolution
│   ├── router.mjs        failover loop + OpenAI response building
│   ├── adapters.mjs      openai / bivia / demo adapters
│   └── health.mjs        health monitor state machine
├── public/               Frankenstein-lab dashboard (vanilla HTML/CSS/JS)
├── test/                 node:test suite (adapters, health, smoke)
├── .kiro/                Kiro specs, steering, and hooks — the build story
├── providers.example.json
└── .env.example          env var NAMES only, never values
```

## Built with Kiro

This project was built spec-first with Kiro CLI: requirements, design, and
tasks live in `.kiro/specs/frankenbrain/` (`requirements.md`, `design.md`,
`tasks.md` — all 45 tasks checked off). Steering files in `.kiro/steering/`
encode the project's conventions (provider onboarding, tech constraints).
The `.kiro/` directory is intentionally committed: it is the evidence of how
Kiro was used, and the hackathon rules require it at the repo root.

## License

MIT. See [LICENSE](LICENSE).
