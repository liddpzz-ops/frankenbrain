#!/usr/bin/env node
// cli.mjs — provider management CLI.
// Subcommands: add, list, check
// Pure Node stdlib; reads/writes providers.json only; never stores key values.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { validateEntry, DEMO_DESCRIPTOR } from './lib/config.mjs';
import { getAdapter, KNOWN_KINDS } from './lib/adapters.mjs';
import { keyStatus } from './lib/config.mjs';

const PROVIDERS_FILE = process.env.PROVIDERS_PATH || 'providers.json';

function usage() {
  process.stdout.write([
    'Usage:',
    '  node cli.mjs add <id> --kind <kind> --base-url <url>',
    '       --api-key-env <ENV_VAR> --models <m1,m2,...> --priority <n>',
    '       [--label <label>]',
    '  node cli.mjs list',
    '  node cli.mjs check <id>',
    '',
  ].join('\n'));
}

function die(msg) {
  process.stderr.write(`[frankenbrain:cli] Error: ${msg}\n`);
  process.exit(1);
}

function info(msg) {
  process.stdout.write(`${msg}\n`);
}

// ---------------------------------------------------------------------------
// Flag parser
// ---------------------------------------------------------------------------

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
      flags[key] = val;
      i += val ? 2 : 1;
    } else {
      positional.push(arg);
      i += 1;
    }
  }
  return { flags, positional };
}

// ---------------------------------------------------------------------------
// Load / save providers.json
// ---------------------------------------------------------------------------

async function loadProviders() {
  try {
    const raw = await readFile(PROVIDERS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.providers)) return { providers: [] };
    return parsed;
  } catch (err) {
    if (err.code === 'ENOENT') return { providers: [] };
    die(`could not read ${PROVIDERS_FILE}: ${err.message}`);
  }
}

async function saveProviders(doc) {
  await writeFile(PROVIDERS_FILE, JSON.stringify(doc, null, 2) + '\n');
}

// ---------------------------------------------------------------------------
// Onboarding checklist (from provider-onboarding.md steps 1–5)
// ---------------------------------------------------------------------------

function printOnboardingChecklist(id) {
  info('');
  info('═══════════════════════════════════════════════════════════');
  info('  FrankenBrain Onboarding Checklist');
  info('═══════════════════════════════════════════════════════════');
  info('');
  info('1. Registry check');
  info(`   ✓ Entry "${id}" added to providers.json.`);
  info('   • Restart the server: node server.mjs');
  info('   • Dashboard at http://localhost:8000/ should show the brain on the shelf.');
  info('');
  info('2. Health probe');
  info('   • Within one HEALTH_INTERVAL_MS the GET /api/brains should show:');
  info(`       "${id}" state: probing → healthy`);
  info('   • With the env var unset: state must be "no-key", not "unreachable".');
  info('   • Probe must NOT use a completion call (quota-safe endpoint only).');
  info('');
  info('3. Real chat call');
  info(`   • curl -X POST http://localhost:8000/v1/chat/completions \\`);
  info(`       -H "content-type: application/json" \\`);
  info(`       -d '{"messages":[{"role":"user","content":"hello"}],"model":"${id}"}'`);
  info('   • Confirm: HTTP 200, OpenAI-shaped response, model field filled.');
  info('   • Check logs/routing.jsonl: chosen provider, model, latency, outcome.');
  info('   • Kill the provider (unset key / block host), re-run, confirm failover.');
  info('');
  info('4. Quota note');
  info('   • Record free-tier limits (RPM, RPD, tokens/day) in the entry label or notes.');
  info('   • Ensure the health checker probe does NOT trigger a completion call.');
  info('   • If the provider returns 429 on quota exhaustion, it must mark unhealthy.');
  info('');
  info('5. Demo parity');
  info('   • With all provider env vars unset, chat / dashboard / kill switch');
  info('     must still work via DemoBrain.');
  info('');
  info('═══════════════════════════════════════════════════════════');
  info('');
}

// ---------------------------------------------------------------------------
// Subcommand: add
// ---------------------------------------------------------------------------

