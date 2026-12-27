/**
 * OpenStreetMap's licence (ODbL) asks for its credit wherever its data is
 * shown. The maps carry it. The due-diligence PDF named OpenStreetMap as a
 * source without the credit, and the assistant's geocoding tools returned
 * OpenStreetMap addresses with none at all.
 *
 * Every case reads the text a customer or a connected assistant receives, and
 * takes the wording from the licence register so there is one copy of it.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { attributionFor } from "../../server/services/providers/data-licenses";

const CREDIT = "© OpenStreetMap contributors";

const printed = vi.hoisted(() => [] as string[]);

vi.mock("jspdf", () => {
  class FakeDoc {
    text(str: string | string[]) {
      printed.push(Array.isArray(str) ? str.join(" ") : String(str));
      return this;
    }
    addPage() { return this; }
    line() { return this; }
    setDrawColor() { return this; }
    setFont() { return this; }
    setFontSize() { return this; }
    setLineWidth() { return this; }
    setTextColor() { return this; }
    output() { return new ArrayBuffer(8); }
  }
  return { jsPDF: FakeDoc };
});

vi.mock("../../server/db", () => ({
  db: {
    query: {
      properties: {
        // No coordinates: the report then runs no outside lookups.
        findFirst: vi.fn(async () => ({ id: 1, state: "TX", county: "Travis", sizeAcres: "40", address: "1 Test Rd" })),
      },
    },
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenStreetMap is credited where its data is shown", () => {
  it("the licence register holds the credit line", () => {
    expect(attributionFor("OpenStreetMap")).toBe(CREDIT);
  });

  it("the due-diligence PDF prints the credit beside the source", async () => {
    const { generateFullReport } = await import("../../server/services/dueDiligenceReportGenerator");
    await generateFullReport(1, 1);
    const line = printed.find((t) => t.includes("OpenStreetMap"));
    expect(line).toContain("Road access analysis");
    expect(line).toContain(CREDIT);
  }, 120_000);

  it("both geocoding tools return the credit with the address", async () => {
    const { createMcpServer } = await import("../../server/mcp/index");
    const tools = (createMcpServer() as unknown as {
      _registeredTools: Record<string, { handler: (a: unknown, b: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> }>;
    })._registeredTools;

    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(
      String(url).includes("/reverse")
        ? { display_name: "1 Main St", address: {} }
        : [{ display_name: "1 Main St", lat: "30", lon: "-97", address: {} }],
    ))));

    const reverse = await tools.reverse_geocode.handler({ latitude: 30, longitude: -97 }, {});
    const forward = await tools.geocode_address.handler({ address: "1 Main St", country: "US" }, {});
    for (const result of [reverse, forward]) {
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("1 Main St");
      expect(result.content[0].text).toContain(CREDIT);
    }
  }, 120_000);
});
