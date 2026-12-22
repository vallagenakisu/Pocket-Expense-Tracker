"use client";

// The Cloud sync button. It only spins when you tap it. It keeps spinning while
// the sync runs, always makes at least one full turn, and when the work is done
// it finishes the turn it is on and eases to rest upright: then a tick and a
// burst of colour (or a shake if the sync failed). Tapping while it spins gives
// it a push. The angle is driven frame by frame, so stopping is never a jump.

import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";

export type SyncOutcome = "done" | "offline" | "local";
type Phase = "idle" | "spin" | "land" | "done" | "error" | "local" | "nope";

const CRUISE = 420; // degrees a second while syncing
const MAX_SPEED = 1500; // after a few excited taps
const WINDUP = 0.16; // seconds of pull-back before it launches
const RESULT_MS = 1800; // how long the tick or warning stays
const PARTICLES = 16;

const LABEL: Record<Phase, string> = {
  idle: "Sync",
  spin: "Syncing",
  land: "Syncing",
  done: "Synced",
  error: "Try again",
  local: "On device",
  nope: "Offline",
};

function buzz(pattern: number | number[]) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    /* not supported */
  }
}

const easeOut = (x: number) => 1 - (1 - x) * (1 - x);
const setSpin = (el: HTMLElement | null, deg: number) => el?.style.setProperty("--spin", deg.toFixed(2));

