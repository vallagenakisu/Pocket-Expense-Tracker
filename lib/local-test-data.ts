// Local test mode only (see isLocalTestMode in app/page.tsx): if the
// gitignored file public/local-test-data.json exists on this computer, add its
// entries, goals and savings once to the local test user's on-device database.
// No sample data is kept in the repository.

import type { Contribution, Goal, LocalStore, Tx } from './local-store';

type FileData = {
  transactions?: { daysAgo: number; kind: Tx['kind']; title: string; category: string; amount: number; note?: string }[];
  goals?: { key: string; name: string; target: number; frequency: Goal['frequency']; daysAgo: number }[];
  contributions?: { goal: string; daysAgo: number; amount: number; note?: string }[];
};

function daysAgo(days: number) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export async function seedLocalTestData(store: LocalStore) {
  if (await store.getMeta<boolean>('demoSeeded')) return;
  const response = await fetch('/local-test-data.json', { cache: 'no-store' }).catch(() => null);
  // No file: nothing to add. Checked again next time, so adding the file later works.
  if (!response?.ok) return;
  const data = (await response.json()) as FileData;

  for (const [index, row] of (data.transactions ?? []).entries()) {
    const date = daysAgo(row.daysAgo);
    const minute = String(59 - (index % 60)).padStart(2, '0');
    const item: Tx = { id: crypto.randomUUID(), kind: row.kind, title: row.title, category: row.category, amount: row.amount, date, note: row.note ?? null, created_at: `${date}T12:${minute}:00.000Z` };
    await store.save('transactions', item);
  }
  const goalIds = new Map<string, string>();
  for (const row of data.goals ?? []) {
    const item: Goal = { id: crypto.randomUUID(), name: row.name, target: row.target, saved: 0, frequency: row.frequency, created_at: `${daysAgo(row.daysAgo)}T09:00:00.000Z` };
    goalIds.set(row.key, item.id);
    await store.save('savings_goals', item);
  }
  for (const row of data.contributions ?? []) {
    const goalId = goalIds.get(row.goal);
    if (!goalId) continue;
    const date = daysAgo(row.daysAgo);
    const item: Contribution = { id: crypto.randomUUID(), goal_id: goalId, amount: row.amount, date, note: row.note ?? null, created_at: `${date}T18:00:00.000Z` };
    await store.save('goal_contributions', item);
  }
  await store.setMeta('demoSeeded', true);
}
