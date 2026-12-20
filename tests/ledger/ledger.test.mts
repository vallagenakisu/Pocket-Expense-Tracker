// Accounting rules: the PRD's acceptance scenarios, reconciliation and edge cases.
import assert from 'node:assert/strict';
import {
  OUTSIDE, SAVINGS, UNALLOCATED,
  activeMonths, bucketUsage, bucketView, budgetLevel, checkMove, fillPlan, monthStats, monthSummary,
  parseAmount, poisha, position, savingsStats, sweepPlan, warnings,
  type LedgerBucket, type LedgerEntry,
} from '../../lib/ledger.ts';

let pass = 0;
const ok = (m: string) => { pass++; console.log('  ✓', m); };

const FOOD = 'b-food', TRANSPORT = 'b-transport', PERSONAL = 'b-personal', MISC = 'b-misc';
const buckets: LedgerBucket[] = [
  { id: FOOD, name: 'Food', monthly_budget: 5000 },
  { id: TRANSPORT, name: 'Transport', monthly_budget: 3000 },
  { id: PERSONAL, name: 'Personal' },
  { id: MISC, name: 'Miscellaneous', monthly_budget: 2000 },
];
let n = 0;
const e = (kind: string, amount: number, from: string | null, to: string | null, date = '2026-01-10'): LedgerEntry =>
  ({ id: `e${++n}`, kind, amount, date, from_account: from, to_account: to });
const income = (amount: number, date?: string) => e('income', amount, OUTSIDE, UNALLOCATED, date);
const allocate = (bucket: string, amount: number, date?: string) => e('allocation', amount, UNALLOCATED, bucket, date);
const spend = (bucket: string, amount: number, date?: string) => e('expense', amount, bucket, OUTSIDE, date);
const transfer = (from: string, to: string, amount: number, date?: string) => e('transfer', amount, from, to, date);
const save = (from: string, amount: number, date?: string) => e('savings_deposit', amount, from, SAVINGS, date);
const withdraw = (to: string, amount: number, date?: string) => e('savings_withdrawal', amount, SAVINGS, to, date);

/** Total = Unallocated + buckets + Savings, and it equals money added minus money spent. */
function reconciles(entries: LedgerEntry[]) {
  const p = position(entries, buckets);
  assert.equal(p.total, p.unallocated + p.inBuckets + p.savings);
  assert.equal(p.total, p.added - p.spent);
  return p;
}

