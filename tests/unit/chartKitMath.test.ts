/**
 * BD-7 chart kit — the pure layout core (components/ui/chart.tsx).
 *
 * The kit replaces recharts surface by surface; these pins hold the math
 * the migration stands on: value coercion, axis tick thinning, niced
 * domains, the mixed-sign stack offset (recharts' stacking semantics, the
 * one place a naive d3 stack would silently change what a chart says),
 * and the cartesian geometry the finance.tsx pilot renders from.
 */
import { describe, it, expect } from "vitest";
import {
  chartValue,
  thinTickIndices,
  computeYDomain,
  stackSeriesValues,
  computeCartesianLayout,
  computeVerticalLayout,
} from "@/components/ui/chart";

describe("chartValue", () => {
  it("passes numbers through and coerces numeric strings", () => {
    expect(chartValue(5)).toBe(5);
    expect(chartValue("7.5")).toBe(7.5);
    expect(chartValue(0)).toBe(0);
  });

  it("treats missing and non-numeric values as gaps", () => {
    expect(chartValue(null)).toBeNaN();
    expect(chartValue(undefined)).toBeNaN();
    expect(chartValue("n/a")).toBeNaN();
    expect(chartValue({})).toBeNaN();
  });
});

describe("thinTickIndices", () => {
  it("handles empty and single-label axes", () => {
    expect(thinTickIndices(0, 400, 30)).toEqual([]);
    expect(thinTickIndices(1, 400, 30)).toEqual([0]);
  });

  it("shows every label when they all fit", () => {
    expect(thinTickIndices(5, 400, 30)).toEqual([0, 1, 2, 3, 4]);
  });

  it("strides evenly and always keeps the last label", () => {
    // fit = floor(206 / 46) = 4 → stride 3 over 12 labels, plus the end.
    expect(thinTickIndices(12, 200, 40)).toEqual([0, 3, 6, 9, 11]);
  });

  it("collapses to first + last when almost nothing fits", () => {
    expect(thinTickIndices(24, 100, 50)).toEqual([0, 23]);
  });
});

describe("computeYDomain", () => {
  it("returns a unit domain for empty data", () => {
    expect(computeYDomain([], true)).toEqual([0, 1]);
  });

  it("includes zero for bar/area domains and covers the data", () => {
    const [lo, hi] = computeYDomain([100, 500, 300], true);
    expect(lo).toBeLessThanOrEqual(0);
    expect(hi).toBeGreaterThanOrEqual(500);
  });

  it("keeps zero inside a mixed-sign domain", () => {
    const [lo, hi] = computeYDomain([-50, 50], true);
    expect(lo).toBeLessThanOrEqual(-50);
    expect(hi).toBeGreaterThanOrEqual(50);
  });

  it("expands a flat domain so a single value still plots", () => {
    const [lo, hi] = computeYDomain([7, 7], false);
    expect(lo).toBeLessThan(7);
    expect(hi).toBeGreaterThan(7);
  });
});

describe("stackSeriesValues — recharts mixed-sign stacking", () => {
  it("stacks positives up and negatives down from zero, independently", () => {
    const out = stackSeriesValues([{ a: 10, b: -5, c: 3 }], ["a", "b", "c"]);
    expect(out.a[0]).toEqual({ low: 0, high: 10, value: 10 });
    expect(out.b[0]).toEqual({ low: -5, high: 0, value: -5 });
    // c joins the POSITIVE pile on top of a — it does not net against b.
    expect(out.c[0]).toEqual({ low: 10, high: 13, value: 3 });
  });

  it("accumulates same-sign values in key order, per datum", () => {
    const out = stackSeriesValues(
      [
        { a: 1, b: 2 },
        { a: 3, b: 4 },
      ],
      ["a", "b"],
    );
    expect(out.a).toEqual([
      { low: 0, high: 1, value: 1 },
      { low: 0, high: 3, value: 3 },
    ]);
    expect(out.b).toEqual([
      { low: 1, high: 3, value: 2 },
      { low: 3, high: 7, value: 4 },
    ]);
  });

  it("accumulates negatives downward in key order", () => {
    const out = stackSeriesValues([{ a: -2, b: -3 }], ["a", "b"]);
    expect(out.a[0]).toEqual({ low: -2, high: 0, value: -2 });
    expect(out.b[0]).toEqual({ low: -5, high: -2, value: -3 });
  });

  it("counts missing values as zero-height segments at the pile edge", () => {
    const out = stackSeriesValues([{ a: 5 }], ["a", "b"]);
    // b contributes nothing, so its segment collapses onto the top of the
    // positive pile a built — a zero-height slot at the cumulative edge.
    expect(out.b[0]).toEqual({ low: 5, high: 5, value: 0 });
  });
});

