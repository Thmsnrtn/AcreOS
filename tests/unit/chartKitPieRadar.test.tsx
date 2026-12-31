// @vitest-environment jsdom
/**
 * BD-7 chart kit, slice 4 — pie + radar renderers and the customer
 * pie/radar migration.
 *
 * The math pins hold the geometry the migration stands on: pie angles in
 * data order (recharts does not sort slices), fractions over the positive
 * total only, zero/missing slices skipped without renumbering the rest,
 * the donut's annular path; radar polygon scaling against the domain
 * (with recharts' fullMark setting the scale when present), missing
 * values pulled to the centre, and the grid ring count.
 *
 * The render tests prove the components draw what the layout computes,
 * and the source contracts pin the six migrated surfaces to the kit:
 * analytics-content, attribution-analytics and portfolio-optimizer pies;
 * land-credit, maps and market-intelligence radars. maps.tsx leaves
 * recharts entirely (its radar was its only chart); the other five keep
 * recharts only for their cartesian charts until that slice lands.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import {
  PieChart,
  RadarChart,
  computePieLayout,
  computeRadarLayout,
} from "../../client/src/components/ui/chart";

// ---------------------------------------------------------------------------
// Pie math
// ---------------------------------------------------------------------------

describe("computePieLayout — angles, fractions, order", () => {
  const base = { dataKey: "v", nameKey: "n", width: 200, height: 200 };

  it("splits the circle in data order, starting at the top, clockwise", () => {
    const layout = computePieLayout({
      ...base,
      data: [
        { n: "a", v: 50 },
        { n: "b", v: 25 },
        { n: "c", v: 25 },
      ],
    });
    expect(layout.total).toBe(100);
    expect(layout.slices.map((s) => s.name)).toEqual(["a", "b", "c"]);
    expect(layout.slices.map((s) => s.fraction)).toEqual([0.5, 0.25, 0.25]);
    expect(layout.slices[0].startAngle).toBeCloseTo(0);
    expect(layout.slices[0].endAngle).toBeCloseTo(Math.PI);
    expect(layout.slices[1].startAngle).toBeCloseTo(Math.PI);
    expect(layout.slices[1].endAngle).toBeCloseTo(Math.PI * 1.5);
    expect(layout.slices[2].endAngle).toBeCloseTo(Math.PI * 2);
  });

  it("does NOT sort slices by value (recharts renders data order)", () => {
    const layout = computePieLayout({
      ...base,
      data: [
        { n: "small", v: 10 },
        { n: "big", v: 90 },
      ],
    });
    expect(layout.slices.map((s) => s.name)).toEqual(["small", "big"]);
    expect(layout.slices[0].fraction).toBeCloseTo(0.1);
    expect(layout.slices[0].endAngle).toBeCloseTo(Math.PI * 0.2);
  });

  it("skips zero, negative, missing and non-numeric values without renumbering", () => {
    const layout = computePieLayout({
      ...base,
      data: [
        { n: "zero", v: 0 },
        { n: "neg", v: -5 },
        { n: "real-a", v: 30 },
        { n: "gap" },
        { n: "junk", v: "n/a" },
        { n: "real-b", v: 70 },
      ],
    });
    expect(layout.total).toBe(100);
    expect(layout.slices.map((s) => s.index)).toEqual([2, 5]);
    expect(layout.slices.map((s) => s.name)).toEqual(["real-a", "real-b"]);
    expect(layout.slices.map((s) => s.fraction)).toEqual([0.3, 0.7]);
    // The surviving slices still tile the whole circle between them.
    expect(layout.slices[0].startAngle).toBeCloseTo(0);
    expect(layout.slices[1].endAngle).toBeCloseTo(Math.PI * 2);
  });

  it("returns no slices when nothing is positive", () => {
    const layout = computePieLayout({
      ...base,
      data: [
        { n: "a", v: 0 },
        { n: "b" },
      ],
    });
    expect(layout.total).toBe(0);
    expect(layout.slices).toEqual([]);
  });

  it("a single slice takes the whole circle", () => {
    const layout = computePieLayout({ ...base, data: [{ n: "only", v: 5 }] });
    expect(layout.slices).toHaveLength(1);
    expect(layout.slices[0].fraction).toBe(1);
    expect(layout.slices[0].endAngle - layout.slices[0].startAngle).toBeCloseTo(Math.PI * 2);
    expect(layout.slices[0].path).toContain("A");
  });

  it("honours per-datum fills and falls back to the palette by data index", () => {
    const layout = computePieLayout({
      ...base,
      data: [
        { n: "a", v: 10, fill: "rgb(1, 2, 3)" },
        { n: "b", v: 10 },
      ],
      colorFor: (d) => (typeof d.fill === "string" ? d.fill : undefined),
    });
    expect(layout.slices[0].color).toBe("rgb(1, 2, 3)");
    expect(layout.slices[1].color).toContain("var(--chart-2");
  });

  it("the donut path is annular (two arcs) where the pie path is a wedge (one)", () => {
    const data = [
      { n: "a", v: 40 },
      { n: "b", v: 60 },
    ];
    const pie = computePieLayout({ ...base, data });
    const donut = computePieLayout({ ...base, data, innerRadius: 40 });
    const arcCount = (p: string) => (p.match(/A/g) ?? []).length;
    expect(arcCount(pie.slices[0].path)).toBe(1);
    expect(arcCount(donut.slices[0].path)).toBe(2);
    expect(donut.innerRadius).toBe(40);
    // Centroid sits between the two radii for the donut.
    const [cx, cy] = donut.slices[1].centroid;
    const r = Math.hypot(cx, cy);
    expect(r).toBeGreaterThan(40);
    expect(r).toBeLessThan(donut.outerRadius);
  });

  it("sweep compresses the whole pie into the swept arc (enter animation)", () => {
    const layout = computePieLayout({
      ...base,
      data: [
        { n: "a", v: 50 },
        { n: "b", v: 50 },
      ],
      sweep: 0.5,
    });
    expect(layout.slices[0].endAngle).toBeCloseTo(Math.PI / 2);
    expect(layout.slices[1].endAngle).toBeCloseTo(Math.PI);
    // Fractions are of the full pie, not of the swept arc.
    expect(layout.slices.map((s) => s.fraction)).toEqual([0.5, 0.5]);
  });

  it("places outside labels on the correct side of the pie", () => {
    const layout = computePieLayout({
      ...base,
      data: [
        { n: "right", v: 25 },
        { n: "bottom", v: 25 },
        { n: "left", v: 25 },
        { n: "top", v: 25 },
      ],
    });
    // First slice's mid-angle is at 45° — the right half.
    expect(layout.slices[0].labelAnchor).toBe("start");
    expect(layout.slices[0].labelPoint[0]).toBeGreaterThan(0);
    // Third slice is centred on the left.
    expect(layout.slices[2].labelAnchor).toBe("end");
    expect(layout.slices[2].labelPoint[0]).toBeLessThan(0);
  });
});

// ---------------------------------------------------------------------------
// Radar math
// ---------------------------------------------------------------------------

describe("computeRadarLayout — polygon scaling", () => {
  const axes4 = [
    { dim: "N", score: 100 },
    { dim: "E", score: 50 },
    { dim: "S", score: 0 },
    { dim: "W", score: 25 },
  ];
  const series = [{ key: "score", label: "Score" }];

  it("puts axis 0 at the top and proceeds clockwise", () => {
    const layout = computeRadarLayout({
      data: axes4,
      axisKey: "dim",
      series,
      width: 200,
      height: 200,
      domain: [0, 100],
      fontSize: 12,
    });
    const [p0, p1, p2, p3] = layout.series[0].points;
    // N at full scale: straight up from centre.
    expect(p0.x).toBeCloseTo(layout.cx);
    expect(p0.y).toBeCloseTo(layout.cy - layout.radius);
    // E at half scale: right, halfway out.
    expect(p1.x).toBeCloseTo(layout.cx + layout.radius / 2);
    expect(p1.y).toBeCloseTo(layout.cy);
    // S at zero: the centre.
    expect(p2.x).toBeCloseTo(layout.cx);
    expect(p2.y).toBeCloseTo(layout.cy);
    // W at quarter scale: left, a quarter out.
    expect(p3.x).toBeCloseTo(layout.cx - layout.radius / 4);
    expect(p3.y).toBeCloseTo(layout.cy);
  });

  it("defaults the domain to the data max", () => {
    const layout = computeRadarLayout({
      data: axes4,
      axisKey: "dim",
      series,
      width: 200,
      height: 200,
    });
    expect(layout.domain).toEqual([0, 100]);
    const layout2 = computeRadarLayout({
      data: [
        { dim: "A", score: 40 },
        { dim: "B", score: 80 },
      ],
      axisKey: "dim",
      series,
      width: 200,
      height: 200,
    });
    expect(layout2.domain).toEqual([0, 80]);
    // The max value touches the outer ring.
    const top = layout2.series[0].points[1];
    expect(Math.hypot(top.x - layout2.cx, top.y - layout2.cy)).toBeCloseTo(layout2.radius);
  });

  it("fullMark sets the scale when it exceeds the values (land-credit)", () => {
    const layout = computeRadarLayout({
      data: [
        { dim: "A", score: 50, fullMark: 200 },
        { dim: "B", score: 100, fullMark: 200 },
      ],
      axisKey: "dim",
      series,
      fullMarkKey: "fullMark",
      width: 200,
      height: 200,
    });
    expect(layout.domain).toEqual([0, 200]);
    const [a, b] = layout.series[0].points;
    expect(Math.hypot(a.x - layout.cx, a.y - layout.cy)).toBeCloseTo(layout.radius * 0.25);
    expect(Math.hypot(b.x - layout.cx, b.y - layout.cy)).toBeCloseTo(layout.radius * 0.5);
  });

  it("pulls missing values to the centre and clamps overshoot to the ring", () => {
    const layout = computeRadarLayout({
      data: [
        { dim: "A" },
        { dim: "B", score: 250 },
        { dim: "C", score: -10 },
      ],
      axisKey: "dim",
      series,
      width: 200,
      height: 200,
      domain: [0, 100],
    });
    const [a, b, c] = layout.series[0].points;
    expect(a.x).toBeCloseTo(layout.cx);
    expect(a.y).toBeCloseTo(layout.cy);
    expect(Math.hypot(b.x - layout.cx, b.y - layout.cy)).toBeCloseTo(layout.radius);
    expect(c.x).toBeCloseTo(layout.cx);
    expect(c.y).toBeCloseTo(layout.cy);
  });

  it("draws `levels` grid rings and labels every axis", () => {
    const layout = computeRadarLayout({
      data: axes4,
      axisKey: "dim",
      series,
      width: 200,
      height: 200,
      levels: 4,
    });
    expect(layout.rings).toHaveLength(4);
    // The outer ring passes through every axis's outer vertex.
    const outer = layout.rings[3].split(" ").map((pair) => pair.split(",").map(Number));
    layout.axes.forEach((axis, i) => {
      expect(outer[i][0]).toBeCloseTo(axis.outerX);
      expect(outer[i][1]).toBeCloseTo(axis.outerY);
    });
    expect(layout.axes.map((a) => a.label)).toEqual(["N", "E", "S", "W"]);
    expect(layout.axes[0].labelAnchor).toBe("middle");
    expect(layout.axes[1].labelAnchor).toBe("start");
    expect(layout.axes[3].labelAnchor).toBe("end");
  });

  it("grow scales the series polygons toward the centre; the grid stays put", () => {
    const grown = computeRadarLayout({
      data: axes4,
      axisKey: "dim",
      series,
      width: 200,
      height: 200,
      domain: [0, 100],
    });
    const half = computeRadarLayout({
      data: axes4,
      axisKey: "dim",
      series,
      width: 200,
      height: 200,
      domain: [0, 100],
      grow: 0.5,
    });
    const fullTop = grown.series[0].points[0];
    const halfTop = half.series[0].points[0];
    expect(halfTop.y).toBeCloseTo(grown.cy - (grown.cy - fullTop.y) / 2);
    expect(half.rings).toEqual(grown.rings);
    expect(half.axes).toEqual(grown.axes);
  });
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("PieChart — rendering contract", () => {
  const data = [
    { source: "Direct", count: 40 },
    { source: "Referral", count: 35 },
    { source: "Ads", count: 25 },
    { source: "Empty", count: 0 },
  ];

  it("renders one path per positive slice, with labels and legend", () => {
    render(
      <PieChart
        data={data}
        dataKey="count"
        nameKey="source"
        width={300}
        height={300}
        animate={false}
        label={(s) => `${s.name}: ${s.value}`}
        legend
      />,
    );
    const paths = container!.querySelectorAll("path");
    expect(paths).toHaveLength(3);
    expect(container!.textContent).toContain("Direct: 40");
    expect(container!.textContent).toContain("Referral: 35");
    // Legend lists the positive slices; the zero slice is not a legend entry.
    expect(container!.textContent).toContain("Ads");
    expect(container!.textContent).not.toContain("Empty");
  });

  it("hovering a slice shows the shared tooltip with its value", () => {
    render(
      <PieChart
        data={data}
        dataKey="count"
        nameKey="source"
        width={300}
        height={300}
        animate={false}
        valueFormatter={(v) => `${v} leads`}
      />,
    );
    const layout = computePieLayout({ data, dataKey: "count", nameKey: "source", width: 300, height: 300 });
    const first = layout.slices[0];
    const path = container!.querySelectorAll("path")[0];
    act(() => {
      path.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: 150 + first.centroid[0],
          clientY: 150 + first.centroid[1],
        }),
      );
    });
    expect(container!.textContent).toContain("40 leads");
  });
});

describe("RadarChart — rendering contract", () => {
  const data = [
    { dimension: "Location", score: 80, fullMark: 100 },
    { dimension: "Physical", score: 60, fullMark: 100 },
    { dimension: "Legal", score: 90, fullMark: 100 },
    { dimension: "Financial", score: 40, fullMark: 100 },
    { dimension: "Environmental", score: 70, fullMark: 100 },
    { dimension: "Market", score: 55, fullMark: 100 },
  ];

  it("renders the series polygon, grid rings and every axis label", () => {
    render(
      <RadarChart
        data={data}
        axisKey="dimension"
        fullMarkKey="fullMark"
        width={300}
        height={220}
        animate={false}
        series={[{ key: "score", label: "Score", valueFormatter: (v) => `${v}/100` }]}
      />,
    );
    const polygons = container!.querySelectorAll("polygon");
    // 5 grid rings + 1 series polygon.
    expect(polygons).toHaveLength(6);
    for (const d of data) expect(container!.textContent).toContain(d.dimension);
  });

  it("hovering near an axis shows the shared tooltip for that axis", () => {
    render(
      <RadarChart
        data={data}
        axisKey="dimension"
        fullMarkKey="fullMark"
        width={300}
        height={220}
        animate={false}
        series={[{ key: "score", label: "Score", valueFormatter: (v) => `${v}/100` }]}
      />,
    );
    const layout = computeRadarLayout({
      data,
      axisKey: "dimension",
      series: [{ key: "score" }],
      width: 300,
      height: 220,
      fullMarkKey: "fullMark",
    });
    const svg = container!.querySelector("svg")!;
    const top = layout.series[0].points[0];
    act(() => {
      svg.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: top.x, clientY: top.y }),
      );
    });
    expect(container!.textContent).toContain("Location");
    expect(container!.textContent).toContain("80/100");
  });
});

// ---------------------------------------------------------------------------
// Source contracts — the migrated surfaces
// ---------------------------------------------------------------------------

describe("BD-7 slice 4 — migrated surface contracts", () => {
  const read = (rel: string) =>
    stripComments(fs.readFileSync(path.resolve(__dirname, "../..", rel), "utf8"));

  it("analytics-content renders its lead-sources pie from the kit", () => {
    const src = read("client/src/components/analytics-content.tsx");
    expect(src).toContain("PieChart as KitPieChart");
    expect(src).toContain('from "@/components/ui/chart"');
    expect(src).not.toContain("RechartsPie");
    expect(src).not.toMatch(/<Pie[\s>]/);
    expect(src).not.toMatch(/<Cell[\s>]/);
    // The accessible data summary on the chart wrapper survives the swap.
    expect(src).toContain("Lead sources pie chart:");
  });

  it("attribution-analytics renders its lead-source pie from the kit", () => {
    const src = read("client/src/components/attribution-analytics.tsx");
    expect(src).toContain('from "@/components/ui/chart"');
    expect(src).not.toMatch(/<Pie[\s>]/);
    expect(src).not.toMatch(/<Cell[\s>]/);
    // 2026-12-30: was "Conversions by channel:". The channel was never recorded
    // on a conversion; the pie is by the lead's source.
    expect(src).toContain("Leads closed by source:");
  });

  it("portfolio-optimizer renders its by-state pie from the kit (bar Cells stay recharts)", () => {
    const src = read("client/src/pages/portfolio-optimizer.tsx");
    expect(src).toContain('from "@/components/ui/chart"');
    expect(src).not.toMatch(/<Pie[\s>]/);
    expect(src).toContain("Portfolio distribution by state");
  });

  it("land-credit renders its dimension radar from the kit", () => {
    const src = read("client/src/pages/land-credit.tsx");
    expect(src).toContain('from "@/components/ui/chart"');
    expect(src).not.toMatch(/<Radar[\s>]/);
    expect(src).not.toContain("PolarGrid");
    expect(src).not.toContain("PolarAngleAxis");
    expect(src).toContain("Six-dimension radar chart:");
  });

  it("maps.tsx is fully off recharts — its radar was its only chart", () => {
    const src = read("client/src/pages/maps.tsx");
    expect(src).not.toMatch(/from\s+["']recharts["']/);
    expect(src).toContain('from "@/components/ui/chart"');
    expect(src).not.toContain("PolarGrid");
    expect(src).toContain("Environmental risk radar across");
  });

  it("market-intelligence renders both radars from the kit (cartesian composed in from slice 3 — fully off recharts)", () => {
    const src = read("client/src/pages/market-intelligence.tsx");
    expect(src).toContain('from "@/components/ui/chart"');
    expect(src).not.toMatch(/<Radar[\s>]/);
    expect(src).not.toContain("PolarGrid");
    expect(src).not.toContain("PolarAngleAxis");
    expect(src).not.toMatch(/from\s+["']recharts["']/);
  });
});
