// Spending charts: the universal categories, and spending added up by day, week or month.
//
// Buckets are for planning; categories are for understanding. Each bucket belongs to one
// category, and an expense counts toward the category of the bucket it was paid from.
// Only expenses are counted: income, moves between buckets and savings are not spending.
// Entries from before buckets are real spending too, so they are included by category name.

import { counts, localDate, poisha, type LedgerEntry } from './ledger';

/** In chart order: neighbours in this order have colours that stay apart for colour-blind readers. */
export const SPEND_CATEGORIES = [
  { id: 'home', label: 'Home', icon: 'house' },
  { id: 'bills', label: 'Bills', icon: 'bills' },
  { id: 'food', label: 'Food', icon: 'food' },
  { id: 'transport', label: 'Transport', icon: 'transport' },
  { id: 'health', label: 'Health', icon: 'health' },
  { id: 'shopping', label: 'Shopping', icon: 'shopping' },
  { id: 'fun', label: 'Fun & travel', icon: 'fun' },
  { id: 'family', label: 'Family & giving', icon: 'love' },
  { id: 'education', label: 'Education & work', icon: 'study' },
  { id: 'other', label: 'Money & other', icon: 'money' },
] as const;
export type SpendCategory = (typeof SPEND_CATEGORIES)[number]['id'];
const IDS = new Set<string>(SPEND_CATEGORIES.map((c) => c.id));

// Checked in order, so "Gas bill" is a bill before "gas" could mean fuel.
const NAME_HINTS: [SpendCategory, RegExp][] = [
  ['bills', /\b(bills?|utilit\w*|electric\w*|internet|wi-?fi|broadband|recharge|mobile|phone|subscriptions?|water|gas)\b/i],
  ['home', /\b(rent|home|house\w*|furniture|repairs?|maid|cleaning|apartment|flat)\b/i],
  ['food', /\b(food|dining|grocer\w*|restaurants?|eating|snacks?|coffee|tea|lunch|dinner|breakfast|bazaa?r)\b/i],
  ['transport', /\b(transport\w*|rickshaw|bus|uber|pathao|cng|fuel|petrol|car|bike|commut\w*|parking|train)\b/i],
  ['health', /\b(health\w*|medic\w*|doctor|pharmacy|hospital|gym|fitness|hair\w*|salon|personal care)\b/i],
  ['fun', /\b(fun|dates?|dating|movies?|games?|gaming|hobb\w*|travel\w*|trips?|holidays?|vacation|hotels?|entertainment|music)\b/i],
  ['family', /\b(family|parents?|mum|mom|dad|kids?|child\w*|baby|gifts?|zakat|donat\w*|charity|giving|wedding)\b/i],
  ['education', /\b(education|stud(y|ies)|school|college|university|tuition|courses?|books?|work|office)\b/i],
  ['shopping', /\b(shopping|cloth\w*|shoes?|gadgets?|electronics)\b/i],
];
const ICON_HINTS: Record<string, SpendCategory> = {
  food: 'food', groceries: 'food', coffee: 'food', transport: 'transport', travel: 'fun', house: 'home', bills: 'bills',
  internet: 'bills', phone: 'bills', shopping: 'shopping', clothes: 'shopping', health: 'health', fitness: 'health', fun: 'fun',
  music: 'fun', gifts: 'family', study: 'education', work: 'education', kids: 'family', pets: 'family', repairs: 'home', love: 'family',
};

/** A sensible category for a bucket nobody has sorted yet, from its name, then its icon. */
export function guessCategory(name: string, icon?: string | null): SpendCategory {
  for (const [id, words] of NAME_HINTS) if (words.test(name)) return id;
  return (icon && ICON_HINTS[icon]) || 'other';
}

export type SpendBucket = { id: string; name: string; icon?: string | null; spend_category?: string | null };
export type SpendEntry = LedgerEntry & { category?: string };

/** The category chosen for a bucket, or the best guess. */
export const categoryOf = (bucket: SpendBucket): SpendCategory =>
  bucket.spend_category && IDS.has(bucket.spend_category) ? (bucket.spend_category as SpendCategory) : guessCategory(bucket.name, bucket.icon);

export type Spend<T extends SpendEntry = SpendEntry> = { entry: T; amount: number; category: SpendCategory; bucketId: string | null; bucketName: string; legacy: boolean };

/** Every expense with the category it counts toward. */
export function spending<T extends SpendEntry>(entries: T[], buckets: SpendBucket[]): Spend<T>[] {
  const byId = new Map(buckets.map((b) => [b.id, b]));
  const byName = new Map(buckets.map((b) => [b.name.toLowerCase(), b]));
  return entries.filter((e) => e.kind === 'expense').map((entry) => {
    const legacy = !counts(entry);
    const name = entry.category ?? '';
    const bucket = (legacy ? undefined : byId.get(entry.from_account!)) ?? byName.get(name.toLowerCase());
    return {
      entry, amount: poisha(entry.amount), legacy,
      category: bucket ? categoryOf(bucket) : guessCategory(name),
      bucketId: bucket?.id ?? null,
      bucketName: bucket?.name ?? (name || 'Deleted bucket'),
    };
  });
}

// ---------------------------------------------------------------------------
// Periods

