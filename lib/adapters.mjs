// lib/adapters.mjs — adapter map keyed by kind.
// Each adapter owns: URL building, auth scheme, request/response translation,
// and a cheap health probe.  The router sees only { ok, content, usage }.

// ---------------------------------------------------------------------------
// Boundary wrapper — converts any throw to { ok: false, status, message }
// and ensures messages are log-safe (no key material, truncated to 200 chars).
// ---------------------------------------------------------------------------

/** Redact anything that looks like a bearer token or long credential string. */
function redact(str) {
  if (typeof str !== 'string') return String(str);
  // Redact "Bearer <token>" patterns
  return str
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/x-api-key[^\n]*:[^\n]*/gi, 'x-api-key: [REDACTED]')
    .slice(0, 200);
}

/**
 * Wrap an adapter call so it never throws.
 * @param {() => Promise<any>} fn - an async adapter call
 * @returns {Promise<{ ok: false, status: number, message: string }|{ ok: true, content: string, usage: object }>}
 */
async function safe(fn) {
  try {
    const result = await fn();
    return result;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, status: 408, message: 'request timed out' };
    }
    const msg = redact(err && err.message ? err.message : String(err));
    return { ok: false, status: 500, message: msg };
  }
}

// ---------------------------------------------------------------------------
// OpenAI adapter
// ---------------------------------------------------------------------------

export const openaiAdapter = {
  kind: 'openai',

  async chat(ctx, { model, messages, temperature }) {
    return safe(async () => {
      const { desc, apiKey, timeoutMs } = ctx;
      if (!apiKey) return { ok: false, status: 401, reason: 'no-key', message: 'API key not set' };

      const url = `${desc.baseUrl}/chat/completions`;
      const body = { model, messages };
      if (temperature !== undefined) body.temperature = temperature;

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs ?? 20000),
      });

      if (!res.ok) {
        return { ok: false, status: res.status, message: `upstream ${res.status}` };
      }

      const data = await res.json();
      const choice = data.choices && data.choices[0];
      if (!choice || !choice.message || typeof choice.message.content !== 'string') {
        return { ok: false, status: 502, message: 'malformed provider response' };
      }

      return {
        ok: true,
        content: choice.message.content,
        usage: data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      };
    });
  },

  async probe(ctx) {
    return safe(async () => {
      const { desc, apiKey, timeoutMs } = ctx;
      if (!apiKey) return { ok: false, status: 401, reason: 'no-key', message: 'API key not set' };

      const url = `${desc.baseUrl}/models`;
      const res = await fetch(url, {
        headers: { 'authorization': `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(timeoutMs ?? 5000),
      });

      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: res.status, reason: 'no-key', message: `auth error ${res.status}` };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, message: `probe returned ${res.status}` };
      }
      return { ok: true };
    });
  },
};

// ---------------------------------------------------------------------------
// Bivia adapter
// Bivia uses a different request shape and X-Api-Key auth.
// Request: { query: string, context: [ { role, text } ], model }
// Response: { result: { text, tokens: { input, output } } }
// ---------------------------------------------------------------------------

export const biviaAdapter = {
  kind: 'bivia',

  async chat(ctx, { model, messages, temperature }) {
    return safe(async () => {
      const { desc, apiKey, timeoutMs } = ctx;
      if (!apiKey) return { ok: false, status: 401, reason: 'no-key', message: 'API key not set' };

      // Translate OpenAI messages to Bivia shape.
      // Last user message becomes "query"; prior messages become "context".
      const prior = messages.slice(0, -1);
      const last = messages[messages.length - 1];
      const query = last && last.content ? last.content : '';
      const context = prior.map((m) => ({ role: m.role, text: m.content }));

      const biviaBody = { query, context, model };
      if (temperature !== undefined) biviaBody.temperature = temperature;

      const url = `${desc.baseUrl}/chat`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(biviaBody),
        signal: AbortSignal.timeout(timeoutMs ?? 20000),
      });

      if (!res.ok) {
        return { ok: false, status: res.status, message: `upstream ${res.status}` };
      }

      const data = await res.json();
      // Bivia response: { result: { text, tokens: { input, output } } }
      if (!data.result || typeof data.result.text !== 'string') {
        return { ok: false, status: 502, message: 'malformed bivia response' };
      }

      const tokens = data.result.tokens || {};
      return {
        ok: true,
        content: data.result.text,
        usage: {
          prompt_tokens: tokens.input || 0,
          completion_tokens: tokens.output || 0,
          total_tokens: (tokens.input || 0) + (tokens.output || 0),
        },
      };
    });
  },

  async probe(ctx) {
    return safe(async () => {
      const { desc, apiKey, timeoutMs } = ctx;
      if (!apiKey) return { ok: false, status: 401, reason: 'no-key', message: 'API key not set' };

      // Probe via a cheap status/ping endpoint; Bivia's cheapest is GET /status.
      const url = `${desc.baseUrl}/status`;
      const res = await fetch(url, {
        headers: { 'x-api-key': apiKey },
        signal: AbortSignal.timeout(timeoutMs ?? 5000),
      });

      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: res.status, reason: 'no-key', message: `auth error ${res.status}` };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, message: `probe returned ${res.status}` };
      }
      return { ok: true };
    });
  },
};

// ---------------------------------------------------------------------------
// DemoBrain adapter — no network, no key, deterministic replies.
// ---------------------------------------------------------------------------

const DEMO_REPLIES = [
  "Igor says: the experiment is working!",
  "FrankenBrain is ALIVE! Your query has been processed in the lab.",
  "Mwahahaha! Your message was received and processed by the demo brain.",
  "The lab is operational. DemoBrain at your service.",
  "Experiment successful! No real API keys were harmed in this response.",
];

function demoBrainReply(messages) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const input = lastUser ? lastUser.content : '';
  // Deterministic: pick reply based on input hash
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) + hash) ^ input.charCodeAt(i);
    hash = hash >>> 0; // keep 32-bit unsigned
  }
  const idx = hash % DEMO_REPLIES.length;
  const prefix = input.length > 0
    ? `You said: "${input.slice(0, 80)}${input.length > 80 ? '…' : ''}". `
    : '';
  return `${prefix}${DEMO_REPLIES[idx]}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const demoAdapter = {
  kind: 'demo',

  async chat(_ctx, { messages }) {
    // Artificial latency 100-400 ms, deterministic per message length.
    const lat = 100 + (messages.reduce((a, m) => a + (m.content || '').length, 0) % 301);
    await sleep(lat);
    const content = demoBrainReply(messages);
    const promptTokens = messages.reduce((a, m) => a + Math.ceil((m.content || '').length / 4), 0);
    const completionTokens = Math.ceil(content.length / 4);
    return {
      ok: true,
      content,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  },

  async probe(_ctx) {
    // Always healthy unless killed (killed check is applied by the health monitor).
    return { ok: true };
  },
};

// ---------------------------------------------------------------------------
// Adapter map
// ---------------------------------------------------------------------------

const ADAPTERS = {
  openai: openaiAdapter,
  bivia: biviaAdapter,
  demo: demoAdapter,
};

/**
 * Look up an adapter by kind.
 * @param {string} kind
 * @returns {typeof openaiAdapter | undefined}
 */
export function getAdapter(kind) {
  return ADAPTERS[kind];
}

/** All registered kind names. */
export const KNOWN_KINDS = Object.freeze(Object.keys(ADAPTERS));
