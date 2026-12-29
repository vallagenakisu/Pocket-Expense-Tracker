"use client";
// A bottom sheet that feels like iOS: it slides up on a spring, follows a finger down 1:1,
// and closes when dragged far enough or flicked. Every way of closing it (swipe, ✕, the dimmed
// area, Escape, or the page clearing `open`) slides it back down the way it came.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

type Phase = "closed" | "open" | "closing";
type SpringOptions = { velocity?: number; response?: number; damping?: number; onRest?: () => void };

/** A spring on one number. `response` is roughly how quickly it gets there, in seconds; damping 1 means no overshoot. */
function useSpring(apply: (y: number) => void) {
  const s = useRef({ y: 0, v: 0, target: 0, response: 0.4, damping: 1, raf: 0, last: 0, onRest: undefined as undefined | (() => void) });
  const stop = () => { cancelAnimationFrame(s.current.raf); s.current.raf = 0; };
  const set = (y: number) => { stop(); s.current.y = y; s.current.v = 0; apply(y); };
  const to = (target: number, o: SpringOptions = {}) => {
    const st = s.current;
    stop();
    st.target = target;
    st.response = o.response ?? 0.4;
    st.damping = o.damping ?? 1;
    st.onRest = o.onRest;
    if (o.velocity !== undefined) st.v = o.velocity; // otherwise keep moving at the current speed
    st.last = performance.now();
    const frame = (now: number) => {
      let dt = Math.min((now - st.last) / 1000, 1 / 20);
      st.last = now;
      const k = (2 * Math.PI / st.response) ** 2;
      const c = (4 * Math.PI * st.damping) / st.response;
      while (dt > 0) {
        const h = Math.min(dt, 1 / 240);
        st.v += (-k * (st.y - st.target) - c * st.v) * h;
        st.y += st.v * h;
        dt -= h;
      }
      if (Math.abs(st.y - st.target) < 0.5 && Math.abs(st.v) < 10) {
        st.y = st.target; st.v = 0; st.raf = 0;
        apply(st.y);
        const done = st.onRest; st.onRest = undefined; done?.();
        return;
      }
      apply(st.y);
      st.raf = requestAnimationFrame(frame);
    };
    st.raf = requestAnimationFrame(frame);
  };
  useEffect(() => stop, []);
  return { set, to, stop, get: () => s.current.y };
}

/** Where a flick would come to rest, the way iOS scrolling decelerates. */
const project = (velocity: number, rate = 0.998) => ((velocity / 1000) * rate) / (1 - rate);
/** Past an edge it gives less and less, instead of stopping dead. */
const rubberband = (over: number, size: number, c = 0.55) => (1 - 1 / ((over * c) / size + 1)) * size;

/**
 * Whether a form may put the cursor in its first field as it opens. Only with a mouse: on a phone
 * that raises the keyboard over the form before anything on it has been read.
 */
export const canAutoFocus = () => typeof window !== "undefined" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;

