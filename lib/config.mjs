// lib/config.mjs — provider registry loading + env-var key resolution.
// Keys are read from the environment at call time; never stored or logged.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** Built-in DemoBrain descriptor (the offline default brain). */
export const DEMO_DESCRIPTOR = Object.freeze({
  id: 'demo',
  baseUrl: 'demo://local',
  apiKeyEnv: null,
  models: ['demobrain-mini'],
  priority: 99,
  kind: 'demo',
  label: 'DemoBrain',
  notes: 'Built-in simulated brain. No key, no network.',
});

const REQUIRED_FIELDS = ['id', 'baseUrl', 'apiKeyEnv', 'models', 'priority', 'kind'];
const KNOWN_KINDS = new Set(['openai', 'bivia', 'demo']);

function warn(msg) {
  process.stderr.write(`[frankenbrain:config] ${msg}\n`);
}

function looksLikeEnvVar(name) {
  return typeof name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(name) && name.length <= 64;
}

/**
 * Validate one registry entry. Returns an error string or null.
 * (Exported for the CLI so both paths share the same rules.)
 */
export function validateEntry(entry, source) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return `entry is not an object`;
  }
  for (const f of REQUIRED_FIELDS) {
    if (!(f in entry)) return `missing required field "${f}"`;
  }
  if (typeof entry.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(entry.id)) {
    return `id "${JSON.stringify(entry.id)}" is not lowercase kebab-case`;
  }
  if (typeof entry.baseUrl !== 'string' || !/^https?:\/\/|^demo:\/\//.test(entry.baseUrl)) {
    return `baseUrl "${entry.baseUrl}" is not an http(s) or demo:// URL`;
  }
  if (entry.apiKeyEnv !== null && !looksLikeEnvVar(entry.apiKeyEnv)) {
    return `apiKeyEnv "${entry.apiKeyEnv}" is not an env-var name (or null)`;
  }
  if (!Array.isArray(entry.models) || entry.models.length === 0 ||
      !entry.models.every((m) => typeof m === 'string' && m.length > 0)) {
    return `models must be a non-empty array of strings`;
  }
  if (!Number.isInteger(entry.priority) || entry.priority < 1) {
    return `priority must be a positive integer`;
  }
  if (!KNOWN_KINDS.has(entry.kind)) {
    return `kind "${entry.kind}" is not one of ${[...KNOWN_KINDS].join(', ')}`;
  }
  return null;
}

function freezeEntry(entry) {
  return Object.freeze({
    id: entry.id,
    baseUrl: entry.baseUrl,
    apiKeyEnv: entry.apiKeyEnv ?? null,
    models: Object.freeze([...entry.models]),
    priority: entry.priority,
    kind: entry.kind,
    label: entry.label ?? entry.id,
    healthPath: entry.healthPath ?? null,
    notes: entry.notes ?? null,
  });
}

/**
 * Load the provider registry.
 * - Reads `providers.json` (or `registryPath`) relative to cwd.
 * - Absent/unparsable file => built-in default (DemoBrain only) + warning.
 * - Malformed entries are skipped with a warning naming the entry.
 * - DemoBrain is appended if missing (offline fallback guarantee).
 * - Returns a frozen array sorted by ascending priority (failover order).
 */
export async function loadRegistry(registryPath = process.env.PROVIDERS_PATH || 'providers.json') {
  let raw = null;
  let entries = [];
  let sawFile = false;

  try {
    raw = await readFile(registryPath, 'utf8');
    sawFile = true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      warn(`could not read ${registryPath} (${err.code || err.message}); using default registry`);
    }
  }

  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.providers)) {
        throw new Error('top-level "providers" array missing');
      }
      entries = parsed.providers;
    } catch (err) {
      warn(`${registryPath} is not valid JSON (${err.message}); using default registry`);
      entries = [];
    }
  } else if (!sawFile) {
    warn(`${path.resolve(registryPath)} not found; using default registry (DemoBrain only)`);
  }

  const valid = [];
  const seenIds = new Set();
  const seenPriorities = new Set();

  entries.forEach((entry, i) => {
    const name = entry && typeof entry === 'object' ? JSON.stringify(entry.id) : `#${i}`;
    const err = validateEntry(entry, registryPath);
    if (err) {
      warn(`skipping entry ${name}: ${err}`);
      return;
    }
    if (seenIds.has(entry.id)) {
      warn(`skipping duplicate id "${entry.id}"`);
      return;
    }
    if (seenPriorities.has(entry.priority)) {
      warn(`skipping "${entry.id}": duplicate priority ${entry.priority}`);
      return;
    }
    seenIds.add(entry.id);
    seenPriorities.add(entry.priority);
    valid.push(freezeEntry(entry));
  });

  // Guarantee the offline fallback brain.
  if (!seenIds.has('demo')) {
    const demoPriority = valid.length === 0 ? 99
      : (seenPriorities.has(99) ? Math.max(...valid.map((e) => e.priority)) + 1 : 99);
    valid.push(freezeEntry({ ...DEMO_DESCRIPTOR, priority: demoPriority }));
  }

  valid.sort((a, b) => a.priority - b.priority);
  return Object.freeze(valid);
}

/**
 * Resolve the API key for a descriptor at call time.
 * Returns undefined for unset vars and for keyless providers (apiKeyEnv null).
 */
export function resolveKey(desc) {
  if (!desc || desc.apiKeyEnv === null || desc.apiKeyEnv === undefined) return undefined;
  return process.env[desc.apiKeyEnv];
}

/**
 * Key status for the health monitor / router:
 * 'present'  — env var set (or provider is keyless)
 * 'missing'  — env var named but unset
 * 'keyless'  — apiKeyEnv null (no key ever needed)
 */
export function keyStatus(desc) {
  if (!desc) return 'missing';
  if (desc.apiKeyEnv === null || desc.apiKeyEnv === undefined) return 'keyless';
  return process.env[desc.apiKeyEnv] !== undefined && process.env[desc.apiKeyEnv] !== ''
    ? 'present'
    : 'missing';
}