export function SyncOrb({ busy, failed, offline, run }: {
  /** A sync is running (started by the button or in the background). */
  busy: boolean;
  /** The last sync ended in an error. */
  failed: boolean;
  offline: boolean;
  run: () => Promise<SyncOutcome>;
}) {
  const orb = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [burst, setBurst] = useState(0);
  const phaseRef = useRef<Phase>("idle");
  const pending = useRef(false);
  const busyRef = useRef(busy);
  const failedRef = useRef(failed);
  const outcome = useRef<SyncOutcome>("done");
  const motion = useRef({ angle: 0, vel: 0, t: 0, last: 0, a0: 0, v0: 0, target: 0, dur: 1 });
  const frame = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    busyRef.current = busy;
    failedRef.current = failed;
  }, [busy, failed]);

  const go = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const showResult = useCallback(() => {
    const result: Phase = outcome.current === "local" ? "local" : failedRef.current ? "error" : "done";
    go(result);
    if (result === "done") {
      setBurst((b) => b + 1);
      buzz([10, 40, 18]);
    } else if (result === "error") buzz([30, 50, 30]);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => go("idle"), RESULT_MS);
  }, [go]);

  const tick = useCallback(
    (now: number) => {
      const m = motion.current;
      const dt = Math.min(0.05, (now - m.last) / 1000);
      m.last = now;
      m.t += dt;
      if (phaseRef.current === "spin") {
        if (m.t < WINDUP) {
          m.angle = -26 * easeOut(m.t / WINDUP); // pull back before launching
          m.vel = 0;
        } else {
          const rate = m.vel < CRUISE ? 5 : 2.2; // speed up quickly, calm down slowly after a push
          m.vel += (CRUISE - m.vel) * Math.min(1, dt * rate);
          m.angle += m.vel * dt;
          const working = pending.current || busyRef.current;
          if (!working && m.angle > 0) {
            // Finish this turn (or the next, if this one is nearly over) and ease to rest upright.
            // It always completes at least one full turn.
            m.a0 = m.angle;
            m.v0 = Math.max(m.vel, 160);
            m.target = Math.max(360, Math.ceil((m.a0 + 0.3 * m.v0) / 360) * 360);
            const distance = m.target - m.a0;
            m.dur = Math.min(Math.max((2 * distance) / m.v0, 0.45), 1.5);
            m.t = 0;
            go("land");
          }
        }
      } else if (phaseRef.current === "land") {
        const s = Math.min(1, m.t / m.dur);
        // Hermite curve: leaves at the current speed, arrives at zero speed exactly on the turn.
        const h00 = 2 * s ** 3 - 3 * s ** 2 + 1;
        const h01 = -2 * s ** 3 + 3 * s ** 2;
        const h10 = s ** 3 - 2 * s ** 2 + s;
        m.angle = m.a0 * h00 + m.target * h01 + m.v0 * m.dur * h10;
        if (s >= 1) {
          m.angle = 0;
          setSpin(orb.current, 0);
          showResult();
          return;
        }
      } else return;
      setSpin(orb.current, m.angle);
      frame.current = requestAnimationFrame(tick);
    },
    [go, showResult],
  );

  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      clearTimeout(timer.current);
    },
    [],
  );

  async function press() {
    const now = phaseRef.current;
    if (now === "spin") {
      // A tap while spinning gives it a push.
      motion.current.vel = Math.min(MAX_SPEED, motion.current.vel + 480);
      buzz(6);
      return;
    }
    if (now === "land") return;
    clearTimeout(timer.current);
    if (offline) {
      go("nope");
      buzz([20, 40, 20]);
      timer.current = setTimeout(() => go("idle"), 650);
      void run(); // explains that changes are safe on this device
      return;
    }
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    pending.current = true;
    outcome.current = "done";
    Object.assign(motion.current, { angle: 0, vel: 0, t: 0, last: performance.now() });
    go("spin");
    buzz(8);
    if (!reduced) {
      cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(tick);
    }
    try {
      outcome.current = await run();
    } catch {
      /* the sync status shows what went wrong */
    } finally {
      pending.current = false;
    }
    if (reduced) {
      while (busyRef.current) await new Promise((r) => setTimeout(r, 120));
      showResult();
    }
  }

  // Tilt toward the finger, with a highlight that follows it.
  function tilt(e: PointerEvent<HTMLButtonElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - box.left) / box.width - 0.5;
    const y = (e.clientY - box.top) / box.height - 0.5;
    const el = orb.current;
    if (!el) return;
    el.style.setProperty("--tx", `${(-y * 16).toFixed(1)}deg`);
    el.style.setProperty("--ty", `${(x * 18).toFixed(1)}deg`);
    el.style.setProperty("--gx", `${((x + 0.5) * 100).toFixed(0)}%`);
    el.style.setProperty("--gy", `${((y + 0.5) * 100).toFixed(0)}%`);
  }
  function untilt(e: PointerEvent<HTMLButtonElement>) {
    delete e.currentTarget.dataset.pressed;
    const el = orb.current;
    if (!el) return;
    for (const [k, v] of [["--tx", "0deg"], ["--ty", "0deg"], ["--gx", "50%"], ["--gy", "28%"]]) el.style.setProperty(k, v);
  }

  const moving = phase === "spin" || phase === "land";
  return (
    <div ref={orb} className="pk-orb" data-phase={phase}>
      <span className="pk-orb-halo" aria-hidden="true" />
      <span className="pk-orb-track" aria-hidden="true" />
      <span className="pk-orb-track inner" aria-hidden="true" />
      <span className="pk-orb-comet" aria-hidden="true" />
      {burst > 0 && (
        <span key={burst} className="pk-orb-burst" aria-hidden="true">
          <span className="pk-orb-wave" />
          {Array.from({ length: PARTICLES }, (_, i) => {
            const style = {
              "--a": `${(i * 360) / PARTICLES + ((i * 47) % 13) - 6}deg`,
              "--d": `${92 + ((i * 29) % 5) * 11}px`,
              "--s": `${6 + ((i * 7) % 4) * 1.5}px`,
              "--c": `var(--orb-${"abcd"[i % 4]})`,
              "--r": i % 3 === 0 ? "2px" : "50%",
              "--delay": `${(i % 4) * 18}ms`,
            } as CSSProperties;
            return <i key={i} style={style} />;
          })}
        </span>
      )}
      <button
        type="button"
        className="pk-orb-button"
        aria-label={moving ? "Syncing" : phase === "done" ? "Synced. Sync again" : "Sync now"}
        aria-busy={moving}
        onClick={() => void press()}
        onPointerMove={tilt}
        onPointerDown={(e) => {
          e.currentTarget.dataset.pressed = "";
          tilt(e);
        }}
        onPointerUp={(e) => delete e.currentTarget.dataset.pressed}
        onPointerLeave={untilt}
        onPointerCancel={untilt}
      >
        <span className="pk-orb-gloss" aria-hidden="true" />
        <span className="pk-orb-icon" aria-hidden="true">
          <span>
            <svg className="pk-orb-glyph" viewBox="0 0 24 24">
              <path d="M19.5 12a7.5 7.5 0 0 1-12.8 5.3" />
              <path d="M4.5 12a7.5 7.5 0 0 1 12.8-5.3" />
              <path d="M17.6 2.9v3.9h-3.9" />
              <path d="M6.4 21.1v-3.9h3.9" />
            </svg>
            <svg className="pk-orb-check" viewBox="0 0 24 24">
              <path d="M5 12.6l4.3 4.3L19.2 7" pathLength={1} />
            </svg>
          </span>
        </span>
        <b>{LABEL[phase]}</b>
      </button>
    </div>
  );
}
