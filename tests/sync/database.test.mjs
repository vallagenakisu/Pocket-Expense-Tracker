import { makeDb, rpc, ROOT } from './pg-harness.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const S = ROOT + 'supabase/';
const OLD_BASE = ROOT + 'tests/sync/fixtures/schema-v2-conflict-safe.sql';
const U = '11111111-1111-4111-8111-111111111111', V = '22222222-2222-4222-8222-222222222222';
const id = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const clk = (ms, dev = 'devA', c = 0) => `${String(ms).padStart(15, '0')}:${c.toString(36).padStart(4, '0')}:${dev}`;
let pass = 0; const ok = (m) => { pass++; console.log('  ✓', m); };

// 1. fresh project, run twice (idempotent)
{
  const db = await makeDb([S + 'schema.sql', S + 'schema.sql']); ok('fresh schema.sql runs twice');
}
// 2. upgrade from the old schema (with conflict-safe migration and existing data)
{
  const db = await makeDb([]);
  await db.exec(`insert into auth.users values ('${U}'),('${V}')`);
  await db.exec(fs.readFileSync(OLD_BASE, 'utf8'));
  await db.exec(`insert into public.transactions(id,user_id,kind,title,category,amount,date) values ('${id(900)}','${U}','expense','Old','Food',10,'2026-12-01')`);
  await db.exec(`insert into public.categories(id,user_id,name) values ('${id(901)}','${U}','Food')`);
  await db.exec(fs.readFileSync(S + 'migrations/20261213000000_seamless_sync.sql', 'utf8'));
  await db.exec(fs.readFileSync(S + 'migrations/20261213000000_seamless_sync.sql', 'utf8'));
  const p = await rpc(db, U, 'sync_pull', { p_since: 0 });
  assert.equal(p.changes.length, 2); assert.equal(p.has_more, false); ok('upgrade from old schema keeps rows, migration idempotent');
  // direct writes are no longer allowed for clients
  const g = await db.query(`select has_table_privilege('authenticated','public.transactions','INSERT') i, has_table_privilege('authenticated','public.transactions','SELECT') s`);
  assert.equal(g.rows[0].i, false); assert.equal(g.rows[0].s, true); ok('clients can read but not write tables directly');
}
// 3. behaviour
const db = await makeDb([S + 'schema.sql']);
await db.exec(`insert into auth.users values ('${U}'),('${V}')`);
const tx1 = { kind: 'expense', title: 'Lunch', category: 'Food', amount: 250, date: '2026-12-10', note: null, created_at: '2026-12-10T05:00:00Z' };
const all = (o, c) => Object.fromEntries(Object.keys(o).map((k) => [k, c]));
let r = await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: tx1, clock: all(tx1, clk(100)) }] });
assert.equal(r[0].status, 'ok');
let p = await rpc(db, U, 'sync_pull', { p_since: 0 });
const seq1 = p.cursor; assert.equal(p.changes[0].row.title, 'Lunch'); assert.equal(p.changes[0].row.user_id, undefined); ok('create + pull');
// re-push the same change: no new write
r = await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: tx1, clock: all(tx1, clk(100)) }] });
p = await rpc(db, U, 'sync_pull', { p_since: seq1 }); assert.equal(p.changes.length, 0); ok('repeating a change is a no-op');
// device A edits title (t=200), device B edits amount (t=150) -> both survive
await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: { title: 'Lunch with Rafi' }, clock: { title: clk(200, 'devA') } }] });
await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: { amount: 300 }, clock: { amount: clk(150, 'devB') } }] });
// device B also had an older title edit (t=120) -> loses
await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: { title: 'lunch' }, clock: { title: clk(120, 'devB') } }] });
p = await rpc(db, U, 'sync_pull', { p_since: 0 });
let row = p.changes.find((c) => c.row.id === id(1)).row;
assert.equal(row.title, 'Lunch with Rafi'); assert.equal(Number(row.amount), 300); ok('different fields merge; older same-field edit loses');
// clock comparison is byte order, not locale order
await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: { note: 'x' }, clock: { note: clk(300, 'devA') } }] });
await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: { note: 'y' }, clock: { note: clk(300, 'devB') } }] });
p = await rpc(db, U, 'sync_pull', { p_since: 0 }); row = p.changes.find((c) => c.row.id === id(1)).row;
assert.equal(row.note, 'y'); ok('equal times break ties by device id deterministically');
// delete wins over a later edit
await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: { deleted_at: '2026-12-11T00:00:00Z' }, clock: { deleted_at: clk(400) } }] });
await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(1), patch: { title: 'edited later' }, clock: { title: clk(500, 'devB') } }] });
p = await rpc(db, U, 'sync_pull', { p_since: 0 }); row = p.changes.find((c) => c.row.id === id(1)).row;
assert.ok(row.deleted_at); ok('deleted rows stay deleted after later edits');
// poison change is isolated
r = await rpc(db, U, 'sync_push', { p_changes: [
  { entity: 'transactions', id: id(2), patch: { ...tx1, amount: -5 }, clock: all(tx1, clk(600)) },
  { entity: 'transactions', id: id(3), patch: tx1, clock: all(tx1, clk(600)) },
  { entity: 'nope', id: id(4), patch: {}, clock: {} },
  { entity: 'transactions', id: 'not-a-uuid', patch: tx1, clock: all(tx1, clk(600)) },
  { entity: 'transactions', id: id(5), patch: { ...tx1, title: 'x'.repeat(500) }, clock: all(tx1, clk(600)) },
] });
assert.deepEqual(r.map((x) => x.status), ['rejected', 'ok', 'rejected', 'rejected', 'rejected']); console.log('    e.g.', r[0].error); ok('invalid changes are rejected individually; valid ones still apply');
// incomplete delete of an unknown row
r = await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(6), patch: { deleted_at: '2026-12-11T00:00:00Z' }, clock: { deleted_at: clk(700) } }] });
assert.equal(r[0].status, 'ok'); ok('deleting a record the server never saw is harmless');
// category de-duplication and default-category tombstone
const cat = (name) => ({ name, icon: '✦', color: '#999', kind: 'expense', created_at: '2026-12-10T00:00:00Z' });
r = await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'categories', id: id(10), patch: cat('Housing'), clock: all(cat(''), clk(800)) }] });
r = await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'categories', id: id(11), patch: cat('housing'), clock: all(cat(''), clk(801, 'devB')) }] });
assert.equal(r[0].status, 'merged'); assert.equal(r[0].into, id(10)); ok('same-name categories merge instead of failing');
const Z = '000000000000000:0000:seed';
r = await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'categories', id: id(12), patch: { ...cat('Transport'), deleted_at: '2026-12-11T00:00:00Z' }, clock: { ...all(cat(''), Z), deleted_at: clk(900) } }] });
r = await rpc(db, U, 'sync_push', { p_changes: [{ entity: 'categories', id: id(12), patch: cat('Transport'), clock: all(cat(''), Z) }] });
p = await rpc(db, U, 'sync_pull', { p_since: 0 }); row = p.changes.find((c) => c.row.id === id(12)).row;
assert.ok(row.deleted_at); ok('a deleted default category is not re-created by another device');
// other account cannot see or change
r = await rpc(db, V, 'sync_push', { p_changes: [{ entity: 'transactions', id: id(3), patch: { title: 'hack' }, clock: { title: clk(9e9) } }] });
assert.equal(r[0].status, 'rejected'); p = await rpc(db, V, 'sync_pull', { p_since: 0 }); assert.equal(p.changes.length, 0); ok('accounts are isolated');
await assert.rejects(rpc(db, '', 'sync_pull', { p_since: 0 })); ok('signed-out calls are refused');
// contributions
r = await rpc(db, U, 'sync_push', { p_changes: [
  { entity: 'goal_contributions', id: id(20), patch: { goal_id: id(30), amount: 500, date: '2026-12-10' }, clock: { goal_id: clk(1000), amount: clk(1000), date: clk(1000) } },
  { entity: 'goal_contributions', id: id(21), patch: { goal_id: id(30), amount: 700, date: '2026-12-10' }, clock: { goal_id: clk(1000, 'devB'), amount: clk(1000, 'devB'), date: clk(1000, 'devB') } }] });
