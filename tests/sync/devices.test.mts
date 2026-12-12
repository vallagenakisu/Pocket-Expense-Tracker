import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import assert from 'node:assert/strict';
import { makeDb, rpc, ROOT } from './pg-harness.mjs';
import { createHlc } from '../../lib/hlc.ts';
import { LocalStore, type Tx } from '../../lib/local-store.ts';
import { SyncEngine } from '../../lib/sync-engine.ts';

const S = ROOT + 'supabase/';
const U = '11111111-1111-4111-8111-111111111111';
let T = Date.parse('2026-12-13T00:00:00Z');
const tick = (ms = 1000) => (T += ms);
let pass = 0; const ok = (m: string) => { pass++; console.log('  ✓', m); };

const db = await makeDb([S + 'schema.sql']);
await db.exec(`insert into auth.users values ('${U}')`);

type Device = Awaited<ReturnType<typeof device>>;
async function device(name: string, idb = new IDBFactory()) {
  const net = { online: true, failNext: 0, beforePushHook: null as null | (() => Promise<void>) };
  const hlc = createHlc({ deviceId: name.padEnd(8, '0').slice(0, 8), now: () => T });
  const store = new LocalStore(U, hlc, idb);
  const client = {
    auth: { getSession: async () => ({ data: { session: { user: { id: U } } } }) },
    rpc: async (fn: string, args: any) => {
      if (!net.online) return { data: null, error: { message: 'TypeError: Failed to fetch' } };
      if (net.failNext > 0) { net.failNext--; return { data: null, error: { message: 'Failed to fetch' } }; }
      if (fn === 'sync_push' && net.beforePushHook) { const h = net.beforePushHook; net.beforePushHook = null; await h(); }
      return { data: await rpc(db, U, fn, args), error: null };
    },
  };
  let changes = 0; let status: any = null;
  const engine = new SyncEngine({ client, store, userId: U, onDataChanged: () => changes++, onStatus: (s) => (status = s), isOnline: () => net.online, attachListeners: false });
  await engine.start();
  await engine.syncNow();
  const snapshot = async () => {
    const pick = (rows: any[]) => rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).sort()))).sort();
    return { tx: pick(await store.list('transactions')), cats: pick(await store.list('categories')), goals: pick(await store.list('savings_goals')), contribs: pick(await store.list('goal_contributions')) };
  };
  return { name, net, store, engine, snapshot, get status() { return status; }, idb };
}
async function syncAll(...ds: Device[]) { for (let i = 0; i < 2; i++) for (const d of ds) await d.engine.syncNow(); }
async function converged(...ds: Device[]) {
  const [first, ...rest] = await Promise.all(ds.map((d) => d.snapshot()));
  for (const s of rest) assert.deepEqual(s, first);
  for (const d of ds) { assert.equal(d.status.pending, 0, d.name + ' has pending changes'); }
  return first;
}
const tx = (id: string, over: Partial<Tx> = {}): Tx => ({ id, kind: 'expense', title: 'Lunch', category: 'Food & dining', amount: 250, date: '2026-12-13', note: null, created_at: new Date(T).toISOString(), ...over });
const uuid = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const get = async (d: Device, id: string) => (await d.store.list('transactions')).find((r) => r.id === id);

// --- Two fresh devices: defaults are shared, not duplicated
const A = await device('phone');
const B = await device('laptop');
await syncAll(A, B);
let snap = await converged(A, B);
assert.equal(snap.cats.length, 6); ok('two new devices share one set of 6 default categories');

// --- Offline create/edit on A, then online
A.net.online = false; tick();
await A.store.save('transactions', tx(uuid(1))); await A.engine.localChange();
tick(); await A.store.save('transactions', tx(uuid(1), { title: 'Lunch at Nori' })); await A.engine.localChange();
tick(); await A.store.save('transactions', tx(uuid(2), { title: 'Bus', amount: 40 })); await A.engine.localChange();
await A.engine.syncNow();
assert.equal(A.status.state, 'offline'); assert.equal(A.status.pending, 2); ok('offline: changes saved on device, 2 waiting, status says offline');
A.net.online = true; await syncAll(A, B);
assert.equal((await get(B, uuid(1)))?.title, 'Lunch at Nori'); await converged(A, B); ok('back online: changes reach the other device');

// --- Concurrent edits of different fields while both offline
A.net.online = B.net.online = false;
tick(); await A.store.save('transactions', { ...(await get(A, uuid(1)))!, title: 'Team lunch' });
tick(); await B.store.save('transactions', { ...(await get(B, uuid(1)))!, amount: 900 });
A.net.online = B.net.online = true; await syncAll(A, B);
let t1 = await get(A, uuid(1)); assert.equal(t1?.title, 'Team lunch'); assert.equal(t1?.amount, 900); await converged(A, B);
ok('title edited on one device + amount on the other: both kept, no prompt');

