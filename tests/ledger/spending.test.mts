// Spending charts: which category an expense counts toward, and the periods it is added up in.
import assert from 'node:assert/strict';
import {
  SPEND_CATEGORIES, average, axisTop, byBucket, byCategory, categoryOf, guessCategory, pageOf, periodAt, periodLabel, rangeLabel, spending, sum, within,
  type SpendEntry,
} from '../../lib/spending.ts';

let pass = 0;
const ok = (m: string) => { pass++; console.log('  ✓', m); };

{
  const expected: Record<string, string> = {
    'Food & dining': 'food', Transport: 'transport', Utilities: 'bills', Shopping: 'shopping', Health: 'health', Other: 'other',
    Rent: 'home', 'Gas bill': 'bills', Dates: 'fun', Gym: 'health', Zakat: 'family', Tuition: 'education', Groceries: 'food', Xyz: 'other',
  };
  for (const [name, category] of Object.entries(expected)) assert.equal(guessCategory(name), category, name);
  assert.equal(guessCategory('Xyz', 'transport'), 'transport');
  assert.equal(categoryOf({ id: 'a', name: 'Food', spend_category: 'family' }), 'family');
  assert.equal(categoryOf({ id: 'a', name: 'Food', spend_category: 'from_a_newer_app' }), 'food');
  for (const c of SPEND_CATEGORIES) assert.match(c.id, /^[a-z][a-z_]{0,31}$/);
  ok('a bucket uses its chosen category, or a guess from its name and icon');
}
{
  let n = 0;
  const e = (kind: string, amount: number, from: string | null, to: string | null, date: string, category = ''): SpendEntry => ({ id: `e${++n}`, kind, amount, date, from_account: from, to_account: to, category });
  const buckets = [{ id: 'g', name: 'Groceries' }, { id: 'r', name: 'Eating out' }, { id: 't', name: 'Transport' }];
  const list = spending([
    e('expense', 100.1, 'g', 'outside', '2026-12-30'), e('expense', 50.2, 'r', 'outside', '2026-12-30'), e('expense', 30, 't', 'outside', '2026-12-29'),
    e('income', 9000, 'outside', 'unallocated', '2026-12-30'), e('transfer', 5, 'g', 't', '2026-12-30'), e('savings_deposit', 5, 'g', 'savings', '2026-12-30'),
    e('expense', 20, null, null, '2026-12-28', 'Transport'), e('expense', 7, null, null, '2026-12-28', 'Rent'), e('expense', 3, 'gone', 'outside', '2026-12-28', 'Petrol'),
  ], buckets);
  assert.equal(list.length, 6);
  assert.deepEqual(byCategory(list).map((c) => [c.id, c.amount]), [['home', 700], ['food', 15030], ['transport', 5300]]);
  assert.equal(sum(byCategory(list)), sum(list));
  assert.deepEqual(byBucket(list.filter((s) => s.category === 'food')).map((b) => [b.name, b.amount]), [['Groceries', 10010], ['Eating out', 5020]]);
  assert.equal(sum(list.filter((s) => s.legacy)), 2700);
  assert.equal(sum(within(list, { start: '2026-12-29', end: '2026-12-29' })), 3000);
  ok('only expenses count, two buckets can share a category, and old or orphaned entries are kept');
}
{
  const today = '2026-12-30'; // a Wednesday
  assert.deepEqual(pageOf('day', today, 0).map((p) => p.start), ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30']);
  assert.deepEqual(periodAt('week', today, 0), { start: '2026-12-27', end: '2027-01-02' });
  assert.deepEqual(periodAt('month', '2026-03-31', 1), { start: '2026-02-01', end: '2026-02-28' });
  assert.deepEqual(periodAt('month', '2027-01-15', 1), { start: '2026-12-01', end: '2026-12-31' });
  for (const unit of ['day', 'week', 'month'] as const) {
    const run = [...pageOf(unit, today, 2), ...pageOf(unit, today, 1), ...pageOf(unit, today, 0)];
    for (let i = 1; i < run.length; i++) {
      const next = new Date(run[i - 1].end + 'T12:00:00Z');
      next.setUTCDate(next.getUTCDate() + 1);
      assert.equal(run[i].start, next.toISOString().slice(0, 10), `${unit} ${i}`);
    }
  }
  ok('days, weeks and months follow on with no gap or overlap, across pages and years');
  assert.equal(periodLabel('day', periodAt('day', today, 1), today), 'Yesterday');
  assert.equal(rangeLabel('day', pageOf('day', today, 0)), '24–30 Dec');
  assert.equal(rangeLabel('month', pageOf('month', today, 0)), 'Jul – Dec 2026');
  assert.equal(average([0, 0, 300, 100], pageOf('day', today, 0).slice(3), '2026-12-29'), 200);
  for (const max of [1, 99, 100, 101, 15015, 1234567, 99999999]) assert.ok(axisTop(max) >= max && axisTop(max) < Math.max(max * 2.1, 201), String(max));
  ok('labels, averages and the axis');
}
console.log(`\n${pass} spending checks passed`);
