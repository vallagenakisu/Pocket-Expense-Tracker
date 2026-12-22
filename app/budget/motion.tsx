"use client";
// Small interaction pieces used across Pocket. Each one respects
// "Reduce Motion": the CSS turns the movement off and the control still works.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { Icon, type IconName } from "./icons";

const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

// ---------------------------------------------------------------------------
/** Toggle squash: the knob stretches as it slides, then lands round. */
export function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (next: boolean) => void; label: string; hint?: string }) {
  const [moves, setMoves] = useState(0);
  return (
    <label className="pk-toggle-row">
      <span>
        <b>{label}</b>
        {hint && <small>{hint}</small>}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={"pk-toggle" + (checked ? " on" : "")}
        onClick={() => {
          setMoves((n) => n + 1);
          onChange(!checked);
        }}
      >
        <span className="pk-toggle-knob">
          {/* A new key restarts the squash each time it moves. */}
          <i key={moves} className={moves ? "squash" : ""} />
        </span>
      </button>
    </label>
  );
}

// ---------------------------------------------------------------------------
/** Hold to confirm: fills while held; let go early and it drains back. */
export function HoldButton({ children, onConfirm, ms = 1100, className = "", disabled }: {
  children: ReactNode; onConfirm: () => void; ms?: number; className?: string; disabled?: boolean;
}) {
  const [holding, setHolding] = useState(false);
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stop = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  }, []);
  const start = () => {
    if (disabled || done || timer.current) return;
    setHolding(true);
    timer.current = setTimeout(() => {
      timer.current = null;
      setDone(true);
      setHolding(false);
      onConfirm();
    }, ms);
  };
  useEffect(() => stop, [stop]);
  return (
    <button
      type="button"
      className={"pk-hold " + className + (holding ? " holding" : "") + (done ? " done" : "")}
      style={{ "--hold-ms": `${ms}ms` } as CSSProperties}
      disabled={disabled}
      onPointerDown={(e) => { if (e.button === 0) { e.currentTarget.setPointerCapture(e.pointerId); start(); } }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onKeyDown={(e) => { if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); start(); } }}
      onKeyUp={(e) => { if (e.key === " " || e.key === "Enter") stop(); }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <span className="pk-hold-fill" aria-hidden="true" />
      <span className="pk-hold-label">{children}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
/** Magnetic button: it leans toward the cursor, and its label leans further. */
export function Magnetic({ children, className = "", onClick, strength = 0.22 }: {
  children: ReactNode; className?: string; onClick?: () => void; strength?: number;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const move = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const el = ref.current;
    if (!el || e.pointerType !== "mouse" || reducedMotion()) return;
    const r = el.getBoundingClientRect();
    const x = e.clientX - (r.left + r.width / 2);
    const y = e.clientY - (r.top + r.height / 2);
    el.style.setProperty("--mx", `${x * strength}px`);
    el.style.setProperty("--my", `${y * strength}px`);
    el.style.setProperty("--lx", `${x * strength * 0.7}px`);
    el.style.setProperty("--ly", `${y * strength * 0.7}px`);
  };
  const leave = () => {
    const el = ref.current;
    if (!el) return;
    for (const p of ["--mx", "--my", "--lx", "--ly"]) el.style.setProperty(p, "0px");
  };
  return (
    <button ref={ref} type="button" className={"pk-magnetic " + className} onPointerMove={move} onPointerLeave={leave} onClick={onClick}>
      <span>{children}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
/** Tab pill glide: the front edge moves first and the back catches up. */
export function PillTabs<T extends string>({ items, value, onChange, label, className = "", render }: {
  items: { value: T; label: string; icon?: IconName; badge?: number }[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  className?: string;
  render?: "tabs" | "nav";
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const prev = useRef<{ left: number; right: number } | null>(null);
  const [pill, setPill] = useState<CSSProperties>({ opacity: 0 });
  const measure = useCallback(() => {
    const box = wrap.current;
    const el = box?.querySelector<HTMLElement>(`[data-value="${CSS.escape(value)}"]`);
    if (!box || !el) return;
    // Keep the selected tab in view when the row scrolls sideways.
    if (box.scrollWidth > box.clientWidth) {
      if (el.offsetLeft < box.scrollLeft) box.scrollLeft = el.offsetLeft - 8;
      else if (el.offsetLeft + el.offsetWidth > box.scrollLeft + box.clientWidth)
        box.scrollLeft = el.offsetLeft + el.offsetWidth - box.clientWidth + 8;
    }
    const left = el.offsetLeft;
    // An absolute child's `right` counts from the visible width, even in a row that scrolls.
    const right = box.clientWidth - (el.offsetLeft + el.offsetWidth);
    const before = prev.current;
    prev.current = { left, right };
    if (!before) return setPill({ left, right, opacity: 1, transition: "none" });
    // Moving right: the right edge leads. Moving left: the left edge leads.
    const goingRight = left > before.left;
    const fast = "180ms cubic-bezier(.3,.7,.2,1)";
    const slow = "340ms cubic-bezier(.5,0,.2,1) 70ms";
    setPill({ left, right, opacity: 1, transition: goingRight ? `right ${fast}, left ${slow}` : `left ${fast}, right ${slow}` });
  }, [value]);
  useLayoutEffect(measure, [measure, items.length]);
  useEffect(() => {
    const box = wrap.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      prev.current = null;
      measure();
    });
    ro.observe(box);
    // Buttons change width when the web font arrives.
    let live = true;
    void document.fonts?.ready.then(() => { if (live) { prev.current = null; measure(); } });
    return () => { live = false; ro.disconnect(); };
  }, [measure]);
  return (
    <div ref={wrap} className={`pk-pills pk-pills-${render ?? "tabs"} ${className}`} role="tablist" aria-label={label}>
      <span className="pk-pill" style={pill} aria-hidden="true" />
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
          role="tab"
          data-value={item.value}
          aria-selected={item.value === value}
          className={item.value === value ? "selected" : ""}
          onClick={() => onChange(item.value)}
        >
          {item.icon && <span className="pk-pill-icon" aria-hidden="true"><Icon name={item.icon} weight={item.value === value ? "fill" : "regular"} /></span>}
          <span className="pk-pill-label">{item.label}</span>
          {!!item.badge && <em className="pk-badge" aria-label={`${item.badge} need attention`}>{item.badge}</em>}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
/** Skeleton handoff: the shimmer itself sweeps across and reveals the content. */
export function Reveal({ ready, skeleton, children }: { ready: boolean; skeleton: ReactNode; children: ReactNode }) {
  const [sweeping, setSweeping] = useState(true);
  if (!ready) return <div className="pk-skeleton" aria-busy="true" aria-label="Loading">{skeleton}</div>;
  // The mask is removed once the sweep ends, so it can never hide anything afterwards.
  return (
    <div className={"pk-reveal" + (sweeping ? " sweeping" : "")} onAnimationEnd={(e) => { if (e.target === e.currentTarget) setSweeping(false); }}>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
/** Button to progress: the button becomes the bar, then turns back. */
export function ProgressButton({ children, run, className = "", disabled, doneLabel = "Done" }: {
  children: ReactNode;
  /** Report progress from 0 to 1; resolve false if nothing happened. */
  run: (report: (fraction: number) => void) => Promise<boolean | void>;
  className?: string;
  disabled?: boolean;
  doneLabel?: string;
}) {
  const [phase, setPhase] = useState<"idle" | "busy" | "done">("idle");
  const [progress, setProgress] = useState(0);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  async function click() {
    if (phase !== "idle" || disabled) return;
    setProgress(0.06);
    setPhase("busy");
    const started = Date.now();
    let ok: boolean | void = false;
    try {
      ok = await run((f) => live.current && setProgress(Math.max(0.06, Math.min(1, f))));
    } finally {
      // Let the bar be seen, then finish it.
      const wait = Math.max(0, 420 - (Date.now() - started));
      await new Promise((r) => setTimeout(r, wait));
      if (live.current) {
        setProgress(1);
        await new Promise((r) => setTimeout(r, 260));
        if (live.current) setPhase(ok === false ? "idle" : "done");
        if (ok !== false) setTimeout(() => live.current && setPhase("idle"), 1300);
      }
    }
  }
  return (
    <button
      type="button"
      className={`pk-progress-button ${phase} ${className}`}
      onClick={() => void click()}
      disabled={disabled}
      aria-busy={phase === "busy"}
      style={{ "--progress": progress } as CSSProperties}
    >
      <span className="pk-progress-label">{phase === "done" ? <><Icon name="check" /> {doneLabel}</> : children}</span>
      <span className="pk-progress-bar" aria-hidden="true"><i /></span>
    </button>
  );
}

// ---------------------------------------------------------------------------
/** Origin-aware menu: it grows out of the button that opened it, and stays on screen. */
export function Menu({ label, trigger = <Icon name="more" weight="bold" />, items }: {
  label: string;
  trigger?: ReactNode;
  items: { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean }[];
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number; origin: string } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (!open) return setPlace(null);
    const b = button.current?.getBoundingClientRect();
    const m = menu.current?.getBoundingClientRect();
    if (!b || !m) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const bottomSafe = 96; // keep clear of the bottom navigation
    const left = Math.min(Math.max(8, b.right - m.width), vw - m.width - 8);
    const below = b.bottom + 6;
    const top = below + m.height <= vh - bottomSafe ? below : Math.max(8, b.top - m.height - 6);
    // The point of the menu that sits over the button's centre.
    const ox = Math.min(m.width, Math.max(0, b.left + b.width / 2 - left));
    const oy = Math.min(m.height, Math.max(0, b.top + b.height / 2 - top));
    setPlace({ top, left, origin: `${ox}px ${oy}px` });
  }, [open]);
  useEffect(() => {
    if (place) menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [place]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e.type === "pointerdown" && (menu.current?.contains(e.target as Node) || button.current?.contains(e.target as Node))) return;
      setOpen(false);
      if (e instanceof KeyboardEvent) button.current?.focus();
    };
    const dismiss = () => setOpen(false);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [open]);
  return (
    <span className="pk-menu-wrap">
      <button
        ref={button}
        type="button"
        className="pk-menu-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
      >
        {trigger}
      </button>
      {open &&
        createPortal(
          <div
            ref={menu}
            id={id}
            role="menu"
            aria-label={label}
            className={"pk-menu" + (place ? " placed" : "")}
            style={place ? { top: place.top, left: place.left, transformOrigin: place.origin } : { top: 0, left: 0, visibility: "hidden" }}
            onClick={(e) => e.stopPropagation()}
          >
            {items.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                className={item.danger ? "danger" : ""}
                disabled={item.disabled}
                onClick={() => { setOpen(false); item.onSelect(); }}
              >
                {item.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </span>
  );
}

// ---------------------------------------------------------------------------
/** Search expand: the icon unrolls into the field and slides aside. */
export function SearchExpand({ value, onChange, placeholder = "Search" }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  const [open, setOpen] = useState(!!value);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) input.current?.focus(); }, [open]);
  return (
    <div className={"pk-search" + (open ? " open" : "")}>
      <button type="button" className="pk-search-icon" aria-label={open ? "Search" : "Open search"} onClick={() => (open ? input.current?.focus() : setOpen(true))}>
        <Icon name="search" />
      </button>
      <input
        ref={input}
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        tabIndex={open ? 0 : -1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") { onChange(""); setOpen(false); } }}
        onBlur={() => { if (!value) setOpen(false); }}
      />
      {open && value && (
        <button type="button" className="pk-search-clear" aria-label="Clear search" onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange(""); input.current?.focus(); }}>
          <Icon name="close" />
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
/** Velocity tilt: while dragged, the surface swings with how fast it moves. */
export function useVelocityTilt(max = 3.5) {
  const last = useRef<{ x: number; t: number } | null>(null);
  const [tilt, setTilt] = useState(0);
  return {
    tilt,
    track(x: number) {
      const now = performance.now();
      const prev = last.current;
      last.current = { x, t: now };
      if (!prev || reducedMotion()) return;
      const dt = Math.max(8, now - prev.t);
      const velocity = (x - prev.x) / dt; // px per ms
      setTilt((t) => t * 0.6 + Math.max(-max, Math.min(max, velocity * 2.2)) * 0.4);
    },
    release() {
      last.current = null;
      setTilt(0);
    },
  };
}

// ---------------------------------------------------------------------------
/** Liquid heart: it fills like a glass, sloshes, then settles. */
export function LiquidHeart({ fraction, label }: { fraction: number; label: string }) {
  // Any savings at all show some liquid: the heart's tip is too narrow to see a few percent.
  const level = fraction <= 0 ? 0 : Math.min(1, 0.1 + Math.min(1, fraction) * 0.9);
  const [shown, setShown] = useState(0);
  const [slosh, setSlosh] = useState(0);
  const id = useId().replace(/:/g, "");
  useEffect(() => {
    // Start empty, then pour in: the rise and the slosh run together.
    const t = setTimeout(() => {
      setShown(level);
      setSlosh((n) => n + 1);
    }, 60);
    return () => clearTimeout(t);
  }, [level]);
  // The heart spans y = 8…92 in its 100×100 box.
  const y = 92 - shown * 84;
  return (
    <figure className="pk-heart" aria-label={label}>
      <svg viewBox="0 0 100 100" role="img" aria-hidden="true">
        <defs>
          <clipPath id={`heart-${id}`}>
            <path d="M50 92 C22 72 6 56 6 34 C6 18 18 8 31 8 C40 8 46 13 50 20 C54 13 60 8 69 8 C82 8 94 18 94 34 C94 56 78 72 50 92 Z" />
          </clipPath>
        </defs>
        <path className="pk-heart-glass" d="M50 92 C22 72 6 56 6 34 C6 18 18 8 31 8 C40 8 46 13 50 20 C54 13 60 8 69 8 C82 8 94 18 94 34 C94 56 78 72 50 92 Z" />
        <g clipPath={`url(#heart-${id})`}>
          <g className="pk-heart-level" style={{ transform: `translateY(${y}px)` }}>
            <g key={slosh} className={slosh ? "pk-heart-slosh" : ""}>
              <path className="pk-heart-wave back" d="M-100 4 Q-87.5 -3 -75 4 T-50 4 T-25 4 T0 4 T25 4 T50 4 T75 4 T100 4 T125 4 T150 4 T175 4 T200 4 V120 H-100 Z" />
              <path className="pk-heart-wave front" d="M-100 4 Q-87.5 10 -75 4 T-50 4 T-25 4 T0 4 T25 4 T50 4 T75 4 T100 4 T125 4 T150 4 T175 4 T200 4 V120 H-100 Z" />
            </g>
          </g>
        </g>
        <path className="pk-heart-shine" d="M24 22 C18 25 15 31 16 38" />
      </svg>
    </figure>
  );
}
