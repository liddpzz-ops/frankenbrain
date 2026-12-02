# FrankenBrain — Product Steering

## What FrankenBrain is

FrankenBrain is an OpenAI-compatible API gateway that stitches multiple
incompatible free AI providers into a single endpoint. Providers differ in
base URL, auth scheme, and model names; FrankenBrain normalizes them behind
one API surface: `POST /v1/chat/completions`, speaking the OpenAI
chat-completions request/response format. A client that knows how to talk to
OpenAI can point its base URL at FrankenBrain and get the best available
provider, with automatic failover when a provider dies.

The theme is a Frankenstein lab: providers are "brains", the registry is the
"brain shelf", the dashboard shows which brain is alive, and a demo switch
lets you "kill this brain" to watch failover happen live.

## Who it is for

Developers who collect free AI API tiers. Typical user: a hobbyist or
hackathon judge who has signed up for several free providers (OpenAI
free tier, Bivia, etc.), each with its own quirks, and wants one stable
OpenAI-compatible endpoint instead of five half-supported SDKs. The user has
at least one free API key for at least one provider, or none at all
(DemoBrain covers the no-keys case).

## Core principles

1. **Zero external dependencies.** Node.js 22+ standard library only
   (`node:http`, built-in `fetch`, `node:fs`, `node:crypto`). No npm
   packages, no lockfile, no supply chain. If `npm install` is needed to run
   FrankenBrain, something is broken.

2. **No secrets in the repo.** API keys live in environment variables. The
   config file (`providers.json`) names the env var to read (`apiKeyEnv`),
   never the key itself. `providers.json` and `.env` are gitignored;
   `providers.example.json` is committed with env-var names only. Logs must
   never print key values, including in Authorization headers.

3. **Failover must never surface a failed request to the client.** If any
   healthy brain remains, the client gets a completed response, not a 502
   and an error body from a dead provider. A provider failure mid-stream is
   retried on the next healthy provider before anything is written to the
   client's response. The client sees an error only when every provider in
   the registry (including DemoBrain) is down — which, given DemoBrain, is
   practically never.

4. **DemoBrain is always available offline.** The built-in simulated provider
   (no network, no key) is registered by default so the gateway, dashboard,
   health checks, and failover can be demonstrated with zero API keys and
   zero internet. DemoBrain must not be removed or broken by any feature
   that targets real providers.

5. **One OpenAI-shaped contract.** The external API is the OpenAI
   chat-completions shape (request body, response object, `model` field,
   error JSON) and stays stable. Provider quirks are absorbed inside
   adapters, never leaked to the client.

## Non-goals

- Not a load balancer: routing is priority-order failover, not round-robin.
- Not a key vault or multi-tenant proxy: one operator, one registry.
- Not streaming-first: plain non-streaming responses are the contract;
   streaming may be added later only if it never violates principle 3.
- No admin accounts, no authentication on the gateway itself (localhost
  demo tool; bind to localhost by default).
