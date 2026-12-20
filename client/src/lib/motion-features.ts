/**
 * The one place the app takes its motion components and feature set from
 * (founder-bundle diet, Slice 1, 2026-12-20).
 *
 * framer-motion's full `motion` component carries every feature, so 128 KB
 * of it shipped in both outputs. The lazy `m` component carries none; it
 * animates with whatever features the nearest <LazyMotion> ancestor loads.
 * Both roots (main.tsx, founder-main.tsx) wrap the app in <MotionRoot>,
 * which loads `domAnimation`: animate, exit, variants, hover, tap, focus
 * and in-view. Measured with esbuild on one component: 128,156 bytes with
 * `motion`, 81,400 with `m` + `domAnimation`.
 *
 * `domMax` (drag, pan, layout and layoutId projection) is deliberately NOT
 * loaded anywhere. Measured, `m` + `domMax` is 128,655 bytes, so one use of
 * it in either output gives the whole saving back; the bundle gate sums
 * every emitted chunk, a lazy one included. Drag gestures use
 * `useDragGesture` (./motion-drag.ts) instead, and active-nav markers
 * animate in place rather than sliding with `layoutId`.
 *
 * `motion` below IS framer's `m`, exported under the familiar name so the
 * JSX (`<motion.div>`) stays as written. Many files already use a local
 * `m` (`items.map((m) => …)`), so renaming the JSX would have shadowed it.
 *
 * `tests/unit/motionStaysLazy.test.ts` holds the rules: no client file
 * imports `motion`, `domMax` or `domMin` from framer-motion, no element
 * carries a drag, pan or layout prop, and both roots render <MotionRoot>.
 */
import { createElement, type ReactNode } from "react";
import { LazyMotion, domAnimation, m } from "framer-motion";

export const motion = m;

/** The feature set every motion component in the app animates with. */
export const motionFeatures = domAnimation;

/**
 * Wraps a React root. `strict` makes framer throw if a full `motion`
 * component renders anywhere inside, so a stray import fails loudly in
 * development instead of quietly bringing the 128 KB back.
 */
export function MotionRoot({ children }: { children: ReactNode }) {
  return createElement(LazyMotion, { features: motionFeatures, strict: true }, children);
}