// ---------------------------------------------------------------------------
// PRD acceptance scenarios
{
  const entries = [income(45000)];
  const p = reconciles(entries);
  assert.equal(p.total, poisha(45000));
  assert.equal(p.unallocated, poisha(45000));
  ok('scenario 1: adding ৳45,000 raises total and unallocated by ৳45,000');

  entries.push(allocate(FOOD, 5000));
  const p2 = reconciles(entries);
  assert.equal(p2.unallocated, poisha(40000));
  assert.equal(p2.buckets.get(FOOD), poisha(5000));
  assert.equal(p2.total, poisha(45000));
  ok('scenario 2: allocating ৳5,000 to Food moves it out of unallocated');

  entries.push(spend(FOOD, 200));
  const p3 = reconciles(entries);
  assert.equal(p3.buckets.get(FOOD), poisha(4800));
  assert.equal(monthStats(entries, '2026-01').spent, poisha(200));
  ok('scenario 3: spending ৳200 from Food lowers Food and raises expenses');

  entries.push(allocate(PERSONAL, 3000), transfer(PERSONAL, FOOD, 1000));
  const p4 = reconciles(entries);
  assert.equal(p4.buckets.get(PERSONAL), poisha(2000));
  assert.equal(p4.buckets.get(FOOD), poisha(5800));
  assert.equal(p4.total, p3.total);
  assert.equal(monthStats(entries, '2026-01').spent, poisha(200));
  ok('scenario 4: a transfer moves money and changes neither total nor expenses');

  entries.push(allocate(MISC, 2000), save(MISC, 2000));
  const p5 = reconciles(entries);
  assert.equal(p5.buckets.get(MISC), 0);
  assert.equal(p5.savings, poisha(2000));
  assert.equal(p5.total, p3.total);
  assert.equal(monthStats(entries, '2026-01').spent, poisha(200));
  ok('scenario 5: moving ৳2,000 into savings is not an expense and keeps the total');
}
{
  const entries = [income(10000, '2026-01-01'), allocate(FOOD, 5000, '2026-01-01'), spend(FOOD, 4000, '2026-01-20'),
    income(10000, '2026-02-01'), allocate(FOOD, 5000, '2026-02-01')];
  const p = reconciles(entries);
  assert.equal(p.buckets.get(FOOD), poisha(6000));
  assert.equal(monthStats(entries, '2026-02').spent, 0);
  assert.equal(monthStats(entries, '2026-01').spent, poisha(4000));
  assert.deepEqual(activeMonths(entries, '2026-02'), ['2026-02', '2026-01']);
  ok('scenario 6: Food carries ৳1,000 into February, +৳5,000 = ৳6,000; February spending starts at 0');
}
{
  const entries = [income(5000, '2026-03-01'), allocate(FOOD, 5000, '2026-03-01'), spend(FOOD, 4250, '2026-03-15')];
  const list = warnings(entries, buckets, '2026-03');
  const food = list.find((w) => w.bucketId === FOOD)!;
  assert.equal(food.level, 'high');
  assert.equal(food.message, 'Your Food bucket has used 85% of its monthly budget. You have ৳750 remaining.');
  ok('scenario 7: ৳4,250 of a ৳5,000 Food budget gives the 85% warning with ৳750 remaining');
}

// ---------------------------------------------------------------------------
// Editing and deleting
{
  const lunch = spend(FOOD, 250);
  const entries = [income(1000), allocate(FOOD, 1000), lunch];
  assert.equal(reconciles(entries).buckets.get(FOOD), poisha(750));
  const edited = entries.map((x) => (x.id === lunch.id ? { ...x, amount: 400 } : x));
  assert.equal(reconciles(edited).buckets.get(FOOD), poisha(600));
  const moved = entries.map((x) => (x.id === lunch.id ? { ...x, from_account: TRANSPORT } : x));
  const pm = reconciles(moved);
  assert.equal(pm.buckets.get(FOOD), poisha(1000));
  assert.equal(pm.buckets.get(TRANSPORT), poisha(-250));
  const deleted = entries.filter((x) => x.id !== lunch.id);
  assert.equal(reconciles(deleted).buckets.get(FOOD), poisha(1000));
  ok('editing or deleting an entry corrects every balance it touched');
}
{
  const entries = [income(100.1), income(200.2), allocate(FOOD, 0.3)];
  const p = reconciles(entries);
  assert.equal(p.unallocated, 30000);
  assert.equal(p.buckets.get(FOOD), 30);
  assert.equal(parseAmount('1,250.50'), 125050);
  assert.equal(parseAmount('৳ 300'), 30000);
  assert.equal(parseAmount('1.234'), null);
  assert.equal(parseAmount('-5'), null);
  ok('amounts are summed in whole poisha with no rounding drift');
}
{
  const legacy: LedgerEntry[] = [
    { id: 'old1', kind: 'income', amount: 50000, date: '2026-01-01' },
    { id: 'old2', kind: 'expense', amount: 700, date: '2026-01-02', from_account: null, to_account: null },
  ];
  const p = reconciles([...legacy, income(100)]);
  assert.equal(p.total, poisha(100));
  assert.equal(monthStats(legacy, '2026-01').spent, 0);
  ok('entries from before buckets stay in history but count toward nothing');
}
{
  const entries = [income(1000), allocate(FOOD, 1000), save(UNALLOCATED, 0.01), withdraw(TRANSPORT, 0.01)];
  const s = reconciles(entries);
  assert.equal(s.savings, 0);
  assert.equal(s.buckets.get(TRANSPORT), 1);
  const stats = savingsStats([...entries, save(FOOD, 300, '2026-02-01'), withdraw(UNALLOCATED, 100, '2026-02-03')]);
  assert.equal(stats.balance, poisha(200));
  assert.equal(stats.added, poisha(300.01));
  assert.equal(stats.withdrawn, poisha(100.01));
  assert.deepEqual(stats.months.map((m) => m.month), ['2026-02', '2026-01']);
  ok('savings: balance, total added, total withdrawn and per-month summary');
}

