/**
 * AcreOS chart kit — hand-rolled SVG charts on d3 math (BD-7).
 *
 * This file replaces the shadcn/recharts wrapper that used to live here
 * (it had zero consumers). The kit exists so the app can retire recharts
 * surface by surface: d3 is used for MATH ONLY — scales, ticks, path
 * generators, stack layout — and every mark is our own SVG, so the theme
 * tokens (lib/chart-colors.ts, lib/chartPalette.ts), the CVD-safe palette
 * and DOM/screenshot parity stay ours instead of a library's.
 *
 * Public API (frozen by the BD-7 pilot slice — later slices migrate the
 * remaining surfaces onto exactly this):
 *   - ChartFrame        ResizeObserver sizing (ResponsiveContainer's seat)
 *   - CartesianChart    bar / line / area / composed on shared scales,
 *                       with the shared multi-series band tooltip, axis
 *                       tick thinning, reference lines and an enter
 *                       animation (clip reveal for lines/areas, grow-from-
 *                       baseline for bars)
 *   - ChartLegend       series legend driven by the same series defs
 *   - computeCartesianLayout / stackSeriesValues / computeYDomain /
 *     thinTickIndices / estimateTextWidth — the pure layout core the unit
 *     tests pin (scales, thinning, mixed-sign stack offsets)
 *   - layout: "vertical" (recharts' horizontal-bar layout, bars only) via
 *     computeVerticalLayout, per-datum bar fills (`fillForDatum`,
 *     recharts' <Cell>), bar value labels (`valueLabel`), an `overlay`
 *     render prop for page-owned annotations in the chart plane, and
 *     `hideXTickLabels` — slice-3 extensions (customer cartesian migration)
 *   - PieChart          pie / donut on d3-shape pie+arc math, per-datum
 *                       fills, outside labels with leader lines, the
 *                       shared tooltip and a categorical legend
 *   - RadarChart        radar / spider on a polar layout (concentric
 *                       polygon grid, axis spokes + labels), shared
 *                       tooltip on nearest-axis hover
 *   - computePieLayout / computeRadarLayout — the pure pie/radar layout
 *     cores, pinned by the same unit tests (angles, fractions, polygon
 *     scaling)
 *   - ScatterChart      numeric x/y point chart on two linear scales,
 *                       with a page-owned point shape (`renderPoint`),
 *                       a page-owned tooltip (`renderTooltip`), dashed
 *                       crosshair cursor and data-space reference
 *                       segments — slice-5 (founder) addition
 *   - computeScatterLayout — the pure scatter layout core, pinned like
 *     the others (domains, explicit ticks, point placement)
 *
 * Slice-5 extensions (founder migration): series `axis: "right"` (a
 * second, auto-domained value scale with right-hand ticks — recharts'
 * dual-YAxis seat), `hideAxes` (sparkline mode: no axis lines, ticks or
 * tick bands), `xAxisLabel` (a centred axis title under the tick band),
 * pie `paddingAngle` and a per-slice pie tooltip row label
 * (`tooltipLabelFor`).
 */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { scaleBand, scaleLinear } from "d3-scale";
import type { ScaleLinear } from "d3-scale";
import {
  area as d3Area,
  arc as d3Arc,
  line as d3Line,
  pie as d3Pie,
  stack as d3Stack,
  curveLinear,
  curveMonotoneX,
} from "d3-shape";
import type { PieArcDatum, Series as D3StackSeries } from "d3-shape";
import { extent } from "d3-array";
import { cn } from "@/lib/utils";
import { chartColorVar } from "@/lib/chart-colors";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ChartDatum = Record<string, unknown>;

export type ChartSeriesKind = "line" | "area" | "bar";

export interface ChartSeriesDef {
  /** Key into each datum object. */
  key: string;
  /**
   * Value scale this series plots against. "right" series share a second,
   * auto-domained scale drawn on the right edge (recharts' dual YAxis).
   * Stacks never mix axes. Default "left".
   */
  axis?: "left" | "right";
  /** Legend / tooltip name. Defaults to `key`. */
  label?: string;
  /** Rendered mark. Defaults to "line". */
  kind?: ChartSeriesKind;
  /** Stroke (line/area) and default fill colour. Defaults to the theme palette by series order. */
  color?: string;
  /** Series sharing a stackId stack (bars, areas, lines). */
  stackId?: string;
  /** Path interpolation. Defaults to "monotone" (recharts' common type). */
  curve?: "monotone" | "linear";
  strokeWidth?: number;
  strokeDasharray?: string;
  /** Area/bar fill. Defaults to the series colour. */
  fill?: string;
  /** Per-datum bar fill (recharts' <Cell>); wins over `fill` for that bar. */
  fillForDatum?: (datum: ChartDatum, index: number) => string | undefined;
  /**
   * Value labels at each bar's outer end (recharts' Bar `label` prop).
   * `true` = raw value in the tick colour; an object formats/restyles it.
   */
  valueLabel?:
    | boolean
    | {
        formatter?: (value: number) => string;
        fill?: string;
        fontSize?: number;
      };
  /** Area fill opacity (bars always 1 unless set). */
  fillOpacity?: number;
  /** Point markers on line/area series. `true` = r3 defaults. */
  dot?: boolean | { r?: number; fill?: string; strokeWidth?: number };
  /** Tooltip value formatting for this series. */
  valueFormatter?: (value: number) => string;
  /** Bridge missing points instead of breaking the path. */
  connectNulls?: boolean;
  hideInTooltip?: boolean;
}

export interface ChartReferenceLineDef {
  /** Horizontal line at this y value… */
  y?: number;
  /** …or vertical line at this x value (band label or linear value). */
  x?: string | number;
  label?: string;
  labelPosition?: "right" | "left" | "top" | "bottom";
  labelFontSize?: number;
  labelOpacity?: number;
  stroke?: string;
  strokeWidth?: number;
  strokeDasharray?: string;
  strokeOpacity?: number;
}

