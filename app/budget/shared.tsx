"use client";
// Pieces shared by Pocket's screens: amounts, entry rows and bucket cards.
import { useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import type { Category, Tx } from "@/lib/local-store";
import {
  OUTSIDE, SAVINGS, UNALLOCATED, budgetLevel, counts, formatPoisha, formatTaka, placeName,
  type BucketView, type EntryKind,
} from "@/lib/ledger";
import { Menu, useVelocityTilt } from "./motion";
import { BucketGlyph } from "./icons";

export { BUCKET_ICONS } from "./icons";

export const money = formatTaka;
export const moneyP = formatPoisha;

/** An amount with a smaller, lighter ৳ so the digits carry the weight. */
export function Amount({ value, whole = false }: { value: number; whole?: boolean }) {
  const text = whole ? formatTaka(value) : formatPoisha(value);
  const at = text.indexOf("৳");
  if (at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<span className="pk-cur">৳</span>{text.slice(at + 1)}</>;
}

export const prettyDate = (iso: string) =>
  new Date(iso.slice(0, 10) + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** "Today", "Yesterday", "21 Dec", or "21 Dec 2025" for another year. */
export function shortDate(iso: string, today = new Date()) {
  const day = new Date(iso.slice(0, 10) + "T00:00:00");
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const days = Math.round((start.getTime() - day.getTime()) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return day.toLocaleDateString("en-GB", day.getFullYear() === today.getFullYear() ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
}

export const KIND_LABEL: Record<EntryKind, string> = {
  income: "Income",
  expense: "Expense",
  allocation: "Allocation",
  transfer: "Transfer",
  savings_deposit: "To savings",
  savings_withdrawal: "From savings",
};

/** Bucket colours, all at the same lightness (OKLCH L 0.66) so no tile looks muddier than another. */
export const BUCKET_COLORS = ["#d47452", "#bd8630", "#60a563", "#37a69a", "#4b99d7", "#8b85de", "#b078c9", "#c673a3", "#8794a1"];
const [CORAL, AMBER, GREEN, TEAL, BLUE, INDIGO, VIOLET, PINK, SLATE] = BUCKET_COLORS;
/** The colours buckets used before, mapped to their place in the palette above. */
const OLD_COLORS: Record<string, string> = {
  "#e6a277": CORAL, "#b5a16c": AMBER, "#a3c97f": GREEN, "#80a9a0": TEAL, "#8fc8ff": BLUE,
  "#9298c2": INDIGO, "#c792ea": VIOLET, "#d18da3": PINK, "#9a9a8e": SLATE,
};
export const tone = (color: string) => OLD_COLORS[color.toLowerCase()] ?? color;
export const PLACE_COLOR = { savings: VIOLET, income: GREEN, unallocated: BLUE, other: SLATE };

/** + for money coming into Pocket, − for money leaving it, nothing for moves inside. */
export function signOf(tx: Tx) {
  if (!counts(tx)) return tx.kind === "income" ? "+" : tx.kind === "expense" ? "−" : "";
  if (tx.from_account === OUTSIDE) return "+";
  if (tx.to_account === OUTSIDE) return "−";
  return "";
}

/** Where the money went, in words: "Unallocated to Food". */
export function routeText(tx: Tx, buckets: Category[]) {
  if (!counts(tx)) return tx.category;
  const from = placeName(tx.from_account, buckets);
  const to = placeName(tx.to_account, buckets);
  switch (tx.kind) {
    case "income": return "Into Unallocated";
    case "expense": return from;
    case "allocation": return `Unallocated to ${to}`;
    default: return `${from} to ${to}`;
  }
}

export function iconFor(tx: Tx, buckets: Category[]) {
  const id = tx.kind === "expense" ? tx.from_account : tx.kind === "allocation" ? tx.to_account : null;
  const bucket = id ? buckets.find((b) => b.id === id) : counts(tx) ? null : buckets.find((b) => b.name === tx.category);
  if (bucket) return { icon: bucket.icon, color: bucket.color };
  if (tx.to_account === SAVINGS || tx.from_account === SAVINGS) return { icon: "savings", color: PLACE_COLOR.savings };
  if (tx.kind === "income") return { icon: "income", color: PLACE_COLOR.income };
  if (tx.kind === "transfer") return { icon: "transfer", color: PLACE_COLOR.unallocated };
  if (tx.to_account === UNALLOCATED || tx.from_account === UNALLOCATED) return { icon: "unallocated", color: PLACE_COLOR.unallocated };
  return { icon: "entry", color: PLACE_COLOR.other };
}

// ---------------------------------------------------------------------------
/** One entry. Swipe left (or press ←) for Edit and Delete; it tilts with the drag. */
export function EntryRow({ tx, buckets, open, onSwipe, onEdit, onDelete, showDate = true }: {
  tx: Tx; buckets: Category[]; open: boolean; onSwipe: (open: boolean) => void; onEdit: () => void; onDelete: () => void;
  /** Off where a day heading above the row already gives the date. */
  showDate?: boolean;
}) {
  const start = useRef<{ x: number; y: number; offset: number; horizontal: boolean } | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const tilt = useVelocityTilt();
  const sign = signOf(tx);
  const { icon, color } = iconFor(tx, buckets);
  const legacy = !counts(tx);
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "ArrowLeft") { e.preventDefault(); onSwipe(true); }
    if (e.key === "ArrowRight" || e.key === "Escape") { e.preventDefault(); onSwipe(false); }
    if (e.key === "Enter") { e.preventDefault(); onEdit(); }
  }
  const style: CSSProperties | undefined =
    drag === null ? undefined : { transform: `translate3d(${drag}px,0,0) rotate(${tilt.tilt}deg)` };
  return (
    <div className="pk-entry">
      <div className="pk-entry-actions" aria-hidden={!open}>
        <button type="button" className="edit" disabled={!open} tabIndex={open ? 0 : -1} onClick={onEdit}>Edit</button>
        <button type="button" className="delete" disabled={!open} tabIndex={open ? 0 : -1} onClick={onDelete}>Delete</button>
      </div>
      <div
        className={"pk-entry-surface" + (open ? " open" : "") + (drag !== null ? " dragging" : "")}
        style={style}
        role="group"
        tabIndex={0}
        aria-label={`${tx.title}, ${sign === "−" ? "minus " : sign === "+" ? "plus " : ""}${money(tx.amount)}, ${routeText(tx, buckets)}, ${prettyDate(tx.date)}${legacy ? ", from before buckets" : ""}. Press Enter to edit, or the left arrow for more actions.`}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return;
          start.current = { x: e.clientX, y: e.clientY, offset: open ? -150 : 0, horizontal: false };
        }}
        onPointerMove={(e) => {
          const s = start.current;
          if (!s) return;
          const dx = e.clientX - s.x;
          const dy = e.clientY - s.y;
          if (!s.horizontal) {
            if (Math.abs(dx) < 7 || Math.abs(dx) < Math.abs(dy)) return;
            s.horizontal = true;
            e.currentTarget.setPointerCapture(e.pointerId);
          }
          tilt.track(e.clientX);
          setDrag(Math.max(-170, Math.min(12, s.offset + dx)));
        }}
        onPointerUp={(e) => {
          const s = start.current;
          start.current = null;
          tilt.release();
          setDrag(null);
          if (!s) return;
          if (s.horizontal) onSwipe(s.offset + e.clientX - s.x < -70);
          else if (Math.abs(e.clientX - s.x) < 6 && Math.abs(e.clientY - s.y) < 6) {
            if (open) onSwipe(false);
            else onEdit();
          }
        }}
        onPointerCancel={() => { start.current = null; tilt.release(); setDrag(null); }}
        onKeyDown={onKeyDown}
      >
        <span className="pk-entry-icon" style={{ color, background: color + "22" }} aria-hidden="true"><BucketGlyph icon={icon} /></span>
        <span className="pk-entry-main">
          <b>{tx.title}</b>
          <small>
            {routeText(tx, buckets)}
            {showDate ? ` · ${shortDate(tx.date)}` : ""}
            {tx.merchant ? ` · ${tx.merchant}` : ""}
          </small>
        </span>
        <span className={"pk-entry-amount" + (sign === "+" ? " in" : sign === "" ? " move" : "") + (legacy ? " legacy" : "")}>
          {sign}<Amount value={tx.amount} whole />
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
export function levelClass(view: BucketView) {
  if (view.balance < 0) return "over";
  if (view.used === null) return "";
  return budgetLevel(view.used, view.bucket.warning_threshold) ?? "";
}

/** A bucket: balance, this month's spending against its budget, and a menu. */
export function BucketCard({ view, bucket, onOpen, menu }: {
  view: BucketView;
  bucket: Category;
  onOpen: () => void;
  menu?: { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean }[];
}) {
  const level = levelClass(view);
  const used = view.used === null ? null : Math.round(view.used);
  return (
    <article className={"pk-bucket " + level} style={{ "--bucket": bucket.color } as CSSProperties}>
      <button type="button" className="pk-bucket-open" onClick={onOpen} aria-label={`${bucket.name}: ${moneyP(view.balance)} available. Open`} />
      <header>
        <span className="pk-bucket-icon" aria-hidden="true"><BucketGlyph icon={bucket.icon} /></span>
        <b>{bucket.name}</b>
        {menu && <Menu label={`${bucket.name} actions`} items={menu} />}
      </header>
      <strong className={view.balance < 0 ? "negative" : ""}><Amount value={view.balance} /></strong>
      {view.budget > 0 ? (
        <>
          <div className="pk-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, used ?? 0)} aria-label={`${used}% of the monthly budget spent`}>
            <i style={{ width: `${Math.min(100, view.used ?? 0)}%` }} />
          </div>
          <small>
            {moneyP(view.spent)} of {moneyP(view.budget)} · {used}%
            <span>{view.remaining >= 0 ? `${moneyP(view.remaining)} left` : `${moneyP(-view.remaining)} over`}</span>
          </small>
        </>
      ) : (
        <small>{view.spent > 0 ? `${moneyP(view.spent)} spent this month` : "No budget"}</small>
      )}
    </article>
  );
}

/** A labelled figure. */
export function Stat({ label, value, tone, onClick, hint }: { label: string; value: ReactNode; tone?: string; onClick?: () => void; hint?: ReactNode }) {
  const body = (
    <>
      <small>{label}</small>
      <b className={tone}>{value}</b>
      {hint && <em>{hint}</em>}
    </>
  );
  return onClick ? (
    <button type="button" className="pk-stat clickable" onClick={onClick}>{body}</button>
  ) : (
    <div className="pk-stat">{body}</div>
  );
}