// ---------------------------------------------------------------------------
// Checks before saving
{
  const entries = [income(1000), allocate(FOOD, 300)];
  const p = position(entries, buckets);
  assert.deepEqual(checkMove({ kind: 'expense', amount: 0, from: FOOD, to: OUTSIDE }, p, buckets), { error: 'Enter an amount above ৳0.' });
  assert.deepEqual(checkMove({ kind: 'expense', amount: -5, from: FOOD, to: OUTSIDE }, p, buckets), { error: 'Enter an amount above ৳0.' });
  assert.deepEqual(checkMove({ kind: 'expense', amount: 250, from: FOOD, to: OUTSIDE }, p, buckets), { ok: true });
  const over = checkMove({ kind: 'expense', amount: 500, from: FOOD, to: OUTSIDE }, p, buckets);
  assert.ok('confirm' in over && over.confirm.includes('has only ৳300') && over.confirm.includes('৳200 short'));
  assert.ok('error' in checkMove({ kind: 'transfer', amount: 10, from: FOOD, to: FOOD }, p, buckets));
  assert.ok('error' in checkMove({ kind: 'expense', amount: 10, from: 'b-missing', to: OUTSIDE }, p, buckets));
  assert.ok('error' in checkMove({ kind: 'income', amount: 10, from: OUTSIDE, to: FOOD }, p, buckets));
  assert.ok('confirm' in checkMove({ kind: 'savings_withdrawal', amount: 10, from: SAVINGS, to: UNALLOCATED }, p, buckets));
  assert.ok('confirm' in checkMove({ kind: 'allocation', amount: 800, from: UNALLOCATED, to: FOOD }, p, buckets));
  assert.deepEqual(checkMove({ kind: 'income', amount: 1e6, from: OUTSIDE, to: UNALLOCATED }, p, buckets), { ok: true });
  ok('invalid entries are refused; spending more than a place holds needs confirming');
}
{
  const entries = [income(1000), allocate(FOOD, 300), spend(FOOD, 300)];
  const p = position(entries, buckets);
  assert.deepEqual(bucketUsage(FOOD, entries, p), { used: true, balance: 0, canDelete: false, canArchive: true });
  assert.deepEqual(bucketUsage(PERSONAL, entries, p), { used: false, balance: 0, canDelete: true, canArchive: true });
  const p2 = position([...entries, allocate(TRANSPORT, 10)], buckets);
  assert.equal(bucketUsage(TRANSPORT, [...entries, allocate(TRANSPORT, 10)], p2).canArchive, false);
  ok('only unused buckets can be deleted; a bucket must be empty to archive');
}