export interface ChartMargin {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

// ---------------------------------------------------------------------------
// Pure helpers — the kit's math, pinned by tests/unit/chartKitMath.test.ts
// ---------------------------------------------------------------------------

/** A datum value as a plottable number; anything else is a gap (NaN). */
export function chartValue(raw: unknown): number {
  if (raw == null) return NaN;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

/** Rough rendered width of a tick label — good enough for thinning math. */
export function estimateTextWidth(text: string, fontSize: number): number {
  return text.length * fontSize * 0.58;
}

/**
 * Axis tick thinning (recharts' auto interval, made explicit): given how
 * many labels there are and how much room the widest one needs, return the
 * indices to draw. Evenly strided, first label always shown, last label
 * always shown (preserve-end), never more than fit.
 */
export function thinTickIndices(
  count: number,
  availablePx: number,
  widestLabelPx: number,
  gapPx = 6,
): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const fit = Math.max(1, Math.floor((availablePx + gapPx) / (widestLabelPx + gapPx)));
  if (count <= fit) return Array.from({ length: count }, (_, i) => i);
  const stride = Math.ceil(count / fit);
  const out: number[] = [];
  for (let i = 0; i < count; i += stride) out.push(i);
  if (out[out.length - 1] !== count - 1) out.push(count - 1);
  return out;
}

/**
 * A y domain for the given values, niced to round tick steps. Zero is
 * included when `includeZero` (bar/area charts — the baseline is a fact
 * about the data, not a styling choice).
 */
export function computeYDomain(
  values: readonly number[],
  includeZero: boolean,
  tickCount = 5,
): [number, number] {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return [0, 1];
  const [lo, hi] = extent(finite) as [number, number];
  let min = includeZero ? Math.min(0, lo) : lo;
  let max = includeZero ? Math.max(0, hi) : hi;
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const scale = scaleLinear().domain([min, max]).nice(tickCount);
  const [nMin, nMax] = scale.domain();
  return [nMin, nMax];
}

export interface StackSegment {
  /** Lower edge of this series' segment for the datum (data units). */
  low: number;
  /** Upper edge (data units). low <= high always. */
  high: number;
  /** The series' own value for the datum (missing counts as 0). */
  value: number;
}

/**
 * d3 stack offset with recharts' mixed-sign semantics: within one datum,
 * positive values stack upward from zero in key order and negative values
 * stack downward from zero in key order — the two piles never cancel into
 * each other. (d3's stackOffsetDiverging exists, but pinning the exact
 * accumulation here keeps the parity rule in one readable place; the stack
 * LAYOUT still comes from d3-shape.)
 */
function mixedSignStackOffset(
  series: D3StackSeries<Record<string, number>, string>[],
  _order: number[],
): void {
  const n = series[0]?.length ?? 0;
  const pos = new Array<number>(n).fill(0);
  const neg = new Array<number>(n).fill(0);
  for (const s of series) {
    for (let j = 0; j < n; j++) {
      const point = s[j];
      const v = point[1] - point[0]; // points arrive as [0, value]
      if (v >= 0) {
        point[0] = pos[j];
        point[1] = pos[j] + v;
        pos[j] += v;
      } else {
        point[1] = neg[j];
        point[0] = neg[j] + v;
        neg[j] += v;
      }
    }
  }
}

/**
 * Stack the given keys over the data: per key, per datum, the segment the
 * series occupies. Missing / non-numeric values count as 0 (recharts'
 * stacking rule).
 */
export function stackSeriesValues(
  data: readonly ChartDatum[],
  keys: readonly string[],
): Record<string, StackSegment[]> {
  const rows = data.map((d) => {
    const row: Record<string, number> = {};
    for (const k of keys) {
      const v = chartValue(d[k]);
      row[k] = Number.isFinite(v) ? v : 0;
    }
    return row;
  });
  const stacked = d3Stack<Record<string, number>>()
    .keys([...keys])
    .value((d, k) => d[k])
    .offset(mixedSignStackOffset)(rows);
  const out: Record<string, StackSegment[]> = {};
  stacked.forEach((s, i) => {
    const key = keys[i];
    out[key] = s.map((p) => ({
      low: Math.min(p[0], p[1]),
      high: Math.max(p[0], p[1]),
      value: p.data[key] ?? 0,
    }));
  });
  return out;
}

// ---------------------------------------------------------------------------
// Cartesian layout — pure geometry for one chart render. The component is a
// thin shell over this; everything testable lives here.
// ---------------------------------------------------------------------------

export interface CartesianLayoutInput {
  data: readonly ChartDatum[];
  xKey: string;
  series: readonly ChartSeriesDef[];
  width: number;
  height: number;
  margin?: Partial<ChartMargin>;
  /** "band" for categorical x (the common case), "linear" for numeric x. */
  xScaleType?: "band" | "linear";
  /** [min, max]; either side may be "auto". Defaults to the niced data domain. */
  yDomain?: readonly [number | "auto", number | "auto"];
  yTickCount?: number;
  xTickFormatter?: (value: unknown, index: number) => string;
  yTickFormatter?: (value: number) => string;
  /** Formatter for the right-hand (axis: "right") tick labels. */
  yTickFormatterRight?: (value: number) => string;
  fontSize?: number;
  /** Sparkline mode: no axis lines/ticks, and no tick bands in the geometry. */
  hideAxes?: boolean;
  /** Axis title under the x tick band; its presence reserves the band. */
  xAxisLabel?: string;
}

export interface ChartPointLayout {
  index: number;
  datum: ChartDatum;
  /** Raw value (NaN when the datum has no plottable value). */
  value: number;
  /** Pixel x of the point / band centre. */
  x: number;
  /** Pixel y of the plotted edge (stack topline / raw value). NaN on a gap. */
  y: number;
  /** Pixel y of the baseline the mark grows/fills from (zero or stack low edge). */
  base: number;
}

export interface ChartBarLayout {
  index: number;
  datum: ChartDatum;
  value: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Resolved fill for this bar (fillForDatum ?? fill ?? series colour). */
  fill: string;
  /** Which edge the enter animation grows from. */
  growFrom: "top" | "bottom";
}

export interface ChartSeriesLayout {
  def: ChartSeriesDef;
  color: string;
  points: ChartPointLayout[];
  linePath: string | null;
  areaPath: string | null;
  bars: ChartBarLayout[];
}

export interface CartesianLayout {
  width: number;
  height: number;
  margin: ChartMargin;
  plotLeft: number;
  plotTop: number;
  plotWidth: number;
  plotHeight: number;
  plotRight: number;
  plotBottom: number;
  xTicks: { index: number; value: unknown; label: string; x: number }[];
  yTicks: { value: number; label: string; y: number }[];
  yDomain: [number, number];
  /** Right-scale ticks (empty unless a series sets axis: "right"). */
  yTicksRight: { value: number; label: string; y: number }[];
  /** The right scale's domain, or null when no series uses it. */
  yDomainRight: [number, number] | null;
  /** The x axis title (null when unset) and its baseline y. */
  xAxisLabel: string | null;
  xAxisLabelY: number;
  /** Pixel y of value 0, clamped into the plot. */
  zeroY: number;
  series: ChartSeriesLayout[];
  /** Band step in px (0 for a linear x scale). */
  bandStep: number;
  /** Centre x for a datum index — hover/cursor math. */
  xCenter: (index: number) => number;
  /** Pixel y for a data value (reference lines). */
  yPixel: (value: number) => number;
  /** Pixel y for a value on the right scale (the left scale when unused). */
  yPixelRight: (value: number) => number;
  /** Pixel x for an x value (reference lines); null when not on the axis. */
  xPixel: (value: unknown) => number | null;
}

const DEFAULT_MARGIN: ChartMargin = { top: 8, right: 8, bottom: 6, left: 8 };

export function computeCartesianLayout(input: CartesianLayoutInput): CartesianLayout {
  const {
    data,
    xKey,
    series,
    width,
    height,
    xScaleType = "band",
    yTickCount = 5,
    xTickFormatter,
    yTickFormatter,
    fontSize = 12,
  } = input;
  const marginOverride = input.margin ?? {};

  const fmtX = (v: unknown, i: number) => (xTickFormatter ? xTickFormatter(v, i) : String(v ?? ""));
  const fmtY = (v: number) => (yTickFormatter ? yTickFormatter(v) : String(v));

  // --- stacks first: their extremes feed the y domain ---------------------
  // Stack groups are keyed by axis as well as stackId: a stack never mixes
  // the two value scales.
  const stackGroups = new Map<string, ChartSeriesDef[]>();
  for (const def of series) {
    if (def.stackId) {
      const gk = `${def.axis ?? "left"}:${def.stackId}`;
      const group = stackGroups.get(gk) ?? [];
      group.push(def);
      stackGroups.set(gk, group);
    }
  }
  const stacksByKey = new Map<string, StackSegment[]>();
  for (const group of stackGroups.values()) {
    const segments = stackSeriesValues(data, group.map((d) => d.key));
    for (const def of group) stacksByKey.set(def.key, segments[def.key]);
  }

  // --- y domains (left, and the right scale when a series claims it) -------
  // The right scale is a different quantity: its labels fall back to the
  // plain number formatter, never to the left axis's formatter.
  const fmtYR = (v: number) =>
    input.yTickFormatterRight ? input.yTickFormatterRight(v) : String(v);
  const yValues: number[] = [];
  const yValuesRight: number[] = [];
  for (const def of series) {
    const segments = stacksByKey.get(def.key);
    const bucket = (def.axis ?? "left") === "right" ? yValuesRight : yValues;
    data.forEach((datum, i) => {
      if (segments) {
        bucket.push(segments[i].low, segments[i].high);
      } else {
        const v = chartValue(datum[def.key]);
        if (Number.isFinite(v)) bucket.push(v);
      }
    });
  }
  const hasBarOrArea = series.some((s) => (s.kind ?? "line") !== "line");
  let [domainMin, domainMax] = computeYDomain(yValues, hasBarOrArea, yTickCount);
  if (input.yDomain) {
    if (input.yDomain[0] !== "auto") domainMin = input.yDomain[0];
    if (input.yDomain[1] !== "auto") domainMax = input.yDomain[1];
  }
  const yScale = scaleLinear().domain([domainMin, domainMax]);
  const hasRightAxis = yValuesRight.length > 0 || series.some((s) => s.axis === "right");
  const rightHasBarOrArea = series.some(
    (s) => s.axis === "right" && (s.kind ?? "line") !== "line",
  );
  const yDomainRight: [number, number] | null = hasRightAxis
    ? computeYDomain(yValuesRight, rightHasBarOrArea, yTickCount)
    : null;
  const yScaleRight = yDomainRight ? scaleLinear().domain(yDomainRight) : null;

  // --- margins: each side is sized by its widest tick label ---------------
  const widestYLabel = input.hideAxes
    ? 0
    : Math.max(0, ...yScale.ticks(yTickCount).map((t) => estimateTextWidth(fmtY(t), fontSize)));
  const widestYLabelRight =
    !input.hideAxes && yScaleRight
      ? Math.max(0, ...yScaleRight.ticks(yTickCount).map((t) => estimateTextWidth(fmtYR(t), fontSize)))
      : 0;
  const margin: ChartMargin = {
    top: marginOverride.top ?? DEFAULT_MARGIN.top,
    right:
      marginOverride.right ??
      (yScaleRight
        ? Math.max(DEFAULT_MARGIN.right, Math.ceil(widestYLabelRight) + 10)
        : DEFAULT_MARGIN.right),
    bottom: marginOverride.bottom ?? DEFAULT_MARGIN.bottom,
    left:
      marginOverride.left ??
      (input.hideAxes
        ? DEFAULT_MARGIN.left
        : Math.max(DEFAULT_MARGIN.left, Math.ceil(widestYLabel) + 10)),
  };
  const plotLeft = margin.left;
  const plotTop = margin.top;
  const plotWidth = Math.max(0, width - margin.left - margin.right);
  const tickBand = input.hideAxes ? 0 : fontSize + 10;
  const labelBand = !input.hideAxes && input.xAxisLabel ? fontSize + 8 : 0;
  const plotHeight = Math.max(0, height - margin.top - margin.bottom - tickBand - labelBand);
  const plotRight = plotLeft + plotWidth;
  const plotBottom = plotTop + plotHeight;

  yScale.range([plotBottom, plotTop]);
  yScaleRight?.range([plotBottom, plotTop]);
  /** The value scale a series plots against (right falls back to left). */
  const scaleFor = (def: ChartSeriesDef) =>
    def.axis === "right" && yScaleRight ? yScaleRight : yScale;
  const yTicks = yScale.ticks(yTickCount).map((value) => ({
    value,
    label: fmtY(value),
    y: yScale(value),
  }));
  const yTicksRight =
    yScaleRight && !input.hideAxes
      ? yScaleRight.ticks(yTickCount).map((value) => ({
          value,
          label: fmtYR(value),
          y: yScaleRight(value),
        }))
      : [];
  const zeroY = Math.min(plotBottom, Math.max(plotTop, yScale(0)));
  const zeroYRight = yScaleRight
    ? Math.min(plotBottom, Math.max(plotTop, yScaleRight(0)))
    : zeroY;

  // --- x scale ---------------------------------------------------------------
  let bandStep = 0;
  let bandwidth = 0;
  let xCenter: (index: number) => number;
  let xScaleLinear: ScaleLinear<number, number> | null = null;
  if (xScaleType === "linear") {
    const xs = data.map((d) => chartValue(d[xKey])).filter((v) => Number.isFinite(v));
    const [lo, hi] = xs.length ? (extent(xs) as [number, number]) : [0, 1];
    xScaleLinear = scaleLinear()
      .domain(lo === hi ? [lo - 1, hi + 1] : [lo, hi])
      .range([plotLeft, plotRight]);
    xCenter = (index) => xScaleLinear!(chartValue(data[index]?.[xKey]));
  } else {
    const band = scaleBand<string>()
      .domain(data.map((_, i) => String(i)))
      .range([plotLeft, plotRight])
      .paddingInner(0.05)
      .paddingOuter(0.02);
    bandStep = band.step();
    bandwidth = band.bandwidth();
    xCenter = (index) => (band(String(index)) ?? plotLeft) + bandwidth / 2;
  }

  // --- x ticks (thinned) -----------------------------------------------------
  const xLabels = data.map((d, i) => fmtX(d[xKey], i));
  const widestXLabel = Math.max(0, ...xLabels.map((l) => estimateTextWidth(l, fontSize)));
  const shownX = new Set(
    xScaleType === "linear"
      ? data.map((_, i) => i)
      : thinTickIndices(data.length, plotWidth, widestXLabel),
  );
  const xTicks = data
    .map((d, i) => ({ index: i, value: d[xKey], label: xLabels[i], x: xCenter(i) }))
    .filter((t) => shownX.has(t.index));

  // --- bar slots ---------------------------------------------------------------
  // Each non-stacked bar series is its own slot; each stack group is one slot.
  type BarSlot = { seriesIndex: number } | { stackId: string };
  const barSlots: BarSlot[] = [];
  const seenStacks = new Set<string>();
  series.forEach((def, si) => {
    if ((def.kind ?? "line") !== "bar") return;
    if (def.stackId) {
      if (!seenStacks.has(def.stackId)) {
        seenStacks.add(def.stackId);
        barSlots.push({ stackId: def.stackId });
      }
    } else {
      barSlots.push({ seriesIndex: si });
    }
  });
  const slotFor = (def: ChartSeriesDef, si: number): number =>
    barSlots.findIndex((slot) =>
      "stackId" in slot ? slot.stackId === def.stackId : slot.seriesIndex === si,
    );

  // --- series geometry ---------------------------------------------------------
  const curveFor = (def: ChartSeriesDef) =>
    (def.curve ?? "monotone") === "linear" ? curveLinear : curveMonotoneX;

  const seriesLayouts: ChartSeriesLayout[] = series.map((def, si) => {
    const kind = def.kind ?? "line";
    const color = def.color ?? chartColorVar(si);
    const scale = scaleFor(def);
    const baseZero = def.axis === "right" && yScaleRight ? zeroYRight : zeroY;
    const segments = stacksByKey.get(def.key);
    const points: ChartPointLayout[] = data.map((datum, i) => {
      const raw = chartValue(datum[def.key]);
      let value = raw;
      let top = NaN;
      let base = baseZero;
      if (segments) {
        const seg = segments[i];
        value = seg.value;
        top = scale(seg.value >= 0 ? seg.high : seg.low);
        base = scale(seg.value >= 0 ? seg.low : seg.high);
      } else if (Number.isFinite(raw)) {
        top = scale(raw);
        base = baseZero;
      }
      return { index: i, datum, value, x: xCenter(i), y: top, base };
    });

    let linePath: string | null = null;
    let areaPath: string | null = null;
    if (kind === "line" || kind === "area") {
      // A point plots when its y pixel is finite. Without connectNulls the
      // generator breaks the path at gaps; with it, gap points are dropped
      // first so the path bridges them (recharts' connectNulls rule).
      const plotPoints = def.connectNulls
        ? points.filter((p) => Number.isFinite(p.y))
        : points;
      const isDefined = (p: ChartPointLayout) => Number.isFinite(p.y);
      const lineGen = d3Line<ChartPointLayout>()
        .x((p) => p.x)
        .y((p) => p.y)
        .defined(isDefined)
        .curve(curveFor(def));
      linePath = lineGen(plotPoints);
      if (kind === "area") {
        const areaGen = d3Area<ChartPointLayout>()
          .x((p) => p.x)
          .y0((p) => p.base)
          .y1((p) => p.y)
          .defined(isDefined)
          .curve(curveFor(def));
        areaPath = areaGen(plotPoints);
      }
    }

    const bars: ChartBarLayout[] = [];
    if (kind === "bar" && barSlots.length > 0) {
      const slot = slotFor(def, si);
      const groupWidth = xScaleType === "linear" ? 24 : bandwidth * 0.7;
      const slotWidth = groupWidth / barSlots.length;
      const barWidth = Math.max(1, slotWidth - Math.min(4, slotWidth * 0.2));
      data.forEach((datum, i) => {
        const seg = segments?.[i];
        const raw = chartValue(datum[def.key]);
        const value = seg ? seg.value : raw;
        if (!Number.isFinite(value)) return;
        const high = seg ? seg.high : Math.max(0, value);
        const low = seg ? seg.low : Math.min(0, value);
        const topPx = scale(high);
        const bottomPx = scale(low);
        const center = xCenter(i);
        const slotLeft = center - groupWidth / 2 + slot * slotWidth + (slotWidth - barWidth) / 2;
        bars.push({
          index: i,
          datum,
          value,
          x: slotLeft,
          y: topPx,
          width: barWidth,
          height: Math.max(0, bottomPx - topPx),
          fill: def.fillForDatum?.(datum, i) ?? def.fill ?? color,
          growFrom: high <= 0 ? "top" : "bottom",
        });
      });
    }

    return { def, color, points, linePath, areaPath, bars };
  });

  return {
    width,
    height,
    margin,
    plotLeft,
    plotTop,
    plotWidth,
    plotHeight,
    plotRight,
    plotBottom,
    xTicks,
    yTicks,
    yDomain: [domainMin, domainMax],
    yTicksRight,
    yDomainRight,
    xAxisLabel: input.xAxisLabel ?? null,
    xAxisLabelY: plotBottom + tickBand + fontSize + 4,
    zeroY,
    series: seriesLayouts,
    bandStep,
    xCenter,
    yPixel: (value) => yScale(value),
    yPixelRight: (value) => (yScaleRight ? yScaleRight(value) : yScale(value)),
    xPixel: (value) => {
      if (xScaleLinear) {
        const n = chartValue(value);
        return Number.isFinite(n) ? xScaleLinear(n) : null;
      }
      const idx = data.findIndex((d) => String(d[xKey]) === String(value));
      return idx >= 0 ? xCenter(idx) : null;
    },
  };
}

// ---------------------------------------------------------------------------
// Pie layout — pure geometry for one pie render. Angles follow the d3 pie
// convention (0 at 12 o'clock, increasing clockwise, data order preserved —
// recharts renders slices in data order from the top, and so do we).
// ---------------------------------------------------------------------------

export interface PieSliceLayout {
  /** Index into the input data (zero/missing slices are skipped, not renumbered). */
  index: number;
  datum: ChartDatum;
  /** The nameKey value as a string. */
  name: string;
  /** The slice's value (always > 0 in a returned slice). */
  value: number;
  /** Share of the total of all positive values, 0..1. */
  fraction: number;
  startAngle: number;
  endAngle: number;
  midAngle: number;
  /** SVG path for the (annular) sector (centre-relative — see PieLayout). */
  path: string;
  /** Arc centroid — [x, y], centre-relative. */
  centroid: [number, number];
  /** Outside-label anchor point and text alignment. */
  labelPoint: [number, number];
  labelAnchor: "start" | "middle" | "end";
  /** Leader line from the arc's edge to just short of the label. */
  labelLine: { x1: number; y1: number; x2: number; y2: number };
  color: string;
}

export interface PieLayoutInput {
  data: readonly ChartDatum[];
  dataKey: string;
  nameKey: string;
  width: number;
  height: number;
  /** Donut hole radius in px. Default 0 (a full pie). */
  innerRadius?: number;
  /** Outer radius in px. Defaults to the largest circle that fits. */
  outerRadius?: number;
  /** Per-datum fill (the recharts Cell seat); falls back to the palette by index. */
  colorFor?: (datum: ChartDatum, index: number) => string | undefined;
  /** Gap between adjacent slices, in degrees (recharts' paddingAngle). */
  paddingAngle?: number;
  /** Enter-animation sweep, 0..1 (1 = the full pie). */
  sweep?: number;
}

export interface PieLayout {
  width: number;
  height: number;
  /** Pie centre in chart coordinates. Slice paths, centroids, label
   *  points and leader lines are CENTRE-RELATIVE (d3's arc generator
   *  works around the origin); the component translates one <g> by
   *  (cx, cy) and everything inside shares the relative space. */
  cx: number;
  cy: number;
  innerRadius: number;
  outerRadius: number;
  /** Sum of all positive values — the fraction denominator. */
  total: number;
  slices: PieSliceLayout[];
}

/** Point at angle `a` (d3 convention: 0 = up, clockwise) and radius `r`. */
function polarPoint(cx: number, cy: number, r: number, a: number): [number, number] {
  return [cx + r * Math.sin(a), cy - r * Math.cos(a)];
}

export function computePieLayout(input: PieLayoutInput): PieLayout {
  const { data, dataKey, nameKey, width, height } = input;
  const cx = width / 2;
  const cy = height / 2;
  const innerRadius = Math.max(0, input.innerRadius ?? 0);
  const fitRadius = Math.max(0, Math.min(width, height) / 2 - 2);
  const outerRadius = Math.max(innerRadius, Math.min(input.outerRadius ?? fitRadius, fitRadius));
  const sweep = Math.min(1, Math.max(0, input.sweep ?? 1));

  const valueOf = (d: ChartDatum): number => {
    const v = chartValue(d[dataKey]);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const total = data.reduce((sum, d) => sum + valueOf(d), 0);

  const arcs = d3Pie<ChartDatum>()
    .value(valueOf)
    .sort(null)
    .padAngle((((input.paddingAngle ?? 0) * Math.PI) / 180) * sweep)
    .startAngle(0)
    .endAngle(Math.PI * 2 * sweep)([...data]);
  const arcGen = d3Arc<PieArcDatum<ChartDatum>>()
    .innerRadius(innerRadius)
    .outerRadius(outerRadius);

  const labelRadius = outerRadius + 16;
  const slices: PieSliceLayout[] = [];
  arcs.forEach((arcDatum, i) => {
    const value = valueOf(arcDatum.data);
    if (value <= 0 || total <= 0) return;
    const midAngle = (arcDatum.startAngle + arcDatum.endAngle) / 2;
    const [lx, ly] = polarPoint(0, 0, labelRadius, midAngle);
    const [ex, ey] = polarPoint(0, 0, outerRadius + 2, midAngle);
    const [tx, ty] = polarPoint(0, 0, labelRadius - 5, midAngle);
    const sin = Math.sin(midAngle);
    slices.push({
      index: i,
      datum: arcDatum.data,
      name: String(arcDatum.data[nameKey] ?? ""),
      value,
      fraction: value / total,
      startAngle: arcDatum.startAngle,
      endAngle: arcDatum.endAngle,
      midAngle,
      path: arcGen(arcDatum) ?? "",
      centroid: arcGen.centroid(arcDatum) as [number, number],
      labelPoint: [lx, ly],
      labelAnchor: sin > 0.25 ? "start" : sin < -0.25 ? "end" : "middle",
      labelLine: { x1: ex, y1: ey, x2: tx, y2: ty },
      color: input.colorFor?.(arcDatum.data, i) ?? chartColorVar(i),
    });
  });

  return { width, height, cx, cy, innerRadius, outerRadius, total, slices };
}

// ---------------------------------------------------------------------------
// Radar layout — pure geometry for one radar render. Axis 0 points up and
// axes proceed clockwise (the recharts PolarAngleAxis arrangement); the
// value scale is linear from the domain min at the centre to the domain
// max on the outer ring.
// ---------------------------------------------------------------------------

export interface RadarSeriesDef {
  /** Key into each datum object. */
  key: string;
  /** Legend / tooltip name. Defaults to `key`. */
  label?: string;
  /** Stroke colour. Defaults to the theme palette by series order. */
  color?: string;
  /** Polygon fill. Defaults to the series colour. */
  fill?: string;
  /** Polygon fill opacity. Default 0.25. */
  fillOpacity?: number;
  strokeWidth?: number;
  /** Tooltip value formatting for this series. */
  valueFormatter?: (value: number) => string;
  hideInTooltip?: boolean;
}

export interface RadarAxisLayout {
  index: number;
  /** The axisKey value as a string. */
  label: string;
  /** Screen-space angle in radians (atan2 convention, -π/2 = up). */
  angle: number;
  /** Outer-ring vertex for this axis. */
  outerX: number;
  outerY: number;
  /** Label anchor point (outside the outer vertex). */
  labelX: number;
  labelY: number;
  labelAnchor: "start" | "middle" | "end";
  labelDy: string;
}

export interface RadarPointLayout {
  index: number;
  datum: ChartDatum;
  /** Raw value (NaN when the datum has no plottable value). */
  value: number;
  x: number;
  y: number;
}

export interface RadarSeriesLayout {
  def: RadarSeriesDef;
  color: string;
  points: RadarPointLayout[];
  /** SVG polygon `points` attribute for the series shape. */
  polygonPoints: string;
}

export interface RadarLayoutInput {
  data: readonly ChartDatum[];
  axisKey: string;
  series: readonly RadarSeriesDef[];
  width: number;
  height: number;
  /** [min, max]. Defaults to [0, max(values, fullMark values)]. */
  domain?: readonly [number, number];
  /** Datum key carrying each axis's full-scale value (recharts' fullMark). */
  fullMarkKey?: string;
  /** Concentric grid rings. Default 5. */
  levels?: number;
  fontSize?: number;
  /** Enter-animation growth, 0..1 (1 = full size). */
  grow?: number;
}

export interface RadarLayout {
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  domain: [number, number];
  axes: RadarAxisLayout[];
  /** Grid ring polygons (innermost first), as SVG `points` strings. */
  rings: string[];
  series: RadarSeriesLayout[];
}

export function computeRadarLayout(input: RadarLayoutInput): RadarLayout {
  const { data, axisKey, series, width, height } = input;
  const fontSize = input.fontSize ?? 12;
  const levels = Math.max(1, input.levels ?? 5);
  const grow = Math.min(1, Math.max(0, input.grow ?? 1));
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.max(0, Math.min(width, height) / 2 - (fontSize + 10));

  // --- domain ---------------------------------------------------------------
  let domainMin = 0;
  let domainMax = 0;
  if (input.domain) {
    [domainMin, domainMax] = input.domain;
  } else {
    let max = 0;
    for (const datum of data) {
      for (const def of series) {
        const v = chartValue(datum[def.key]);
        if (Number.isFinite(v)) max = Math.max(max, v);
      }
      if (input.fullMarkKey) {
        const fm = chartValue(datum[input.fullMarkKey]);
        if (Number.isFinite(fm)) max = Math.max(max, fm);
      }
    }
    domainMax = max > 0 ? max : 1;
  }
  if (domainMax === domainMin) domainMax = domainMin + 1;
  const fractionOf = (v: number): number => {
    if (!Number.isFinite(v)) return 0;
    const f = (v - domainMin) / (domainMax - domainMin);
    return Math.min(1, Math.max(0, f));
  };

  // --- axes -------------------------------------------------------------------
  const n = data.length;
  const angleFor = (i: number): number => -Math.PI / 2 + (i * 2 * Math.PI) / Math.max(1, n);
  const pointAt = (i: number, fraction: number): [number, number] => {
    const a = angleFor(i);
    const r = radius * fraction * grow;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  };
  const axes: RadarAxisLayout[] = data.map((datum, i) => {
    const a = angleFor(i);
    // The outer ring (grid + labels) never grows — only series shapes do.
    const ringX = cx + radius * Math.cos(a);
    const ringY = cy + radius * Math.sin(a);
    const labelR = radius + fontSize * 0.9 + 4;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    return {
      index: i,
      label: String(datum[axisKey] ?? ""),
      angle: a,
      outerX: ringX,
      outerY: ringY,
      labelX: cx + labelR * cos,
      labelY: cy + labelR * sin,
      labelAnchor: cos > 0.35 ? "start" : cos < -0.35 ? "end" : "middle",
      labelDy: sin < -0.35 ? "-0.3em" : sin > 0.35 ? "0.9em" : "0.32em",
    };
  });

  // --- grid rings ---------------------------------------------------------------
  const rings: string[] = [];
  for (let k = 1; k <= levels; k++) {
    const f = k / levels;
    rings.push(
      data
        .map((_, i) => {
          const a = angleFor(i);
          return `${cx + radius * f * Math.cos(a)},${cy + radius * f * Math.sin(a)}`;
        })
        .join(" "),
    );
  }

  // --- series -------------------------------------------------------------------
  const seriesLayouts: RadarSeriesLayout[] = series.map((def, si) => {
    const color = def.color ?? chartColorVar(si);
    const points: RadarPointLayout[] = data.map((datum, i) => {
      const value = chartValue(datum[def.key]);
      const [x, y] = pointAt(i, fractionOf(value));
      return { index: i, datum, value, x, y };
    });
    return {
      def,
      color,
      points,
      polygonPoints: points.map((p) => `${p.x},${p.y}`).join(" "),
    };
  });

  return {
    width,
    height,
    cx,
    cy,
    radius,
    domain: [domainMin, domainMax],
    axes,
    rings,
    series: seriesLayouts,
  };
}

// ---------------------------------------------------------------------------
// Vertical layout — recharts' layout="vertical": categories down the left,
// values along the bottom, bars horizontal. Bar series only (every live
// vertical surface is a bar chart); stacks share the horizontal core's
// mixed-sign offset. Pure geometry, pinned by tests like the core above.
// ---------------------------------------------------------------------------

export interface VerticalLayoutInput {
  data: readonly ChartDatum[];
  /** Category key (each datum's label down the left axis). */
  xKey: string;
  series: readonly ChartSeriesDef[];
  width: number;
  height: number;
  margin?: Partial<ChartMargin>;
  /** [min, max] for the value axis; either side may be "auto". */
  valueDomain?: readonly [number | "auto", number | "auto"];
  valueTickCount?: number;
  categoryTickFormatter?: (value: unknown, index: number) => string;
  valueTickFormatter?: (value: number) => string;
  fontSize?: number;
}

export interface ChartVerticalBarLayout {
  index: number;
  datum: ChartDatum;
  value: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Resolved fill for this bar (fillForDatum ?? fill ?? series colour). */
  fill: string;
  /** "left" = anchored at the zero line, extends right (positive pile). */
  growFrom: "left" | "right";
}

export interface VerticalLayout {
  width: number;
  height: number;
  margin: ChartMargin;
  plotLeft: number;
  plotTop: number;
  plotWidth: number;
  plotHeight: number;
  plotRight: number;
  plotBottom: number;
  valueTicks: { value: number; label: string; x: number }[];
  categoryTicks: { index: number; value: unknown; label: string; y: number }[];
  valueDomain: [number, number];
  /** Pixel x of value 0, clamped into the plot. */
  zeroX: number;
  series: { def: ChartSeriesDef; color: string; bars: ChartVerticalBarLayout[] }[];
  /** Band step in px along the category (vertical) axis. */
  bandStep: number;
  /** Centre y for a datum index — hover/cursor math. */
  categoryCenter: (index: number) => number;
  /** Top y of a datum's band. */
  bandTop: (index: number) => number;
  /** Pixel x for a data value (reference lines, labels). */
  valuePixel: (value: number) => number;
}

export function computeVerticalLayout(input: VerticalLayoutInput): VerticalLayout {
  const {
    data,
    xKey,
    series,
    width,
    height,
    valueTickCount = 5,
    categoryTickFormatter,
    valueTickFormatter,
    fontSize = 12,
  } = input;
  const marginOverride = input.margin ?? {};
  const fmtCat = (v: unknown, i: number) =>
    categoryTickFormatter ? categoryTickFormatter(v, i) : String(v ?? "");
  const fmtVal = (v: number) => (valueTickFormatter ? valueTickFormatter(v) : String(v));

  // --- stacks (same mixed-sign core as the horizontal layout) --------------
  const stackGroups = new Map<string, ChartSeriesDef[]>();
  for (const def of series) {
    if (def.stackId) {
      const group = stackGroups.get(def.stackId) ?? [];
      group.push(def);
      stackGroups.set(def.stackId, group);
    }
  }
  const stacksByKey = new Map<string, StackSegment[]>();
  for (const group of stackGroups.values()) {
    const segments = stackSeriesValues(data, group.map((d) => d.key));
    for (const def of group) stacksByKey.set(def.key, segments[def.key]);
  }

  // --- value domain ----------------------------------------------------------
  const values: number[] = [];
  for (const def of series) {
    const segments = stacksByKey.get(def.key);
    data.forEach((datum, i) => {
      if (segments) values.push(segments[i].low, segments[i].high);
      else {
        const v = chartValue(datum[def.key]);
        if (Number.isFinite(v)) values.push(v);
      }
    });
  }
  let [domainMin, domainMax] = computeYDomain(values, true, valueTickCount);
  if (input.valueDomain) {
    if (input.valueDomain[0] !== "auto") domainMin = input.valueDomain[0];
    if (input.valueDomain[1] !== "auto") domainMax = input.valueDomain[1];
  }
  const valueScale = scaleLinear().domain([domainMin, domainMax]);

  // --- margins: the left margin is sized by the widest category label -----
  const catLabels = data.map((d, i) => fmtCat(d[xKey], i));
  const widestCat = Math.max(0, ...catLabels.map((l) => estimateTextWidth(l, fontSize)));
  const margin: ChartMargin = {
    top: marginOverride.top ?? DEFAULT_MARGIN.top,
    right: marginOverride.right ?? DEFAULT_MARGIN.right,
    bottom: marginOverride.bottom ?? DEFAULT_MARGIN.bottom,
    left: marginOverride.left ?? Math.max(DEFAULT_MARGIN.left, Math.ceil(widestCat) + 10),
  };
  const plotLeft = margin.left;
  const plotTop = margin.top;
  const plotWidth = Math.max(0, width - margin.left - margin.right);
  const plotHeight = Math.max(0, height - margin.top - margin.bottom - (fontSize + 10));
  const plotRight = plotLeft + plotWidth;
  const plotBottom = plotTop + plotHeight;

  valueScale.range([plotLeft, plotRight]);
  const valueTicks = valueScale.ticks(valueTickCount).map((value) => ({
    value,
    label: fmtVal(value),
    x: valueScale(value),
  }));
  const zeroX = Math.min(plotRight, Math.max(plotLeft, valueScale(0)));

  // --- category bands ---------------------------------------------------------
  const band = scaleBand<string>()
    .domain(data.map((_, i) => String(i)))
    .range([plotTop, plotBottom])
    .paddingInner(0.1)
    .paddingOuter(0.02);
  const bandStep = band.step();
  const bandwidth = band.bandwidth();
  const bandTop = (index: number) => band(String(index)) ?? plotTop;
  const categoryCenter = (index: number) => bandTop(index) + bandwidth / 2;
  const categoryTicks = data.map((d, i) => ({
    index: i,
    value: d[xKey],
    label: catLabels[i],
    y: categoryCenter(i),
  }));

  // --- bar slots (parallel to the horizontal core) -----------------------------
  type BarSlot = { seriesIndex: number } | { stackId: string };
  const barSlots: BarSlot[] = [];
  const seenStacks = new Set<string>();
  series.forEach((def, si) => {
    if ((def.kind ?? "line") !== "bar") return;
    if (def.stackId) {
      if (!seenStacks.has(def.stackId)) {
        seenStacks.add(def.stackId);
        barSlots.push({ stackId: def.stackId });
      }
    } else {
      barSlots.push({ seriesIndex: si });
    }
  });
  const slotFor = (def: ChartSeriesDef, si: number): number =>
    barSlots.findIndex((slot) =>
      "stackId" in slot ? slot.stackId === def.stackId : slot.seriesIndex === si,
    );

  const seriesLayouts = series.map((def, si) => {
    const color = def.color ?? chartColorVar(si);
    const segments = stacksByKey.get(def.key);
    const bars: ChartVerticalBarLayout[] = [];
    if ((def.kind ?? "line") === "bar" && barSlots.length > 0) {
      const slot = slotFor(def, si);
      const groupHeight = bandwidth * 0.7;
      const slotHeight = groupHeight / barSlots.length;
      const barHeight = Math.max(1, slotHeight - Math.min(4, slotHeight * 0.2));
      data.forEach((datum, i) => {
        const seg = segments?.[i];
        const raw = chartValue(datum[def.key]);
        const value = seg ? seg.value : raw;
        if (!Number.isFinite(value)) return;
        const high = seg ? seg.high : Math.max(0, value);
        const low = seg ? seg.low : Math.min(0, value);
        const leftPx = valueScale(low);
        const rightPx = valueScale(high);
        const center = categoryCenter(i);
        const slotTop = center - groupHeight / 2 + slot * slotHeight + (slotHeight - barHeight) / 2;
        bars.push({
          index: i,
          datum,
          value,
          x: leftPx,
          y: slotTop,
          width: Math.max(0, rightPx - leftPx),
          height: barHeight,
          fill: def.fillForDatum?.(datum, i) ?? def.fill ?? color,
          growFrom: high <= 0 ? "right" : "left",
        });
      });
    }
    return { def, color, bars };
  });

  return {
    width,
    height,
    margin,
    plotLeft,
    plotTop,
    plotWidth,
    plotHeight,
    plotRight,
    plotBottom,
    valueTicks,
    categoryTicks,
    valueDomain: [domainMin, domainMax],
    zeroX,
    series: seriesLayouts,
    bandStep,
    categoryCenter,
    bandTop,
    valuePixel: (value) => valueScale(value),
  };
}

// ---------------------------------------------------------------------------
// Scatter layout — pure geometry for one scatter render: two linear scales
// over numeric keys, explicit-or-niced ticks, points placed in data space.
// ---------------------------------------------------------------------------

export interface ScatterLayoutInput {
  data: readonly ChartDatum[];
  xKey: string;
  yKey: string;
  width: number;
  height: number;
  margin?: Partial<ChartMargin>;
  /** [min, max]; either side may be "auto". Defaults to the niced data domain. */
  xDomain?: readonly [number | "auto", number | "auto"];
  yDomain?: readonly [number | "auto", number | "auto"];
  /** Explicit tick values; when set, the scale's own ticks are not used. */
  xTicks?: readonly number[];
  yTicks?: readonly number[];
  xTickCount?: number;
  yTickCount?: number;
  xTickFormatter?: (value: number) => string;
  yTickFormatter?: (value: number) => string;
  fontSize?: number;
  /** Axis titles; their presence reserves label bands in the geometry. */
  xAxisLabel?: string;
  yAxisLabel?: string;
}

export interface ScatterPointLayout {
  index: number;
  datum: ChartDatum;
  xValue: number;
  yValue: number;
  /** Pixel centre of the point. */
  x: number;
  y: number;
}

export interface ScatterLayout {
  width: number;
  height: number;
  margin: ChartMargin;
  plotLeft: number;
  plotTop: number;
  plotWidth: number;
  plotHeight: number;
  plotRight: number;
  plotBottom: number;
  xTicks: { value: number; label: string; x: number }[];
  yTicks: { value: number; label: string; y: number }[];
  xDomain: [number, number];
  yDomain: [number, number];
  points: ScatterPointLayout[];
  xPixel: (value: number) => number;
  yPixel: (value: number) => number;
  xAxisLabel: string | null;
  yAxisLabel: string | null;
  /** Baseline y of the x axis title (0 when unset). */
  xAxisLabelY: number;
  /** Centre x of the rotated y axis title (0 when unset). */
  yAxisLabelX: number;
}

export function computeScatterLayout(input: ScatterLayoutInput): ScatterLayout {
  const { data, xKey, yKey, width, height } = input;
  const marginOverride = input.margin ?? {};
  const fontSize = input.fontSize ?? 12;
  const xTickCount = input.xTickCount ?? 5;
  const yTickCount = input.yTickCount ?? 5;
  const fmtX = (v: number) => (input.xTickFormatter ? input.xTickFormatter(v) : String(v));
  const fmtY = (v: number) => (input.yTickFormatter ? input.yTickFormatter(v) : String(v));

  const xs = data.map((d) => chartValue(d[xKey])).filter((v) => Number.isFinite(v));
  const ys = data.map((d) => chartValue(d[yKey])).filter((v) => Number.isFinite(v));
  let [xMin, xMax] = computeYDomain(xs, false, xTickCount);
  if (input.xDomain) {
    if (input.xDomain[0] !== "auto") xMin = input.xDomain[0];
    if (input.xDomain[1] !== "auto") xMax = input.xDomain[1];
  }
  let [yMin, yMax] = computeYDomain(ys, false, yTickCount);
  if (input.yDomain) {
    if (input.yDomain[0] !== "auto") yMin = input.yDomain[0];
    if (input.yDomain[1] !== "auto") yMax = input.yDomain[1];
  }
  const xScale = scaleLinear().domain([xMin, xMax]);
  const yScale = scaleLinear().domain([yMin, yMax]);

  // Margins: the left side carries the y tick labels plus, when present,
  // the rotated y axis title; the bottom carries x ticks plus the x title.
  const yTickValues = input.yTicks ? [...input.yTicks] : yScale.ticks(yTickCount);
  const widestYLabel = Math.max(0, ...yTickValues.map((t) => estimateTextWidth(fmtY(t), fontSize)));
  const yLabelBand = input.yAxisLabel ? fontSize + 8 : 0;
  const margin: ChartMargin = {
    top: marginOverride.top ?? DEFAULT_MARGIN.top,
    right: marginOverride.right ?? DEFAULT_MARGIN.right,
    bottom: marginOverride.bottom ?? DEFAULT_MARGIN.bottom,
    left:
      marginOverride.left ??
      Math.max(DEFAULT_MARGIN.left, Math.ceil(widestYLabel) + 10 + yLabelBand),
  };
  const plotLeft = margin.left;
  const plotTop = margin.top;
  const plotWidth = Math.max(0, width - margin.left - margin.right);
  const xLabelBand = input.xAxisLabel ? fontSize + 8 : 0;
  const plotHeight = Math.max(
    0,
    height - margin.top - margin.bottom - (fontSize + 10) - xLabelBand,
  );
  const plotRight = plotLeft + plotWidth;
  const plotBottom = plotTop + plotHeight;

  xScale.range([plotLeft, plotRight]);
  yScale.range([plotBottom, plotTop]);

  const xTickValues = input.xTicks ? [...input.xTicks] : xScale.ticks(xTickCount);
  const xTicks = xTickValues.map((value) => ({ value, label: fmtX(value), x: xScale(value) }));
  const yTicks = yTickValues.map((value) => ({ value, label: fmtY(value), y: yScale(value) }));

  const points: ScatterPointLayout[] = [];
  data.forEach((datum, i) => {
    const xValue = chartValue(datum[xKey]);
    const yValue = chartValue(datum[yKey]);
    if (!Number.isFinite(xValue) || !Number.isFinite(yValue)) return;
    points.push({ index: i, datum, xValue, yValue, x: xScale(xValue), y: yScale(yValue) });
  });

  return {
    width,
    height,
    margin,
    plotLeft,
    plotTop,
    plotWidth,
    plotHeight,
    plotRight,
    plotBottom,
    xTicks,
    yTicks,
    xDomain: [xMin, xMax],
    yDomain: [yMin, yMax],
    points,
    xPixel: (value) => xScale(value),
    yPixel: (value) => yScale(value),
    xAxisLabel: input.xAxisLabel ?? null,
    yAxisLabel: input.yAxisLabel ?? null,
    xAxisLabelY: plotBottom + (fontSize + 10) + fontSize + 4,
    // The rotated title centres in the outermost band of the left margin,
    // clear of the tick labels (which end at plotLeft − 6 and start at
    // plotLeft − 6 − widest ≥ yLabelBand + 4 by the margin construction).
    yAxisLabelX: yLabelBand > 0 ? Math.floor(yLabelBand / 2) + 2 : 0,
  };
}

// ---------------------------------------------------------------------------
// React shell
// ---------------------------------------------------------------------------

function resolveSeriesColor(def: ChartSeriesDef, index: number): string {
  return def.color ?? chartColorVar(index);
}

function useElementSize(ref: React.RefObject<HTMLElement | null>) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setSize({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
      }
    };
    read();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", read);
      return () => window.removeEventListener("resize", read);
    }
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/** Responsive sizing — the seat ResponsiveContainer used to hold. */
export function ChartFrame({
  className,
  children,
}: {
  className?: string;
  children: (size: { width: number; height: number }) => ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const size = useElementSize(ref);
  return (
    <div ref={ref} className={cn("h-full w-full", className)}>
      {size ? children(size) : null}
    </div>
  );
}

export function ChartLegend({
  series,
  className,
}: {
  series: readonly ChartSeriesDef[];
  className?: string;
}) {
  if (series.length === 0) return null;
  return (
    <div className={cn("flex items-center justify-center gap-4 pt-3", className)}>
      {series.map((def, i) => (
        <div key={def.key} className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span
            className="h-2 w-2 shrink-0 rounded-[2px]"
            style={{ backgroundColor: resolveSeriesColor(def, i) }}
          />
          {def.label ?? def.key}
        </div>
      ))}
    </div>
  );
}

/** Enter animation progress 0→1 (ease-out cubic); 1 immediately when off. */
function useEnterProgress(active: boolean, duration: number, restartKey: unknown): number {
  const [progress, setProgress] = useState(active ? 0 : 1);
  useEffect(() => {
    if (!active) {
      setProgress(1);
      return;
    }
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      setProgress(1);
      return;
    }
    setProgress(0);
    let raf = 0;
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      setProgress(1 - Math.pow(1 - t, 3));
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [active, duration, restartKey]);
  return progress;
}

const AXIS_STROKE = "hsl(var(--border))";
const GRID_STROKE = "hsl(var(--border))";
const TICK_FILL = "hsl(var(--muted-foreground))";

export interface CartesianChartProps {
  data: readonly ChartDatum[];
  xKey: string;
  series: readonly ChartSeriesDef[];
  className?: string;
  /** Fixed size (tests / SSR). Omit to measure the parent. */
  width?: number;
  height?: number;
  margin?: Partial<ChartMargin>;
  /**
   * "vertical" = recharts' layout="vertical" (horizontal bars, categories
   * down the left). Bar series only. In this mode xTickFormatter formats
   * the category labels and yTickFormatter the value axis — the formatters
   * stay attached to their data axis, as in recharts.
   */
  layout?: "horizontal" | "vertical";
  /** Value-axis domain for layout="vertical". */
  valueDomain?: readonly [number | "auto", number | "auto"];
  /** Hide the value axis ticks + axis line (layout="vertical", XAxis hide). */
  hideValueTicks?: boolean;
  /** Hide the category tick labels + tick marks (XAxis tick={false}). */
  hideXTickLabels?: boolean;
  /**
   * Page-owned SVG annotations painted inside the chart plane, above the
   * series (horizontal layout only). Receives the computed layout.
   */
  overlay?: (layout: CartesianLayout) => ReactNode;
  xScaleType?: "band" | "linear";
  yDomain?: readonly [number | "auto", number | "auto"];
  yTickCount?: number;
  xTickFormatter?: (value: unknown, index: number) => string;
  yTickFormatter?: (value: number) => string;
  /** Formatter for the right-hand (axis: "right") tick labels. */
  yTickFormatterRight?: (value: number) => string;
  /** Sparkline mode: no axis lines, ticks or tick bands (horizontal only). */
  hideAxes?: boolean;
  /** Centred axis title under the x tick band (horizontal only). */
  xAxisLabel?: string;
  /** Axis tick font size. Default 12. */
  fontSize?: number;
  /** Cartesian grid, dashed "3 3" (the house default look). */
  grid?: boolean;
  legend?: boolean;
  /** Shared band tooltip. Default on. */
  tooltip?: boolean;
  tooltipLabelFormatter?: (value: unknown, datum: ChartDatum) => string;
  referenceLines?: readonly ChartReferenceLineDef[];
  /** Enter animation. Default on; honoured unless reduced-motion. */
  animate?: boolean;
  animationDuration?: number;
}

export function CartesianChart(props: CartesianChartProps) {
  if (props.layout === "vertical") return <VerticalBarsChart {...props} />;
  return <HorizontalCartesianChart {...props} />;
}

function HorizontalCartesianChart(props: CartesianChartProps) {
  const {
    data,
    xKey,
    series,
    className,
    margin,
    xScaleType = "band",
    yDomain,
    yTickCount,
    xTickFormatter,
    yTickFormatter,
    yTickFormatterRight,
    hideAxes = false,
    xAxisLabel,
    fontSize = 12,
    grid = false,
    legend = false,
    tooltip = true,
    tooltipLabelFormatter,
    referenceLines = [],
    animate = true,
    animationDuration = 700,
    hideXTickLabels = false,
    overlay,
  } = props;
  const areaRef = useRef<HTMLDivElement>(null);
  const measured = useElementSize(areaRef);
  const size =
    props.width != null && props.height != null
      ? { width: props.width, height: props.height }
      : measured;
  const [hover, setHover] = useState<number | null>(null);
  const clipId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const progress = useEnterProgress(animate, animationDuration, data);

  const layout = useMemo(
    () =>
      size
        ? computeCartesianLayout({
            data,
            xKey,
            series,
            width: size.width,
            height: size.height,
            margin,
            xScaleType,
            yDomain,
            yTickCount,
            xTickFormatter,
            yTickFormatter,
            yTickFormatterRight,
            hideAxes,
            xAxisLabel,
            fontSize,
          })
        : null,
    [size, data, xKey, series, margin, xScaleType, yDomain, yTickCount, xTickFormatter, yTickFormatter, yTickFormatterRight, hideAxes, xAxisLabel, fontSize],
  );

  const onMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!layout || data.length === 0) return;
    const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
    const px = e.clientX - rect.left;
    let idx: number;
    if (xScaleType === "linear") {
      idx = 0;
      let best = Infinity;
      for (let i = 0; i < data.length; i++) {
        const d = Math.abs(layout.xCenter(i) - px);
        if (d < best) {
          best = d;
          idx = i;
        }
      }
    } else {
      idx = Math.floor((px - layout.plotLeft) / (layout.bandStep || 1));
    }
    setHover(Math.max(0, Math.min(data.length - 1, idx)));
  };

