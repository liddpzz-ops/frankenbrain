# FrankenBrain — Provider Onboarding

This is the convention for adding a new AI provider ("brain") to the shelf.
Follow it exactly; a provider that skips a step breaks routing, health
checks, or the no-secrets rule.

## 1. Entry in `providers.json`

Each provider is one object in the top-level `providers` array. Required
fields:

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Short unique id, lowercase kebab-case (e.g. `"openai-free"`, `"bivia"`). Used in logs, dashboard, and CLI commands. |
| `baseUrl` | string | Provider API root, e.g. `https://api.bivia.example/v1`. All adapter requests are built relative to this. |
| `apiKeyEnv` | string | **Name of the env var** holding the key, e.g. `"BIVIA_API_KEY"`. Never the key itself. For keyless providers use `apiKeyEnv: null`. |
| `models` | string[] | Model ids the provider exposes, most preferred first, e.g. `["gpt-4o-mini", "gpt-3.5-turbo"]`. The first is used when the client's requested model is unknown. |
| `priority` | number | Failover order, 1 = tried first. Lower number wins. DemoBrain is always the highest number (last resort). Unique per provider. |
| `kind` | string | Adapter family: `"openai"`, `"bivia"`, or `"demo"`. This selects the adapter in `lib/adapters.mjs`. |

Optional fields: `label` (display name for the dashboard), `healthPath`
(path appended to `baseUrl` for the probe, default per kind).

The same shape (with env-var names only, fake values commented) goes into
`providers.example.json` in the same PR, so a new contributor sees the
schema. `providers.json` itself is gitignored.

## 2. Adapter convention (`lib/adapters.mjs`)

Adapters wrap non-OpenAI APIs so the router only ever speaks OpenAI:

```js
// Every adapter implements:
{
  kind: 'bivia',
  async chat(ctx, { model, messages }) -> { content, usage }   // normalized
  async probe(ctx) -> boolean                                  // cheap health check
}
```

- Input is the OpenAI-shaped request (already validated); output is a
  normalized `{ content, usage }` the router maps onto the OpenAI response
  object. The adapter owns every provider quirk: URL building, auth header
  scheme, request/response body translation.
- Auth schemes differ per kind: OpenAI-compatible providers get
  `Authorization: Bearer <key>`; Bivia uses its own scheme (per its API
  docs) inside its adapter. Never put the scheme in config; the adapter
  decides.
- The adapter resolves the key itself via `apiKeyEnv` (through
  `lib/config.mjs`). If the env var is unset, `chat` and `probe` return a
  `no-key` failure without throwing.
- Failures are returned, not thrown: `{ ok: false, status, message }` with
  `message` safe for logs (no key material, no full response dumps).
- A new API family (not OpenAI-shaped) means a new `kind`, a new adapter
  object, and a one-line registration in the adapter map. Never special-case
  a provider inside the router.

## 3. Onboarding checklist

Run all of these before considering the provider done:

1. **Registry check** — `providers.json` parses, the entry has all required
   fields, `id` and `priority` are unique, `kind` exists in the adapter map.
   Restart the server; the dashboard shows the new brain on the shelf.
2. **Health probe** — `GET /api/brains` shows the provider go
   `probing -> healthy` within one check interval. With the env var unset it
   must show `no-key`, not `unreachable` or a crash. Check the probe respects
   the timeout and doesn't hammer the provider (probe on interval, not on
   every request).
3. **One real chat call** — send a real `POST /v1/chat/completions` with the
   provider's key set and the provider at top priority; confirm an
   OpenAI-shaped response with `model` filled from the provider's model list
   and the routing log (`logs/routing.jsonl`) records: chosen provider,
   model, latency, outcome. Then kill the provider (unset key / block host)
   and confirm the request succeeds via the next brain.
4. **Quota note** — free tiers have quotas. Record in the entry's `label`
   (or a `notes` field) the free-tier limits you observed: requests per
   minute/day, token cap, model restrictions. The health checker must not
   burn quota: prefer the cheapest allowed probe (a 401-on-empty-auth or
   model-list endpoint, not a completion call). If the provider's quota
   exhaustion returns a distinguishable error (429), make sure it marks the
   provider unhealthy rather than retrying forever.
5. **Demo parity** — with the new provider's env vars unset, the full flow
   (chat, dashboard, kill switch) still works through DemoBrain.

## 4. Provider removal

Remove the entry from `providers.json` and `providers.example.json`, delete
the adapter only if no other provider uses that `kind`. Gaps in `priority`
are fine (order matters, not continuity).
