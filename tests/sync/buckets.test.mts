// Buckets migration: upgrade, the ledger check, new fields in sync, and two devices.
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeDb, rpc, ROOT } from './pg-harness.mjs';
import { createHlc } from '../../lib/hlc.ts';
import { LocalStore, type Category, type Tx } from '../../lib/local-store.ts';
import { SyncEngine } from '../../lib/sync-engine.ts';
import { OUTSIDE, SAVINGS, UNALLOCATED, poisha, position } from '../../lib/ledger.ts';

let pass = 0;
const ok = (m: string) => { pass++; console.log('  ✓', m); };
const S = ROOT + 'supabase/';
const M = S + 'migrations/';
const U = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const clk = (ms: number, dev = 'devA') => `${String(ms).padStart(15, '0')}:0000:${dev}`;
const all = (o: Record<string, unknown>, c: string) => Object.fromEntries(Object.keys(o).map((k) => [k, c]));
const push = (db: any, entity: string, rowId: string, patch: Record<string, unknown>, ms = 100) =>
  rpc(db, U, 'sync_push', { p_changes: [{ entity, id: rowId, patch, clock: all(patch, clk(ms)) }] });

const FOOD = id(500);
const entry = (kind: string, amount: number, from: string | null, to: string | null, extra: Record<string, unknown> = {}) =>
  ({ kind, title: kind, category: 'x', amount, date: '2026-12-21', note: null, from_account: from, to_account: to, created_at: '2026-12-21T05:00:00Z', ...extra });

// ---------------------------------------------------------------------------
// Upgrade an existing project (all earlier migrations, old rows), twice.
{
  const db = await makeDb([]);
  await db.exec(`insert into auth.users values ('${U}')`);
  await db.exec(fs.readFileSync(ROOT + 'tests/sync/fixtures/schema-v1-original.sql', 'utf8'));
  await db.exec(`insert into public.transactions(id,user_id,kind,title,category,amount,date) values ('${id(1)}','${U}','expense','Old','Food',10,'2026-12-01')`);
  await db.exec(`insert into public.categories(id,user_id,name) values ('${FOOD}','${U}','Food')`);
  for (const f of ['20261213000000_seamless_sync.sql', '20261213120000_bank_sms_import.sql', '20261221000000_buckets.sql', '20261221000000_buckets.sql',
    '20261230000000_spend_categories.sql', '20261230000000_spend_categories.sql'])
    await db.exec(fs.readFileSync(M + f, 'utf8'));
  const p = await rpc(db, U, 'sync_pull', { p_since: 0 });
  const old = p.changes.find((c: any) => c.entity === 'transactions').row;
  assert.equal(old.title, 'Old');
  assert.equal(old.from_account, null);
  const cat = p.changes.find((c: any) => c.entity === 'categories').row;
  assert.equal(cat.monthly_budget, null);
  assert.equal(cat.spend_category, null);
  assert.equal((await push(db, 'categories', FOOD, { spend_category: 'food' }))[0].status, 'ok');
  const sorted = await rpc(db, U, 'sync_pull', { p_since: 0 });
  assert.equal(sorted.changes.find((c: any) => c.entity === 'categories').row.spend_category, 'food');
  const r = await push(db, 'transactions', id(2), entry('allocation', 500, UNALLOCATED, FOOD));
  assert.equal(r[0].status, 'ok');
  await makeDb([S + 'schema.sql', S + 'schema.sql']);
  ok('migration upgrades an existing project, keeps old entries, runs twice; schema.sql runs twice');
}

