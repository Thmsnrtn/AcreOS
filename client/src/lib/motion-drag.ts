/**
 * A one-axis drag gesture that drives a framer MotionValue, without
 * framer's drag feature (founder-bundle diet, Slice 1, 2026-12-20).
 *
 * framer's `drag` prop needs the `domMax` feature bundle, and one use of
 * it in an output costs the whole LazyMotion saving (see
 * ./motion-features.ts). The app's drag surfaces (bottom sheet, drawer,
 * swipe cards, Atlas sheet) only ever use one axis, constraints, elastic
 * overshoot and an end callback reading offset and velocity, so this
 * reproduces exactly that:
 *
 * - The gesture starts after the pointer travels 3px on the axis, as
 *   framer's does, so a tap on a button inside the surface stays a tap.
 * - position = origin + pointer offset, clamped to [min, max]; past a
 *   bound only `elastic` of the overshoot is applied (framer's rule).
 * - `onDragEnd` gets `{ offset, velocity }` in the shape framer's PanInfo
 *   had: offset is the pointer travel, velocity is px/s over the last
 *   100ms of samples.
 * - What happens after release is the caller's: every caller animates the
 *   value back (or to a snap point) through its own animation controls.
 * - `touchAction` is set so the browser still scrolls on the other axis,
 *   the value framer applied for the same axis.
 */
import { useCallback, useEffect, useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { useAnimation, useMotionValue, type MotionValue } from "framer-motion";

export interface DragEndInfo {
  offset: { x: number; y: number };
  velocity: { x: number; y: number };
}

export type DragElastic = number | { min: number; max: number };

export interface DragGestureOptions {
  axis: "x" | "y";
  value: MotionValue<number>;
  /** Bounds on the value itself; -Infinity / Infinity for none. */
  constraints: { min: number; max: number };
  elastic: DragElastic;
  enabled?: boolean;
  onDragEnd?: (info: DragEndInfo) => void;
}

/** Pointer travel before a press becomes a drag (framer's threshold). */
export const DRAG_START_THRESHOLD_PX = 3;
const VELOCITY_WINDOW_MS = 100;

/** Where the value sits for a given raw position: clamped, elastic past a bound. */
export function applyConstraints(
  raw: number,
  constraints: { min: number; max: number },
  elastic: DragElastic,
): number {
  const e = typeof elastic === "number" ? { min: elastic, max: elastic } : elastic;
  if (raw < constraints.min) return constraints.min + (raw - constraints.min) * e.min;
  if (raw > constraints.max) return constraints.max + (raw - constraints.max) * e.max;
  return raw;
}

interface Sample { t: number; x: number; y: number }

/** px/s over the trailing window of samples; 0 with fewer than two. */
export function velocityOf(samples: Sample[]): { x: number; y: number } {
  if (samples.length < 2) return { x: 0, y: 0 };
  const last = samples[samples.length - 1];
  let first = samples[0];
  for (const s of samples) {
    if (last.t - s.t <= VELOCITY_WINDOW_MS) { first = s; break; }
  }
  const dt = (last.t - first.t) / 1000;
  if (dt <= 0) return { x: 0, y: 0 };
  return { x: (last.x - first.x) / dt, y: (last.y - first.y) / dt };
}

export function useDragGesture(opts: DragGestureOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupRef.current?.(), []);

  const onPointerDown = useCallback((e: ReactPointerEvent<Element>) => {
    const o = optsRef.current;
    if (o.enabled === false) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    cleanupRef.current?.();

    const startX = e.clientX;
    const startY = e.clientY;
    const origin = o.value.get();
    let dragging = false;
    const samples: Sample[] = [{ t: performance.now(), x: startX, y: startY }];

    const move = (ev: PointerEvent) => {
      const cur = optsRef.current;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      const along = cur.axis === "x" ? dx : dy;
      if (!dragging) {
        if (Math.abs(along) < DRAG_START_THRESHOLD_PX) return;
        dragging = true;
      }
      const now = performance.now();
      samples.push({ t: now, x: ev.clientX, y: ev.clientY });
      while (samples.length > 2 && now - samples[0].t > VELOCITY_WINDOW_MS * 2) samples.shift();
      cur.value.set(applyConstraints(origin + along, cur.constraints, cur.elastic));
    };

    const end = (ev: PointerEvent) => {
      cleanup();
      if (!dragging) return;
      samples.push({ t: performance.now(), x: ev.clientX, y: ev.clientY });
      optsRef.current.onDragEnd?.({
        offset: { x: ev.clientX - startX, y: ev.clientY - startY },
        velocity: velocityOf(samples),
      });
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      cleanupRef.current = null;
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    cleanupRef.current = cleanup;
  }, []);

  return {
    onPointerDown,
    touchAction: opts.axis === "x" ? "pan-y" : "pan-x",
  } as const;
}

/** The spring a released surface returns home on. */
export const SNAP_BACK_TRANSITION = { type: "spring", stiffness: 400, damping: 40 } as const;

/**
 * A drag that always springs back to where it started once released: the
 * bottom sheet, the drawer and the swipe cards. The caller's `onDragEnd`
 * decides whether the gesture committed (close, approve, archive); the
 * surface returns home either way, as it did under framer's zero-width
 * drag constraints.
 *
 * Spread `props` on the `motion.*` element. `style` carries the axis
 * motion value and the touch-action; merge any style of your own into it.
 */
export function useSnapBackDrag(opts: {
  axis: "x" | "y";
  constraints?: { min: number; max: number };
  elastic: DragElastic;
  enabled?: boolean;
  onDragEnd?: (info: DragEndInfo) => void;
}) {
  const value = useMotionValue(0);
  const controls = useAnimation();
  const gesture = useDragGesture({
    axis: opts.axis,
    value,
    constraints: opts.constraints ?? { min: 0, max: 0 },
    elastic: opts.elastic,
    enabled: opts.enabled,
    onDragEnd: (info) => {
      opts.onDragEnd?.(info);
      void controls.start(
        opts.axis === "x"
          ? { x: 0, transition: SNAP_BACK_TRANSITION }
          : { y: 0, transition: SNAP_BACK_TRANSITION },
      );
    },
  });
  return {
    value,
    controls,
    props: {
      style: { [opts.axis]: value, touchAction: gesture.touchAction },
      animate: controls,
      onPointerDown: gesture.onPointerDown,
    },
  };
}
