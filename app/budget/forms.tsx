"use client";
// Forms: one for every way money moves, buckets, filling buckets, and the month-end sweep.
import { useMemo, useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import type { Category, Tx } from "@/lib/local-store";
import {
  OUTSIDE, SAVINGS, UNALLOCATED, balanceOf, checkMove, counts, defaultTitle, localDate, parseAmount, taka,
  type EntryKind, type LedgerEntry, type PlanLine, type Position,
} from "@/lib/ledger";
import { HoldButton, PillTabs, ProgressButton } from "./motion";
import { categoryOf, guessCategory, type SpendCategory } from "@/lib/spending";
import { CategorySelect } from "./charts";
import { canAutoFocus } from "./sheet";
import { BucketGlyph, Icon, iconKey } from "./icons";
import { BUCKET_COLORS, BUCKET_ICONS, KIND_LABEL, PLACE_COLOR, tone, money, moneyP, prettyDate, signOf } from "./shared";

export type EntryValues = {
  kind: EntryKind; amount: number; from: string | null; to: string | null;
  title: string; merchant: string; note: string; date: string;
};

const TITLES: Record<EntryKind, string> = {
  expense: "Add an expense",
  income: "Add money",
  allocation: "Fill a bucket",
  transfer: "Move between buckets",
  savings_deposit: "Add to savings",
  savings_withdrawal: "Take from savings",
};
const SUBMIT: Record<EntryKind, string> = {
  expense: "Save expense",
  income: "Add money",
  allocation: "Fill bucket",
  transfer: "Move money",
  savings_deposit: "Add to savings",
  savings_withdrawal: "Hold to take out",
};
const NEW_KINDS: { value: EntryKind; label: string }[] = [
  { value: "expense", label: "Expense" },
  { value: "income", label: "Add money" },
  { value: "allocation", label: "Fill" },
  { value: "transfer", label: "Move" },
  { value: "savings_deposit", label: "Save" },
  { value: "savings_withdrawal", label: "Withdraw" },
];

/** Where money of each kind comes from and goes to by default. */
function fixedRoute(kind: EntryKind): { from?: string; to?: string } {
  switch (kind) {
    case "income": return { from: OUTSIDE, to: UNALLOCATED };
    case "expense": return { to: OUTSIDE };
    case "allocation": return { from: UNALLOCATED };
    case "savings_deposit": return { to: SAVINGS };
    case "savings_withdrawal": return { from: SAVINGS };
    default: return {};
  }
}

/** Savings come from, and go back to, Unallocated unless you pick a bucket. */
function defaultPlace(kind: EntryKind, side: "from" | "to") {
  if (kind === "savings_deposit" && side === "from") return UNALLOCATED;
  if (kind === "savings_withdrawal" && side === "to") return UNALLOCATED;
  return null;
}

/** Tap-to-pick places (buckets, and Unallocated where allowed) with their balances. */
function PlacePicker({ label, value, onChange, places, pos, exclude }: {
  label: string; value: string | null; onChange: (id: string) => void;
  places: { id: string; name: string; icon: string; color: string }[]; pos: Position; exclude?: string | null;
}) {
  return (
    <fieldset className="pk-places">
      <legend>{label}</legend>
      <div>
        {places.filter((p) => p.id !== exclude).map((p) => {
          const balance = balanceOf(pos, p.id);
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={value === p.id}
              className={value === p.id ? "selected" : ""}
              style={{ "--bucket": p.color } as CSSProperties}
              onClick={() => onChange(p.id)}
            >
              <span aria-hidden="true"><BucketGlyph icon={p.icon} /></span>
              <b>{p.name}</b>
              <small className={balance < 0 ? "negative" : ""}>{moneyP(balance)}</small>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

export function MoneyForm({ kind: initialKind, initial, buckets, pos, defaults, onSave }: {
  kind: EntryKind;
  /** The entry being edited. */
  initial?: Tx;
  /** Buckets that can be chosen (active ones, plus the edited entry's). */
  buckets: Category[];
  /** Balances without the entry being edited. */
  pos: Position;
  defaults?: { from?: string; to?: string };
  onSave: (values: EntryValues) => Promise<boolean>;
}) {
  const legacy = !!initial && !counts(initial);
  const [kind, setKind] = useState<EntryKind>(initial?.kind ?? initialKind);
  const route = fixedRoute(kind);
  const [from, setFrom] = useState<string | null>(initial?.from_account ?? defaults?.from ?? defaultPlace(initialKind, "from"));
  const [to, setTo] = useState<string | null>(initial?.to_account ?? defaults?.to ?? defaultPlace(initialKind, "to"));
  const [amount, setAmount] = useState(initial ? String(initial.amount) : "");
  const [title, setTitle] = useState(initial?.title ?? "");
  const [merchant, setMerchant] = useState(initial?.merchant ?? "");
  const [note, setNote] = useState(initial?.note ?? "");
  const [date, setDate] = useState(initial?.date ?? localDate());
  const [problem, setProblem] = useState<{ error?: string; confirm?: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const bucketPlaces = buckets.map((b) => ({ id: b.id, name: b.name, icon: b.icon, color: b.color }));
  const unallocated = { id: UNALLOCATED, name: "Unallocated", icon: "unallocated", color: PLACE_COLOR.unallocated };
  const fromPlaces = kind === "savings_deposit" ? [unallocated, ...bucketPlaces] : bucketPlaces;
  const toPlaces = kind === "savings_withdrawal" ? [unallocated, ...bucketPlaces] : bucketPlaces;
  const realFrom = route.from ?? from;
  const realTo = route.to ?? to;
  const needsFrom = !route.from;
  const needsTo = !route.to;

  const values = (): EntryValues | null => {
    const p = parseAmount(amount);
    if (p === null) return null;
    return {
      kind, amount: taka(p), from: legacy ? null : realFrom, to: legacy ? null : realTo,
      title: title.trim() || (legacy ? initial!.title : defaultTitle(kind, realFrom, realTo, buckets)),
      merchant: merchant.trim(), note: note.trim(), date,
    };
  };

  async function save(force: boolean) {
    const v = values();
    if (!v) return setProblem({ error: "Enter an amount like 250 or 1,250.50." });
    if (!date) return setProblem({ error: "Choose a date." });
    if (!legacy) {
      const check = checkMove({ kind, amount: v.amount, from: v.from, to: v.to }, pos, buckets);
      if ("error" in check) return setProblem({ error: check.error });
      if ("confirm" in check && !force && kind !== "savings_withdrawal") return setProblem({ confirm: check.confirm });
    }
    setSaving(true);
    const ok = await onSave(v);
    setSaving(false);
    if (!ok) setProblem({ error: "Could not save. Try again." });
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (kind === "savings_withdrawal" && !legacy) return; // Only the hold button confirms a withdrawal.
    void save(!!problem?.confirm);
  }
  const p = parseAmount(amount);
  const short = p !== null && realFrom && realFrom !== OUTSIDE && !legacy && p > balanceOf(pos, realFrom);

  return (
    <form className="pk-form" onSubmit={submit}>
      <h2>{initial ? (legacy ? "Edit entry" : `Edit ${KIND_LABEL[kind].toLowerCase()}`) : TITLES[kind]}</h2>
      {!initial && (
        <PillTabs
          label="Kind of entry"
          className="pk-kind-tabs"
          items={NEW_KINDS}
          value={kind}
          onChange={(k) => {
            setKind(k);
            setProblem(null);
            setFrom(defaultPlace(k, "from"));
            setTo(defaultPlace(k, "to"));
          }}
        />
      )}
      {legacy && <p className="form-sub">From before buckets. It doesn’t count toward any balance.</p>}
      <label className="pk-amount">
        Amount
        <span>
          <i aria-hidden="true">৳</i>
          <input
            autoFocus={!initial && canAutoFocus()}
            required
            inputMode="decimal"
            placeholder="0"
            value={amount}
            onChange={(e) => { setAmount(e.target.value); setProblem(null); }}
            aria-invalid={problem?.error?.startsWith("Enter an amount") || undefined}
          />
        </span>
      </label>
      {!legacy && needsFrom && (
        <PlacePicker
          label={kind === "expense" ? "Paid from" : kind === "transfer" ? "From" : "Take it from"}
          value={from}
          onChange={(id) => { setFrom(id); setProblem(null); }}
          places={fromPlaces}
          pos={pos}
        />
      )}
      {!legacy && needsTo && (
        <PlacePicker
          label={kind === "allocation" ? "Put it in" : kind === "transfer" ? "To" : "Put it in"}
          value={to}
          onChange={(id) => { setTo(id); setProblem(null); }}
          places={toPlaces}
          pos={pos}
          exclude={kind === "transfer" ? from : null}
        />
      )}
      {!legacy && (kind === "allocation" || kind === "savings_withdrawal" || (kind === "savings_deposit" && !from)) && (
        <p className="pk-available">
          {kind === "allocation" ? `Unallocated: ${moneyP(pos.unallocated)}` : kind === "savings_withdrawal" ? `Savings: ${moneyP(pos.savings)}` : `Unallocated: ${moneyP(pos.unallocated)}`}
        </p>
      )}
      <label>
        Description <span className="optional">Optional</span>
        <input
          maxLength={200}
          placeholder={kind === "expense" ? "e.g. Lunch" : kind === "income" ? "e.g. Monthly salary" : defaultTitle(kind, realFrom, realTo, buckets)}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      {kind === "expense" && (
        <label>
          Merchant or place <span className="optional">Optional</span>
          <input maxLength={120} placeholder="e.g. Shwapno, Gulshan" value={merchant} onChange={(e) => setMerchant(e.target.value)} />
        </label>
      )}
      <div className="pk-form-row">
        <label>
          Date
          <input required type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <label>
          Note <span className="optional">Optional</span>
          <input maxLength={1000} placeholder="Anything to remember" value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      </div>
      {problem?.error && <p className="pk-error" role="alert">{problem.error}</p>}
      {problem?.confirm && <p className="pk-confirm" role="alert">{problem.confirm}</p>}
      {kind === "savings_withdrawal" && !legacy ? (
        <>
          {short && <p className="pk-confirm">Savings has only {moneyP(pos.savings)}. Holding will take it below zero.</p>}
          <HoldButton
            className="pk-submit"
            disabled={saving}
            onConfirm={() => void save(true)}
          >
            {SUBMIT.savings_withdrawal}
          </HoldButton>
        </>
      ) : (
        <button type="submit" className={"pk-submit" + (problem?.confirm ? " warn" : "")} disabled={saving}>
          {problem?.confirm ? "Save anyway" : initial ? "Save changes" : SUBMIT[kind]}
        </button>
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------
export type BucketValues = { name: string; icon: string; color: string; monthly_budget: number | null; warning_threshold: number | null; spend_category: string };

export function BucketForm({ initial, usage, existingNames, onSave, onArchive, onRestore, onDelete }: {
  initial?: Category;
  usage?: { used: boolean; balance: number; canDelete: boolean; canArchive: boolean };
  existingNames: string[];
  onSave: (values: BucketValues) => Promise<boolean>;
  onArchive?: () => void;
  onRestore?: () => void;
  onDelete?: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  // An old symbol icon becomes its key, so saving the bucket upgrades it.
  const [icon, setIcon] = useState<string>(iconKey(initial?.icon) ?? initial?.icon ?? BUCKET_ICONS[0]);
  const [color, setColor] = useState(initial ? tone(initial.color) : BUCKET_COLORS[4]);
  const [budget, setBudget] = useState(initial?.monthly_budget ? String(initial.monthly_budget) : "");
  const [threshold, setThreshold] = useState(initial?.warning_threshold ? String(initial.warning_threshold) : "");
  // Follows the name and icon until a category is chosen by hand.
  const [picked, setPicked] = useState<SpendCategory | null>(initial?.spend_category ? categoryOf(initial) : null);
  const category = picked ?? guessCategory(name, initial || icon !== BUCKET_ICONS[0] ? icon : null);
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    const clean = name.trim();
    if (!clean) return setError("Give the bucket a name.");
    if (existingNames.some((n) => n.toLowerCase() === clean.toLowerCase() && n !== initial?.name))
      return setError(`You already have a bucket called “${clean}”.`);
    const b = budget.trim() ? parseAmount(budget) : null;
    if (budget.trim() && b === null) return setError("Enter the monthly budget as a number, like 5,000.");
    const t = threshold.trim() ? Number(threshold) : null;
    if (t !== null && (!Number.isInteger(t) || t < 1 || t > 99)) return setError("The warning threshold is a percentage from 1 to 99.");
    if (!(await onSave({ name: clean, icon, color, monthly_budget: b === null ? null : taka(b), warning_threshold: t, spend_category: category }))) setError("Could not save. Try again.");
  }
  return (
    <form className="pk-form" onSubmit={submit}>
      <h2>{initial ? `Edit ${initial.name}` : "New bucket"}</h2>
      <label>
        Name
        <input autoFocus={!initial && canAutoFocus()} required maxLength={80} placeholder="e.g. Food, Rent, Dates" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Category <span className="optional">For charts</span>
        <CategorySelect value={category} onChange={setPicked} />
      </label>
      <fieldset className="pk-swatches">
        <legend>Icon</legend>
        {BUCKET_ICONS.map((x) => (
          <button key={x} type="button" aria-pressed={icon === x} aria-label={`Icon: ${x}`} className={icon === x ? "selected" : ""} onClick={() => setIcon(x)}><Icon name={x} weight={icon === x ? "fill" : "duotone"} /></button>
        ))}
      </fieldset>
      <fieldset className="pk-swatches colors">
        <legend>Colour</legend>
        {BUCKET_COLORS.map((x) => (
          <button key={x} type="button" aria-pressed={color === x} aria-label={`Colour ${x}`} className={color === x ? "selected" : ""} style={{ background: x }} onClick={() => setColor(x)} />
        ))}
      </fieldset>
      <div className="pk-form-row">
        <label>
          Monthly budget <span className="optional">Optional</span>
          <input inputMode="decimal" placeholder="e.g. 5,000" value={budget} onChange={(e) => setBudget(e.target.value)} />
        </label>
        <label>
          Warn me at <span className="optional">% of budget</span>
          <input inputMode="numeric" placeholder="85" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
        </label>
      </div>
      {error && <p className="pk-error" role="alert">{error}</p>}
      <button type="submit" className="pk-submit">{initial ? "Save changes" : "Create bucket"}</button>
      {initial && usage && (
        <div className="pk-danger-zone">
          {initial.archived_at ? (
            <button type="button" className="pk-secondary" onClick={onRestore}>Restore this bucket</button>
          ) : usage.canDelete ? (
            <HoldButton className="pk-delete" onConfirm={() => onDelete?.()}>Hold to delete bucket</HoldButton>
          ) : usage.canArchive ? (
            <>
              <HoldButton className="pk-delete" onConfirm={() => onArchive?.()}>Hold to archive bucket</HoldButton>
              <p className="pk-hint">It has history, so it is archived, not deleted.</p>
            </>
          ) : (
            <p className="pk-hint">To archive this bucket, first move its {moneyP(usage.balance)} {usage.balance > 0 ? "out" : "shortfall back"}.</p>
          )}
        </div>
      )}
    </form>
  );
}

// ---------------------------------------------------------------------------
/** Editable amounts for several buckets, used by the month-start fill and the month-end sweep. */
function PlanForm({ title, intro, lines, limit, limitLabel, action, onRun, empty, checkboxes }: {
  title: string; intro: string; lines: PlanLine[]; limit: number | null; limitLabel: string;
  action: (total: number) => string; onRun: (lines: PlanLine[], report: (f: number) => void) => Promise<boolean>;
  empty: string; checkboxes?: boolean;
}) {
  const [amounts, setAmounts] = useState(() => Object.fromEntries(lines.map((l) => [l.bucket.id, String(taka(l.amount))])));
  const [picked, setPicked] = useState(() => Object.fromEntries(lines.map((l) => [l.bucket.id, true])));
  const chosen = useMemo(
    () => lines
      .filter((l) => picked[l.bucket.id])
      .map((l) => ({ bucket: l.bucket, amount: parseAmount(amounts[l.bucket.id] ?? "") ?? 0, max: l.amount }))
      .filter((l) => l.amount > 0),
    [lines, amounts, picked],
  );
  const total = chosen.reduce((s, l) => s + l.amount, 0);
  const tooMuch = checkboxes ? chosen.find((l) => l.amount > l.max) : null;
  const over = limit !== null && total > limit;
  if (!lines.length) return <div className="pk-form"><h2>{title}</h2><p className="form-sub">{empty}</p></div>;
  return (
    <div className="pk-form">
      <h2>{title}</h2>
      <p className="form-sub">{intro}</p>
      <ul className="pk-plan">
        {lines.map((l) => (
          <li key={l.bucket.id} className={picked[l.bucket.id] ? "" : "off"}>
            {checkboxes && (
              <input type="checkbox" aria-label={`Include ${l.bucket.name}`} checked={!!picked[l.bucket.id]} onChange={(e) => setPicked({ ...picked, [l.bucket.id]: e.target.checked })} />
            )}
            <span>
              <b>{l.bucket.name}</b>
              <small>{checkboxes ? `${moneyP(l.amount)} left` : `budget ${money(l.bucket.monthly_budget ?? 0)}`}</small>
            </span>
            <label>
              <i aria-hidden="true">৳</i>
              <input inputMode="decimal" aria-label={`Amount for ${l.bucket.name}`} value={amounts[l.bucket.id] ?? ""} disabled={!picked[l.bucket.id]}
                onChange={(e) => setAmounts({ ...amounts, [l.bucket.id]: e.target.value })} />
            </label>
          </li>
        ))}
      </ul>
      <p className="pk-plan-total">
        <span>Total</span><b>{moneyP(total)}</b>
      </p>
      {limit !== null && <p className={"pk-available" + (over ? " warn" : "")}>{limitLabel}: {moneyP(limit)}{over ? ` · ${moneyP(total - limit)} short` : ""}</p>}
      {tooMuch && <p className="pk-error">{tooMuch.bucket.name} has only {moneyP(tooMuch.max)}.</p>}
      <ProgressButton
        className="pk-submit"
        disabled={!chosen.length || !!tooMuch}
        doneLabel="Done"
        run={(report) => onRun(chosen.map(({ bucket, amount }) => ({ bucket, amount })), report)}
      >
        {over ? `${action(total)} anyway` : action(total)}
      </ProgressButton>
    </div>
  );
}

export function FillForm({ lines, unallocated, onRun }: { lines: PlanLine[]; unallocated: number; onRun: (lines: PlanLine[], report: (f: number) => void) => Promise<boolean> }) {
  return (
    <PlanForm
      title="Fill buckets"
      intro="Each bucket’s budget, from Unallocated."
      lines={lines}
      limit={unallocated}
      limitLabel="Unallocated"
      action={(t) => `Fill buckets · ${moneyP(t)}`}
      onRun={onRun}
      empty="Every budget is filled this month."
    />
  );
}

export function SweepForm({ lines, onRun }: { lines: PlanLine[]; onRun: (lines: PlanLine[], report: (f: number) => void) => Promise<boolean> }) {
  return (
    <PlanForm
      title="Move leftovers to savings"
      intro="Untick a bucket to keep its money."
      lines={lines}
      limit={null}
      limitLabel=""
      checkboxes
      action={(t) => `Move ${moneyP(t)} to savings`}
      onRun={onRun}
      empty="No bucket has money left."
    />
  );
}

// ---------------------------------------------------------------------------
export function DeleteEntry({ entry, onConfirm, onCancel }: { entry: Tx; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div className="pk-form" role="alertdialog" aria-labelledby="pk-delete-title" aria-describedby="pk-delete-copy">
      <h2 id="pk-delete-title">Delete this transaction?</h2>
      <p className="form-sub" id="pk-delete-copy">
        “{entry.title}” · {signOf(entry)}{money(entry.amount)} · {prettyDate(entry.date)}.
        {counts(entry as LedgerEntry) ? " Every balance it changed goes back." : ""}
      </p>
      <HoldButton className="pk-delete" onConfirm={onConfirm}>Hold to delete</HoldButton>
      <button type="button" className="pk-secondary" onClick={onCancel}>Keep it</button>
    </div>
  );
}

