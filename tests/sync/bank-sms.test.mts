// Bank SMS import: parser, database functions and sync between devices.
// Sample messages follow the City Bank format with made-up numbers.
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeDb, rpc, ROOT } from './pg-harness.mjs';
import { createHlc, SEED_CLOCK } from '../../lib/hlc.ts';
import { LocalStore, type BankMessage } from '../../lib/local-store.ts';
import { SyncEngine } from '../../lib/sync-engine.ts';
import { bankMessageId, findExistingEntry, parseBankSms, reviewQueue, splitMessages, type BankTransaction } from '../../lib/bank-sms.ts';

let pass = 0;
const ok = (m: string) => { pass++; console.log('  ✓', m); };
const S = ROOT + 'supabase/';
const U = '11111111-1111-4111-8111-111111111111', V = '22222222-2222-4222-8222-222222222222';

const txn = (amount: string, direction: string, balance: string, link = 'AbC123x') =>
  `12-Dec-2026\nCITYTOUCH TXN\nTk. ${amount} ${direction}\nTk. ${balance} Balance\nA/C: 1234***5678\nNPSB Fee: Tk 10\nPlease rate us: https://s.cbl.fyi/s/${link}`;
const otp = (amount: string) =>
  `OTP is 4821 for Tk. ${amount} NPSB Transfer txn in Citytouch, validity 2 min. Please don't input this OTP anywhere if the amount doesn't match. Xy12+abCD`;
const W1 = txn('1,500', 'Withdrawal', '8,250');
const W1_AGAIN = txn('1,500', 'Withdrawal', '8,250', 'Zz9Yy8x');
const D1 = txn('12,000', 'Deposit', '20,250');

