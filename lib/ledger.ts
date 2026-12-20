// Pocket's accounting: buckets, unallocated money and the savings pool.
//
// Nothing here stores a balance. Every entry moves money from one place to
// another, and a place's balance is what came in minus what went out. So:
//   * Total = Unallocated + all buckets + Savings, always (it equals income
//     minus expenses, because every other move stays inside Pocket);
//   * editing or deleting an entry corrects every balance it touched;
//   * entries added on two devices at once simply add up.
// All sums are in whole poisha, so there are no rounding errors.
//
// Entries from before buckets existed have no from/to. They stay in the
// history but count toward no balance (a fresh start).

export const OUTSIDE = 'outside';
export const UNALLOCATED = 'unallocated';
export const SAVINGS = 'savings';

export type EntryKind = 'income' | 'expense' | 'allocation' | 'transfer' | 'savings_deposit' | 'savings_withdrawal';
export const ENTRY_KINDS: EntryKind[] = ['income', 'expense', 'allocation', 'transfer', 'savings_deposit', 'savings_withdrawal'];

/** The fields the ledger reads from an entry. */
export type LedgerEntry = {
  id: string;
  kind: string;
  amount: number;
  date: string;
  from_account?: string | null;
  to_account?: string | null;
};

/** The fields the ledger reads from a bucket. */
export type LedgerBucket = {
  id: string;
  name: string;
  monthly_budget?: number | null;
  warning_threshold?: number | null;
  archived_at?: string | null;
};

// ---------------------------------------------------------------------------
// Money

/** Taka (as stored) to whole poisha. */
export const poisha = (taka: number) => Math.round(Number(taka) * 100);
/** Whole poisha to taka. */
export const taka = (p: number) => p / 100;

// Built by hand: 'en-BD' currency formatting shows "BDT 750" on some devices and "৳750" on others.
const formatter = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
/** Format poisha as BDT, e.g. ৳4,200 or −৳250.50. */
export const formatPoisha = (p: number) => (p < 0 ? '−৳' : '৳') + formatter.format(Math.abs(taka(p)));
/** Format taka (as stored) as BDT. */
export const formatTaka = (t: number) => formatPoisha(poisha(t));

/** Read a typed amount ("1,250.5", "৳ 300") as poisha; null when it is not a usable amount. */
export function parseAmount(text: string): number | null {
  const cleaned = text.replace(/[৳,\s]/g, '').replace(/^tk\.?/i, '');
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return null;
  return poisha(Number(cleaned));
}

// ---------------------------------------------------------------------------
// Where money can move

/** Old entries (no from/to) are history only. */
export const counts = (entry: LedgerEntry) =>
  !!entry.from_account && !!entry.to_account && entry.from_account !== entry.to_account;

const isBucket = (place: string | null | undefined, bucketIds: Set<string>) => !!place && bucketIds.has(place);

/** The places an entry of each kind may move money between. */
export function routeError(kind: string, from: string | null | undefined, to: string | null | undefined, bucketIds: Set<string>): string | null {
  const bucket = (p: string | null | undefined) => isBucket(p, bucketIds);
  switch (kind) {
    case 'income':
      return from === OUTSIDE && to === UNALLOCATED ? null : 'Money you add goes into Unallocated.';
    case 'allocation':
      return from === UNALLOCATED && bucket(to) ? null : 'Choose a bucket to fill.';
    case 'expense':
      return bucket(from) && to === OUTSIDE ? null : 'Choose the bucket this was paid from.';
    case 'transfer':
      if (!bucket(from) || !bucket(to)) return 'Choose two buckets.';
      return from === to ? 'Choose two different buckets.' : null;
    case 'savings_deposit':
      return (from === UNALLOCATED || bucket(from)) && to === SAVINGS ? null : 'Choose where the savings come from.';
    case 'savings_withdrawal':
      return from === SAVINGS && (to === UNALLOCATED || bucket(to)) ? null : 'Choose where the money goes.';
    default:
      return 'Unknown kind of entry.';
  }
}

// ---------------------------------------------------------------------------
// Balances

export type Position = {
  unallocated: number;
  savings: number;
  buckets: Map<string, number>;
  /** Sum of all bucket balances (archived ones included). */
  inBuckets: number;
  /** Unallocated + buckets + savings. */
  total: number;
  /** All money ever added. */
  added: number;
  /** All money ever spent. */
  spent: number;
};