assert.deepEqual(r.map((x) => x.status), ['ok', 'ok']); ok('contributions from two devices are separate rows');
// paging over 1200 rows
const big = [];
for (let i = 0; i < 1200; i++) big.push({ entity: 'transactions', id: id(10000 + i), patch: { ...tx1, title: 'T' + i }, clock: all(tx1, clk(2000 + i)) });
for (let i = 0; i < big.length; i += 200) await rpc(db, U, 'sync_push', { p_changes: big.slice(i, i + 200) });
let cursor = 0, seen = new Set(), pages = 0, more = true;
while (more) { const pg = await rpc(db, U, 'sync_pull', { p_since: cursor, p_limit: 500 }); pg.changes.forEach((c) => seen.add(c.entity + c.row.id)); assert.ok(pg.cursor >= cursor); cursor = pg.cursor; more = pg.has_more; pages++; }
assert.ok(seen.size >= 1200 + 6); ok(`pulled ${seen.size} rows in ${pages} pages`);
console.log(`\n${pass} database checks passed`);

// upgrade from the original production schema
{
  const db = await makeDb([]);
  await db.exec(`insert into auth.users values ('${U}')`);
  await db.exec(fs.readFileSync(ROOT + 'tests/sync/fixtures/schema-v1-original.sql', 'utf8'));
  await db.exec(`insert into public.transactions(id,user_id,kind,title,category,amount,date) values ('${id(1)}','${U}','expense','Old','Food',10,'2026-12-01')`);
  await db.exec(fs.readFileSync(S + 'migrations/20261213000000_seamless_sync.sql', 'utf8'));
  const p = await rpc(db, U, 'sync_pull', { p_since: 0 });
  assert.equal(p.changes.length, 1); console.log('  ✓ upgrade from the original production schema');
}