export type Unit = 'day' | 'week' | 'month';
/** How many bars one page of the chart shows. */
export const PAGE_BARS: Record<Unit, number> = { day: 7, week: 6, month: 6 };
/** First and last day, both included, as "2026-12-30". */
export type Period = { start: string; end: string };

const parts = (date: string) => date.split('-').map(Number) as [number, number, number];
const make = (y: number, m: number, d: number) => localDate(new Date(y, m - 1, d));

/** The day, week (Sunday to Saturday) or month `back` periods before the one holding `today`. */
export function periodAt(unit: Unit, today: string, back: number): Period {
  const [y, m, d] = parts(today);
  if (unit === 'day') { const day = make(y, m, d - back); return { start: day, end: day }; }
  if (unit === 'week') {
    const sunday = d - new Date(y, m - 1, d).getDay() - back * 7;
    return { start: make(y, m, sunday), end: make(y, m, sunday + 6) };
  }
  return { start: make(y, m - back, 1), end: make(y, m - back + 1, 0) };
}

/** One page of periods, oldest first. Page 0 ends with the current one. */
export const pageOf = (unit: Unit, today: string, page: number): Period[] =>
  Array.from({ length: PAGE_BARS[unit] }, (_, i) => periodAt(unit, today, page * PAGE_BARS[unit] + PAGE_BARS[unit] - 1 - i));

export const within = <T extends SpendEntry>(list: Spend<T>[], p: Period) =>
  list.filter((s) => s.entry.date.slice(0, 10) >= p.start && s.entry.date.slice(0, 10) <= p.end);

export const sum = (list: { amount: number }[]) => list.reduce((total, s) => total + s.amount, 0);

/** Totals by category, in chart order, leaving out the empty ones. */
export function byCategory(list: Spend[]) {
  const totals = new Map<SpendCategory, number>();
  for (const s of list) totals.set(s.category, (totals.get(s.category) ?? 0) + s.amount);
  return SPEND_CATEGORIES.filter((c) => (totals.get(c.id) ?? 0) > 0).map((c) => ({ ...c, amount: totals.get(c.id)! }));
}

/** Totals by bucket, biggest first. */
export function byBucket(list: Spend[]) {
  const totals = new Map<string, { name: string; amount: number }>();
  for (const s of list) {
    const key = s.bucketId ?? s.bucketName;
    const row = totals.get(key) ?? { name: s.bucketName, amount: 0 };
    row.amount += s.amount;
    totals.set(key, row);
  }
  return [...totals].map(([id, v]) => ({ id, ...v })).sort((a, b) => b.amount - a.amount);
}

/** Average per period. Periods before the first expense ever don't drag it down. */
export function average(totals: number[], periods: Period[], firstDate: string | undefined) {
  const used = periods.filter((p) => firstDate && p.end >= firstDate).length;
  return used ? totals.reduce((a, b) => a + b, 0) / used : 0;
}

/** A round top for the axis whose half is round too, in poisha. */
export function axisTop(max: number) {
  if (max <= 0) return poisha(100);
  const t = max / 100;
  const pow = 10 ** Math.floor(Math.log10(t));
  const step = [1, 2, 4, 5, 6, 8, 10].find((s) => s * pow >= t)!;
  return Math.max(2, step * pow) * 100;
}

const date = (d: string) => { const [y, m, day] = parts(d); return new Date(y, m - 1, day); };
// en-GB shortens September to four letters; every other month has three.
const show = (d: string, o: Intl.DateTimeFormatOptions) => date(d).toLocaleDateString('en-GB', o).replace(/\bSept\b/, 'Sep');

/** "Today", "Mon 28 Dec", "20–26 Dec" or "December 2026". */
export function periodLabel(unit: Unit, p: Period, today: string) {
  if (unit === 'month') return show(p.start, { month: 'long', year: 'numeric' });
  if (unit === 'day') return p.start === today ? 'Today' : p.start === periodAt('day', today, 1).start ? 'Yesterday' : show(p.start, { weekday: 'short', day: 'numeric', month: 'short' });
  return rangeLabel('week', [p]);
}

/** A whole page: "24–30 Dec", "22 Nov – 2 Jan" or "Jul – Dec 2026". */
export function rangeLabel(unit: Unit, periods: Period[]) {
  const a = periods[0].start, b = periods[periods.length - 1].end;
  if (unit === 'month') {
    const sameYear = a.slice(0, 4) === b.slice(0, 4);
    return `${show(a, sameYear ? { month: 'short' } : { month: 'short', year: 'numeric' })} – ${show(b, { month: 'short', year: 'numeric' })}`;
  }
  const end = show(b, { day: 'numeric', month: 'short' });
  return a.slice(0, 7) === b.slice(0, 7) ? `${Number(a.slice(8))}–${end}` : `${show(a, { day: 'numeric', month: 'short' })} – ${end}`;
}

/** Under a bar: weekday and date, the week's first day, or the month. */
export function tickLabel(unit: Unit, p: Period): [string, string] {
  if (unit === 'day') return [show(p.start, { weekday: 'short' }), String(Number(p.start.slice(8)))];
  if (unit === 'week') return [String(Number(p.start.slice(8))), show(p.start, { month: 'short' })];
  return [show(p.start, { month: 'short' }), ''];
}