/** Every place's balance, in poisha. */
export function position(entries: LedgerEntry[], buckets: { id: string }[]): Position {
  const balance = new Map<string, number>();
  let added = 0;
  let spent = 0;
  for (const entry of entries) {
    if (!counts(entry)) continue;
    const amount = poisha(entry.amount);
    balance.set(entry.from_account!, (balance.get(entry.from_account!) ?? 0) - amount);
    balance.set(entry.to_account!, (balance.get(entry.to_account!) ?? 0) + amount);
    if (entry.from_account === OUTSIDE) added += amount;
    if (entry.to_account === OUTSIDE) spent += amount;
  }
  const bucketBalances = new Map<string, number>();
  let inBuckets = 0;
  for (const bucket of buckets) {
    const value = balance.get(bucket.id) ?? 0;
    bucketBalances.set(bucket.id, value);
    inBuckets += value;
  }
  const unallocated = balance.get(UNALLOCATED) ?? 0;
  const savings = balance.get(SAVINGS) ?? 0;
  return { unallocated, savings, buckets: bucketBalances, inBuckets, total: unallocated + inBuckets + savings, added, spent };
}

/** The balance of one place (a bucket id, UNALLOCATED or SAVINGS). */
export function balanceOf(pos: Position, place: string) {
  if (place === UNALLOCATED) return pos.unallocated;
  if (place === SAVINGS) return pos.savings;
  return pos.buckets.get(place) ?? 0;
}

// ---------------------------------------------------------------------------
// Checking a move before it is saved

export type MoveCheck = { error: string } | { confirm: string } | { ok: true };

/**
 * Check a new or edited entry. `pos` must leave out the entry being edited.
 * Spending more than a place holds is allowed, but only after confirming.
 */
export function checkMove(
  move: { kind: string; amount: number; from: string | null; to: string | null },
  pos: Position,
  buckets: LedgerBucket[],
): MoveCheck {
  if (!Number.isFinite(move.amount) || poisha(move.amount) <= 0) return { error: 'Enter an amount above ৳0.' };
  const active = new Set(buckets.map((b) => b.id));
  const error = routeError(move.kind, move.from, move.to, active);
  if (error) return { error };
  if (move.from === OUTSIDE || !move.from) return { ok: true };
  const amount = poisha(move.amount);
  const available = balanceOf(pos, move.from);
  if (amount <= available) return { ok: true };
  const name = placeName(move.from, buckets);
  const short = formatPoisha(amount - Math.max(0, available));
  const has = available > 0 ? `has only ${formatPoisha(available)}` : available < 0 ? `is already ${formatPoisha(-available)} below zero` : 'is empty';
  return { confirm: `${name} ${has}. This leaves it ${short} short. Continue anyway?` };
}

export function placeName(place: string | null | undefined, buckets: { id: string; name: string }[]) {
  if (place === UNALLOCATED) return 'Unallocated';
  if (place === SAVINGS) return 'Savings';
  if (place === OUTSIDE) return 'Outside';
  if (!place) return 'a bucket';
  return buckets.find((b) => b.id === place)?.name ?? 'A deleted bucket';
}

// ---------------------------------------------------------------------------
// Months

/** "2026-12" from "2026-12-21". */
export const monthOf = (date: string) => date.slice(0, 7);

export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function monthLabel(month: string) {
  const [y, m] = month.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
}

