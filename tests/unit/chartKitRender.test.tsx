// @vitest-environment jsdom
/**
 * BD-7 chart kit — rendering contract, proven on the pilot's shape.
 *
 * finance.tsx (Monthly Cash Flow) is the first surface off recharts. This
 * file pins what the page's chart must keep doing now that the kit renders
 * it: one svg, the brand-stroked area with r2 dots, the prior-year-mean
 * reference line with its label, usd-formatted ticks, and the shared band
 * tooltip naming the series "Cash flow" with the usd value — plus the
 * source contract that finance.tsx and the kit stay recharts-free and the
 * design-system entry repoints at the kit.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { CartesianChart, computeCartesianLayout } from "../../client/src/components/ui/chart";
import { usd } from "../../client/src/lib/format";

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
const MEAN = MONTHS.reduce((s, m) => s + m.amount, 0) / MONTHS.length;

const PILOT_PROPS = {
  data: MONTHS,
  xKey: "month",
  fontSize: 10,
  yTickFormatter: (v: number) => usd(v, { noCents: true }),
  series: [
    {
      key: "amount",
      label: "Cash flow",
      kind: "area" as const,
      color: "var(--acr-brand)",
      fill: "transparent",
      strokeWidth: 1,
      dot: { r: 2, fill: "var(--acr-brand)", strokeWidth: 0 },
      valueFormatter: (v: number) => usd(v),
    },
  ],
  referenceLines: [
    {
      y: MEAN,
      stroke: "currentColor",
      strokeDasharray: "3 3",
      strokeOpacity: 0.3,
      label: `Mean ${usd(MEAN, { noCents: true })}`,
      labelPosition: "right" as const,
      labelFontSize: 10,
      labelOpacity: 0.6,
    },
  ],
};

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

describe("CartesianChart — the finance pilot's rendering contract", () => {
  it("renders one svg with the area, its stroke path and 12 r2 dots", () => {
    render(<CartesianChart {...PILOT_PROPS} width={600} height={192} animate={false} />);
    const svg = container!.querySelector("svg");
    expect(svg).not.toBeNull();
    const paths = Array.from(container!.querySelectorAll("path"));
    expect(paths.some((p) => p.getAttribute("fill") === "transparent")).toBe(true);
    expect(
      paths.some(
        (p) => p.getAttribute("stroke") === "var(--acr-brand)" && p.getAttribute("fill") === "none",
      ),
    ).toBe(true);
    expect(container!.querySelectorAll('circle[r="2"]')).toHaveLength(12);
  });

  it("draws the prior-year-mean reference line with its label", () => {
    render(<CartesianChart {...PILOT_PROPS} width={600} height={192} animate={false} />);
    expect(container!.textContent).toContain(`Mean ${usd(MEAN, { noCents: true })}`);
    const dashed = Array.from(container!.querySelectorAll("line")).filter(
      (l) => l.getAttribute("stroke-dasharray") === "3 3",
    );
    expect(dashed.length).toBeGreaterThanOrEqual(1);
  });

  it("formats the y ticks with the caller's usd formatter", () => {
    render(<CartesianChart {...PILOT_PROPS} width={600} height={192} animate={false} />);
    expect(container!.textContent).toContain(usd(2000, { noCents: true }));
    expect(container!.textContent).toContain(usd(0, { noCents: true }));
  });

  it("with animation off, the reveal clip spans the full plot width", () => {
    render(<CartesianChart {...PILOT_PROPS} width={600} height={192} animate={false} />);
    const layout = computeCartesianLayout({ ...PILOT_PROPS, width: 600, height: 192 });
    const clipRect = container!.querySelector("clipPath rect");
    expect(clipRect).not.toBeNull();
    expect(Number(clipRect!.getAttribute("width"))).toBeCloseTo(layout.plotWidth);
  });

  it("hovering a band shows the shared tooltip: series name + usd value", () => {
    render(<CartesianChart {...PILOT_PROPS} width={600} height={192} animate={false} />);
    const layout = computeCartesianLayout({ ...PILOT_PROPS, width: 600, height: 192 });
    const svg = container!.querySelector("svg")!;
    act(() => {
      svg.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: layout.xCenter(4), clientY: 40 }),
      );
    });
    expect(container!.textContent).toContain("Cash flow");
    expect(container!.textContent).toContain(usd(2100));
    expect(container!.textContent).toContain("May");
  });
});

describe("BD-7 pilot source contract", () => {
  const read = (rel: string) =>
    stripComments(fs.readFileSync(path.resolve(__dirname, "../..", rel), "utf8"));

  it("finance.tsx renders its cash-flow chart from the kit, not recharts", () => {
    const src = read("client/src/pages/finance.tsx");
    expect(src).not.toMatch(/from\s+["']recharts["']/);
    expect(src).toContain("CartesianChart");
    expect(src).toContain('from "@/components/ui/chart"');
    // The accessible data summary on the chart wrapper survives the swap.
    expect(src).toContain('role="img"');
    expect(src).toContain("Monthly cash flow over");
  });

  it("the kit itself is recharts-free and carries no HTML sink", () => {
    const src = read("client/src/components/ui/chart.tsx");
    expect(src).not.toMatch(/from\s+["']recharts["']/);
    expect(src).not.toContain("dangerouslySetInnerHTML");
    expect(src).not.toContain("__html");
  });

  it("the design-system entry repoints at the kit's surface", () => {
    const src = read("design-system/src/index.ts");
    expect(src).toContain('from "@/components/ui/chart"');
    expect(src).toContain("CartesianChart");
    expect(src).not.toContain("ChartContainer");
    expect(src).not.toContain("ChartStyle");
  });
});
