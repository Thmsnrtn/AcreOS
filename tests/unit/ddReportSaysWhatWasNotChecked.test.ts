/**
 * The due-diligence PDFs follow the checklist's rule: what no source answered
 * is "not checked", never a clean result and never a finding (hunt 2026-12-21,
 * land finding 1). Real generators; the database row and the network are not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const row = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
let printed: string[] = [];
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({
  db: {
    query: { properties: { findFirst: async () => row.current } },
    select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve([row.current]), { limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
  },
}));
vi.mock("../../server/services/parcel", () => ({ lookupParcelByAPN: async () => ({ found: false }) }));
vi.mock("jspdf", () => {
  class FakeDoc {
    text(str: string | string[]) { printed.push(Array.isArray(str) ? str.join(" ") : String(str)); return this; }
    addPage() { return this; } line() { return this; } setDrawColor() { return this; } setFont() { return this; }
    setFontSize() { return this; } setLineWidth() { return this; } setTextColor() { return this; }
    output() { return new ArrayBuffer(8); }
  }
  return { jsPDF: FakeDoc };
});

import { generateFullReport } from "../../server/services/dueDiligenceReportGenerator";
import { generateDueDiligenceReport } from "../../server/services/dueDiligence";

const BASE = { id: 1, organizationId: 9, state: "AZ", county: "Navajo", apn: "104-32-016B", sizeAcres: "40", address: "1 Test Rd", utilities: null };
const fetchSpy = vi.fn();
beforeEach(() => {
  printed = [];
  fetchSpy.mockReset().mockRejectedValue(new Error("ECONNRESET"));
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => vi.unstubAllGlobals());

describe("the full due-diligence PDF", () => {
  it.each([
    ["no coordinates on the parcel", { latitude: null, longitude: null }],
    ["every source unreachable", { latitude: "34.25", longitude: "-110.02" }],
  ])("%s: not assessed, not 'checks are clear'", async (_name, coords) => {
    row.current = { ...BASE, ...coords };
    const r = await generateFullReport(1, 9);
    const text = printed.join("\n");
    expect(printed.length).toBeGreaterThan(20);
    expect(r.summary.riskLevel).toBe("not assessed");
    expect(text).toMatch(/Not checked, no answer from the source: flood zone, wetlands, EPA sites/);
    expect(text).not.toMatch(/Environmental checks are clear|favorable characteristics/);
    expect(text).not.toMatch(/✗ (Flood Zone|Wetlands|EPA)/);
    if (coords.latitude === null) {
      // It used to look up 0,0 instead.
      expect(fetchSpy.mock.calls.map(([u]) => String(u)).filter((u) => /fema|fws\.gov|epa\.gov/.test(u))).toEqual([]);
    }
  }, 180_000);
});

describe("the short due-diligence report", () => {
  it("utilities nobody recorded are not printed as missing utilities", async () => {
    row.current = { ...BASE, latitude: null, longitude: null };
    const { risks } = await generateDueDiligenceReport(9, 1);
    expect(risks.accessIssues.join(" ")).toMatch(/Not checked, nothing on record: electric, water, sewer/);
    expect(risks.accessIssues.join(" ")).not.toMatch(/No electric service|No municipal water|No sewer service/);
  });
  it("a recorded 'no' still is", async () => {
    row.current = { ...BASE, utilities: { electric: false, water: true, sewer: true }, latitude: null, longitude: null };
    const { risks } = await generateDueDiligenceReport(9, 1);
    expect(risks.accessIssues).toContain("No electric service available");
    expect(risks.accessIssues.join(" ")).not.toMatch(/Not checked/);
  });
});