async function cmdAdd(argv) {
  const { flags, positional } = parseFlags(argv);
  if (positional.length < 1) die('add requires a provider id. Usage: cli.mjs add <id> --kind ...');

  const id = positional[0];
  const kind = flags['kind'];
  const baseUrl = flags['base-url'];
  const apiKeyEnv = flags['api-key-env'] || null;
  const modelsRaw = flags['models'];
  const priorityRaw = flags['priority'];
  const label = flags['label'] || undefined;

  if (!kind) die('--kind is required (openai | bivia | demo)');
  if (!baseUrl) die('--base-url is required');
  if (!modelsRaw) die('--models is required (comma-separated list)');
  if (!priorityRaw) die('--priority is required');

  const models = modelsRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const priority = Number(priorityRaw);

  const entry = {
    id,
    baseUrl,
    apiKeyEnv: apiKeyEnv === '' ? null : (apiKeyEnv || null),
    models,
    priority,
    kind,
    ...(label ? { label } : {}),
  };

  const entryErr = validateEntry(entry, PROVIDERS_FILE);
  if (entryErr) die(`Invalid entry: ${entryErr}`);

  // Check kind is in the adapter map.
  if (!KNOWN_KINDS.includes(kind)) {
    die(`Unknown kind "${kind}". Known kinds: ${KNOWN_KINDS.join(', ')}`);
  }

  const doc = await loadProviders();
  const existing = doc.providers || [];

  // Uniqueness checks.
  const dupId = existing.find((e) => e.id === id);
  if (dupId) die(`Provider id "${id}" already exists.`);

  const dupPri = existing.find((e) => e.priority === priority);
  if (dupPri) die(`Priority ${priority} is already used by "${dupPri.id}".`);

  doc.providers = [...existing, entry];
  await saveProviders(doc);

  info(`✓ Added provider "${id}" (${kind}, priority ${priority}) to ${PROVIDERS_FILE}.`);
  printOnboardingChecklist(id);
}

// ---------------------------------------------------------------------------
// Subcommand: list
// ---------------------------------------------------------------------------

async function cmdList() {
  const doc = await loadProviders();
  const providers = doc.providers || [];

  if (providers.length === 0) {
    info('No providers in registry. Run: node cli.mjs add ...');
    return;
  }

  const header = `${'ID'.padEnd(20)} ${'KIND'.padEnd(8)} ${'PRI'.padStart(4)} ${'ENV VAR'.padEnd(24)} MODELS`;
  info(header);
  info('─'.repeat(header.length));
  for (const p of providers.sort((a, b) => a.priority - b.priority)) {
    const env = p.apiKeyEnv || '(none)';
    const modelCount = Array.isArray(p.models) ? `${p.models.length} model(s)` : '?';
    info(`${String(p.id).padEnd(20)} ${String(p.kind).padEnd(8)} ${String(p.priority).padStart(4)} ${env.padEnd(24)} ${modelCount}`);
  }
}

// ---------------------------------------------------------------------------
// Subcommand: check
// ---------------------------------------------------------------------------

async function cmdCheck(argv) {
  const { positional } = parseFlags(argv);
  if (positional.length < 1) die('check requires a provider id. Usage: cli.mjs check <id>');

  const id = positional[0];
  const doc = await loadProviders();
  const providers = doc.providers || [];
  const entry = providers.find((p) => p.id === id);
  if (!entry) die(`Provider "${id}" not found in ${PROVIDERS_FILE}.`);

  const adapter = getAdapter(entry.kind);
  if (!adapter) die(`No adapter for kind "${entry.kind}".`);

  const ks = keyStatus(entry);
  if (ks === 'missing') {
    info(`[${id}] no-key — env var "${entry.apiKeyEnv}" is not set. Set it and retry.`);
    return;
  }

  info(`[${id}] Probing ${entry.baseUrl} …`);
  const start = Date.now();
  let result;
  try {
    result = await adapter.probe({
      desc: entry,
      apiKey: ks === 'keyless' ? undefined : process.env[entry.apiKeyEnv],
      timeoutMs: 5000,
    });
  } catch (err) {
    result = { ok: false, message: String(err && err.message) };
  }
  const latency = Date.now() - start;

  if (result && result.ok) {
    info(`[${id}] healthy (${latency}ms)`);
  } else {
    info(`[${id}] unhealthy (${latency}ms) — ${result && result.message || 'probe failed'}`);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

const [, , subcommand, ...rest] = process.argv;

switch (subcommand) {
  case 'add':
    await cmdAdd(rest);
    break;
  case 'list':
    await cmdList();
    break;
  case 'check':
    await cmdCheck(rest);
    break;
  default:
    usage();
    if (subcommand) die(`Unknown subcommand "${subcommand}".`);
    break;
}
