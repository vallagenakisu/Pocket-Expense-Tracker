"use client";
// The Charts side of History: spending by day, week or month, as bars or a pie, by category.
import { useMemo, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { Category, Tx } from "@/lib/local-store";
import {
  PAGE_BARS, SPEND_CATEGORIES, average, axisTop, byBucket, byCategory, categoryOf, pageOf, periodLabel, rangeLabel, spending, sum, tickLabel, within,
  type SpendCategory, type Unit,
} from "@/lib/spending";
import { PillTabs } from "./motion";
import { Amount, moneyP } from "./shared";
import { BucketGlyph, Icon } from "./icons";

const UNITS: { value: Unit; label: string }[] = [
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
];
const colour = (id: string) => ({ "--cat": `var(--cat-${id})` }) as CSSProperties;
const percent = (part: number, whole: number) => {
  const p = whole ? (part / whole) * 100 : 0;
  return p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`;
};
/** Axis numbers: 0, 500, 1,000, 12K, 1.5M. */
const axis = (p: number) => {
  const t = p / 100;
  const short = (n: number) => String(Math.round(n * 10) / 10);
  return t >= 1e6 ? `${short(t / 1e6)}M` : t >= 1e4 ? `${short(t / 1e3)}K` : t.toLocaleString("en-US");
};

type Slice = { id: SpendCategory; label: string; icon: string; amount: number };

/** A ring in fixed category order, so a category keeps its place and colour from month to month. */
function Pie({ slices, picked, onPick, children }: { slices: Slice[]; picked: SpendCategory | null; onPick: (id: SpendCategory) => void; children: ReactNode }) {
  const total = sum(slices);
  const R = 96, r = 60, mid = (R + r) / 2;
  const at = (radius: number, turn: number) => {
    const a = turn * 2 * Math.PI - Math.PI / 2;
    return `${(100 + radius * Math.cos(a)).toFixed(2)} ${(100 + radius * Math.sin(a)).toFixed(2)}`;
  };
  let turn = 0;
  const arcs = slices.map((s) => {
    const from = turn;
    turn += s.amount / total;
    return { ...s, from, to: turn };
  });
  return (
    <div className="pk-pie">
      <svg viewBox="0 0 200 200" role="group" aria-label="Spending by category">
        {!arcs.length && <circle className="pk-pie-empty" cx="100" cy="100" r={mid} strokeWidth={R - r} />}
        {arcs.map((a) => {
          const share = a.to - a.from;
          // A gap of 2 units between slices, the same width at both edges of the ring.
          const outer = arcs.length > 1 ? Math.min(1 / (2 * Math.PI * R), share / 3) : 0;
          const inner = arcs.length > 1 ? Math.min(1 / (2 * Math.PI * r), share / 3) : 0;
          const end = share > 0.9999 ? a.to - 0.0001 : a.to;
          const large = share > 0.5 ? 1 : 0;
          return (
            <path
              key={a.id}
              style={colour(a.id)}
              className={picked && picked !== a.id ? "faded" : ""}
              d={`M${at(R, a.from + outer)}A${R} ${R} 0 ${large} 1 ${at(R, end - outer)}L${at(r, end - inner)}A${r} ${r} 0 ${large} 0 ${at(r, a.from + inner)}Z`}
              role="button"
              tabIndex={0}
              aria-pressed={picked === a.id}
              aria-label={`${a.label}: ${moneyP(a.amount)}, ${percent(a.amount, total)}`}
              onClick={() => onPick(a.id)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(a.id); } }}
            >
              <title>{`${a.label}: ${moneyP(a.amount)}`}</title>
            </path>
          );
        })}
      </svg>
      {arcs.filter((a) => a.to - a.from >= 0.07).map((a) => {
        const [x, y] = at(mid, (a.from + a.to) / 2).split(" ").map(Number);
        return (
          <span key={a.id} className={"pk-pie-icon" + (picked && picked !== a.id ? " faded" : "")} style={{ left: `${x / 2}%`, top: `${y / 2}%` }} aria-hidden="true">
            <BucketGlyph icon={a.icon} weight="fill" />
          </span>
        );
      })}
      <div className="pk-pie-centre">{children}</div>
    </div>
  );
}

export function SpendingCharts({ entries, buckets, today, renderEntries, onSort }: {
  entries: Tx[];
  buckets: Category[];
  today: string;
  renderEntries: (entries: Tx[], showDate: boolean) => ReactNode;
  /** Opens the sheet that puts buckets into categories. */
  onSort: () => void;
}) {
  const [type, setType] = useState<"bar" | "pie">("bar");
  const [unit, setUnit] = useState<Unit>("day");
  const [page, setPage] = useState(0);
  /** The bar that was tapped; null means the whole page. */
  const [selected, setSelected] = useState<number | null>(null);
  const [category, setCategory] = useState<SpendCategory | null>(null);
  const [shown, setShown] = useState(20);

  const all = useMemo(() => spending(entries, buckets), [entries, buckets]);
  const firstDate = useMemo(() => all.reduce<string | undefined>((min, s) => (!min || s.entry.date < min ? s.entry.date : min), undefined)?.slice(0, 10), [all]);
  const periods = useMemo(() => pageOf(unit, today, page), [unit, today, page]);
  const perPeriod = useMemo(() => periods.map((p) => within(all, p)), [all, periods]);
  const bars = useMemo(() => perPeriod.map((list) => byCategory(category ? list.filter((s) => s.category === category) : list)), [perPeriod, category]);
  const totals = bars.map(sum);
  const mean = average(totals, periods, firstDate);
  const top = axisTop(Math.max(...totals));

  const last = periods.length - 1;
  const scope = selected === null ? perPeriod.flat() : perPeriod[selected];
  const slices = byCategory(scope);
  const whole = sum(slices);
  const ranked = [...slices].sort((a, b) => b.amount - a.amount);
  const inCategory = category ? scope.filter((s) => s.category === category) : scope;
  const chosen = SPEND_CATEGORIES.find((c) => c.id === category);
  const total = sum(inCategory);
  const legacy = sum(inCategory.filter((s) => s.legacy));
  const label = selected === null ? rangeLabel(unit, periods) : periodLabel(unit, periods[selected], today);

  const pick = (id: SpendCategory) => { setCategory(category === id ? null : id); setShown(20); };
  const changeUnit = (next: Unit) => { setUnit(next); setPage(0); setSelected(type === "pie" ? PAGE_BARS[next] - 1 : null); setShown(20); };
  const changeType = (next: "bar" | "pie") => {
    if (next === type) return;
    setType(next);
    // A pie describes one period: the tapped bar, or this month if none was.
    if (next === "pie" && selected === null) { setUnit("month"); setPage(0); setSelected(PAGE_BARS.month - 1); }
  };
  // Arrows turn the page of bars, or step one period for a pie.
  const canBack = !!firstDate && (type === "pie" && selected ? periods[selected].start > firstDate : periods[0].start > firstDate);
  const canForward = page > 0 || (type === "pie" && selected !== null && selected < last);
  const step = (direction: -1 | 1) => {
    setShown(20);
    if (type === "bar" || selected === null) { setSelected(null); setPage(page - direction); return; }
    const next = selected + direction;
    if (next < 0) { setPage(page + 1); setSelected(last); }
    else if (next > last) { setPage(page - 1); setSelected(0); }
    else setSelected(next);
  };

  return (
    <>
      <div className="pk-chart-controls">
        <PillTabs label="Group by" items={UNITS} value={unit} onChange={changeUnit} className="pk-chart-units" />
        <PillTabs label="Chart type" items={[{ value: "bar", label: "Bars" }, { value: "pie", label: "Pie" }]} value={type} onChange={changeType} />
      </div>

      <section className="pk-card pk-chart-card" aria-label="Spending chart">
        <div className="pk-chart-nav">
          <button type="button" aria-label="Earlier" disabled={!canBack} onClick={() => step(-1)}><Icon name="chevron" /></button>
          <b aria-live="polite">{label}</b>
          <button type="button" aria-label="Later" disabled={!canForward} onClick={() => step(1)}><Icon name="chevron" /></button>
        </div>

        {type === "bar" ? (
          <>
            <div className="pk-chart-total">
              <small>{chosen ? chosen.label : "Spent"}</small>
              <strong><Amount value={total} /></strong>
              <p>{mean > 0 && <><i aria-hidden="true" />Average {moneyP(Math.round(mean / 100) * 100)} a {unit}</>}</p>
            </div>
            <div className="pk-bars-chart" role="group" aria-label={`Spending by ${unit}`}>
              <div className="pk-plot">
                {[1, 0.5, 0].map((f) => <span key={f} className="pk-grid" style={{ bottom: `${f * 100}%` }} aria-hidden="true"><em>{axis(top * f)}</em></span>)}
                <div className="pk-columns">
                  {periods.map((p, i) => (
                    <button
                      key={p.start}
                      type="button"
                      className={selected !== null && selected !== i ? "faded" : ""}
                      aria-pressed={selected === i}
                      aria-label={`${periodLabel(unit, p, today)}: ${moneyP(totals[i])}`}
                      title={`${periodLabel(unit, p, today)}: ${moneyP(totals[i])}`}
                      onClick={() => { setSelected(selected === i ? null : i); setShown(20); }}
                    >
                      <span className="pk-column" style={{ height: totals[i] ? `max(3px,${(totals[i] / top) * 100}%)` : 0 }}>
                        {[...bars[i]].reverse().map((s) => <i key={s.id} style={{ ...colour(s.id), flexGrow: s.amount }} />)}
                      </span>
                    </button>
                  ))}
                </div>
                {mean > 0 && <span className="pk-average" style={{ bottom: `${(mean / top) * 100}%` }} aria-hidden="true" />}
              </div>
              <div className="pk-ticks" aria-hidden="true">
                {periods.map((p, i) => {
                  const [a, b] = tickLabel(unit, p);
                  return <span key={p.start} className={selected === i || (selected === null && page === 0 && i === last) ? "now" : ""}>{a}{b && <small>{b}</small>}</span>;
                })}
              </div>
            </div>
          </>
        ) : (
          <Pie slices={slices} picked={category} onPick={pick}>
            <small>{chosen ? chosen.label : "Spent"}</small>
            <strong><Amount value={total} /></strong>
            {chosen && <small>{percent(total, whole)}</small>}
          </Pie>
        )}
      </section>

      {chosen ? (
        <>
          <section className="pk-card">
            <div className="pk-heading">
              <h2>{chosen.label}</h2>
              <button type="button" className="pk-link" onClick={() => pick(chosen.id)}>All categories</button>
            </div>
            {total ? (
              <ul className="pk-spend">
                {byBucket(inCategory).map((b) => (
                  <li key={b.id} style={colour(chosen.id)}>
                    <div className="pk-spend-row plain">
                      <span className="pk-spend-name">{b.name}</span><b>{moneyP(b.amount)}</b>
                      <span className="pk-spend-bar"><i style={{ width: `${(b.amount / total) * 100}%` }} /></span><small>{percent(b.amount, total)}</small>
                    </div>
                  </li>
                ))}
              </ul>
            ) : <p className="pk-empty">Nothing spent here.</p>}
          </section>
          {total > 0 && renderEntries(inCategory.map((s) => s.entry).sort((a, b) => b.date.localeCompare(a.date)).slice(0, shown), true)}
          {inCategory.length > shown && <button type="button" className="pk-load-more" onClick={() => setShown(shown + 20)}>Load more</button>}
        </>
      ) : (
        <section className="pk-card">
          <div className="pk-heading">
            <h2>Categories</h2>
            <button type="button" className="pk-link" onClick={onSort}>Sort buckets</button>
          </div>
          {ranked.length ? (
            <ul className="pk-spend">
              {ranked.map((c) => (
                <li key={c.id} style={colour(c.id)}>
                  <button type="button" className="pk-spend-row" onClick={() => pick(c.id)} aria-label={`${c.label}: ${moneyP(c.amount)}, ${percent(c.amount, whole)}. Show details`}>
                    <span className="pk-spend-icon" aria-hidden="true"><BucketGlyph icon={c.icon} /></span>
                    <span className="pk-spend-name">{c.label}</span><b>{moneyP(c.amount)}</b>
                    <span className="pk-spend-bar"><i style={{ width: `${(c.amount / ranked[0].amount) * 100}%` }} /></span><small>{percent(c.amount, whole)}</small>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="pk-empty">Nothing spent.</p>}
        </section>
      )}
      {legacy > 0 && <p className="pk-hint">Includes {moneyP(legacy)} from before buckets.</p>}
    </>
  );
}

/** Put each bucket into a category. Every choice saves straight away. */
export function SortBuckets({ buckets, onChange }: { buckets: Category[]; onChange: (bucket: Category, category: SpendCategory) => void }) {
  return (
    <div className="pk-form">
      <h2>Sort buckets</h2>
      <p className="form-sub">Charts count each bucket’s spending in its category.</p>
      <ul className="pk-sort">
        {buckets.map((b) => (
          <li key={b.id}>
            <span className="pk-bucket-icon" style={{ "--bucket": b.color } as CSSProperties} aria-hidden="true"><BucketGlyph icon={b.icon} /></span>
            <b>{b.name}</b>
            <CategorySelect label={`Category for ${b.name}`} value={categoryOf(b)} onChange={(c) => onChange(b, c)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function CategorySelect({ value, onChange, label }: { value: SpendCategory; onChange: (c: SpendCategory) => void; label?: string }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value as SpendCategory)}>
      {SPEND_CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
    </select>
  );
}