// ---------------------------------------------------------------------------
// Warnings
{
  assert.equal(budgetLevel(69.9), null);
  assert.equal(budgetLevel(70), 'info');
  assert.equal(budgetLevel(85), 'high');
  assert.equal(budgetLevel(100), 'exhausted');
  assert.equal(budgetLevel(100.1), 'over');
  assert.equal(budgetLevel(60, 60), 'high');
  assert.equal(budgetLevel(75, 80), 'info');
  ok('warning levels: 70% info, 85% (or the bucket threshold) high, 100% used up, above that over');
}
{
  const month = '2026-04';
  const entries = [income(20000, '2026-04-01'), allocate(FOOD, 5000, '2026-04-01'), allocate(TRANSPORT, 3000, '2026-04-01'),
    spend(FOOD, 5600, '2026-04-10'), spend(TRANSPORT, 100, '2026-04-10')];
  const list = warnings(entries, buckets, month);
  const food = list.filter((w) => w.bucketId === FOOD);
  assert.equal(food.length, 1);
  assert.equal(food[0].level, 'over');
  assert.equal(list[0].level, 'over');
  assert.ok(!list.some((w) => w.bucketId === TRANSPORT));
  assert.ok(list.every((w) => w.key.startsWith(month)));
  assert.equal(new Set(list.map((w) => w.key)).size, list.length);
  ok('one warning per bucket (the most serious), most serious first, keyed per month');
}
{
  const entries = [income(10000, '2026-05-01'), allocate(FOOD, 5000, '2026-05-01'), allocate(TRANSPORT, 3000, '2026-05-01'),
    allocate(MISC, 2000, '2026-05-01'), spend(FOOD, 4000, '2026-05-02'), spend(TRANSPORT, 2900, '2026-05-02'), spend(MISC, 100, '2026-05-02')];
  const list = warnings(entries, buckets, '2026-05');
  const month = list.find((w) => !w.bucketId)!;
  assert.equal(month.level, 'info');
  assert.ok(month.message.includes('৳7,000 of your ৳10,000'));
  assert.equal(list.find((w) => w.bucketId === TRANSPORT)!.level, 'high');
  const low = warnings([income(100, '2026-05-01'), allocate(FOOD, 100, '2026-05-01'), spend(FOOD, 1, '2026-05-02')], buckets, '2026-05');
  assert.equal(low.find((w) => w.bucketId === FOOD)!.level, 'low');
  ok('monthly total warnings and running-low warnings');
}

// ---------------------------------------------------------------------------
// Month start and month end
{
  const entries = [income(20000, '2026-06-01'), allocate(FOOD, 1500, '2026-06-01'), allocate(FOOD, 2000, '2026-05-30')];
  const plan = fillPlan(entries, buckets, '2026-06');
  assert.deepEqual(plan.map((l) => [l.bucket.id, l.amount]), [[FOOD, poisha(3500)], [TRANSPORT, poisha(3000)], [MISC, poisha(2000)]]);
  const archived = fillPlan(entries, buckets.map((b) => (b.id === MISC ? { ...b, archived_at: '2026-06-02' } : b)), '2026-06');
  assert.ok(!archived.some((l) => l.bucket.id === MISC));
  ok('fill plan tops each budgeted bucket up to its budget, less what this month already received');
}
{
  const entries = [income(9000), allocate(FOOD, 800), allocate(TRANSPORT, 500), spend(TRANSPORT, 600)];
  const plan = sweepPlan(entries, buckets);
  assert.deepEqual(plan.map((l) => [l.bucket.id, l.amount]), [[FOOD, poisha(800)]]);
  ok('end-of-month sweep offers only buckets with money left');
}
{
  const entries = [income(10000, '2026-07-01'), allocate(FOOD, 5000, '2026-07-01'), spend(FOOD, 1200, '2026-07-05'),
    save(FOOD, 800, '2026-07-31'), income(5000, '2026-08-01'), spend(FOOD, 100, '2026-08-02')];
  const july = monthSummary(entries, '2026-07');
  assert.equal(july.income, poisha(10000));
  assert.equal(july.spent, poisha(1200));
  assert.equal(july.spentByBucket.get(FOOD), poisha(1200));
  assert.equal(july.toSavings, poisha(800));
  assert.equal(july.closing, poisha(8800));
  assert.equal(monthSummary(entries, '2026-08').closing, poisha(13700));
  const view = bucketView(buckets[0], position(entries, buckets), monthStats(entries, '2026-08'));
  assert.deepEqual([view.balance, view.spent, view.remaining], [poisha(2900), poisha(100), poisha(4900)]);
  ok('month summary: income, spending by bucket, savings and money left at month end');
}

console.log(`\n${pass} ledger checks passed`);
