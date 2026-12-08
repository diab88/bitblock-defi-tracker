// Test helpers: a real server on a throwaway data folder, and HTTP clients that keep their own sign-in cookie.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export async function startServer({ env = {}, seed } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'defi-test-'));
  seed?.(dir);
  const port = 18000 + Math.floor(Math.random() * 2000);
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, PRICE_REFRESH_HOURS: '0', SIGNUPS_PER_HOUR: '1000', ADMIN_USERNAME: '', ADMIN_PASSWORD: '', DB_PATH: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', (d) => (output += d));
  proc.stderr.on('data', (d) => (output += d));
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return { dir, base, output: () => output, stop: () => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); } }; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error(`server did not start:\n${output}`);
}

// A browser-like client: remembers the session cookie the server sets.
export function client(base) {
  let cookie = null;
  async function call(method, url, body, portfolio, headers = {}) {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(portfolio ? { 'x-portfolio': String(portfolio) } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) { const v = /bb_session=([^;]*)/.exec(set)?.[1]; cookie = v ? `bb_session=${v}` : null; }
    const data = await res.json().catch(() => null);
    return { status: res.status, data, setCookie: set };
  }
  const ok = async (...a) => { const r = await call(...a); assert.ok(r.status < 300, `${a[0]} ${a[1]} → ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
  return { call, ok, get cookie() { return cookie; }, set cookie(v) { cookie = v; } };
}