// ---------------------------------------------------------------------------
// Parser
{
  const w = parseBankSms(W1) as BankTransaction;
  assert.equal(w.type, 'transaction');
  assert.deepEqual([w.direction, w.amount, w.balance, w.fee, w.feeLabel, w.account, w.date, w.exact], ['withdrawal', 1500, 8250, 10, 'NPSB fee', '1234***5678', '2026-12-12', true]);
  ok('reads a City Bank withdrawal');
  const d = parseBankSms(D1) as BankTransaction;
  assert.deepEqual([d.direction, d.amount, d.balance], ['deposit', 12000, 20250]);
  ok('reads a City Bank deposit');
  const card = parseBankSms('11-Dec-2026\nE-COMM/POS TXN\nTk. 640 Purchased\nTk. 7,610 Balance\nA/C: 1234***5678\nPlease rate us: https://s.cbl.fyi/s/Pq7') as BankTransaction;
  assert.deepEqual([card.direction, card.amount, card.balance, card.fee, card.date, card.exact], ['withdrawal', 640, 7610, 0, '2026-12-11', true]);
  ok('reads a City Bank card purchase');
  assert.equal(parseBankSms(otp('1,500.00')).type, 'otp');
  assert.equal(parseBankSms('Get 20% cashback on Tk 5,000 purchase this Eid! T&C apply').type, 'other');
  assert.equal(parseBankSms('Dear customer, our branches stay closed on Friday.').type, 'other');
  ok('one-time passwords, offers and notices are not transactions');
  assert.equal((parseBankSms(W1_AGAIN) as BankTransaction).key, w.key);
  assert.notEqual(d.key, w.key);
  ok('the same transaction sent twice has one key');
  const guess = parseBankSms('Your A/C 1234***5678 has been debited by BDT 450.00 for a POS purchase on 05-Dec-2026.') as BankTransaction;
  assert.deepEqual([guess.type, guess.direction, guess.amount, guess.date, guess.exact], ['transaction', 'withdrawal', 450, '2026-12-05', false]);
  ok('other debit/credit formats are a best guess');

  const pasted = splitMessages(`${otp('1,500.00')}\n${W1}\n\n${D1}\n${W1_AGAIN}`);
  assert.equal(pasted.length, 4);
  assert.deepEqual(pasted.map((m) => parseBankSms(m.body).type), ['otp', 'transaction', 'transaction', 'transaction']);
  const pos = 'Your A/C 1234***5678 has been debited by BDT 450.00 for a POS purchase on 05-Dec-2026.';
  assert.deepEqual(splitMessages(`${D1}\n${pos}`).map((m) => m.body), [D1, pos]);
  ok('pasted messages are split apart');
  const exported = splitMessages(`# Pocket export\n--- 2026-12-12T08:03:00.000Z\n${W1}\n--- 2026-12-12T09:00:00.000Z\n${D1}\n`);
  assert.deepEqual(exported.map((m) => [m.body, m.receivedAt]), [[W1, '2026-12-12T08:03:00.000Z'], [D1, '2026-12-12T09:00:00.000Z']]);
  ok('export files keep each message and its time');

  const W3 = txn('300', 'Withdrawal', '7,950');
  const messages = [
    { id: 'a', body: W1, status: 'pending' as const, received_at: '2026-12-12T08:00:00Z' },
    { id: 'b', body: W1_AGAIN, status: 'pending' as const, received_at: '2026-12-12T08:01:00Z' },
    { id: 'c', body: D1, status: 'added' as const, transaction_id: 't1' },
    { id: 'd', body: txn('12,000', 'Deposit', '20,250', 'Qq1'), status: 'pending' as const },
    { id: 'e', body: W3.replace('12-Dec-2026', '13-Dec-2026'), status: 'pending' as const },
  ];
  const { queue, settled } = reviewQueue(messages, '2026-12-13');
  assert.deepEqual(queue.map((item) => [item.date, item.messages.map((m) => m.id)]), [['2026-12-13', ['e']], ['2026-12-12', ['a', 'b']]]);
  assert.deepEqual(settled.map((s) => [s.message.id, s.status, s.transaction_id]), [['d', 'added', 't1']]);
  ok('review queue: newest first, copies reviewed together, copies of reviewed ones settled');
  const entries = [{ id: 't9', kind: 'expense', amount: 1510, date: '2026-12-12' }, { id: 't8', kind: 'income', amount: 1500, date: '2026-12-12' }];
  assert.equal(findExistingEntry(entries, queue[1], new Set())?.id, 't9');
  assert.equal(findExistingEntry(entries, queue[1], new Set(['t9'])), null);
  ok('finds an entry already in Pocket (with the fee), unless another message claimed it');
}

// ---------------------------------------------------------------------------
// Database
async function call(db: any, uid: string, sql: string, params: unknown[] = []) {
  return db.transaction(async (tx: any) => {
    await tx.query(`select set_config('app.uid', $1, true)`, [uid]);
    return (await tx.query(sql, params)).rows[0]?.r;
  });
}
const inbox = (db: any, key: string, body: string) => call(db, '', 'select public.sms_inbox_push($1, $2) r', [key, body]);

{
  // Upgrade an existing project, twice (idempotent), and a fresh one.
  const db = await makeDb([]);
  await db.exec(`insert into auth.users values ('${U}')`);
  await db.exec(fs.readFileSync(ROOT + 'tests/sync/fixtures/schema-v1-original.sql', 'utf8'));
  await db.exec(`insert into public.transactions(id,user_id,kind,title,category,amount,date) values ('aaaaaaaa-0000-4000-8000-000000000001','${U}','expense','Old','Food',10,'2026-12-01')`);
  await db.exec(fs.readFileSync(S + 'migrations/20261213000000_seamless_sync.sql', 'utf8'));
  await db.exec(fs.readFileSync(S + 'migrations/20261213120000_bank_sms_import.sql', 'utf8'));
  await db.exec(fs.readFileSync(S + 'migrations/20261213120000_bank_sms_import.sql', 'utf8'));
  const p = await rpc(db, U, 'sync_pull', { p_since: 0 });
  assert.equal(p.changes.length, 1);
  await makeDb([S + 'schema.sql', S + 'schema.sql']);
  ok('migration upgrades an existing project and runs twice; schema.sql runs twice');
}

