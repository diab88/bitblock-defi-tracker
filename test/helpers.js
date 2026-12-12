// Test helpers: a real server on a throwaway data folder, and HTTP clients that keep their own sign-in cookies.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BACK_OFFICE = 'test-back-office'; // the back office's address in tests (ADMIN_PATH)
export const ADMIN = { username: 'Diablo_Defi', password: 'admin-test-password' };
// The name and email address sign-up asks for, made up from the username.
export const person = (username) => ({ firstName: 'Test', lastName: 'Customer', email: `${String(username).replace(/[^a-z0-9._-]/gi, '') || 'x'}@example.com` });

export async function startServer({ env = {}, seed } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'defi-test-'));
  seed?.(dir);
  const port = 18000 + Math.floor(Math.random() * 2000);
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dir, PRICE_REFRESH_HOURS: '0', SIGNUPS_PER_HOUR: '1000', ADMIN_USERNAME: '', ADMIN_PATH: BACK_OFFICE, DB_PATH: '', PUBLIC_URL: '', FLY_APP_NAME: '', COINGECKO_API: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let exited = false;
  proc.stdout.on('data', (d) => (output += d));
  proc.stderr.on('data', (d) => (output += d));
  proc.on('exit', () => (exited = true));
  for (let i = 0; i < 100 && !exited; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return { dir, base, output: () => output, stop: () => { proc.kill(); fs.rmSync(dir, { recursive: true, force: true }); } }; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  fs.rmSync(dir, { recursive: true, force: true });
  throw new Error(`server did not start:\n${output}`);
}

// A browser-like client: keeps the cookies the server sets. `prefix` is put before every URL (e.g. the back
// office's API).
export function client(base, prefix = '') {
  const jar = {};
  async function call(method, url, body, portfolio, headers = {}) {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + prefix + url, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(portfolio ? { 'x-portfolio': String(portfolio) } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie();
    for (const c of set) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(c) || [];
      if (!name) continue;
      if (value && !/Expires=Thu, 01 Jan 1970/i.test(c)) jar[name] = value; else delete jar[name];
    }
    const data = await res.json().catch(() => null);
    return { status: res.status, data, setCookie: set.join('\n') };
  }
  const ok = async (...a) => { const r = await call(...a); assert.ok(r.status < 300, `${a[0]} ${prefix}${a[1]} → ${r.status} ${JSON.stringify(r.data)}`); return r.data; };
  return {
    call, ok, jar,
    // The customer session cookie (bb_session), as a Cookie header value.
    get cookie() { return jar.bb_session ? `bb_session=${jar.bb_session}` : null; },
    set cookie(v) { const m = /bb_session=([^;]*)/.exec(v || ''); if (m) jar.bb_session = m[1]; else delete jar.bb_session; },
  };
}

// A client for the back office's API, signed in as the admin. On a new server this is the admin's first
// sign-in, which saves the password.
export async function adminClient(base, password = ADMIN.password) {
  const admin = client(base, `/${BACK_OFFICE}/api`);
  const { next } = await admin.ok('POST', '/start', { username: ADMIN.username });
  await admin.ok('POST', next === 'choose-password' ? '/setup' : '/login', { username: ADMIN.username, password });
  return admin;
}