const MONTHS = [
  { month: "Jan", amount: 1200 },
  { month: "Feb", amount: 950 },
  { month: "Mar", amount: 1430 },
  { month: "Apr", amount: 700 },
  { month: "May", amount: 2100 },
  { month: "Jun", amount: 1800 },
  { month: "Jul", amount: 0 },
  { month: "Aug", amount: 1650 },
  { month: "Sep", amount: 1900 },
  { month: "Oct", amount: 1100 },
  { month: "Nov", amount: 1350 },
  { month: "Dec", amount: 2000 },
];

describe("computeCartesianLayout — the finance pilot's geometry", () => {
  const layout = computeCartesianLayout({
    data: MONTHS,
    xKey: "month",
    series: [{ key: "amount", kind: "area" }],
    width: 600,
    height: 192,
    fontSize: 10,
    yTickFormatter: (v) => `$${v}`,
  });

  it("anchors the domain at zero for an area series and covers the peak", () => {
    expect(layout.yDomain[0]).toBeLessThanOrEqual(0);
    expect(layout.yDomain[1]).toBeGreaterThanOrEqual(2100);
  });

  it("places one point per month, left to right, peak highest", () => {
    const points = layout.series[0].points;
    expect(points).toHaveLength(12);
    for (let i = 1; i < points.length; i++) {
      expect(points[i].x).toBeGreaterThan(points[i - 1].x);
    }
    const peak = points[4]; // May, 2100
    expect(peak.value).toBe(2100);
    expect(peak.y).toBe(Math.min(...points.map((p) => p.y)));
    expect(peak.base).toBe(layout.zeroY);
  });

  it("emits an area path and a stroke path", () => {
    expect(layout.series[0].areaPath).toMatch(/^M/);
    expect(layout.series[0].linePath).toMatch(/^M/);
  });

  it("thins x ticks to the plot, always keeping first and last", () => {
    expect(layout.xTicks.length).toBeLessThanOrEqual(12);
    expect(layout.xTicks[0].index).toBe(0);
    expect(layout.xTicks[layout.xTicks.length - 1].index).toBe(11);
    expect(layout.xTicks.map((t) => t.label)).toContain("Jan");
  });

  it("formats y ticks through the caller's formatter", () => {
    expect(layout.yTicks.length).toBeGreaterThan(1);
    expect(layout.yTicks.every((t) => t.label.startsWith("$"))).toBe(true);
  });

  it("maps reference-line values through yPixel / xPixel", () => {
    expect(layout.yPixel(0)).toBeCloseTo(layout.zeroY);
    expect(layout.xPixel("Jun")).toBeCloseTo(layout.xCenter(5));
    expect(layout.xPixel("NotAMonth")).toBeNull();
  });
});

describe("computeCartesianLayout — bars", () => {
  const data = [
    { m: "Q1", a: 10, b: 5 },
    { m: "Q2", a: 20, b: 8 },
  ];

  it("groups unstacked bars side by side in one band", () => {
    const layout = computeCartesianLayout({
      data,
      xKey: "m",
      series: [
        { key: "a", kind: "bar" },
        { key: "b", kind: "bar" },
      ],
      width: 400,
      height: 200,
    });
    const [a, b] = layout.series;
    expect(a.bars).toHaveLength(2);
    expect(b.bars[0].x).toBeGreaterThan(a.bars[0].x);
    expect(b.bars[0].width).toBeCloseTo(a.bars[0].width);
    expect(a.bars[1].height).toBeGreaterThan(a.bars[0].height);
  });

  it("stacks same-stackId bars into adjacent segments", () => {
    const layout = computeCartesianLayout({
      data,
      xKey: "m",
      series: [
        { key: "a", kind: "bar", stackId: "s" },
        { key: "b", kind: "bar", stackId: "s" },
      ],
      width: 400,
      height: 200,
    });
    const [a, b] = layout.series;
    expect(b.bars[0].x).toBeCloseTo(a.bars[0].x);
    // b sits exactly on top of a: b's bottom edge is a's top edge.
    expect(b.bars[0].y + b.bars[0].height).toBeCloseTo(a.bars[0].y);
    expect(layout.yDomain[1]).toBeGreaterThanOrEqual(28);
  });
});