// ---------------------------------------------------------------------------
const db = await makeDb([S + 'schema.sql']);
await db.exec(`insert into auth.users values ('${U}')`);
{
  const good: [string, number, string | null, string | null][] = [
    ['income', 45000, OUTSIDE, UNALLOCATED], ['allocation', 5000, UNALLOCATED, FOOD], ['expense', 250, FOOD, OUTSIDE],
    ['transfer', 100, FOOD, id(501)], ['savings_deposit', 300, FOOD, SAVINGS], ['savings_deposit', 300, UNALLOCATED, SAVINGS],
    ['savings_withdrawal', 50, SAVINGS, UNALLOCATED], ['savings_withdrawal', 50, SAVINGS, FOOD],
    ['expense', 70, null, null], ['income', 70, null, null],
  ];
  let n = 10;
  for (const [kind, amount, from, to] of good) {
    const r = await push(db, 'transactions', id(n++), entry(kind, amount, from, to, { merchant: 'Shop' }));
    assert.equal(r[0].status, 'ok', `${kind} ${from}→${to}: ${r[0].error}`);
  }
  ok('every allowed kind of move is accepted, and old-style entries still are');

  const bad: [string, string | null, string | null][] = [
    ['income', OUTSIDE, FOOD], ['expense', FOOD, UNALLOCATED], ['expense', UNALLOCATED, OUTSIDE], ['transfer', FOOD, FOOD],
    ['transfer', UNALLOCATED, FOOD], ['allocation', SAVINGS, FOOD], ['savings_deposit', OUTSIDE, SAVINGS],
    ['savings_withdrawal', SAVINGS, OUTSIDE], ['allocation', null, null], ['expense', FOOD, null], ['refund', OUTSIDE, UNALLOCATED],
  ];
  for (const [kind, from, to] of bad) {
    const r = await push(db, 'transactions', id(n++), entry(kind, 10, from, to));
    assert.equal(r[0].status, 'rejected', `${kind} ${from}→${to} should be refused`);
  }
  const long = await push(db, 'transactions', id(n++), entry('expense', 10, FOOD, OUTSIDE, { merchant: 'x'.repeat(121) }));
  assert.equal(long[0].status, 'rejected');
  ok('moves between the wrong places, unknown kinds and over-long merchants are refused');

  const p = await rpc(db, U, 'sync_pull', { p_since: 0 });
  const row = p.changes.find((c: any) => c.row.id === id(12)).row;
  assert.deepEqual([row.from_account, row.to_account, row.merchant], [FOOD, OUTSIDE, 'Shop']);
  ok('from, to and merchant come back in a pull');
}
{
  const bucket = { name: 'Food', icon: '◒', color: '#e6a277', kind: 'expense', monthly_budget: 5000, warning_threshold: 80, archived_at: null, created_at: '2026-12-21T05:00:00Z' };
  assert.equal((await push(db, 'categories', FOOD, bucket))[0].status, 'ok');
  assert.equal((await push(db, 'categories', id(502), { ...bucket, name: 'Rent', warning_threshold: 150 }))[0].status, 'rejected');
  assert.equal((await push(db, 'categories', id(503), { ...bucket, name: 'Gifts', monthly_budget: -1 }))[0].status, 'rejected');
  // Field-level merge: one device archives, another changes the budget.
  await rpc(db, U, 'sync_push', { p_changes: [
    { entity: 'categories', id: FOOD, patch: { archived_at: '2026-12-22T00:00:00Z' }, clock: { archived_at: clk(200, 'devA') } },
    { entity: 'categories', id: FOOD, patch: { monthly_budget: 6000 }, clock: { monthly_budget: clk(201, 'devB') } },
  ] });
  const p = await rpc(db, U, 'sync_pull', { p_since: 0 });
  const row = p.changes.find((c: any) => c.row.id === FOOD).row;
  assert.deepEqual([Number(row.monthly_budget), row.warning_threshold, row.archived_at !== null], [6000, 80, true]);
  ok('bucket budget, threshold and archive sync field by field; bad values are refused');

  assert.equal((await push(db, 'categories', FOOD, { spend_category: 'food' }, 300))[0].status, 'ok');
  assert.equal((await push(db, 'categories', FOOD, { spend_category: 'Not a key!' }, 301))[0].status, 'rejected');
  const after = (await rpc(db, U, 'sync_pull', { p_since: 0 })).changes.find((c: any) => c.row.id === FOOD).row;
  assert.deepEqual([after.spend_category, Number(after.monthly_budget)], ['food', 6000]);
  ok('a spending category syncs without touching other fields; a bad key is refused');
}