const db = await makeDb([S + 'schema.sql']);
await db.exec(`insert into auth.users values ('${U}'),('${V}')`);
{
  const priv = (await db.query(`select
      has_function_privilege('anon', 'public.sms_inbox_push(text,text,timestamptz)', 'EXECUTE') anon_inbox,
      has_function_privilege('anon', 'public.sms_import_key_create()', 'EXECUTE') anon_key,
      has_table_privilege('authenticated', 'public.sms_import_keys', 'SELECT') read_keys,
      has_table_privilege('authenticated', 'public.bank_messages', 'INSERT') write_messages,
      has_table_privilege('authenticated', 'public.bank_messages', 'SELECT') read_messages`)).rows[0] as Record<string, boolean>;
  assert.deepEqual(priv, { anon_inbox: true, anon_key: false, read_keys: false, write_messages: false, read_messages: true });
  ok('the automation can only call the inbox; keys are unreadable; messages are written only through functions');
}

await assert.rejects(inbox(db, 'pocket_nope', W1), /Unknown import key/);
await assert.rejects(call(db, '', 'select public.sms_import_key_create() r'), /Authentication required/);
const key: string = await call(db, U, 'select public.sms_import_key_create() r');
assert.match(key, /^pocket_[0-9a-f]{64}$/);
const stored = (await db.query(`select key_hash from public.sms_import_keys where user_id = '${U}'`)).rows[0] as { key_hash: string };
assert.ok(!stored.key_hash.includes(key.slice(7)));
ok('a key is needed; only its hash is stored');

assert.deepEqual(await inbox(db, key, otp('1,500.00')), { status: 'ignored', reason: 'one-time code' });
assert.deepEqual(await inbox(db, key, 'Dear customer, our branches stay closed on Friday.'), { status: 'ignored', reason: 'not a transaction' });
assert.equal(((await db.query('select count(*)::int n from public.bank_messages')).rows[0] as { n: number }).n, 0);
ok('one-time passwords and other messages are never stored');

assert.deepEqual(await inbox(db, key, W1), { status: 'added' });
assert.deepEqual(await inbox(db, key, '11-Dec-2026\nE-COMM/POS TXN\nTk. 640 Purchased\nTk. 7,610 Balance\nA/C: 1234***5678'), { status: 'added' });
await db.exec(`delete from public.bank_messages where body like '%E-COMM%'`);
assert.deepEqual(await inbox(db, key, W1), { status: 'duplicate' });
const row = (await db.query(`select id, status, field_clock from public.bank_messages`)).rows[0] as { id: string; status: string; field_clock: Record<string, string> };
assert.equal(row.id, await bankMessageId(U, W1));
assert.equal(row.status, 'pending');
assert.equal(row.field_clock.status, SEED_CLOCK);
ok('a new message is stored once, with the same id the app computes');

let pulled = await rpc(db, U, 'sync_pull', { p_since: 0 });
assert.ok(pulled.changes.some((c: any) => c.entity === 'bank_messages' && c.row.body === W1 && c.row.user_id === undefined));
assert.equal((await rpc(db, V, 'sync_pull', { p_since: 0 })).changes.length, 0);
ok('messages reach their own account through sync_pull only');

const info = await call(db, U, 'select public.sms_import_key_info() r');
assert.ok(info.created_at && info.last_used_at);
const replaced: string = await call(db, U, 'select public.sms_import_key_create() r');
await assert.rejects(inbox(db, key, D1), /Unknown import key/);
assert.deepEqual(await inbox(db, replaced, D1), { status: 'added' });
await call(db, U, 'select public.sms_import_key_revoke() r');
await assert.rejects(inbox(db, replaced, D1), /Unknown import key/);
assert.equal(await call(db, U, 'select public.sms_import_key_info() r'), null);
ok('replacing or turning off the key stops the old one');

const bad = await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'bank_messages', id: row.id, patch: { status: 'maybe' }, clock: { status: '000000000100000:0000:devA0000' } }] });
assert.equal(bad[0].status, 'rejected');
ok('an unknown status is refused');