describe("computeVerticalLayout — slice 3's horizontal bars", () => {
  const data = [
    { name: "Alpha", value: 40 },
    { name: "Beta", value: -20 },
    { name: "Gamma", value: 100 },
  ];

  it("lays categories down the left in data order, bars growing from zero", () => {
    const layout = computeVerticalLayout({
      data,
      xKey: "name",
      series: [{ key: "value", kind: "bar" }],
      width: 500,
      height: 220,
    });
    expect(layout.categoryTicks.map((t) => t.label)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(layout.categoryTicks[0].y).toBeLessThan(layout.categoryTicks[2].y);
    const bars = layout.series[0].bars;
    // Positive bar starts at the zero line and extends right.
    expect(bars[0].x).toBeCloseTo(layout.zeroX);
    expect(bars[0].width).toBeGreaterThan(0);
    // Negative bar ends at the zero line, extending left.
    expect(bars[1].x + bars[1].width).toBeCloseTo(layout.zeroX);
    // The largest value reaches furthest right.
    expect(bars[2].x + bars[2].width).toBeGreaterThan(bars[0].x + bars[0].width);
  });

  it("honours an explicit valueDomain override", () => {
    const layout = computeVerticalLayout({
      data,
      xKey: "name",
      series: [{ key: "value", kind: "bar" }],
      width: 500,
      height: 220,
      valueDomain: [0, 100],
    });
    expect(layout.valueDomain).toEqual([0, 100]);
    expect(layout.series[0].bars[2].x + layout.series[0].bars[2].width).toBeCloseTo(
      layout.plotRight,
    );
  });

  it("shares one column for stacked series, segments adjacent", () => {
    const layout = computeVerticalLayout({
      data: [{ name: "Only", a: 30, b: 20 }],
      xKey: "name",
      series: [
        { key: "a", kind: "bar", stackId: "s" },
        { key: "b", kind: "bar", stackId: "s" },
      ],
      width: 500,
      height: 120,
    });
    const [a, b] = layout.series;
    expect(b.bars[0].y).toBeCloseTo(a.bars[0].y);
    expect(b.bars[0].height).toBeCloseTo(a.bars[0].height);
    // b starts exactly where a ends.
    expect(b.bars[0].x).toBeCloseTo(a.bars[0].x + a.bars[0].width);
  });

  it("auto-sizes the left margin from the widest category label", () => {
    const narrow = computeVerticalLayout({
      data: [{ name: "A", value: 1 }],
      xKey: "name",
      series: [{ key: "value", kind: "bar" }],
      width: 400,
      height: 100,
    });
    const wide = computeVerticalLayout({
      data: [{ name: "A very long category label indeed", value: 1 }],
      xKey: "name",
      series: [{ key: "value", kind: "bar" }],
      width: 400,
      height: 100,
    });
    expect(wide.plotLeft).toBeGreaterThan(narrow.plotLeft);
  });

  it("resolves per-datum fills through fillForDatum, else the series colour", () => {
    const layout = computeVerticalLayout({
      data: [
        { name: "A", value: 1, tone: "red" },
        { name: "B", value: 2 },
      ],
      xKey: "name",
      series: [
        {
          key: "value",
          kind: "bar",
          color: "blue",
          fillForDatum: (d) => (d.tone === "red" ? "red" : undefined),
        },
      ],
      width: 400,
      height: 120,
    });
    expect(layout.series[0].bars[0].fill).toBe("red");
    expect(layout.series[0].bars[1].fill).toBe("blue");
  });

  it("formats value ticks through the caller's formatter", () => {
    const layout = computeVerticalLayout({
      data,
      xKey: "name",
      series: [{ key: "value", kind: "bar" }],
      width: 500,
      height: 220,
      valueTickFormatter: (v) => `$${v}K`,
    });
    expect(layout.valueTicks.length).toBeGreaterThan(1);
    expect(layout.valueTicks.every((t) => t.label.endsWith("K"))).toBe(true);
  });
});

describe("computeCartesianLayout — fillForDatum on vertical-axis bars", () => {
  it("resolves a bar's fill from its datum (recharts <Cell> parity)", () => {
    const layout = computeCartesianLayout({
      data: [
        { m: "A", v: 5, tone: "green" },
        { m: "B", v: 9 },
      ],
      xKey: "m",
      series: [
        {
          key: "v",
          kind: "bar",
          color: "grey",
          fillForDatum: (d) => (d.tone === "green" ? "green" : undefined),
        },
      ],
      width: 400,
      height: 200,
    });
    expect(layout.series[0].bars[0].fill).toBe("green");
    expect(layout.series[0].bars[1].fill).toBe("grey");
  });
});

describe("computeCartesianLayout — line gaps", () => {
  const data = [{ m: "A", v: 1 }, { m: "B" }, { m: "C", v: 3 }];

  it("breaks the path at a missing point by default", () => {
    const layout = computeCartesianLayout({
      data,
      xKey: "m",
      series: [{ key: "v", kind: "line" }],
      width: 300,
      height: 150,
    });
    const path = layout.series[0].linePath ?? "";
    expect((path.match(/M/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("bridges the gap with connectNulls", () => {
    const layout = computeCartesianLayout({
      data,
      xKey: "m",
      series: [{ key: "v", kind: "line", connectNulls: true }],
      width: 300,
      height: 150,
    });
    const path = layout.series[0].linePath ?? "";
    expect((path.match(/M/g) ?? []).length).toBe(1);
  });
});
