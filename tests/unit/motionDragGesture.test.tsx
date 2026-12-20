// @vitest-environment jsdom
/**
 * The drag hook that replaced framer's `drag` prop (founder-bundle diet,
 * Slice 1, 2026-12-20) must behave the way the four surfaces relied on:
 * a press under 3px stays a tap, travel past it moves the value on ONE
 * axis, constraints clamp with elastic overshoot, and release reports
 * offset and velocity in PanInfo's shape. A gesture that silently did
 * nothing would leave the bottom sheet un-closable on a phone, so each of
 * these is asserted against the real hook driving a real MotionValue.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { motionValue } from "framer-motion";
import {
  applyConstraints,
  velocityOf,
  useDragGesture,
  DRAG_START_THRESHOLD_PX,
  type DragEndInfo,
  type DragGestureOptions,
} from "../../client/src/lib/motion-drag";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mounted: { root: Root; host: HTMLElement }[] = [];
function cleanup() {
  for (const m of mounted) {
    act(() => m.root.unmount());
    m.host.remove();
  }
  mounted = [];
}
afterEach(cleanup);

function Surface(props: Omit<DragGestureOptions, "value"> & { value: DragGestureOptions["value"] }) {
  const g = useDragGesture(props);
  return createElement("div", {
    "data-testid": "surface",
    onPointerDown: g.onPointerDown,
    style: { touchAction: g.touchAction },
  });
}

function pointer(type: string, x: number, y: number) {
  // jsdom has no PointerEvent constructor; a MouseEvent with the pointer
  // type carries clientX/clientY, which is all the hook reads.
  const ev = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
  window.dispatchEvent(ev);
}

function mount(opts: Partial<DragGestureOptions> = {}) {
  const value = motionValue(0);
  const onDragEnd = vi.fn<(info: DragEndInfo) => void>();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  act(() => root.render(
    createElement(Surface, {
      axis: "y",
      value,
      constraints: { min: -Infinity, max: Infinity },
      elastic: 0.2,
      onDragEnd,
      ...opts,
    }),
  ));
  const el = host.querySelector<HTMLElement>('[data-testid="surface"]')!;
  // React listens for pointerdown at the root; jsdom has no PointerEvent,
  // so a bubbling MouseEvent of that type is what reaches the handler
  // (pointerType reads undefined, which the hook treats as touch).
  const press = (x: number, y: number) =>
    act(() => {
      el.dispatchEvent(new MouseEvent("pointerdown", { clientX: x, clientY: y, button: 0, bubbles: true }));
    });
  return { value, onDragEnd, el, press };
}

describe("applyConstraints", () => {
  it("passes a position inside the bounds through", () => {
    expect(applyConstraints(50, { min: 0, max: 100 }, 0.2)).toBe(50);
  });
  it("applies only `elastic` of the overshoot past a bound", () => {
    expect(applyConstraints(150, { min: 0, max: 100 }, 0.2)).toBeCloseTo(110);
    expect(applyConstraints(-50, { min: 0, max: 100 }, 0.5)).toBeCloseTo(-25);
  });
  it("takes a per-side elastic", () => {
    const e = { min: 0.05, max: 0.1 };
    expect(applyConstraints(-100, { min: 0, max: 100 }, e)).toBeCloseTo(-5);
    expect(applyConstraints(200, { min: 0, max: 100 }, e)).toBeCloseTo(110);
  });
  it("pins a zero-width range at its point with zero elastic", () => {
    expect(applyConstraints(80, { min: 0, max: 0 }, 0)).toBe(0);
  });
});

describe("velocityOf", () => {
  it("is zero with fewer than two samples", () => {
    expect(velocityOf([{ t: 0, x: 0, y: 0 }])).toEqual({ x: 0, y: 0 });
  });
  it("measures px/s over the trailing 100ms", () => {
    const v = velocityOf([
      { t: 0, x: 0, y: 0 },
      { t: 400, x: 0, y: 10 },
      { t: 450, x: 0, y: 60 },
      { t: 500, x: 0, y: 110 },
    ]);
    // window starts at t=400: (110 - 10) / 0.1s
    expect(v.y).toBeCloseTo(1000);
    expect(v.x).toBe(0);
  });
});

describe("useDragGesture", () => {
  it("a press that travels less than the threshold stays a tap", () => {
    const { value, onDragEnd, press } = mount();
    press(10, 10);
    pointer("pointermove", 10, 10 + DRAG_START_THRESHOLD_PX - 1);
    pointer("pointerup", 10, 10 + DRAG_START_THRESHOLD_PX - 1);
    expect(value.get()).toBe(0);
    expect(onDragEnd).not.toHaveBeenCalled();
  });

  it("travel past the threshold moves the value and reports the release", () => {
    const { value, onDragEnd, press } = mount();
    press(10, 10);
    pointer("pointermove", 10, 60);
    expect(value.get()).toBe(50);
    pointer("pointermove", 12, 130);
    expect(value.get()).toBe(120);
    pointer("pointerup", 12, 130);
    expect(onDragEnd).toHaveBeenCalledTimes(1);
    const info = onDragEnd.mock.calls[0][0];
    expect(info.offset).toEqual({ x: 2, y: 120 });
    expect(typeof info.velocity.y).toBe("number");
  });

  it("only the configured axis drives the value", () => {
    const { value, onDragEnd, press } = mount({ axis: "x" });
    press(10, 10);
    pointer("pointermove", 11, 200); // 1px on x, far on y
    pointer("pointerup", 11, 200);
    expect(value.get()).toBe(0);
    expect(onDragEnd).not.toHaveBeenCalled();
  });

  it("clamps with elastic overshoot", () => {
    const { value, press } = mount({ axis: "x", constraints: { min: -240, max: 240 }, elastic: 0.5 });
    press(0, 0);
    pointer("pointermove", 340, 0);
    expect(value.get()).toBeCloseTo(290);
    pointer("pointerup", 340, 0);
  });

  it("does nothing while disabled", () => {
    const { value, onDragEnd, press } = mount({ enabled: false });
    press(0, 0);
    pointer("pointermove", 0, 100);
    pointer("pointerup", 0, 100);
    expect(value.get()).toBe(0);
    expect(onDragEnd).not.toHaveBeenCalled();
  });

  it("stops listening after release", () => {
    const { value, press } = mount();
    press(0, 0);
    pointer("pointermove", 0, 40);
    pointer("pointerup", 0, 40);
    pointer("pointermove", 0, 400);
    expect(value.get()).toBe(40);
  });

  it("lets the browser scroll the other axis", () => {
    expect(mount({ axis: "y" }).el.style.touchAction).toBe("pan-x");
    cleanup();
    expect(mount({ axis: "x" }).el.style.touchAction).toBe("pan-y");
  });
});