  const hoverDatum = hover != null ? data[hover] : undefined;
  const tooltipRows =
    layout && hover != null
      ? layout.series
          .filter((s) => !s.def.hideInTooltip)
          .map((s) => {
            const point = s.points[hover];
            return { s, point };
          })
          .filter(({ point }) => point && Number.isFinite(point.value))
      : [];

  return (
    <div className={cn("flex h-full w-full flex-col", className)}>
      <div ref={areaRef} className="relative min-h-0 flex-1">
        {layout && size && (
          <svg
            width={size.width}
            height={size.height}
            className="block"
            aria-hidden="true"
            focusable="false"
            onMouseMove={onMouseMove}
            onMouseLeave={() => setHover(null)}
          >
            <defs>
              <clipPath id={clipId}>
                <rect
                  x={layout.plotLeft}
                  y={0}
                  width={layout.plotWidth * progress}
                  height={size.height}
                />
              </clipPath>
            </defs>

            {grid && (
              <g stroke={GRID_STROKE} strokeDasharray="3 3" strokeWidth={1}>
                {layout.yTicks.map((t) => (
                  <line key={`gy${t.value}`} x1={layout.plotLeft} x2={layout.plotRight} y1={t.y} y2={t.y} />
                ))}
                {layout.xTicks.map((t) => (
                  <line key={`gx${t.index}`} x1={t.x} x2={t.x} y1={layout.plotTop} y2={layout.plotBottom} />
                ))}
              </g>
            )}

            {/* axes (hidden wholesale in sparkline mode) */}
            {!hideAxes && (
              <g>
                <line x1={layout.plotLeft} x2={layout.plotLeft} y1={layout.plotTop} y2={layout.plotBottom} stroke={AXIS_STROKE} />
                <line x1={layout.plotLeft} x2={layout.plotRight} y1={layout.plotBottom} y2={layout.plotBottom} stroke={AXIS_STROKE} />
                {layout.yTicks.map((t) => (
                  <g key={`y${t.value}`}>
                    <line x1={layout.plotLeft - 4} x2={layout.plotLeft} y1={t.y} y2={t.y} stroke={AXIS_STROKE} />
                    <text x={layout.plotLeft - 6} y={t.y} dy="0.32em" textAnchor="end" fontSize={fontSize} fill={TICK_FILL}>
                      {t.label}
                    </text>
                  </g>
                ))}
                {layout.yTicksRight.length > 0 && (
                  <line x1={layout.plotRight} x2={layout.plotRight} y1={layout.plotTop} y2={layout.plotBottom} stroke={AXIS_STROKE} />
                )}
                {layout.yTicksRight.map((t) => (
                  <g key={`yr${t.value}`}>
                    <line x1={layout.plotRight} x2={layout.plotRight + 4} y1={t.y} y2={t.y} stroke={AXIS_STROKE} />
                    <text x={layout.plotRight + 6} y={t.y} dy="0.32em" textAnchor="start" fontSize={fontSize} fill={TICK_FILL}>
                      {t.label}
                    </text>
                  </g>
                ))}
                {!hideXTickLabels &&
                  layout.xTicks.map((t) => (
                    <g key={`x${t.index}`}>
                      <line x1={t.x} x2={t.x} y1={layout.plotBottom} y2={layout.plotBottom + 4} stroke={AXIS_STROKE} />
                      <text x={t.x} y={layout.plotBottom + 6} dy="0.9em" textAnchor="middle" fontSize={fontSize} fill={TICK_FILL}>
                        {t.label}
                      </text>
                    </g>
                  ))}
                {layout.xAxisLabel && (
                  <text
                    x={layout.plotLeft + layout.plotWidth / 2}
                    y={layout.xAxisLabelY}
                    textAnchor="middle"
                    fontSize={fontSize}
                    fill={TICK_FILL}
                  >
                    {layout.xAxisLabel}
                  </text>
                )}
              </g>
            )}

            {/* reference lines */}
            {referenceLines.map((ref, i) => {
              const stroke = ref.stroke ?? AXIS_STROKE;
              const labelFont = ref.labelFontSize ?? fontSize;
              if (ref.y != null) {
                const y = layout.yPixel(ref.y);
                const pos = ref.labelPosition ?? "right";
                return (
                  <g key={`ref${i}`} stroke={stroke} strokeOpacity={ref.strokeOpacity}>
                    <line x1={layout.plotLeft} x2={layout.plotRight} y1={y} y2={y} strokeWidth={ref.strokeWidth ?? 1} strokeDasharray={ref.strokeDasharray} />
                    {ref.label && (
                      <text
                        x={pos === "left" ? layout.plotLeft + 4 : layout.plotRight - 4}
                        y={y - 4}
                        textAnchor={pos === "left" ? "start" : "end"}
                        fontSize={labelFont}
                        fill={stroke}
                        stroke="none"
                        opacity={ref.labelOpacity}
                      >
                        {ref.label}
                      </text>
                    )}
                  </g>
                );
              }
              if (ref.x != null) {
                const x = layout.xPixel(ref.x);
                if (x == null) return null;
                return (
                  <g key={`ref${i}`} stroke={stroke} strokeOpacity={ref.strokeOpacity}>
                    <line x1={x} x2={x} y1={layout.plotTop} y2={layout.plotBottom} strokeWidth={ref.strokeWidth ?? 1} strokeDasharray={ref.strokeDasharray} />
                    {ref.label && (
                      <text x={x + 4} y={layout.plotTop + labelFont} fontSize={labelFont} fill={stroke} stroke="none" opacity={ref.labelOpacity}>
                        {ref.label}
                      </text>
                    )}
                  </g>
                );
              }
              return null;
            })}

            {/* bars grow from their baseline — outside the clip reveal */}
            {layout.series.map((s) =>
              s.bars.map((bar) => {
                const h = bar.height * progress;
                const y = bar.growFrom === "bottom" ? bar.y + bar.height - h : bar.y;
                return (
                  <rect
                    key={`bar-${s.def.key}-${bar.index}`}
                    x={bar.x}
                    y={y}
                    width={bar.width}
                    height={h}
                    fill={bar.fill}
                    fillOpacity={s.def.fillOpacity ?? 1}
                  />
                );
              }),
            )}

            {/* bar value labels at the outer end of each bar */}
            {layout.series.map((s) => {
              const vl = s.def.valueLabel;
              if (!vl) return null;
              const opts = typeof vl === "object" ? vl : {};
              const labelFont = opts.fontSize ?? fontSize;
              return s.bars.map((bar) => (
                <text
                  key={`vl-${s.def.key}-${bar.index}`}
                  x={bar.x + bar.width / 2}
                  y={bar.growFrom === "bottom" ? bar.y - 4 : bar.y + bar.height + labelFont + 2}
                  textAnchor="middle"
                  fontSize={labelFont}
                  fill={opts.fill ?? TICK_FILL}
                  className="tabular-nums"
                >
                  {opts.formatter ? opts.formatter(bar.value) : String(bar.value)}
                </text>
              ));
            })}

            {/* lines / areas / dots reveal left-to-right */}
            <g clipPath={`url(#${clipId})`}>
              {layout.series.map((s) => {
                const kind = s.def.kind ?? "line";
                if (kind === "bar") return null;
                const dot = s.def.dot;
                const showDots = dot !== undefined ? dot !== false : kind === "line";
                const dotR = typeof dot === "object" ? (dot.r ?? 3) : 3;
                const dotFill = typeof dot === "object" ? (dot.fill ?? s.color) : s.color;
                const dotStrokeWidth = typeof dot === "object" ? (dot.strokeWidth ?? 0) : 0;
                return (
                  <g key={`s-${s.def.key}`}>
                    {kind === "area" && s.areaPath && (
                      <path d={s.areaPath} fill={s.def.fill ?? s.color} fillOpacity={s.def.fillOpacity ?? 0.25} stroke="none" />
                    )}
                    {s.linePath && (
                      <path
                        d={s.linePath}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={s.def.strokeWidth ?? 2}
                        strokeDasharray={s.def.strokeDasharray}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                    )}
                    {showDots &&
                      s.points.map((p) =>
                        Number.isFinite(p.y) ? (
                          <circle
                            key={`dot-${p.index}`}
                            cx={p.x}
                            cy={p.y}
                            r={dotR}
                            fill={dotFill}
                            stroke={dotStrokeWidth > 0 ? s.color : "none"}
                            strokeWidth={dotStrokeWidth}
                          />
                        ) : null,
                      )}
                  </g>
                );
              })}
            </g>

            {/* hover cursor + active dots */}
            {hover != null && layout.series.length > 0 && (
              <g>
                <line
                  x1={layout.xCenter(hover)}
                  x2={layout.xCenter(hover)}
                  y1={layout.plotTop}
                  y2={layout.plotBottom}
                  stroke={AXIS_STROKE}
                />
                {layout.series.map((s) => {
                  const p = s.points[hover];
                  if (!p || !Number.isFinite(p.y)) return null;
                  return <circle key={`act-${s.def.key}`} cx={p.x} cy={p.y} r={4} fill={s.color} stroke="hsl(var(--background))" strokeWidth={1.5} />;
                })}
              </g>
            )}

            {/* page-owned annotations in the chart plane */}
            {overlay?.(layout)}
          </svg>
        )}
        {tooltip && layout && hover != null && hoverDatum && tooltipRows.length > 0 && (
          <div
            className="pointer-events-none absolute top-2 z-docked grid min-w-[8rem] items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl"
            style={{
              left: layout.xCenter(hover),
              transform:
                layout.xCenter(hover) > layout.plotLeft + layout.plotWidth * 0.6
                  ? "translateX(calc(-100% - 8px))"
                  : "translateX(8px)",
            }}
          >
            <div className="font-medium">
              {tooltipLabelFormatter
                ? tooltipLabelFormatter(hoverDatum[xKey], hoverDatum)
                : xTickFormatter
                  ? xTickFormatter(hoverDatum[xKey], hover)
                  : String(hoverDatum[xKey] ?? "")}
            </div>
            <div className="grid gap-1.5">
              {tooltipRows.map(({ s, point }) => (
                <div key={s.def.key} className="flex w-full items-center gap-2">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: s.color }} />
                  <span className="text-muted-foreground">{s.def.label ?? s.def.key}</span>
                  <span className="ml-auto font-medium tabular-nums text-foreground">
                    {s.def.valueFormatter
                      ? s.def.valueFormatter(point.value)
                      : Number.isFinite(point.value)
                        ? point.value.toLocaleString("en-US")
                        : String(point.value)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {legend && <ChartLegend series={series} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// PieChart — pie / donut on the pie layout core. Slices sweep in on enter
// (the layout's `sweep`), hover raises the shared tooltip at the pointer,
// labels sit outside the arc on leader lines (recharts' label arrangement).
// ---------------------------------------------------------------------------

export interface PieChartProps {
  data: readonly ChartDatum[];
  dataKey: string;
  nameKey: string;
  className?: string;
  /** Fixed size (tests / SSR). Omit to measure the parent. */
  width?: number;
  height?: number;
  /** Donut hole radius in px. Default 0. */
  innerRadius?: number;
  /** Outer radius in px. Defaults to the largest circle that fits. */
  outerRadius?: number;
  /** Per-datum fill (the recharts Cell seat); falls back to the palette by index. */
  colorFor?: (datum: ChartDatum, index: number) => string | undefined;
  /** Gap between adjacent slices, in degrees. Default 0. */
  paddingAngle?: number;
  /** Outside slice label; omit for no labels. */
  label?: (slice: PieSliceLayout) => string;
  /** Categorical legend under the pie. Default off. */
  legend?: boolean;
  /** Hover tooltip. Default on. */
  tooltip?: boolean;
  /** Row name in the tooltip (recharts' formatter name, e.g. "Share"). */
  tooltipValueLabel?: string;
  /** Per-slice tooltip row name (wins over tooltipValueLabel). */
  tooltipLabelFor?: (slice: PieSliceLayout) => string;
  valueFormatter?: (value: number, datum: ChartDatum) => string;
  fontSize?: number;
  /** Enter animation. Default on; honoured unless reduced-motion. */
  animate?: boolean;
  animationDuration?: number;
}

export function PieChart(props: PieChartProps) {
  const {
    data,
    dataKey,
    nameKey,
    className,
    innerRadius,
    outerRadius,
    colorFor,
    paddingAngle,
    label,
    legend = false,
    tooltip = true,
    tooltipValueLabel,
    tooltipLabelFor,
    valueFormatter,
    fontSize = 12,
    animate = true,
    animationDuration = 700,
  } = props;
  const areaRef = useRef<HTMLDivElement>(null);
  const measured = useElementSize(areaRef);
  const size =
    props.width != null && props.height != null
      ? { width: props.width, height: props.height }
      : measured;
  const [hover, setHover] = useState<{ index: number; x: number; y: number } | null>(null);
  const progress = useEnterProgress(animate, animationDuration, data);

  const layout = useMemo(
    () =>
      size
        ? computePieLayout({
            data,
            dataKey,
            nameKey,
            width: size.width,
            height: size.height,
            innerRadius,
            outerRadius,
            colorFor,
            paddingAngle,
            sweep: progress,
          })
        : null,
    [size, data, dataKey, nameKey, innerRadius, outerRadius, colorFor, paddingAngle, progress],
  );

  const hoverSlice =
    layout && hover ? layout.slices.find((s) => s.index === hover.index) : undefined;

  return (
    <div className={cn("flex h-full w-full flex-col", className)}>
      <div ref={areaRef} className="relative min-h-0 flex-1">
        {layout && size && (
          <svg
            width={size.width}
            height={size.height}
            className="block"
            aria-hidden="true"
            focusable="false"
            onMouseLeave={() => setHover(null)}
          >
            <g transform={`translate(${layout.cx},${layout.cy})`}>
              {layout.slices.map((slice) => (
                <path
                  key={`slice-${slice.index}`}
                  d={slice.path}
                  fill={slice.color}
                  stroke="hsl(var(--background))"
                  strokeWidth={1}
                  onMouseMove={(e) => {
                    const rect = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
                    setHover({
                      index: slice.index,
                      x: e.clientX - rect.left,
                      y: e.clientY - rect.top,
                    });
                  }}
                />
              ))}
              {label &&
                layout.slices.map((slice) => (
                  <g key={`label-${slice.index}`}>
                    <line
                      x1={slice.labelLine.x1}
                      y1={slice.labelLine.y1}
                      x2={slice.labelLine.x2}
                      y2={slice.labelLine.y2}
                      stroke={TICK_FILL}
                      strokeWidth={1}
                    />
                    <text
                      x={slice.labelPoint[0]}
                      y={slice.labelPoint[1]}
                      dy="0.32em"
                      textAnchor={slice.labelAnchor}
                      fontSize={fontSize}
                      fill={TICK_FILL}
                    >
                      {label(slice)}
                    </text>
                  </g>
                ))}
            </g>
          </svg>
        )}
        {tooltip && layout && hover && hoverSlice && (
          <div
            className="pointer-events-none absolute top-2 z-docked grid min-w-[8rem] items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl"
            style={{
              left: hover.x,
              transform:
                hover.x > layout.width * 0.6
                  ? "translateX(calc(-100% - 8px))"
                  : "translateX(8px)",
            }}
          >
            <div className="font-medium">{hoverSlice.name}</div>
            <div className="grid gap-1.5">
              <div className="flex w-full items-center gap-2">
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
                  style={{ backgroundColor: hoverSlice.color }}
                />
                <span className="text-muted-foreground">
                  {tooltipLabelFor ? tooltipLabelFor(hoverSlice) : (tooltipValueLabel ?? hoverSlice.name)}
                </span>
                <span className="ml-auto font-medium tabular-nums text-foreground">
                  {valueFormatter
                    ? valueFormatter(hoverSlice.value, hoverSlice.datum)
                    : hoverSlice.value.toLocaleString("en-US")}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
      {legend && layout && (
        <div
          className="flex flex-wrap items-center justify-center gap-4 pt-3"
          style={{ fontSize }}
        >
          {layout.slices.map((slice) => (
            <div key={`legend-${slice.index}`} className="flex items-center gap-1.5 text-muted-foreground">
              <span
                className="h-2 w-2 shrink-0 rounded-[2px]"
                style={{ backgroundColor: slice.color }}
              />
              {slice.name}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// RadarChart — radar / spider on the radar layout core. Series polygons
// grow from the centre on enter; hovering shows the shared tooltip for
// the nearest axis (recharts' radar tooltip arrangement).
// ---------------------------------------------------------------------------

export interface RadarChartProps {
  data: readonly ChartDatum[];
  axisKey: string;
  series: readonly RadarSeriesDef[];
  className?: string;
  /** Fixed size (tests / SSR). Omit to measure the parent. */
  width?: number;
  height?: number;
  /** [min, max]. Defaults to [0, max(values, fullMark values)]. */
  domain?: readonly [number, number];
  /** Datum key carrying each axis's full-scale value (recharts' fullMark). */
  fullMarkKey?: string;
  /** Concentric grid rings. Default 5. */
  levels?: number;
  /** Polar grid (rings + spokes). Default on. */
  grid?: boolean;
  /** Axis label colour. Defaults to the muted-foreground token. */
  axisLabelFill?: string;
  fontSize?: number;
  /** Hover tooltip. Default on. */
  tooltip?: boolean;
  /** Enter animation. Default on; honoured unless reduced-motion. */
  animate?: boolean;
  animationDuration?: number;
}

export function RadarChart(props: RadarChartProps) {
  const {
    data,
    axisKey,
    series,
    className,
    domain,
    fullMarkKey,
    levels,
    grid = true,
    axisLabelFill,
    fontSize = 12,
    tooltip = true,
    animate = true,
    animationDuration = 700,
  } = props;
  const areaRef = useRef<HTMLDivElement>(null);
  const measured = useElementSize(areaRef);
  const size =
    props.width != null && props.height != null
      ? { width: props.width, height: props.height }
      : measured;
  const [hover, setHover] = useState<number | null>(null);
  const progress = useEnterProgress(animate, animationDuration, data);

  const layout = useMemo(
    () =>
      size
        ? computeRadarLayout({
            data,
            axisKey,
            series,
            width: size.width,
            height: size.height,
            domain,
            fullMarkKey,
            levels,
            fontSize,
            grow: progress,
          })
        : null,
    [size, data, axisKey, series, domain, fullMarkKey, levels, fontSize, progress],
  );

  const onMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!layout || data.length === 0) return;
    const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
    const dx = e.clientX - rect.left - layout.cx;
    const dy = e.clientY - rect.top - layout.cy;
    if (Math.hypot(dx, dy) > layout.radius * 1.2) {
      setHover(null);
      return;
    }
    const pointerAngle = Math.atan2(dy, dx);
    let best = 0;
    let bestDist = Infinity;
    layout.axes.forEach((axis, i) => {
      let d = Math.abs(pointerAngle - axis.angle) % (Math.PI * 2);
      if (d > Math.PI) d = Math.PI * 2 - d;
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    setHover(best);
  };

  const hoverAxis = layout && hover != null ? layout.axes[hover] : undefined;
  const tooltipRows =
    layout && hover != null
      ? layout.series
          .filter((s) => !s.def.hideInTooltip)
          .map((s) => ({ s, point: s.points[hover] }))
          .filter(({ point }) => point && Number.isFinite(point.value))
      : [];

  return (
    <div className={cn("flex h-full w-full flex-col", className)}>
      <div ref={areaRef} className="relative min-h-0 flex-1">
        {layout && size && (
          <svg
            width={size.width}
            height={size.height}
            className="block"
            aria-hidden="true"
            focusable="false"
            onMouseMove={onMouseMove}
            onMouseLeave={() => setHover(null)}
          >
            {grid && (
              <g fill="none" stroke={GRID_STROKE} strokeWidth={1}>
                {layout.rings.map((points, i) => (
                  <polygon key={`ring-${i}`} points={points} />
                ))}
                {layout.axes.map((axis) => (
                  <line
                    key={`spoke-${axis.index}`}
                    x1={layout.cx}
                    y1={layout.cy}
                    x2={axis.outerX}
                    y2={axis.outerY}
                  />
                ))}
              </g>
            )}
            {layout.series.map((s) => (
              <polygon
                key={`radar-${s.def.key}`}
                points={s.polygonPoints}
                fill={s.def.fill ?? s.color}
                fillOpacity={s.def.fillOpacity ?? 0.25}
                stroke={s.color}
                strokeWidth={s.def.strokeWidth ?? 2}
                strokeLinejoin="round"
              />
            ))}
            {hover != null &&
              layout.series.map((s) => {
                const p = s.points[hover];
                if (!p || !Number.isFinite(p.value)) return null;
                return (
                  <circle
                    key={`rhov-${s.def.key}`}
                    cx={p.x}
                    cy={p.y}
                    r={4}
                    fill={s.color}
                    stroke="hsl(var(--background))"
                    strokeWidth={1.5}
                  />
                );
              })}
            <g>
              {layout.axes.map((axis) => (
                <text
                  key={`alabel-${axis.index}`}
                  x={axis.labelX}
                  y={axis.labelY}
                  dy={axis.labelDy}
                  textAnchor={axis.labelAnchor}
                  fontSize={fontSize}
                  fill={axisLabelFill ?? TICK_FILL}
                >
                  {axis.label}
                </text>
              ))}
            </g>
          </svg>
        )}
        {tooltip && layout && hover != null && hoverAxis && tooltipRows.length > 0 && (
          <div
            className="pointer-events-none absolute top-2 z-docked grid min-w-[8rem] items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl"
            style={{
              left: hoverAxis.outerX,
              transform:
                hoverAxis.outerX > layout.width * 0.6
                  ? "translateX(calc(-100% - 8px))"
                  : "translateX(8px)",
            }}
          >
            <div className="font-medium">{hoverAxis.label}</div>
            <div className="grid gap-1.5">
              {tooltipRows.map(({ s, point }) => (
                <div key={s.def.key} className="flex w-full items-center gap-2">
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
                    style={{ backgroundColor: s.color }}
                  />
                  <span className="text-muted-foreground">{s.def.label ?? s.def.key}</span>
                  <span className="ml-auto font-medium tabular-nums text-foreground">
                    {s.def.valueFormatter
                      ? s.def.valueFormatter(point.value)
                      : point.value.toLocaleString("en-US")}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ScatterChart — numeric x/y points on two linear scales. The point shape
// and the tooltip body are page-owned (renderPoint / renderTooltip): the
// one live consumer draws payload-sized dots and a per-point readout.
// Hover is per-point (a generous invisible hit circle per point) with a
// dashed crosshair cursor through the hovered point, as recharts' scatter
// cursor drew it.
// ---------------------------------------------------------------------------

/** A straight reference segment in data coordinates (e.g. the y = x diagonal). */
export interface ScatterReferenceSegmentDef {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke?: string;
  strokeWidth?: number;
  strokeDasharray?: string;
  strokeOpacity?: number;
}

export interface ScatterChartProps {
  data: readonly ChartDatum[];
  xKey: string;
  yKey: string;
  className?: string;
  /** Fixed size (tests / SSR). Omit to measure the parent. */
  width?: number;
  height?: number;
  margin?: Partial<ChartMargin>;
  xDomain?: readonly [number | "auto", number | "auto"];
  yDomain?: readonly [number | "auto", number | "auto"];
  /** Explicit tick values; when set, the scale's own ticks are not used. */
  xTicks?: readonly number[];
  yTicks?: readonly number[];
  xTickCount?: number;
  yTickCount?: number;
  xTickFormatter?: (value: number) => string;
  yTickFormatter?: (value: number) => string;
  /** Axis titles (x centred under its ticks; y rotated along the left edge). */
  xAxisLabel?: string;
  yAxisLabel?: string;
  fontSize?: number;
  /** Grid lines at the ticks. Default off. */
  grid?: boolean;
  /** Grid stroke (solid lines; the cartesian grid's dash stays its own). */
  gridStroke?: string;
  /** Default point fill (the palette seat when renderPoint is unset). */
  color?: string;
  /** Default point radius when renderPoint is unset. Default 4. */
  pointRadius?: number;
  /** Page-owned point shape; receives the laid-out point (pixel centre on it). */
  renderPoint?: (point: ScatterPointLayout) => ReactNode;
  /** Straight reference segments in data coordinates. */
  referenceSegments?: readonly ScatterReferenceSegmentDef[];
  /** Hover tooltip. Default on. */
  tooltip?: boolean;
  /** Page-owned tooltip body for the hovered point. */
  renderTooltip?: (point: ScatterPointLayout) => ReactNode;
  /** Crosshair cursor stroke through the hovered point. */
  cursorStroke?: string;
  cursorDasharray?: string;
  /** Enter animation (points fade in). Default on; honoured unless reduced-motion. */
  animate?: boolean;
  animationDuration?: number;
}

export function ScatterChart(props: ScatterChartProps) {
  const {
    data,
    xKey,
    yKey,
    className,
    margin,
    xDomain,
    yDomain,
    xTicks,
    yTicks,
    xTickCount,
    yTickCount,
    xTickFormatter,
    yTickFormatter,
    xAxisLabel,
    yAxisLabel,
    fontSize = 12,
    grid = false,
    gridStroke,
    color,
    pointRadius = 4,
    renderPoint,
    referenceSegments = [],
    tooltip = true,
    renderTooltip,
    cursorStroke = GRID_STROKE,
    cursorDasharray = "3 3",
    animate = true,
    animationDuration = 700,
  } = props;
  const areaRef = useRef<HTMLDivElement>(null);
  const measured = useElementSize(areaRef);
  const size =
    props.width != null && props.height != null
      ? { width: props.width, height: props.height }
      : measured;
  const [hover, setHover] = useState<number | null>(null);
  const progress = useEnterProgress(animate, animationDuration, data);

  const layout = useMemo(
    () =>
      size
        ? computeScatterLayout({
            data,
            xKey,
            yKey,
            width: size.width,
            height: size.height,
            margin,
            xDomain,
            yDomain,
            xTicks,
            yTicks,
            xTickCount,
            yTickCount,
            xTickFormatter,
            yTickFormatter,
            fontSize,
            xAxisLabel,
            yAxisLabel,
          })
        : null,
    [size, data, xKey, yKey, margin, xDomain, yDomain, xTicks, yTicks, xTickCount, yTickCount, xTickFormatter, yTickFormatter, fontSize, xAxisLabel, yAxisLabel],
  );

  const pointColor = color ?? chartColorVar(0);
  const hoverPoint = layout && hover != null ? layout.points.find((p) => p.index === hover) : undefined;

  return (
    <div className={cn("flex h-full w-full flex-col", className)}>
      <div ref={areaRef} className="relative min-h-0 flex-1">
        {layout && size && (
          <svg
            width={size.width}
            height={size.height}
            className="block"
            aria-hidden="true"
            focusable="false"
            onMouseLeave={() => setHover(null)}
          >
            {grid && (
              <g stroke={gridStroke ?? GRID_STROKE} strokeWidth={1}>
                {layout.yTicks.map((t) => (
                  <line key={`gy${t.value}`} x1={layout.plotLeft} x2={layout.plotRight} y1={t.y} y2={t.y} />
                ))}
                {layout.xTicks.map((t) => (
                  <line key={`gx${t.value}`} x1={t.x} x2={t.x} y1={layout.plotTop} y2={layout.plotBottom} />
                ))}
              </g>
            )}

            {/* axes */}
            <g>
              <line x1={layout.plotLeft} x2={layout.plotLeft} y1={layout.plotTop} y2={layout.plotBottom} stroke={AXIS_STROKE} />
              <line x1={layout.plotLeft} x2={layout.plotRight} y1={layout.plotBottom} y2={layout.plotBottom} stroke={AXIS_STROKE} />
              {layout.yTicks.map((t) => (
                <g key={`y${t.value}`}>
                  <line x1={layout.plotLeft - 4} x2={layout.plotLeft} y1={t.y} y2={t.y} stroke={AXIS_STROKE} />
                  <text x={layout.plotLeft - 6} y={t.y} dy="0.32em" textAnchor="end" fontSize={fontSize} fill={TICK_FILL}>
                    {t.label}
                  </text>
                </g>
              ))}
              {layout.xTicks.map((t) => (
                <g key={`x${t.value}`}>
                  <line x1={t.x} x2={t.x} y1={layout.plotBottom} y2={layout.plotBottom + 4} stroke={AXIS_STROKE} />
                  <text x={t.x} y={layout.plotBottom + 6} dy="0.9em" textAnchor="middle" fontSize={fontSize} fill={TICK_FILL}>
                    {t.label}
                  </text>
                </g>
              ))}
              {layout.xAxisLabel && (
                <text
                  x={layout.plotLeft + layout.plotWidth / 2}
                  y={layout.xAxisLabelY}
                  textAnchor="middle"
                  fontSize={fontSize}
                  fill={TICK_FILL}
                >
                  {layout.xAxisLabel}
                </text>
              )}
              {layout.yAxisLabel && (
                <text
                  x={layout.yAxisLabelX}
                  y={layout.plotTop + layout.plotHeight / 2}
                  textAnchor="middle"
                  fontSize={fontSize}
                  fill={TICK_FILL}
                  transform={`rotate(-90 ${layout.yAxisLabelX} ${layout.plotTop + layout.plotHeight / 2})`}
                >
                  {layout.yAxisLabel}
                </text>
              )}
            </g>

            {/* reference segments (data space) */}
            {referenceSegments.map((seg, i) => (
              <line
                key={`seg${i}`}
                x1={layout.xPixel(seg.x1)}
                y1={layout.yPixel(seg.y1)}
                x2={layout.xPixel(seg.x2)}
                y2={layout.yPixel(seg.y2)}
                stroke={seg.stroke ?? AXIS_STROKE}
                strokeWidth={seg.strokeWidth ?? 1}
                strokeDasharray={seg.strokeDasharray}
                strokeOpacity={seg.strokeOpacity}
              />
            ))}

            {/* crosshair cursor through the hovered point */}
            {hoverPoint && (
              <g stroke={cursorStroke} strokeDasharray={cursorDasharray} strokeWidth={1}>
                <line x1={hoverPoint.x} x2={hoverPoint.x} y1={layout.plotTop} y2={layout.plotBottom} />
                <line x1={layout.plotLeft} x2={layout.plotRight} y1={hoverPoint.y} y2={hoverPoint.y} />
              </g>
            )}

            {/* points (enter: fade in) */}
            <g opacity={progress}>
              {layout.points.map((p) =>
                renderPoint ? (
                  <g key={`pt${p.index}`}>{renderPoint(p)}</g>
                ) : (
                  <circle key={`pt${p.index}`} cx={p.x} cy={p.y} r={pointRadius * Math.max(progress, 0.35)} fill={pointColor} />
                ),
              )}
            </g>

            {/* per-point hit targets */}
            {layout.points.map((p) => (
              <circle
                key={`hit${p.index}`}
                cx={p.x}
                cy={p.y}
                r={Math.max(10, pointRadius + 4)}
                fill="transparent"
                onMouseEnter={() => setHover(p.index)}
              />
            ))}
          </svg>
        )}
        {tooltip && layout && hoverPoint && (
          <div
            className="pointer-events-none absolute top-2 z-docked grid min-w-[8rem] items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl"
            style={{
              left: hoverPoint.x,
              transform:
                hoverPoint.x > layout.plotLeft + layout.plotWidth * 0.6
                  ? "translateX(calc(-100% - 8px))"
                  : "translateX(8px)",
            }}
          >
            {renderTooltip ? (
              renderTooltip(hoverPoint)
            ) : (
              <>
                <div className="font-medium">
                  {`${xAxisLabel ?? xKey}: ${xTickFormatter ? xTickFormatter(hoverPoint.xValue) : hoverPoint.xValue}`}
                </div>
                <div className="grid gap-1.5">
                  <div className="flex w-full items-center gap-2">
                    <span className="h-2.5 w-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: pointColor }} />
                    <span className="text-muted-foreground">{yAxisLabel ?? yKey}</span>
                    <span className="ml-auto font-medium tabular-nums text-foreground">
                      {yTickFormatter ? yTickFormatter(hoverPoint.yValue) : hoverPoint.yValue}
                    </span>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The layout="vertical" renderer: horizontal bars, categories down the
 * left, values along the bottom — recharts' vertical BarChart. Thin shell
 * over computeVerticalLayout, mirroring the horizontal chart's tooltip,
 * legend, grid and enter-animation behaviour.
 */
function VerticalBarsChart(props: CartesianChartProps) {
  const {
    data,
    xKey,
    series,
    className,
    margin,
    valueDomain,
    yTickCount,
    xTickFormatter,
    yTickFormatter,
    fontSize = 12,
    grid = false,
    legend = false,
    tooltip = true,
    tooltipLabelFormatter,
    referenceLines = [],
    animate = true,
    animationDuration = 700,
    hideValueTicks = false,
  } = props;
  const areaRef = useRef<HTMLDivElement>(null);
  const measured = useElementSize(areaRef);
  const size =
    props.width != null && props.height != null
      ? { width: props.width, height: props.height }
      : measured;
  const [hover, setHover] = useState<number | null>(null);
  const progress = useEnterProgress(animate, animationDuration, data);

  const layout = useMemo(
    () =>
      size
        ? computeVerticalLayout({
            data,
            xKey,
            series,
            width: size.width,
            height: size.height,
            margin,
            valueDomain,
            valueTickCount: yTickCount,
            categoryTickFormatter: xTickFormatter,
            valueTickFormatter: yTickFormatter,
            fontSize,
          })
        : null,
    [size, data, xKey, series, margin, valueDomain, yTickCount, xTickFormatter, yTickFormatter, fontSize],
  );

  const onMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!layout || data.length === 0) return;
    const rect = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
    const py = e.clientY - rect.top;
    const idx = Math.floor((py - layout.plotTop) / (layout.bandStep || 1));
    setHover(Math.max(0, Math.min(data.length - 1, idx)));
  };

  const hoverDatum = hover != null ? data[hover] : undefined;
  const tooltipRows =
    layout && hover != null
      ? layout.series
          .filter((s) => !s.def.hideInTooltip)
          .map((s) => ({ s, bar: s.bars.find((b) => b.index === hover) }))
          .filter(({ bar }) => bar && Number.isFinite(bar.value))
      : [];
  // The tooltip sits just past the hovered band's longest bar.
  const tooltipLeft =
    layout && hover != null
      ? Math.min(
          layout.plotRight,
          Math.max(...layout.series.flatMap((s) => s.bars.filter((b) => b.index === hover).map((b) => b.x + b.width)), layout.plotLeft),
        )
      : 0;

  return (
    <div className={cn("flex h-full w-full flex-col", className)}>
      <div ref={areaRef} className="relative min-h-0 flex-1">
        {layout && size && (
          <svg
            width={size.width}
            height={size.height}
            className="block"
            aria-hidden="true"
            focusable="false"
            onMouseMove={onMouseMove}
            onMouseLeave={() => setHover(null)}
          >
            {grid && (
              <g stroke={GRID_STROKE} strokeDasharray="3 3" strokeWidth={1}>
                {layout.valueTicks.map((t) => (
                  <line key={`gv${t.value}`} x1={t.x} x2={t.x} y1={layout.plotTop} y2={layout.plotBottom} />
                ))}
                {layout.categoryTicks.map((t) => (
                  <line key={`gc${t.index}`} x1={layout.plotLeft} x2={layout.plotRight} y1={t.y} y2={t.y} />
                ))}
              </g>
            )}

            {/* axes: value along the bottom, categories down the left */}
            <g>
              <line x1={layout.plotLeft} x2={layout.plotLeft} y1={layout.plotTop} y2={layout.plotBottom} stroke={AXIS_STROKE} />
              {!hideValueTicks && (
                <line x1={layout.plotLeft} x2={layout.plotRight} y1={layout.plotBottom} y2={layout.plotBottom} stroke={AXIS_STROKE} />
              )}
              {!hideValueTicks &&
                layout.valueTicks.map((t) => (
                  <g key={`v${t.value}`}>
                    <line x1={t.x} x2={t.x} y1={layout.plotBottom} y2={layout.plotBottom + 4} stroke={AXIS_STROKE} />
                    <text x={t.x} y={layout.plotBottom + 6} dy="0.9em" textAnchor="middle" fontSize={fontSize} fill={TICK_FILL}>
                      {t.label}
                    </text>
                  </g>
                ))}
              {layout.categoryTicks.map((t) => (
                <g key={`c${t.index}`}>
                  <line x1={layout.plotLeft - 4} x2={layout.plotLeft} y1={t.y} y2={t.y} stroke={AXIS_STROKE} />
                  <text x={layout.plotLeft - 6} y={t.y} dy="0.32em" textAnchor="end" fontSize={fontSize} fill={TICK_FILL}>
                    {t.label}
                  </text>
                </g>
              ))}
            </g>

            {/* reference lines on the value axis */}
            {referenceLines.map((ref, i) => {
              if (ref.x == null || typeof ref.x !== "number") return null;
              const x = layout.valuePixel(ref.x);
              const stroke = ref.stroke ?? AXIS_STROKE;
              const labelFont = ref.labelFontSize ?? fontSize;
              return (
                <g key={`vref${i}`} stroke={stroke} strokeOpacity={ref.strokeOpacity}>
                  <line x1={x} x2={x} y1={layout.plotTop} y2={layout.plotBottom} strokeWidth={ref.strokeWidth ?? 1} strokeDasharray={ref.strokeDasharray} />
                  {ref.label && (
                    <text x={x + 4} y={layout.plotTop + labelFont} fontSize={labelFont} fill={stroke} stroke="none" opacity={ref.labelOpacity}>
                      {ref.label}
                    </text>
                  )}
                </g>
              );
            })}

            {/* hover band */}
            {hover != null && (
              <rect
                x={layout.plotLeft}
                y={layout.bandTop(hover)}
                width={layout.plotWidth}
                height={layout.bandStep}
                fill="hsl(var(--muted))"
                opacity={0.35}
              />
            )}

            {/* bars grow out of the zero line */}
            {layout.series.map((s) =>
              s.bars.map((bar) => {
                const w = bar.width * progress;
                const x = bar.growFrom === "left" ? bar.x : bar.x + bar.width - w;
                return (
                  <rect
                    key={`vbar-${s.def.key}-${bar.index}`}
                    x={x}
                    y={bar.y}
                    width={w}
                    height={bar.height}
                    fill={bar.fill}
                    fillOpacity={s.def.fillOpacity ?? 1}
                  />
                );
              }),
            )}

            {/* bar value labels at the outer end of each bar */}
            {layout.series.map((s) => {
              const vl = s.def.valueLabel;
              if (!vl) return null;
              const opts = typeof vl === "object" ? vl : {};
              const labelFont = opts.fontSize ?? fontSize;
              return s.bars.map((bar) => {
                const positive = bar.growFrom === "left";
                return (
                  <text
                    key={`vvl-${s.def.key}-${bar.index}`}
                    x={positive ? bar.x + bar.width + 4 : bar.x - 4}
                    y={bar.y + bar.height / 2}
                    dy="0.32em"
                    textAnchor={positive ? "start" : "end"}
                    fontSize={labelFont}
                    fill={opts.fill ?? TICK_FILL}
                    className="tabular-nums"
                  >
                    {opts.formatter ? opts.formatter(bar.value) : String(bar.value)}
                  </text>
                );
              });
            })}
          </svg>
        )}
        {tooltip && layout && hover != null && hoverDatum && tooltipRows.length > 0 && (
          <div
            className="pointer-events-none absolute z-docked grid min-w-[8rem] items-start gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl"
            style={{
              top: layout.categoryCenter(hover),
              left: tooltipLeft,
              transform:
                tooltipLeft > layout.plotLeft + layout.plotWidth * 0.6
                  ? "translate(calc(-100% - 8px), -50%)"
                  : "translate(8px, -50%)",
            }}
          >
            <div className="font-medium">
              {tooltipLabelFormatter
                ? tooltipLabelFormatter(hoverDatum[xKey], hoverDatum)
                : xTickFormatter
                  ? xTickFormatter(hoverDatum[xKey], hover)
                  : String(hoverDatum[xKey] ?? "")}
            </div>
            <div className="grid gap-1.5">
              {tooltipRows.map(({ s, bar }) => (
                <div key={s.def.key} className="flex w-full items-center gap-2">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-[2px]" style={{ backgroundColor: bar!.fill }} />
                  <span className="text-muted-foreground">{s.def.label ?? s.def.key}</span>
                  <span className="ml-auto font-medium tabular-nums text-foreground">
                    {s.def.valueFormatter
                      ? s.def.valueFormatter(bar!.value)
                      : Number.isFinite(bar!.value)
                        ? bar!.value.toLocaleString("en-US")
                        : String(bar!.value)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {legend && <ChartLegend series={series} />}
    </div>
  );
}