export function Sheet({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  // Keep showing the last content while the sheet slides away.
  const last = useRef<ReactNode>(children);
  if (open) last.current = children;

  const layer = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const phase = useRef<Phase>("closed");
  const hidden = useRef(800);
  const dragging = useRef(false);
  const reduced = useRef(false);
  const close = useRef(onClose);
  close.current = onClose;

  const spring = useSpring((y) => {
    const el = sheet.current, v = veil.current;
    if (!el || !v) return;
    const shown = Math.min(1, Math.max(0, 1 - y / hidden.current));
    v.style.opacity = String(shown);
    if (reduced.current && !dragging.current) {
      // Reduce Motion: fade instead of slide.
      el.style.transform = "none";
      el.style.opacity = String(shown);
    } else {
      el.style.transform = `translate3d(0,${y}px,0)`;
      el.style.opacity = "";
    }
  });

  const measure = () => {
    const el = sheet.current, l = layer.current;
    if (el && l) hidden.current = Math.max(200, l.clientHeight - el.offsetTop + 12);
    return hidden.current;
  };
  const finish = () => { phase.current = "closed"; setMounted(false); };
  const slideOut = (velocity?: number) => {
    phase.current = "closing";
    // While it slides away, taps go through to the page underneath.
    if (layer.current) layer.current.style.pointerEvents = "none";
    (document.activeElement as HTMLElement | null)?.blur?.();
    spring.to(measure(), { velocity, response: reduced.current ? 0.2 : 0.34, onRest: finish });
  };

  useLayoutEffect(() => {
    if (!mounted) return;
    reduced.current = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (open) {
      if (phase.current === "closed") spring.set(measure());
      phase.current = "open";
      if (layer.current) layer.current.style.pointerEvents = "";
      spring.to(0, { response: reduced.current ? 0.2 : 0.42 });
    } else if (phase.current !== "closing") {
      slideOut();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mounted]);

  // Keep the sheet in the part of the screen the keyboard leaves free. iOS lays the keyboard over
  // the page without resizing it, so the covered strips are passed to CSS as --kb-top / --kb-bottom.
  useEffect(() => {
    const vv = window.visualViewport, l = layer.current, el = sheet.current;
    if (!open || !mounted || !vv || !l || !el) return;
    let covered = 0;
    let raf = 0;
    const reveal = () => {
      const field = document.activeElement;
      if (!(field instanceof HTMLElement) || !el.contains(field) || !field.matches("input,select,textarea")) return;
      const box = el.getBoundingClientRect(), f = (field.closest("label") ?? field).getBoundingClientRect();
      if (f.top < box.top + 40) el.scrollTop += f.top - box.top - 40;
      else if (f.bottom > box.bottom - 16) el.scrollTop += f.bottom - box.bottom + 16;
    };
    const update = () => {
      if (phase.current !== "open") return;
      const zoomed = vv.scale > 1.01;
      const room = zoomed ? 0 : l.clientHeight - vv.height;
      const keyboard = room > 80; // Less than that is a browser bar, not a keyboard.
      const top = keyboard ? Math.min(room, Math.max(0, vv.offsetTop)) : 0;
      const bottom = keyboard ? room - top : 0;
      l.style.setProperty("--kb-top", `${top}px`);
      l.style.setProperty("--kb-bottom", `${bottom}px`);
      const moved = bottom - covered;
      covered = bottom;
      // Glide to the new place instead of jumping there.
      if (Math.abs(moved) > 80 && !dragging.current && !reduced.current) {
        spring.set(spring.get() + moved);
        spring.to(0, { response: 0.34 });
      }
      if (keyboard) reveal();
    };
    const onFocus = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { if (covered) reveal(); }); };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    el.addEventListener("focusin", onFocus);
    return () => {
      cancelAnimationFrame(raf);
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      el.removeEventListener("focusin", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mounted]);

  // Escape closes it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Dragging. Touch anywhere on the sheet pulls it down once its content is scrolled to the top;
  // the grabber strip along the top edge also works with a mouse.
  useEffect(() => {
    const el = sheet.current;
    if (!mounted || !el) return;
    let start: { x: number; y: number; base: number; grab: boolean } | null = null;
    let decided: "drag" | "native" | null = null;
    let anchor = 0;
    let trail: { y: number; t: number }[] = [];

    const begin = (x: number, y: number, target: EventTarget | null) => {
      if (phase.current !== "open") return false;
      start = { x, y, base: 0, grab: !!(target as Element | null)?.closest?.(".pk-sheet-grab") };
      decided = null;
      return true;
    };
    const claim = (y: number) => {
      decided = "drag";
      dragging.current = true;
      spring.stop();
      measure();
      start!.base = spring.get();
      anchor = y;
      trail = [];
    };
    const follow = (y: number) => {
      const size = el.offsetHeight || 400;
      let next = start!.base + (y - anchor);
      if (next < 0) next = -rubberband(-next, size);
      spring.set(next);
      const t = performance.now();
      trail.push({ y: next, t });
      while (trail.length > 2 && t - trail[0].t > 100) trail.shift();
    };
    const release = () => {
      if (decided === "drag") {
        dragging.current = false;
        const now = performance.now();
        const a = trail[0], b = trail[trail.length - 1];
        const velocity = a && b && b.t > a.t && now - b.t < 80 ? ((b.y - a.y) / (b.t - a.t)) * 1000 : 0;
        const y = spring.get();
        const size = el.offsetHeight || 400;
        // A clear downward flick closes it; so does a drag (or throw) past half the sheet, at most 300px.
        if (velocity > 650 || (velocity > -200 && y + project(velocity) > Math.min(size, 600) * 0.5)) {
          slideOut(Math.max(velocity, 0));
          close.current();
        } else {
          // Back up, keeping the finger's speed: a little give, like a thrown object settling.
          spring.to(0, { velocity, response: 0.38, damping: 0.85 });
        }
      }
      start = null;
      decided = null;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) { start = null; return; }
      begin(e.touches[0].clientX, e.touches[0].clientY, e.target);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!start || e.touches.length !== 1) return;
      const { clientX, clientY } = e.touches[0];
      const dx = clientX - start.x, dy = clientY - start.y;
      if (decided === null) {
        const vertical = Math.abs(dy) > Math.abs(dx);
        const pullable = vertical && (start.grab || (dy > 0 && el.scrollTop <= 0));
        // Stop the page from starting its own scroll before we have decided.
        if (pullable && e.cancelable) e.preventDefault();
        if (Math.hypot(dx, dy) < 8) return;
        if (pullable) claim(clientY);
        else { decided = "native"; return; }
      }
      if (decided === "drag") {
        if (e.cancelable) e.preventDefault();
        follow(clientY);
      }
    };
    const onTouchEnd = () => release();

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch" || e.button !== 0) return;
      if (!(e.target as Element).closest(".pk-sheet-grab")) return;
      if (!begin(e.clientX, e.clientY, e.target)) return;
      (e.target as Element).setPointerCapture?.(e.pointerId);
      claim(e.clientY);
      e.preventDefault();
    };
    const onPointerMove = (e: PointerEvent) => { if (e.pointerType !== "touch" && decided === "drag") follow(e.clientY); };
    const onPointerUp = (e: PointerEvent) => { if (e.pointerType !== "touch") release(); };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd);
    el.addEventListener("touchcancel", onTouchEnd);
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerUp);
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointercancel", onPointerUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounted]);

  if (!mounted) return null;
  return (
    <div className="pk-sheet-layer" ref={layer}>
      <div className="modal-backdrop pk-sheet-veil" ref={veil} onClick={() => close.current()} />
      <div className="modal pk-modal pk-sheet" ref={sheet} role="dialog" aria-modal="true">
        <div className="pk-sheet-grab" aria-hidden="true" />
        {open ? children : last.current}
      </div>
    </div>
  );
}
