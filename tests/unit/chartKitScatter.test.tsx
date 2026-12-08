// @vitest-environment jsdom
/**
 * BD-7 slice 5 — the scatter renderer + the founder-migration kit
 * extensions, pinned.
 *
 * The scatter exists for one surface: the founder Pax calibration plot
 * (predicted vs observed, explicit [0,1] domains and % ticks, a 45°
 * reference segment, payload-sized custom dots, a per-point custom
 * tooltip, animation off). These tests pin the layout core's geometry
 * (domains, explicit ticks, point placement, axis-title bands), the
 * renderer's contract (custom point shape, segment endpoints at the
 * data corners, crosshair + custom tooltip on hover), and the three
 * cartesian/pie extensions the founder surfaces needed: dual value axes
 * (reseller revenue + tenants), hideAxes sparkline geometry (finance
 * steering), the x axis title (provider distribution), and the pie
 * paddingAngle (cost-mix donut). Source contracts close the file: all
 * eight founder surfaces are off recharts and on the kit.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import {
  CartesianChart,
  ScatterChart,
  computeCartesianLayout,
  computePieLayout,
  computeScatterLayout,
  type ScatterPointLayout,
} from "../../client/src/components/ui/chart";

const PCT = (v: number) => `${Math.round(v * 100)}%`;

const CALIBRATION = [
  { label: "50–60%", predicted: 0.55, observed: 0.5, n: 12, radius: 13.86 },
  { label: "60–70%", predicted: 0.65, observed: 0.72, n: 40, radius: 25.3 },
  { label: "90–100%", predicted: 0.95, observed: 0.91, n: 3, radius: 6.93 },
];

describe("computeScatterLayout — domains, ticks, points", () => {
  it("places points on the explicit [0,1] domains, corners exact", () => {
    const layout = computeScatterLayout({
      data: [
        { predicted: 0, observed: 0 },
        { predicted: 1, observed: 1 },
        { predicted: 0.5, observed: 0.25 },
      ],
      xKey: "predicted",
      yKey: "observed",
      width: 600,
      height: 400,
      xDomain: [0, 1],
      yDomain: [0, 1],
    });
    expect(layout.xDomain).toEqual([0, 1]);
    expect(layout.yDomain).toEqual([0, 1]);
    const [origin, corner, mid] = layout.points;
    expect(origin.x).toBeCloseTo(layout.plotLeft, 6);
    expect(origin.y).toBeCloseTo(layout.plotBottom, 6);
    expect(corner.x).toBeCloseTo(layout.plotRight, 6);
    expect(corner.y).toBeCloseTo(layout.plotTop, 6);
    expect(mid.x).toBeCloseTo(layout.plotLeft + layout.plotWidth / 2, 6);
    expect(mid.y).toBeCloseTo(layout.plotBottom - layout.plotHeight / 4, 6);
  });

  it("uses explicit ticks verbatim (the calibration plot's pinned ticks)", () => {
    const layout = computeScatterLayout({
      data: CALIBRATION,
      xKey: "predicted",
      yKey: "observed",
      width: 600,
      height: 400,
      xDomain: [0, 1],
      yDomain: [0, 1],
      xTicks: [0.5, 0.6, 0.7, 0.8, 0.9, 1.0],
      yTicks: [0, 0.2, 0.4, 0.6, 0.8, 1.0],
      xTickFormatter: PCT,
      yTickFormatter: PCT,
    });
    expect(layout.xTicks.map((t) => t.value)).toEqual([0.5, 0.6, 0.7, 0.8, 0.9, 1.0]);
    expect(layout.xTicks.map((t) => t.label)).toEqual(["50%", "60%", "70%", "80%", "90%", "100%"]);
    expect(layout.yTicks.map((t) => t.label)).toEqual(["0%", "20%", "40%", "60%", "80%", "100%"]);
    // Tick pixels sit on the scale: the 100% x tick is the plot's right edge.
    expect(layout.xTicks[5].x).toBeCloseTo(layout.plotRight, 6);
    expect(layout.yTicks[0].y).toBeCloseTo(layout.plotBottom, 6);
  });

  it("auto-domains nice the data extent when no domain is given", () => {
    const layout = computeScatterLayout({
      data: [
        { x: 12, y: 3 },
        { x: 47, y: 9 },
      ],
      xKey: "x",
      yKey: "y",
      width: 400,
      height: 300,
    });
    expect(layout.xDomain[0]).toBeLessThanOrEqual(12);
    expect(layout.xDomain[1]).toBeGreaterThanOrEqual(47);
    for (const p of layout.points) {
      expect(p.x).toBeGreaterThanOrEqual(layout.plotLeft);
      expect(p.x).toBeLessThanOrEqual(layout.plotRight);
      expect(p.y).toBeGreaterThanOrEqual(layout.plotTop);
      expect(p.y).toBeLessThanOrEqual(layout.plotBottom);
    }
  });

  it("skips non-finite points without renumbering the rest", () => {
    const layout = computeScatterLayout({
      data: [
        { x: 0.1, y: 0.2 },
        { x: 0.3, y: null },
        { x: 0.4, y: 0.5 },
      ],
      xKey: "x",
      yKey: "y",
      width: 400,
      height: 300,
      xDomain: [0, 1],
      yDomain: [0, 1],
    });
    expect(layout.points.map((p) => p.index)).toEqual([0, 2]);
  });

  it("reserves bands for the axis titles", () => {
    const base = {
      data: CALIBRATION,
      xKey: "predicted",
      yKey: "observed",
      width: 600,
      height: 400,
      xDomain: [0, 1] as const,
      yDomain: [0, 1] as const,
      fontSize: 11,
    };
    const plain = computeScatterLayout({ ...base });
    const titled = computeScatterLayout({
      ...base,
      xAxisLabel: "Predicted (Pax-stated)",
      yAxisLabel: "Observed (realized accept-rate)",
    });
    // The x title costs plot height; the y title costs left margin, and
    // its centre sits in the outer band, clear of the tick labels.
    expect(titled.plotHeight).toBe(plain.plotHeight - (11 + 8));
    expect(titled.margin.left).toBe(plain.margin.left + (11 + 8));
    expect(titled.yAxisLabelX).toBeGreaterThan(0);
    expect(titled.yAxisLabelX).toBeLessThan(titled.plotLeft - plain.margin.left + 12);
    expect(titled.xAxisLabelY).toBeGreaterThan(titled.plotBottom);
    expect(titled.xAxisLabelY).toBeLessThanOrEqual(400);
  });
});

describe("computePieLayout — paddingAngle (slice-5 extension)", () => {
  it("opens the pinned gap between slices", () => {
    const padded = computePieLayout({
      data: [
        { name: "a", v: 1 },
        { name: "b", v: 1 },
      ],
      dataKey: "v",
      nameKey: "name",
      width: 200,
      height: 200,
      paddingAngle: 2,
    });
    const [a] = padded.slices;
    const pad = (2 * Math.PI) / 180;
    // d3 semantics: the pie layout's angles stay contiguous — the pad is
    // carried on the arc datum and the arc generator insets the DRAWN
    // path by half a pad at each end. So slice a's path starts at
    // pad / 2 from the top, on the outer radius (98 for a 200px box).
    expect(a.startAngle).toBeCloseTo(0, 6);
    expect(a.endAngle).toBeCloseTo(Math.PI, 6);
    const firstPoint = /^M\s*(-?[\d.]+)[ ,](-?[\d.]+)/.exec(a.path);
    expect(firstPoint).not.toBeNull();
    expect(Number(firstPoint![1])).toBeCloseTo(98 * Math.sin(pad / 2), 3);
    expect(Number(firstPoint![2])).toBeCloseTo(-98 * Math.cos(pad / 2), 3);
  });

  it("defaults to no gap", () => {
    const layout = computePieLayout({
      data: [
        { name: "a", v: 1 },
        { name: "b", v: 3 },
      ],
      dataKey: "v",
      nameKey: "name",
      width: 200,
      height: 200,
    });
    expect(layout.slices[0].startAngle).toBeCloseTo(0, 6);
    expect(layout.slices[1].startAngle).toBeCloseTo(layout.slices[0].endAngle, 6);
  });
});

describe("computeCartesianLayout — slice-5 extensions", () => {
  const DUAL = [
    { month: "Jan", revenue: 12000, newTenants: 3 },
    { month: "Feb", revenue: 18500, newTenants: 7 },
    { month: "Mar", revenue: 15000, newTenants: 5 },
  ];

  it("gives axis:'right' series their own scale, domain and ticks", () => {
    const layout = computeCartesianLayout({
      data: DUAL,
      xKey: "month",
      width: 640,
      height: 200,
      series: [
        { key: "revenue", kind: "line" },
        { key: "newTenants", kind: "line", axis: "right" },
      ],
      yTickFormatterRight: (v) => `${v} tenants`,
    });
    expect(layout.yDomainRight).not.toBeNull();
    // The right domain hugs the tenant counts, not the revenue dollars.
    expect(layout.yDomainRight![1]).toBeLessThan(100);
    expect(layout.yDomain[1]).toBeGreaterThan(10000);
    expect(layout.yTicksRight.length).toBeGreaterThan(0);
    expect(layout.yTicksRight[0].label).toContain("tenants");
    // The right margin is reserved for those labels.
    expect(layout.margin.right).toBeGreaterThan(8);
    // A right-scale point's pixel comes off the right scale: the max
    // tenant count sits at its domain top, far above where the left
    // scale would put the value 7.
    const tenants = layout.series[1];
    const feb = tenants.points[1];
    expect(feb.y).toBeCloseTo(layout.yPixelRight(7), 6);
    expect(Math.abs(feb.y - layout.yPixel(7))).toBeGreaterThan(50);
  });

  it("keeps single-axis layouts free of right-axis furniture", () => {
    const layout = computeCartesianLayout({
      data: DUAL,
      xKey: "month",
      width: 640,
      height: 200,
      series: [{ key: "revenue", kind: "line" }],
    });
    expect(layout.yDomainRight).toBeNull();
    expect(layout.yTicksRight).toEqual([]);
    expect(layout.margin.right).toBe(8);
  });

  it("hideAxes drops the tick bands from the geometry (sparkline mode)", () => {
    const base = {
      data: DUAL,
      xKey: "month",
      width: 400,
      height: 96,
      fontSize: 12,
      series: [{ key: "revenue", kind: "line" as const }],
    };
    const axed = computeCartesianLayout({ ...base });
    const bare = computeCartesianLayout({ ...base, hideAxes: true });
    expect(bare.plotHeight).toBe(axed.plotHeight + (12 + 10));
    expect(bare.margin.left).toBe(8);
  });

  it("xAxisLabel reserves its band under the ticks", () => {
    const base = {
      data: DUAL,
      xKey: "month",
      width: 400,
      height: 192,
      fontSize: 10,
      series: [{ key: "revenue", kind: "bar" as const }],
    };
    const plain = computeCartesianLayout({ ...base });
    const titled = computeCartesianLayout({ ...base, xAxisLabel: "bucket (¢)" });
    expect(titled.plotHeight).toBe(plain.plotHeight - (10 + 8));
    expect(titled.xAxisLabel).toBe("bucket (¢)");
    expect(titled.xAxisLabelY).toBeGreaterThan(titled.plotBottom);
    expect(titled.xAxisLabelY).toBeLessThanOrEqual(192);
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
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderCalibrationPoint(point: ScatterPointLayout) {
  const payload = point.datum as unknown as { radius: number };
  return (
    <circle
      data-testid={`cal-dot-${point.index}`}
      cx={point.x}
      cy={point.y}
      r={payload.radius}
      fill="var(--acr-brand)"
    />
  );
}

describe("ScatterChart — rendering contract", () => {
  it("renders custom points, the diagonal segment and the pinned ticks/titles", () => {
    render(
      <ScatterChart
        data={CALIBRATION}
        xKey="predicted"
        yKey="observed"
        width={600}
        height={400}
        fontSize={11}
        grid
        gridStroke="var(--acr-line-soft)"
        xDomain={[0, 1]}
        yDomain={[0, 1]}
        xTicks={[0.5, 0.6, 0.7, 0.8, 0.9, 1.0]}
        yTicks={[0, 0.2, 0.4, 0.6, 0.8, 1.0]}
        xTickFormatter={PCT}
        yTickFormatter={PCT}
        xAxisLabel="Predicted (Pax-stated)"
        yAxisLabel="Observed (realized accept-rate)"
        referenceSegments={[
          { x1: 0, y1: 0, x2: 1, y2: 1, stroke: "var(--acr-line-soft)", strokeWidth: 1.5 },
        ]}
        animate={false}
        renderPoint={renderCalibrationPoint}
        renderTooltip={(p) => <div>{`n = ${String(p.datum.n)}`}</div>}
      />,
    );
    const svg = container!.querySelector("svg");
    expect(svg).not.toBeNull();
    const text = svg!.textContent ?? "";
    for (const label of ["50%", "100%", "0%", "Predicted (Pax-stated)", "Observed (realized accept-rate)"]) {
      expect(text).toContain(label);
    }
    // One custom dot per point, sized by the payload radius.
    const dots = CALIBRATION.map((_, i) => container!.querySelector(`[data-testid="cal-dot-${i}"]`));
    expect(dots.every(Boolean)).toBe(true);
    expect(dots[1]!.getAttribute("r")).toBe("25.3");
    // The diagonal runs plot-corner to plot-corner.
    const layout = computeScatterLayout({
      data: CALIBRATION,
      xKey: "predicted",
      yKey: "observed",
      width: 600,
      height: 400,
      fontSize: 11,
      xDomain: [0, 1],
      yDomain: [0, 1],
      xTicks: [0.5, 0.6, 0.7, 0.8, 0.9, 1.0],
      yTicks: [0, 0.2, 0.4, 0.6, 0.8, 1.0],
      xTickFormatter: PCT,
      yTickFormatter: PCT,
      xAxisLabel: "Predicted (Pax-stated)",
      yAxisLabel: "Observed (realized accept-rate)",
    });
    const segment = [...svg!.querySelectorAll("line")].find(
      (l) => l.getAttribute("stroke") === "var(--acr-line-soft)" && l.getAttribute("stroke-width") === "1.5",
    );
    expect(segment).toBeDefined();
    expect(Number(segment!.getAttribute("x1"))).toBeCloseTo(layout.plotLeft, 4);
    expect(Number(segment!.getAttribute("y1"))).toBeCloseTo(layout.plotBottom, 4);
    expect(Number(segment!.getAttribute("x2"))).toBeCloseTo(layout.plotRight, 4);
    expect(Number(segment!.getAttribute("y2"))).toBeCloseTo(layout.plotTop, 4);
  });

  it("shows the custom tooltip and crosshair on point hover", () => {
    render(
      <ScatterChart
        data={CALIBRATION}
        xKey="predicted"
        yKey="observed"
        width={600}
        height={400}
        xDomain={[0, 1]}
        yDomain={[0, 1]}
        animate={false}
        renderPoint={renderCalibrationPoint}
        renderTooltip={(p) => <div>{`n = ${String(p.datum.n)}`}</div>}
      />,
    );
    const svg = container!.querySelector("svg")!;
    const hits = [...svg.querySelectorAll("circle")].filter(
      (c) => c.getAttribute("fill") === "transparent",
    );
    expect(hits.length).toBe(CALIBRATION.length);
    act(() => {
      hits[1].dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(container!.textContent).toContain("n = 40");
  });
});

describe("CartesianChart — dual-axis rendering", () => {
  it("renders right-hand tick labels with the right formatter", () => {
    render(
      <CartesianChart
        data={[
          { month: "Jan", revenue: 12000, newTenants: 3 },
          { month: "Feb", revenue: 18500, newTenants: 7 },
        ]}
        xKey="month"
        width={640}
        height={200}
        fontSize={11}
        yTickFormatter={(v) => `$${v / 1000}k`}
        yTickFormatterRight={(v) => `${v} tenants`}
        series={[
          { key: "revenue", label: "Revenue", kind: "line", valueFormatter: (v) => `$${v}` },
          { key: "newTenants", label: "New tenants", kind: "line", axis: "right" },
        ]}
      />,
    );
    const text = container!.querySelector("svg")!.textContent ?? "";
    expect(text).toContain("tenants");
    expect(text).toContain("$");
  });
});

// ---------------------------------------------------------------------------
// Source contracts — the eight founder surfaces
// ---------------------------------------------------------------------------

const FOUNDER_SURFACES: Record<string, string> = {
  "client/src/components/dashboard/MRRTrajectory.tsx": "CartesianChart",
  "client/src/components/founder-chat/artifacts/cost_mix_pie.tsx": "PieChart",
  "client/src/components/founder/finance-steering-sections.tsx": "CartesianChart",
  "client/src/pages/founder-trends.tsx": "CartesianChart",
  "client/src/pages/founder/inspector/org.tsx": "CartesianChart",
  "client/src/pages/founder/inspector/provider.tsx": "CartesianChart",
  "client/src/pages/founder/pax-calibration.tsx": "ScatterChart",
  "client/src/pages/reseller-dashboard.tsx": "CartesianChart",
};

describe("founder surfaces — recharts-free, on the kit", () => {
  for (const [file, component] of Object.entries(FOUNDER_SURFACES)) {
    it(`${file} renders ${component} from the kit`, () => {
      const src = stripComments(
        fs.readFileSync(path.resolve(__dirname, "../..", file), "utf8"),
      );
      expect(src).not.toMatch(/from\s+["']recharts["']/);
      expect(src).toContain(`from "@/components/ui/chart"`);
      expect(src).toContain(component);
    });
  }

  it("finance steering uses the kit pie too", () => {
    const src = stripComments(
      fs.readFileSync(
        path.resolve(__dirname, "../../client/src/components/founder/finance-steering-sections.tsx"),
        "utf8",
      ),
    );
    expect(src).toContain("PieChart");
    expect(src).toContain("hideAxes");
    expect(src).toContain("tooltipLabelFor");
  });

  it("pax-calibration keeps its parity anchors", () => {
    const src = stripComments(
      fs.readFileSync(
        path.resolve(__dirname, "../../client/src/pages/founder/pax-calibration.tsx"),
        "utf8",
      ),
    );
    // The plot's defining marks: both axis titles, the pinned tick sets,
    // the 45° segment, animation off, sqrt(n) radii computed in the page.
    expect(src).toContain("Predicted (Pax-stated)");
    expect(src).toContain("Observed (realized accept-rate)");
    expect(src).toContain("[0.5, 0.6, 0.7, 0.8, 0.9, 1.0]");
    expect(src).toContain("[0, 0.2, 0.4, 0.6, 0.8, 1.0]");
    expect(src).toContain("referenceSegments");
    expect(src).toContain("animate={false}");
    expect(src).toContain("Math.sqrt");
    expect(src).toContain("renderCalibrationPoint");
    expect(src).toContain("renderCalibrationTooltip");
  });

  it("reseller keeps both scales (revenue left, tenants right)", () => {
    const src = stripComments(
      fs.readFileSync(
        path.resolve(__dirname, "../../client/src/pages/reseller-dashboard.tsx"),
        "utf8",
      ),
    );
    expect(src).toContain('axis: "right"');
    expect(src).toContain("New tenants");
  });
});
