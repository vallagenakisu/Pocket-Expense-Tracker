"use client";
// Pocket's main screens: Home, Buckets, History and Savings.
import { useMemo, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { Category, Tx } from "@/lib/local-store";
import {
  activeMonths, counts, monthLabel, monthSummary, savingsStats,
  type BucketView, type EntryKind, type MonthStats, type PlanLine, type Position, type Warning,
} from "@/lib/ledger";
import { LiquidHeart, PillTabs, Reveal, SearchExpand } from "./motion";
import { Amount, BucketCard, EntryRow, PLACE_COLOR, Stat, moneyP, shortDate } from "./shared";
import { BucketGlyph, Icon, type IconName } from "./icons";
import { SpendingCharts } from "./charts";

type EntryActions = {
  openId: string | null;
  setOpenId: (id: string | null) => void;
  onEdit: (tx: Tx) => void;
  onDelete: (tx: Tx) => void;
};

function EntryList({ entries, buckets, actions, empty, showDate }: { entries: Tx[]; buckets: Category[]; actions: EntryActions; empty: string; showDate?: boolean }) {
  if (!entries.length) return <p className="pk-empty">{empty}</p>;
  return (
    <div className="pk-entries">
      {entries.map((tx) => (
        <EntryRow
          key={tx.id}
          tx={tx}
          buckets={buckets}
          showDate={showDate}
          open={actions.openId === tx.id}
          onSwipe={(open) => actions.setOpenId(open ? tx.id : null)}
          onEdit={() => { actions.setOpenId(null); actions.onEdit(tx); }}
          onDelete={() => { actions.setOpenId(null); actions.onDelete(tx); }}
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
export function WarningList({ warnings, onDismiss, onOpenBucket, limit = 3 }: {
  warnings: Warning[]; onDismiss: (key: string) => void; onOpenBucket: (id: string) => void; limit?: number;
}) {
  const [all, setAll] = useState(false);
  if (!warnings.length) return null;
  const shown = all ? warnings : warnings.slice(0, limit);
  return (
    <section className="pk-warnings" aria-label="Spending warnings" aria-live="polite">
      {shown.map((w) => (
        <article key={w.key} className={"pk-warning " + w.level}>
          <span className="pk-warning-dot" aria-hidden="true" />
          <div>
            <b>{w.title}</b>
            <p>{w.message}</p>
            {w.bucketId && <button type="button" className="pk-link" onClick={() => onOpenBucket(w.bucketId!)}>Open</button>}
          </div>
          <button type="button" className="pk-dismiss" aria-label={`Dismiss: ${w.title}`} onClick={() => onDismiss(w.key)}><Icon name="close" /></button>
        </article>
      ))}
      {warnings.length > limit && (
        <button type="button" className="pk-link" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${warnings.length - limit} more`}
        </button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
function QuickAction({ icon, label, primary, onClick }: { icon: IconName; label: string; primary?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={"pk-quick" + (primary ? " primary" : "")} onClick={onClick}>
      <span aria-hidden="true"><Icon name={icon} weight="bold" /></span>
      {label}
    </button>
  );
}

export function Dashboard({ ready, pos, stats, budget, views, buckets, recent, warnings, fillPlan, banner, actions, onAction, onOpenBucket, onDismiss, onFill, onSeeAll }: {
  ready: boolean;
  pos: Position;
  stats: MonthStats;
  budget: number;
  views: BucketView[];
  buckets: Category[];
  recent: Tx[];
  warnings: Warning[];
  fillPlan: PlanLine[];
  banner: ReactNode;
  actions: EntryActions;
  onAction: (kind: EntryKind) => void;
  onOpenBucket: (id: string) => void;
  onDismiss: (key: string) => void;
  onFill: () => void;
  onSeeAll: () => void;
}) {
  const available = pos.unallocated + pos.inBuckets;
  const fillTotal = fillPlan.reduce((s, l) => s + l.amount, 0);
  const skeleton = (
    <div className="pk-dash">
      <div className="pk-hero pk-bone" />
      <div className="pk-actions">{[0, 1, 2, 3].map((i) => <div key={i} className="pk-bone pk-bone-button" />)}</div>
      <div className="pk-buckets">{[0, 1, 2, 3].map((i) => <div key={i} className="pk-bone pk-bone-card" />)}</div>
    </div>
  );
  return (
    <Reveal ready={ready} skeleton={skeleton}>
      <div className="pk-dash">
        {banner}
        <WarningList warnings={warnings} onDismiss={onDismiss} onOpenBucket={onOpenBucket} />
        <section className="pk-hero" aria-label="Your money">
          <small>Available</small>
          <strong className={available < 0 ? "negative" : ""}><Amount value={available} /></strong>
          <div className="pk-hero-grid">
            <Stat label="Unallocated" value={<Amount value={pos.unallocated} />} tone={pos.unallocated < 0 ? "negative" : ""} onClick={() => onAction("allocation")} hint={<>Fill <Icon name="next" /></>} />
            <Stat label="Savings" value={<Amount value={pos.savings} />} />
            <Stat label="Spent this month" value={<Amount value={stats.spent} />} />
            {budget > 0 && <Stat label="Budget left" value={<Amount value={budget - stats.spent} />} tone={budget - stats.spent < 0 ? "negative" : ""} />}
          </div>
        </section>
        <div className="pk-actions">
          <QuickAction icon="plus" label="Expense" primary onClick={() => onAction("expense")} />
          <QuickAction icon="income" label="Income" onClick={() => onAction("income")} />
          <QuickAction icon="transfer" label="Transfer" onClick={() => onAction("transfer")} />
          <QuickAction icon="savings" label="Save" onClick={() => onAction("savings_deposit")} />
        </div>
        {fillTotal > 0 && pos.unallocated > 0 && (
          <button type="button" className="pk-fill-prompt" onClick={onFill}>
            <span aria-hidden="true"><Icon name="unallocated" weight="duotone" /></span>
            <span>
              <b>Fill buckets</b>
              <small>{fillPlan.length} bucket{fillPlan.length === 1 ? "" : "s"} · {moneyP(fillTotal)}</small>
            </span>
            <em>Fill <Icon name="next" /></em>
          </button>
        )}
        <section>
          <div className="pk-heading"><h2>Buckets</h2></div>
          {views.length ? (
            <div className="pk-buckets">
              {views.map((v) => (
                <BucketCard key={v.bucket.id} view={v} bucket={buckets.find((b) => b.id === v.bucket.id)!} onOpen={() => onOpenBucket(v.bucket.id)} />
              ))}
            </div>
          ) : (
            <p className="pk-empty">No buckets yet.</p>
          )}
        </section>
        <section>
          <div className="pk-heading">
            <h2>Recent</h2>
            <button type="button" className="pk-link" onClick={onSeeAll}>See all</button>
          </div>
          <EntryList entries={recent} buckets={buckets} actions={actions} empty="Nothing yet." />
        </section>
      </div>
    </Reveal>
  );
}

// ---------------------------------------------------------------------------
export function BucketsScreen({ pos, views, archived, buckets, onNew, onOpen, onEdit, onAllocate, onTransferOut, onFill, onRestore }: {
  pos: Position;
  views: BucketView[];
  archived: Category[];
  buckets: Category[];
  onNew: () => void;
  onOpen: (id: string) => void;
  onEdit: (id: string) => void;
  onAllocate: (id?: string) => void;
  onTransferOut: (id: string) => void;
  onFill: () => void;
  onRestore: (id: string) => void;
}) {
  const [showArchived, setShowArchived] = useState(false);
  return (
    <div className="pk-screen">
      <div className="pk-title-row">
        <h1>Buckets</h1>
        <button type="button" className="pk-button" onClick={onNew}><Icon name="plus" /> New</button>
      </div>
      <section className="pk-unallocated">
        <div>
          <small>Unallocated</small>
          <strong className={pos.unallocated < 0 ? "negative" : ""}><Amount value={pos.unallocated} /></strong>
        </div>
        <div className="pk-unallocated-actions">
          <button type="button" className="pk-button" onClick={() => onAllocate()}>Fill one</button>
          <button type="button" className="pk-button ghost" onClick={onFill}>Fill all</button>
        </div>
      </section>
      <div className="pk-buckets">
        {views.map((v) => {
          const bucket = buckets.find((b) => b.id === v.bucket.id)!;
          return (
            <BucketCard
              key={bucket.id}
              view={v}
              bucket={bucket}
              onOpen={() => onOpen(bucket.id)}
              menu={[
                { label: "Add money", onSelect: () => onAllocate(bucket.id) },
                { label: "Move out", onSelect: () => onTransferOut(bucket.id), disabled: v.balance <= 0 },
                { label: "Edit", onSelect: () => onEdit(bucket.id) },
              ]}
            />
          );
        })}
      </div>
      {archived.length > 0 && (
        <section className="pk-archived">
          <button type="button" className="pk-link" aria-expanded={showArchived} onClick={() => setShowArchived(!showArchived)}>
            Archived ({archived.length})
          </button>
          {showArchived && (
            <ul>
              {archived.map((b) => (
                <li key={b.id}>
                  <span aria-hidden="true"><BucketGlyph icon={b.icon} /></span> {b.name}
                  <small>{moneyP(pos.buckets.get(b.id) ?? 0)}</small>
                  <button type="button" className="pk-link" onClick={() => onRestore(b.id)}>Restore</button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

/** One bucket: its numbers, actions and history. */
export function BucketDetail({ view, bucket, entries, buckets, actions, onAllocate, onExpense, onTransferOut, onEdit }: {
  view: BucketView; bucket: Category; entries: Tx[]; buckets: Category[]; actions: EntryActions;
  onAllocate: () => void; onExpense: () => void; onTransferOut: () => void; onEdit: () => void;
}) {
  const [shown, setShown] = useState(20);
  return (
    <div className="pk-form pk-bucket-detail" style={{ "--bucket": bucket.color } as CSSProperties}>
      <h2><span className="pk-title-icon" aria-hidden="true"><BucketGlyph icon={bucket.icon} /></span> {bucket.name}{bucket.archived_at ? " · archived" : ""}</h2>
      <div className="pk-hero-grid">
        <Stat label="Balance" value={<Amount value={view.balance} />} tone={view.balance < 0 ? "negative" : ""} />
        <Stat label="Spent this month" value={<Amount value={view.spent} />} />
        {view.budget > 0 && <Stat label="Budget" value={<Amount value={view.budget} />} />}
        {view.budget > 0 && <Stat label="Budget left" value={<Amount value={view.remaining} />} tone={view.remaining < 0 ? "negative" : ""} />}
      </div>
      {!bucket.archived_at && (
        <div className="pk-detail-actions">
          <button type="button" className="pk-button" onClick={onExpense}>Expense</button>
          <button type="button" className="pk-button ghost" onClick={onAllocate}>Add</button>
          <button type="button" className="pk-button ghost" onClick={onTransferOut}>Move</button>
          <button type="button" className="pk-button ghost" onClick={onEdit}>Edit</button>
        </div>
      )}
      <h3>History</h3>
      <EntryList entries={entries.slice(0, shown)} buckets={buckets} actions={actions} empty="No activity yet." />
      {entries.length > shown && <button type="button" className="pk-load-more" onClick={() => setShown(shown + 20)}>Load more</button>}
    </div>
  );
}

// ---------------------------------------------------------------------------
type Filter = "all" | "income" | "expense" | "transfer" | "savings";
const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "income", label: "Income" },
  { value: "expense", label: "Expenses" },
  { value: "transfer", label: "Transfers" },
  { value: "savings", label: "Savings" },
];
const inFilter = (tx: Tx, f: Filter) =>
  f === "all" ||
  (f === "income" && tx.kind === "income") ||
  (f === "expense" && tx.kind === "expense") ||
  (f === "transfer" && (tx.kind === "transfer" || tx.kind === "allocation")) ||
  (f === "savings" && (tx.kind === "savings_deposit" || tx.kind === "savings_withdrawal"));

export function TransactionsScreen({ entries, buckets, today, actions, onAdd, onSort }: {
  entries: Tx[]; buckets: Category[]; today: string; actions: EntryActions; onAdd: () => void; onSort: () => void;
}) {
  const [view, setView] = useState<"list" | "charts">("list");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(40);
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((tx) => inFilter(tx, filter) && (!q || [tx.title, tx.category, tx.merchant ?? "", tx.note ?? "", String(tx.amount)].some((s) => s.toLowerCase().includes(q))));
  }, [entries, filter, query]);
  // Group by day, newest first.
  const groups = useMemo(() => {
    const out: { day: string; items: Tx[] }[] = [];
    for (const tx of list.slice(0, shown)) {
      const day = tx.date.slice(0, 10);
      if (out[out.length - 1]?.day !== day) out.push({ day, items: [] });
      out[out.length - 1].items.push(tx);
    }
    return out;
  }, [list, shown]);
  const hasLegacy = useMemo(() => list.slice(0, shown).some((tx) => !counts(tx)), [list, shown]);
  return (
    <div className="pk-screen">
      <div className="pk-title-row">
        <h1>History</h1>
        <div className="pk-title-tools">
          {view === "list" && <SearchExpand value={query} onChange={setQuery} placeholder="Search" />}
          <button type="button" className="pk-button" onClick={onAdd}><Icon name="plus" /> Add</button>
        </div>
      </div>
      <PillTabs label="View" items={[{ value: "list", label: "List" }, { value: "charts", label: "Charts" }]} value={view} onChange={setView} className="pk-view-tabs" />
      {view === "charts" ? (
        <SpendingCharts
          entries={entries}
          buckets={buckets}
          today={today}
          onSort={onSort}
          renderEntries={(list, showDate) => <EntryList entries={list} buckets={buckets} actions={actions} empty="" showDate={showDate} />}
        />
      ) : (<>
      <PillTabs label="Show" items={FILTERS} value={filter} onChange={setFilter} className="pk-filters" />
      {groups.length === 0 ? (
        <p className="pk-empty">{query ? `Nothing matches “${query}”.` : "No transactions."}</p>
      ) : (
        groups.map((g) => (
          <section key={g.day} className="pk-day-group">
            <h2>{shortDate(g.day)}</h2>
            <EntryList entries={g.items} buckets={buckets} actions={actions} empty="" showDate={false} />
          </section>
        ))
      )}
      {list.length > shown && <button type="button" className="pk-load-more" onClick={() => setShown(shown + 40)}>Load more</button>}
      {hasLegacy && <p className="pk-hint">Faded amounts are from before buckets.</p>}
      </>)}
    </div>
  );
}

// ---------------------------------------------------------------------------
export function SavingsScreen({ entries, pos, buckets, month, actions, onDeposit, onWithdraw, onSweep }: {
  entries: Tx[]; pos: Position; buckets: Category[]; month: string; actions: EntryActions;
  onDeposit: () => void; onWithdraw: () => void; onSweep: () => void;
}) {
  const stats = useMemo(() => savingsStats(entries), [entries]);
  const share = pos.total > 0 ? Math.max(0, pos.savings) / pos.total : 0;
  const history = useMemo(() => entries.filter((tx) => counts(tx) && (tx.kind === "savings_deposit" || tx.kind === "savings_withdrawal")), [entries]);
  return (
    <div className="pk-screen">
      <h1>Savings</h1>
      <section className="pk-savings-hero">
        <LiquidHeart fraction={share} label={`${Math.round(share * 100)}% of your money is in savings`} />
        <div>
          <small>Savings</small>
          <strong className={pos.savings < 0 ? "negative" : ""}><Amount value={pos.savings} /></strong>
          <p>{Math.round(share * 100)}% of your money</p>
          <div className="pk-detail-actions">
            <button type="button" className="pk-button" onClick={onDeposit}><Icon name="plus" /> Add</button>
            <button type="button" className="pk-button ghost" onClick={onWithdraw}>Withdraw</button>
          </div>
        </div>
      </section>
      <div className="pk-hero-grid">
        <Stat label="Added" value={<Amount value={stats.added} />} />
        <Stat label="Withdrawn" value={<Amount value={stats.withdrawn} />} />
      </div>
      <button type="button" className="pk-fill-prompt" onClick={onSweep}>
        <span aria-hidden="true"><Icon name="savings" weight="duotone" /></span>
        <span><b>Move leftovers to savings</b></span>
        <em>Review <Icon name="next" /></em>
      </button>
      <MonthSummaryCard entries={entries} buckets={buckets} current={month} />
      {stats.months.length > 0 && (
        <section className="pk-card">
          <h2>By month</h2>
          <ul className="pk-rows">
            {stats.months.map((m) => (
              <li key={m.month}>
                <span>{monthLabel(m.month)}</span>
                <span className="in">+{moneyP(m.added)}</span>
                <span className="out">{m.withdrawn ? `−${moneyP(m.withdrawn)}` : ""}</span>
                <b><Amount value={m.added - m.withdrawn} /></b>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <div className="pk-heading"><h2>History</h2></div>
        <EntryList entries={history.slice(0, 30)} buckets={buckets} actions={actions} empty="Nothing saved yet." />
      </section>
    </div>
  );
}

/** Month summary: income, spending, spending by bucket, money left and savings. */
export function MonthSummaryCard({ entries, buckets, current }: { entries: Tx[]; buckets: Category[]; current: string }) {
  const months = useMemo(() => activeMonths(entries, current).slice(0, 12), [entries, current]);
  const [month, setMonth] = useState(current);
  const s = useMemo(() => monthSummary(entries, month), [entries, month]);
  const rows = [...s.spentByBucket].map(([id, spent]) => ({ bucket: buckets.find((b) => b.id === id), spent })).sort((a, b) => b.spent - a.spent);
  const max = Math.max(1, ...rows.map((r) => r.spent));
  return (
    <section className="pk-card pk-month">
      <div className="pk-heading">
        <h2>Summary</h2>
        <select aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value)}>
          {months.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
        </select>
      </div>
      <div className="pk-hero-grid">
        <Stat label="Income" value={<Amount value={s.income} />} />
        <Stat label="Expenses" value={<Amount value={s.spent} />} />
        <Stat label="Saved" value={<Amount value={s.toSavings - s.fromSavings} />} />
        <Stat label={month === current ? "Now" : "Month end"} value={<Amount value={s.closing} />} />
      </div>
      {rows.length > 0 && (
        <ul className="pk-bars">
          {rows.map((r) => (
            <li key={r.bucket?.id ?? "gone"} style={{ "--bucket": r.bucket?.color ?? PLACE_COLOR.other } as CSSProperties}>
              <span>{r.bucket?.name ?? "Deleted bucket"}<b><Amount value={r.spent} /></b></span>
              <i style={{ width: `${(r.spent / max) * 100}%` }} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