// ---------------------------------------------------------------------------
// Two devices with the app: money moved on one shows up on the other.
let T = Date.parse('2026-12-21T00:00:00Z');
async function device(name: string, idb = new IDBFactory()) {
  const store = new LocalStore(U, createHlc({ deviceId: name.padEnd(8, '0').slice(0, 8), now: () => (T += 1000) }), idb);
  const client = { auth: { getSession: async () => ({ data: { session: {} } }) }, rpc: async (fn: string, args: any) => ({ data: await rpc(db, U, fn, args), error: null }) };
  const engine = new SyncEngine({ client, store, userId: U, onDataChanged: () => {}, onStatus: () => {}, isOnline: () => true, attachListeners: false });
  await engine.start();
  await engine.syncNow();
  return { store, engine };
}
{
  const phone = await device('phone');
  const laptop = await device('laptop');
  const tx = (n: number, kind: Tx['kind'], amount: number, from: string, to: string): Tx =>
    ({ id: id(n), kind, title: kind, category: 'x', amount, date: '2026-12-21', note: null, from_account: from, to_account: to, created_at: new Date(T).toISOString() });
  const BILLS = id(600);
  const bills: Category = { id: BILLS, name: 'Bills', icon: '⌁', color: '#9298c2', kind: 'expense', monthly_budget: 2000, warning_threshold: null, spend_category: 'bills', archived_at: null, created_at: new Date(T).toISOString() };
  await phone.store.save('categories', bills);
  await phone.store.save('transactions', tx(700, 'income', 3000, OUTSIDE, UNALLOCATED));
  await phone.store.save('transactions', tx(701, 'allocation', 2000, UNALLOCATED, BILLS));
  // Offline on the laptop at the same time: spend from Bills.
  await laptop.store.save('transactions', tx(702, 'expense', 450.5, BILLS, OUTSIDE));
  await phone.engine.syncNow(); await laptop.engine.syncNow(); await phone.engine.syncNow();
  const mine = async (d: { store: LocalStore }) => {
    const entries = (await d.store.list('transactions')).filter((t) => [id(700), id(701), id(702)].includes(t.id));
    return position(entries, [bills]);
  };
  const [a, b] = [await mine(phone), await mine(laptop)];
  assert.equal(a.buckets.get(BILLS), poisha(1549.5));
  assert.equal(a.unallocated, poisha(1000));
  assert.deepEqual([b.buckets.get(BILLS), b.unallocated, b.total], [a.buckets.get(BILLS), a.unallocated, a.total]);
  const laptopBills = (await laptop.store.list('categories')).find((c) => c.id === BILLS)!;
  assert.equal(laptopBills.monthly_budget, 2000);
  assert.equal(laptopBills.spend_category, 'bills');
  ok('two devices: an allocation on one and an expense on the other add up to the same balances');

  // An app on an earlier version (v6, v7) downloads the new fields once after updating.
  for (const version of [6, 7]) {
  const idb = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const req = idb.open(`pocket-ledger-${U}`, version);
    req.onupgradeneeded = () => {
      for (const s of ['transactions', 'categories', 'goals', 'contributions', 'bankMessages']) req.result.createObjectStore(s, { keyPath: 'id' });
      for (const s of ['outbox', 'failed']) req.result.createObjectStore(s, { keyPath: 'key' });
      req.result.createObjectStore('meta', { keyPath: 'k' }).put({ k: 'cursor', v: 999999 });
      req.transaction!.objectStore('transactions').put({ id: id(701), kind: 'allocation', title: 'allocation', category: 'x', amount: 2000, date: '2026-12-21' });
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  const updated = await device('updated', idb);
  const upgraded = (await updated.store.list('transactions')).find((t) => t.id === id(701))!;
  assert.deepEqual([upgraded.from_account, upgraded.to_account], [UNALLOCATED, BILLS]);
  assert.equal((await updated.store.list('categories')).find((c) => c.id === BILLS)!.spend_category, 'bills');
  }
  ok('updating from the previous app version downloads the bucket fields');
}

console.log(`\n${pass} bucket checks passed`);