// --- Same field: later edit wins, even if the later device syncs first
A.net.online = B.net.online = false;
tick(); await A.store.save('transactions', { ...(await get(A, uuid(1)))!, title: 'Earlier title' });
tick(); await B.store.save('transactions', { ...(await get(B, uuid(1)))!, title: 'Later title' });
B.net.online = true; await B.engine.syncNow(); A.net.online = true; await syncAll(A, B);
assert.equal((await get(A, uuid(1)))?.title, 'Later title'); await converged(A, B); ok('same field edited on both: the later edit wins');

// --- Delete vs edit
A.net.online = B.net.online = false;
tick(); await A.store.remove('transactions', uuid(2));
tick(); await B.store.save('transactions', { ...(await get(B, uuid(2)))!, amount: 55 });
A.net.online = B.net.online = true; await syncAll(B, A);
assert.equal(await get(B, uuid(2)), undefined); await converged(A, B); ok('deleted on one device while edited on the other: stays deleted everywhere');

// --- Create then delete before syncing: nothing is sent
A.net.online = false; tick();
await A.store.save('transactions', tx(uuid(3), { title: 'Oops' })); await A.store.remove('transactions', uuid(3));
assert.equal((await A.store.counts()).pending, 0); A.net.online = true; ok('created and deleted while offline: nothing to send');

// --- Savings contributions on both devices add up
const goalId = uuid(50);
await A.store.save('savings_goals', { id: goalId, name: 'Bike', target: 5000, saved: 0, frequency: 'monthly', created_at: new Date(T).toISOString() });
await syncAll(A, B);
A.net.online = B.net.online = false;
tick(); await A.store.save('goal_contributions', { id: uuid(51), goal_id: goalId, amount: 500, date: '2026-12-13', created_at: new Date(T).toISOString() });
tick(); await B.store.save('goal_contributions', { id: uuid(52), goal_id: goalId, amount: 700, date: '2026-12-13', created_at: new Date(T).toISOString() });
A.net.online = B.net.online = true; await syncAll(A, B);
const total = (await A.store.list('goal_contributions')).filter((c) => c.goal_id === goalId).reduce((s, c) => s + c.amount, 0);
assert.equal(total, 1200); await converged(A, B); ok('goal contributions from two offline devices add up (500 + 700)');

// --- Same category created on both devices offline
A.net.online = B.net.online = false;
tick(); await A.store.save('categories', { id: uuid(60), name: 'Housing', icon: '⌂', color: '#999', kind: 'expense' });
tick(); await B.store.save('categories', { id: uuid(61), name: 'housing', icon: '⌂', color: '#999', kind: 'expense' });
A.net.online = B.net.online = true; await syncAll(A, B);
snap = await converged(A, B);
assert.equal(snap.cats.filter((c) => /housing/i.test(c)).length, 1); ok('"Housing" created on both devices becomes one category');

// --- An invalid change does not block the others
tick(); await A.store.save('transactions', tx(uuid(4), { title: 'Too big', amount: 1e13 }));
tick(); await A.store.save('transactions', tx(uuid(5), { title: 'Fine' }));
await A.engine.syncNow();
assert.equal(A.status.failed, 1); assert.equal(A.status.pending, 0); await B.engine.syncNow();
assert.ok(await get(B, uuid(5))); const failed = await A.store.failed(); assert.equal(failed[0].label, 'Too big');
console.log('    reason:', failed[0].error);
await A.store.discardFailed(failed[0].key); await A.engine.syncNow();
assert.equal(await get(A, uuid(4)), undefined); assert.equal(A.status.failed, 0); await converged(A, B);
ok('a refused change is set aside, others sync; discarding it restores the cloud copy');

// --- Edit made while a push is in flight
A.net.beforePushHook = async () => { tick(); await A.store.save('transactions', { ...(await get(A, uuid(5)))!, title: 'Edited mid-sync' }); };
tick(); await A.store.save('transactions', { ...(await get(A, uuid(5)))!, title: 'First edit' });
await A.engine.syncNow(); await syncAll(A, B);
assert.equal((await get(B, uuid(5)))?.title, 'Edited mid-sync'); await converged(A, B); ok('an edit made during a sync is not lost');

// --- Network drops mid-sync, then recovers
tick(); await A.store.save('transactions', tx(uuid(6), { title: 'Flaky' }));
A.net.failNext = 1; await A.engine.syncNow();
assert.equal(A.status.state, 'error'); assert.equal(A.status.pending, 1);
await A.engine.syncNow(); await B.engine.syncNow();
assert.equal(A.status.state, 'idle'); assert.ok(await get(B, uuid(6))); ok('failed sync keeps the change queued and succeeds on retry');

// --- A third device joins later and gets everything, including 1,200 more entries
for (let i = 0; i < 1200; i++) { tick(1); await A.store.save('transactions', tx(uuid(10000 + i), { title: 'Bulk ' + i })); }
await A.engine.syncNow();
const C = await device('tablet');
await syncAll(A, B, C);
snap = await converged(A, B, C);
assert.ok(snap.tx.length > 1200); ok(`new device downloads everything in pages (${snap.tx.length} entries)`);

console.log(`\n${pass} multi-device checks passed`);