export function previousMonth(month: string) {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

export type MonthStats = {
  income: number;
  spent: number;
  spentByBucket: Map<string, number>;
  allocatedByBucket: Map<string, number>;
  toSavings: number;
  fromSavings: number;
};

/** What happened in one month. Spending counters start at zero every month; balances do not. */
export function monthStats(entries: LedgerEntry[], month: string): MonthStats {
  const stats: MonthStats = { income: 0, spent: 0, spentByBucket: new Map(), allocatedByBucket: new Map(), toSavings: 0, fromSavings: 0 };
  for (const entry of entries) {
    if (!counts(entry) || monthOf(entry.date) !== month) continue;
    const amount = poisha(entry.amount);
    if (entry.from_account === OUTSIDE) stats.income += amount;
    if (entry.to_account === OUTSIDE) {
      stats.spent += amount;
      stats.spentByBucket.set(entry.from_account!, (stats.spentByBucket.get(entry.from_account!) ?? 0) + amount);
    }
    if (entry.kind === 'allocation')
      stats.allocatedByBucket.set(entry.to_account!, (stats.allocatedByBucket.get(entry.to_account!) ?? 0) + amount);
    if (entry.to_account === SAVINGS) stats.toSavings += amount;
    if (entry.from_account === SAVINGS) stats.fromSavings += amount;
  }
  return stats;
}

export type BucketView = {
  bucket: LedgerBucket;
  balance: number;
  budget: number;
  spent: number;
  /** Budget minus spending this month (can be negative). */
  remaining: number;
  /** Share of the budget spent this month, in percent; null without a budget. */
  used: number | null;
};

export function bucketView(bucket: LedgerBucket, pos: Position, stats: MonthStats): BucketView {
  const budget = bucket.monthly_budget ? poisha(bucket.monthly_budget) : 0;
  const spent = stats.spentByBucket.get(bucket.id) ?? 0;
  return {
    bucket,
    balance: pos.buckets.get(bucket.id) ?? 0,
    budget,
    spent,
    remaining: budget - spent,
    used: budget > 0 ? (spent / budget) * 100 : null,
  };
}

/** The month's budget is the sum of every active bucket's monthly budget. */
export const monthBudget = (buckets: LedgerBucket[]) =>
  buckets.filter((b) => !b.archived_at).reduce((sum, b) => sum + (b.monthly_budget ? poisha(b.monthly_budget) : 0), 0);

// ---------------------------------------------------------------------------
// Warnings

export type WarningLevel = 'info' | 'high' | 'exhausted' | 'over' | 'low';
export type Warning = {
  /** Unique per month, scope and level: dismissing hides it until the next level or month. */
  key: string;
  level: WarningLevel;
  bucketId?: string;
  title: string;
  message: string;
};
const SEVERITY: Record<WarningLevel, number> = { info: 1, low: 2, high: 2, exhausted: 3, over: 4 };
export const severity = (w: Warning) => SEVERITY[w.level];

/** 70%: info, threshold (85% unless set): high, 100%: exhausted, above: over. */
export function budgetLevel(used: number, threshold?: number | null): Exclude<WarningLevel, 'low'> | null {
  const high = threshold && threshold > 0 && threshold < 100 ? threshold : 85;
  if (used > 100) return 'over';
  if (used >= 100) return 'exhausted';
  if (used >= high) return 'high';
  if (used >= 70 && high > 70) return 'info';
  return null;
}

/** A bucket is running low when less than 15% of its monthly budget is left in it. */
const LOW_SHARE = 0.15;

export function warnings(entries: LedgerEntry[], buckets: LedgerBucket[], month: string): Warning[] {
  const active = buckets.filter((b) => !b.archived_at);
  const pos = position(entries, buckets);
  const stats = monthStats(entries, month);
  const list: Warning[] = [];
  for (const bucket of active) {
    const view = bucketView(bucket, pos, stats);
    const candidates: Warning[] = [];
    if (view.used !== null) {
      const level = budgetLevel(view.used, bucket.warning_threshold);
      const pct = Math.floor(view.used);
      if (level === 'over')
        candidates.push({ key: `${month}:${bucket.id}:over`, level, bucketId: bucket.id, title: `${bucket.name} is over budget`,
          message: `You have spent ${formatPoisha(view.spent)} of your ${formatPoisha(view.budget)} ${bucket.name} budget this month, ${formatPoisha(-view.remaining)} over.` });
      else if (level === 'exhausted')
        candidates.push({ key: `${month}:${bucket.id}:exhausted`, level, bucketId: bucket.id, title: `${bucket.name} budget used up`,
          message: `Your ${bucket.name} bucket has used 100% of its monthly budget.` });
      else if (level)
        candidates.push({ key: `${month}:${bucket.id}:${level}`, level, bucketId: bucket.id, title: level === 'high' ? `High spending on ${bucket.name}` : `${bucket.name} at ${pct}%`,
          message: `Your ${bucket.name} bucket has used ${pct}% of its monthly budget. You have ${formatPoisha(view.remaining)} remaining.` });
    }
    if (view.balance < 0)
      candidates.push({ key: `${month}:${bucket.id}:negative`, level: 'over', bucketId: bucket.id, title: `${bucket.name} is overspent`,
        message: `${bucket.name} is ${formatPoisha(-view.balance)} below zero. Move money into it to cover the difference.` });
    else if (view.budget > 0 && view.balance < view.budget * LOW_SHARE && stats.spentByBucket.has(bucket.id))
      candidates.push({ key: `${month}:${bucket.id}:low`, level: 'low', bucketId: bucket.id, title: `${bucket.name} is running low`,
        message: `Only ${formatPoisha(view.balance)} is left in ${bucket.name}.` });
    // One warning per bucket: the most serious.
    candidates.sort((a, b) => severity(b) - severity(a));
    if (candidates[0]) list.push(candidates[0]);
  }
  const budget = monthBudget(buckets);
  if (budget > 0) {
    const used = (stats.spent / budget) * 100;
    const level = budgetLevel(used);
    const pct = Math.floor(used);
    if (level)
      list.push({
        key: `${month}:month:${level}`,
        level,
        title: level === 'over' ? 'Monthly budget exceeded' : level === 'exhausted' ? 'Monthly budget used up' : `${pct}% of this month's budget spent`,
        message: level === 'over'
          ? `You have spent ${formatPoisha(stats.spent)} this month, ${formatPoisha(stats.spent - budget)} more than your ${formatPoisha(budget)} budget.`
          : `You have spent ${formatPoisha(stats.spent)} of your ${formatPoisha(budget)} monthly budget. ${formatPoisha(Math.max(0, budget - stats.spent))} remaining.`,
      });
  }
  return list.sort((a, b) => severity(b) - severity(a));
}

// ---------------------------------------------------------------------------
// Month start and month end

export type PlanLine = { bucket: LedgerBucket; amount: number };

/** Fill each budgeted bucket from Unallocated, less what was already put in this month. */
export function fillPlan(entries: LedgerEntry[], buckets: LedgerBucket[], month: string): PlanLine[] {
  const stats = monthStats(entries, month);
  return buckets
    .filter((b) => !b.archived_at && b.monthly_budget && b.monthly_budget > 0)
    .map((bucket) => ({ bucket, amount: Math.max(0, poisha(bucket.monthly_budget!) - (stats.allocatedByBucket.get(bucket.id) ?? 0)) }))
    .filter((line) => line.amount > 0);
}

/** What is left in each bucket, to move into savings at the end of a month. */
export function sweepPlan(entries: LedgerEntry[], buckets: LedgerBucket[]): PlanLine[] {
  const pos = position(entries, buckets);
  return buckets
    .filter((b) => !b.archived_at)
    .map((bucket) => ({ bucket, amount: pos.buckets.get(bucket.id) ?? 0 }))
    .filter((line) => line.amount > 0);
}

export type SavingsStats = { balance: number; added: number; withdrawn: number; months: { month: string; added: number; withdrawn: number }[] };

export function savingsStats(entries: LedgerEntry[]): SavingsStats {
  let added = 0;
  let withdrawn = 0;
  const months = new Map<string, { added: number; withdrawn: number }>();
  for (const entry of entries) {
    if (!counts(entry)) continue;
    const amount = poisha(entry.amount);
    const row = months.get(monthOf(entry.date)) ?? { added: 0, withdrawn: 0 };
    if (entry.to_account === SAVINGS) { added += amount; row.added += amount; }
    else if (entry.from_account === SAVINGS) { withdrawn += amount; row.withdrawn += amount; }
    else continue;
    months.set(monthOf(entry.date), row);
  }
  return {
    balance: added - withdrawn,
    added,
    withdrawn,
    months: [...months].map(([month, v]) => ({ month, ...v })).sort((a, b) => b.month.localeCompare(a.month)),
  };
}

export type MonthSummary = MonthStats & {
  /** Money held at the end of the month (or today, for the current month). */
  closing: number;
};

export function monthSummary(entries: LedgerEntry[], month: string): MonthSummary {
  const stats = monthStats(entries, month);
  let closing = 0;
  for (const entry of entries) {
    if (!counts(entry) || monthOf(entry.date) > month) continue;
    if (entry.from_account === OUTSIDE) closing += poisha(entry.amount);
    if (entry.to_account === OUTSIDE) closing -= poisha(entry.amount);
  }
  return { ...stats, closing };
}

/** Months with any counted entry, newest first, always including `current`. */
export function activeMonths(entries: LedgerEntry[], current: string) {
  const months = new Set([current]);
  for (const entry of entries) if (counts(entry)) months.add(monthOf(entry.date));
  return [...months].sort().reverse();
}

// ---------------------------------------------------------------------------
// Buckets

/** A bucket can be deleted only if no entry ever used it; otherwise it can be archived once empty. */
export function bucketUsage(bucketId: string, entries: LedgerEntry[], pos: Position) {
  const used = entries.some((e) => counts(e) && (e.from_account === bucketId || e.to_account === bucketId));
  const balance = pos.buckets.get(bucketId) ?? 0;
  return { used, balance, canDelete: !used, canArchive: balance === 0 };
}

/** The default title of an entry with no description. */
export function defaultTitle(kind: EntryKind, from: string | null, to: string | null, buckets: { id: string; name: string }[]) {
  switch (kind) {
    case 'income': return 'Money added';
    case 'allocation': return `Filled ${placeName(to, buckets)}`;
    case 'expense': return placeName(from, buckets);
    case 'transfer': return `${placeName(from, buckets)} → ${placeName(to, buckets)}`;
    case 'savings_deposit': return `${placeName(from, buckets)} → Savings`;
    case 'savings_withdrawal': return `Savings → ${placeName(to, buckets)}`;
  }
}

/** The server's `category` column (kept for older app versions): the bucket for expenses, else the kind. */
export function categoryLabel(kind: EntryKind, from: string | null, to: string | null, buckets: { id: string; name: string }[]) {
  switch (kind) {
    case 'expense': return placeName(from, buckets).slice(0, 80);
    case 'allocation': return placeName(to, buckets).slice(0, 80);
    case 'income': return 'Income';
    case 'transfer': return 'Transfer';
    default: return 'Savings';
  }
}
