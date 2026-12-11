// One tracker database per customer. Each customer's portfolios, wallets, positions, history and prices are in
// their own SQLite file (tenants/u<user id>.db) with the same schema the single-user app always had.
//
// The tracker routes use `db` below, which always resolves to the database of the customer making the current
// request. A request can only ever reach its own customer's file, so no query, however it is written, can read
// or change another customer's data. Code that runs outside a customer request (e.g. the price refresh) has to
// pick a customer explicitly with runAs(); using `db` without one throws instead of falling back to anything.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.js';

const current = new AsyncLocalStorage();
export const runAs = (tenantDb, fn) => current.run(tenantDb, fn);

export const db = new Proxy({}, {
  get(_target, prop) {
    const t = current.getStore();
    if (!t) throw new Error('no customer database for this request');
    const v = t[prop];
    return typeof v === 'function' ? v.bind(t) : v;
  },
});

// onCreate(userId) is called when a customer's tracker file is created (e.g. to fill in market prices).
export function createTenants(dir, { onCreate } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const open = new Map();
  const fileOf = (userId) => path.join(dir, `u${Number(userId)}.db`);
  const close = (userId) => { open.get(userId)?.close(); open.delete(userId); };
  return {
    fileOf,
    exists: (userId) => fs.existsSync(fileOf(userId)),
    // Opens (and on first use creates, with the default portfolio and currency list) a customer's database.
    get(userId) {
      let t = open.get(userId);
      if (!t) {
        const isNew = !fs.existsSync(fileOf(userId));
        t = openDb(fileOf(userId));
        open.set(userId, t);
        if (isNew) onCreate?.(userId);
      }
      return t;
    },
    // Customers that have a tracker file.
    ids: () => fs.readdirSync(dir).map((f) => /^u(\d+)\.db$/.exec(f)?.[1]).filter(Boolean).map(Number),
    // Copies an existing single-user database (tracker.db from before accounts existed) into a customer's file.
    adopt(userId, sourceFile) {
      const target = fileOf(userId);
      if (fs.existsSync(target)) throw new Error(`customer ${userId} already has a tracker`);
      const src = new DatabaseSync(sourceFile, { readOnly: true });
      try { src.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`); } finally { src.close(); }
      close(userId);
    },
    // Deletes a customer's tracker for good.
    remove(userId) {
      close(userId);
      for (const x of ['', '-wal', '-shm']) fs.rmSync(fileOf(userId) + x, { force: true });
    },
    closeAll: () => { for (const id of [...open.keys()]) close(id); },
  };
}
