import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import assert from 'node:assert/strict';
import { makeDb, rpc, ROOT } from './pg-harness.mjs';
import { createHlc } from '../../lib/hlc.ts';
import { LocalStore } from '../../lib/local-store.ts';
import { SyncEngine } from '../../lib/sync-engine.ts';
const U = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const base = { kind: 'expense', category: 'Food', amount: 10, date: '2026-12-01' };
let pass = 0; const ok = (m: string) => { pass++; console.log('  ✓', m); };

function legacyDb(idb: IDBFactory, version: number, fill: (tx: IDBTransaction) => void) {
  return new Promise<void>((res, rej) => {
    const r = idb.open(`pocket-ledger-${U}`, version);
    r.onupgradeneeded = () => { const d = r.result; for (const s of ['transactions', 'categories', 'goals', 'deletedTransactions']) d.createObjectStore(s, { keyPath: 'id' }); if (version >= 4) { d.createObjectStore('syncOutbox', { keyPath: 'key' }); d.createObjectStore('syncConflicts', { keyPath: 'key' }); } };
    r.onsuccess = () => { const tx = r.result.transaction(r.result.objectStoreNames as any, 'readwrite'); fill(tx); tx.oncomplete = () => { r.result.close(); res(); }; tx.onerror = () => rej(tx.error); };
  });
}
async function cloud() {
  const db = await makeDb([ROOT + 'supabase/schema.sql']);
  await db.exec(`insert into auth.users values ('${U}')`);
  return db;
}
async function upgradeAndSync(db: any, idb: IDBFactory) {
  const store = new LocalStore(U, createHlc({ deviceId: 'upgrade1' }), idb);
  const client = { auth: { getSession: async () => ({ data: { session: {} } }) }, rpc: async (fn: string, a: any) => ({ data: await rpc(db, U, fn, a), error: null }) };
  const engine = new SyncEngine({ client, store, userId: U, onDataChanged() {}, onStatus() {}, isOnline: () => true, attachListeners: false });
  await engine.start(); await engine.syncNow(); await engine.syncNow();
  return store;
}
const push = (db: any, rows: any[]) => rpc(db, U, 'sync_push', { p_changes: rows.map(([entity, rid, patch]) => ({ entity, id: rid, patch, clock: Object.fromEntries(Object.keys(patch).map((k) => [k, '000000000000001:0000:cloud000'])) })) });

// v3 phone (what is live today)
{
  const db = await cloud();
  await push(db, [['transactions', id(2), { ...base, title: 'Synced before' }], ['savings_goals', id(9), { name: 'Bike', target: 5000, saved: 100, frequency: 'monthly', created_at: '2026-12-01T00:00:00Z' }]]);
  const idb = new IDBFactory();
  await legacyDb(idb, 3, (tx) => {
    tx.objectStore('transactions').put({ id: id(1), ...base, title: 'Made offline', synced: false });
    tx.objectStore('transactions').put({ id: id(2), ...base, title: 'Synced before', synced: true });
    tx.objectStore('transactions').put({ id: id(3), ...base, title: 'Deleted on another device', synced: true });
    tx.objectStore('deletedTransactions').put({ id: id(2), deleted_at: '2026-12-05T00:00:00Z' });
    tx.objectStore('categories').put({ id: id(7), name: 'Pets', icon: '♡', color: '#999', kind: 'expense' });
    tx.objectStore('goals').put({ id: id(9), name: 'Bike', target: 5000, saved: 300, frequency: 'monthly', created_at: '2026-12-01T00:00:00Z' });
  });
  const store = await upgradeAndSync(db, idb);
  const titles = (await store.list('transactions')).map((t) => t.title).sort();
  assert.deepEqual(titles, ['Made offline']);
  const cloudRows = (await rpc(db, U, 'sync_pull', { p_since: 0 })).changes;
  assert.ok(cloudRows.some((c: any) => c.row.title === 'Made offline' && !c.row.deleted_at));
  assert.ok(cloudRows.some((c: any) => c.row.id === id(2) && c.row.deleted_at));
  assert.ok((await store.list('categories')).some((c) => c.name === 'Pets'));
  assert.equal((await store.list('savings_goals'))[0].saved, 300);
  assert.ok(!('synced' in (await store.list('transactions'))[0]));
  ok('v3 phone: unsent entry uploaded, local delete sent, stale entry removed, categories & goals kept');
}
// v4 laptop (the uncommitted conflict-safe version)
{
  const db = await cloud();
  await push(db, [['transactions', id(11), { ...base, title: 'Cloud title' }], ['transactions', id(12), { ...base, title: 'Keep me' }]]);
  const idb = new IDBFactory();
  await legacyDb(idb, 4, (tx) => {
    tx.objectStore('transactions').put({ id: id(11), ...base, title: 'Local edit', syncRevision: 1 });
    tx.objectStore('transactions').put({ id: id(12), ...base, title: 'Keep me', syncRevision: 1 });
    tx.objectStore('transactions').put({ id: id(13), ...base, title: 'Only on laptop', syncRevision: 0 });
    tx.objectStore('syncOutbox').put({ key: `transactions:${id(11)}`, entity: 'transactions', entity_id: id(11), operation: 'upsert', payload: { id: id(11), ...base, title: 'Local edit' } });
    tx.objectStore('syncConflicts').put({ key: `transactions:${id(13)}`, entity: 'transactions', entity_id: id(13), local: { id: id(13), ...base, title: 'Only on laptop' }, reason: 'legacy-local-only' });
    tx.objectStore('syncOutbox').put({ key: `transactions:${id(12)}`, entity: 'transactions', entity_id: id(12), operation: 'delete', payload: null });
  });
  const store = await upgradeAndSync(db, idb);
  const titles = (await store.list('transactions')).map((t) => t.title).sort();
  assert.deepEqual(titles, ['Local edit', 'Only on laptop']);
  ok('v4 laptop: queued edit and delete sent, unresolved conflict kept, nothing lost');
}
console.log(`\n${pass} upgrade checks passed`);