// ---------------------------------------------------------------------------
// Two devices: an SMS arrives, the phone reviews it, the laptop sees the result.
let T = Date.parse('2026-12-13T00:00:00Z');
async function device(name: string, idb = new IDBFactory()) {
  const store = new LocalStore(U, createHlc({ deviceId: name.padEnd(8, '0').slice(0, 8), now: () => (T += 1000) }), idb);
  const client = { auth: { getSession: async () => ({ data: { session: {} } }) }, rpc: async (fn: string, args: any) => ({ data: await rpc(db, U, fn, args), error: null }) };
  const engine = new SyncEngine({ client, store, userId: U, onDataChanged: () => {}, onStatus: () => {}, isOnline: () => true, attachListeners: false });
  await engine.start();
  await engine.syncNow();
  return { store, engine, idb };
}
const phone = await device('phone');
const laptop = await device('laptop');
const pending = (await laptop.store.list('bank_messages')).filter((m) => m.status === 'pending');
assert.deepEqual(pending.map((m) => m.body).sort(), [D1, W1].sort());
ok('pending messages download to every device');

// The laptop imports the Mac history, which contains W1 again plus a new message.
const W2 = txn('300', 'Withdrawal', '7,950');
for (const body of [W1, W2]) {
  await laptop.store.seed('bank_messages', { id: await bankMessageId(U, body), body, received_at: '2026-12-12T08:00:00.000Z', status: 'pending', created_at: '2026-12-12T08:00:00.000Z' });
}
// Meanwhile the phone adds W1 as an expense.
const w1 = (await phone.store.list('bank_messages')).find((m) => m.body === W1)!;
await phone.store.save('transactions', { id: 'aaaaaaaa-0000-4000-8000-000000000099', kind: 'expense', title: 'Groceries', category: 'Food & dining', amount: 1510, date: '2026-12-12', note: null, created_at: new Date(T).toISOString() });
await phone.store.save('bank_messages', { ...w1, status: 'added', transaction_id: 'aaaaaaaa-0000-4000-8000-000000000099' });
await phone.engine.syncNow();
await laptop.engine.syncNow();
await phone.engine.syncNow();
const mine = async (d: typeof phone) => Object.fromEntries((await d.store.list('bank_messages')).map((m: BankMessage) => [m.body, m.status]));
assert.deepEqual(await mine(laptop), { [W1]: 'added', [D1]: 'pending', [W2]: 'pending' });
assert.deepEqual(await mine(phone), await mine(laptop));
// A device that imported W1 before it ever synced sends it with seed clocks: still added.
const seedAll = (o: Record<string, unknown>) => Object.fromEntries(Object.keys(o).map((k) => [k, SEED_CLOCK]));
const stale = { body: W1, received_at: '2026-12-12T08:00:00.000Z', status: 'pending', created_at: '2026-12-12T08:00:00.000Z' };
await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'bank_messages', id: w1.id, patch: stale, clock: seedAll(stale) }] });
assert.equal(((await db.query(`select status from public.bank_messages where id = '${w1.id}'`)).rows[0] as { status: string }).status, 'added');
ok('an import from the Mac never undoes a review made on the phone');

// An app that was on the previous version downloads bank messages once after updating.
{
  const idb = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const req = idb.open(`pocket-ledger-${U}`, 5);
    req.onupgradeneeded = () => {
      for (const s of ['transactions', 'categories', 'goals', 'contributions']) req.result.createObjectStore(s, { keyPath: 'id' });
      for (const s of ['outbox', 'failed']) req.result.createObjectStore(s, { keyPath: 'key' });
      req.result.createObjectStore('meta', { keyPath: 'k' }).put({ k: 'cursor', v: 999999 });
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  const updated = await device('updated', idb);
  assert.equal(Object.keys(await mine(updated)).length, 3);
  ok('updating from the previous app version downloads bank messages');
}

console.log(`\n${pass} bank SMS checks passed`);
