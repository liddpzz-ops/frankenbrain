// test/helpers.mjs — spawn the server on an ephemeral port in a temp dir.
// Offline-only: no keys, no network.

import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** Spawn the server in a temp cwd, with no keys and a custom providers file. */
export function startServer({ providersPath, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'frankenbrain-test-'));
    const childEnv = {
      ...process.env,
      PROVIDERS_PATH: providersPath ?? path.join(cwd, 'nonexistent-providers.json'),
      PORT: '0',
      HOST: '127.0.0.1',
      HEALTH_INTERVAL_MS: '500',
      LOG_DIR: path.join(cwd, 'logs'),
      ...env,
    };
    // No keys, ever.
    delete childEnv.OPENAI_API_KEY;
    delete childEnv.BIVIA_API_KEY;

    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'server.mjs')], {
      env: childEnv,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString();
      const m = buf.match(/listening on http:\/\/([0-9.]+):(\d+)/);
      if (m) {
        child.stdout.off('data', onData);
        resolve({ child, port: Number(m[2]), cwd });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', () => {}); // drain
    child.on('error', reject);
    setTimeout(() => reject(new Error('server did not start in 10s')), 10000).unref();
  });
}

export function stopServer(handle) {
  return new Promise((resolve) => {
    const { child } = handle;
    if (child.exitCode !== null) return resolve();
    child.on('exit', () => resolve());
    child.kill('SIGINT');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000).unref();
  });
}

/** HTTP request helper against the test server. */
export function req(port, method, pathName, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathName,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = JSON.parse(text); } catch { /* not json */ }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, text });
        });
      },
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/** Write a providers.json into dir, return its path. */
export async function writeProviders(dir, providers) {
  const p = path.join(dir, 'providers.json');
  await writeFile(p, JSON.stringify({ providers }, null, 2));
  return p;
}

/** Read and parse logs/routing.jsonl from the server's cwd. */
export async function readLog(cwd) {
  try {
    const raw = await readFile(path.join(cwd, 'logs', 'routing.jsonl'), 'utf8');
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
