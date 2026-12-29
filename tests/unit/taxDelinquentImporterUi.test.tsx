// @vitest-environment jsdom
/**
 * The tax-delinquent import dialog and list page, rendered for real.
 *
 *   - the file the realdb test imports is turned into exactly the rows it
 *     posts (tests/fixtures/taxDelinquentCountyList.ts), so the two tests are
 *     one chain from upload to list;
 *   - which place each address column describes, over header layouts counties use;
 *   - the result screen accounts for every row: imported, errors, duplicates,
 *     do-not-contact, and leads that cannot be mailed yet;
 *   - on the page, an unknown is shown as unknown and a failed read is an
 *     error, never "0 leads" / "No tax-delinquent leads found".
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { COUNTY_CSV, POSTED_ROWS } from "../fixtures/taxDelinquentCountyList";

const h = vi.hoisted(() => ({
  posts: [] as Array<{ mappedData: Record<string, string>[] }>,
  importReply: {} as Record<string, unknown>,
  list: { status: 200, body: {} as unknown },
}));

// The page's list read goes through the real apiRequest; only the network is faked.
vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (url.startsWith("/api/leads/import/tax-delinquent")) {
    h.posts.push(JSON.parse(String(init?.body)));
    return json(h.importReply);
  }
  if (url.startsWith("/api/tax-delinquent")) return json(h.list.body, h.list.status);
  return json({});
}));
vi.mock("wouter", () => ({
  // 2026-12-22: the page now reads ?state= (countyPageTilesLeadSomewhere.test.tsx covers it).
  useSearch: () => "",
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));

import { TaxDelinquentImporter } from "../../client/src/components/tax-delinquent-importer";
import TaxDelinquentPage from "../../client/src/pages/tax-delinquent";

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  h.posts.length = 0;
  h.importReply = { totalRows: 6, successCount: 4, errorCount: 0, duplicatesSkipped: 1, blanksFilled: 0, suppressedSkipped: 1, withoutMailingAddress: 1, errors: [] };
  h.list = { status: 200, body: { leads: [], total: 0, summary: { total: 0, critical: 0, avgEquityPercent: null, withEquity: 0 } } };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const byId = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function until(what: string, ready: () => unknown) {
  for (let i = 0; i < 100; i++) {
    if (ready()) return;
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  }
  throw new Error(`never happened: ${what}`);
}
const render = (el: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  act(() => root.render(React.createElement(QueryClientProvider, { client }, el)));
};
const click = async (id: string) => act(async () => { byId(id)!.click(); });

async function upload(csv: string) {
  render(<TaxDelinquentImporter open onOpenChange={() => undefined} />);
  const input = byId("input-tax-delinquent-file") as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [new File([csv], "list.csv", { type: "text/csv" })], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await until("the mapping step", () => byId("button-preview-mapping"));
}
const mappedTo = (key: string) => {
  const t = byId(`select-map-${key}`)?.textContent ?? "";
  return t.includes("Not mapped") ? "" : t;
};
async function importIt() {
  await click("button-preview-mapping");
  await until("the preview step", () => byId("button-import-tax-delinquent"));
  await click("button-import-tax-delinquent");
  await until("the result", () => byId("text-import-success-count"));
}

describe("the import dialog", () => {
  it("posts both addresses of every row, exactly as the server test imports them", async () => {
    await upload(COUNTY_CSV);
    await importIt();
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].mappedData).toEqual(POSTED_ROWS);
  });

  it("the result screen accounts for the rows that were not added, and the leads that cannot be mailed", async () => {
    await upload(COUNTY_CSV);
    await importIt();
    expect(byId("text-import-success-count")?.textContent?.trim()).toBe("4");
    expect(byId("text-import-duplicate-count")?.textContent?.trim()).toBe("1");
    expect(byId("text-import-suppressed-count")?.textContent?.trim()).toBe("1");
    expect(document.body.textContent).toMatch(/parcel already in your leads/);
    expect(document.body.textContent).toMatch(/owner asked not to be contacted/);
    expect(byId("text-import-not-mailable")?.textContent).toMatch(/^1 imported lead has no\s+complete mailing address/);
    expect(byId("text-import-blanks-filled")).toBeNull();
  });

  it("a second import of the same list says why it added nothing", async () => {
    h.importReply = { totalRows: 6, successCount: 0, errorCount: 0, duplicatesSkipped: 5, blanksFilled: 2, suppressedSkipped: 1, withoutMailingAddress: 0, errors: [] };
    await upload(COUNTY_CSV);
    await importIt();
    expect(byId("text-import-success-count")?.textContent?.trim()).toBe("0");
    expect(byId("text-import-duplicate-count")?.textContent?.trim()).toBe("5");
    expect(byId("text-import-blanks-filled")?.textContent).toMatch(/^2 leads you already\s+had got blank details filled in from this file\. Nothing already entered was changed\.$/);
    expect(byId("text-import-not-mailable")).toBeNull();
  });

  const LAYOUTS: Array<{ name: string; headers: string; expected: Record<string, string> }> = [
    {
      name: "bare city/state/ZIP after the mailing street are the owner's",
      headers: "Owner Name,Mailing Address,City,State,Zip,Property Address,County",
      expected: { mailing_address: "Mailing Address", mailing_city: "City", mailing_state: "State", mailing_zip: "Zip", property_address: "Property Address", state: "" },
    },
    {
      name: "bare city/state/ZIP after the property street are the property's",
      headers: "Owner Name,Mailing Address,Property Address,City,State,Zip,County",
      expected: { mailing_address: "Mailing Address", mailing_city: "", mailing_zip: "", property_city: "City", state: "State", property_zip: "Zip" },
    },
    {
      name: "a property-only list maps nothing as the owner's",
      headers: "Owner Name,Property Address,City,State,Zip,County",
      expected: { mailing_address: "", mailing_city: "", mailing_state: "", mailing_zip: "", property_address: "Property Address", property_city: "City", state: "State", property_zip: "Zip" },
    },
    {
      name: "a lone bare Address is left for the customer to say whose it is",
      headers: "Owner Name,Address,County,State",
      expected: { mailing_address: "", property_address: "", state: "State" },
    },
    {
      name: "one combined mailing column, and a State beside the county",
      headers: 'Owner Name,Mail Address,"Mail City, State Zip",Situs Address,County,State',
      expected: { mailing_address: "Mail Address", mailing_city_state_zip: "Mail City, State Zip", property_address: "Situs Address", state: "State" },
    },
    {
      name: "a State beside the county with a one-cell mailing address",
      headers: "Owner Name,Property Address,Mailing Address,County,State",
      expected: { mailing_address: "Mailing Address", mailing_state: "", state: "State" },
    },
  ];
  it.each(LAYOUTS)("$name", async ({ headers, expected }) => {
    await upload(`${headers}\n${headers.split(",").map(() => "x").join(",")}`);
    expect(Object.fromEntries(Object.keys(expected).map((k) => [k, mappedTo(k)]))).toEqual(expected);
    expect(byId("text-no-mailing-column") !== null).toBe(expected.mailing_address === "");
  });
});

const LEAD = {
  id: 1, ownerName: "PARK LEE", propertyAddress: "Lot 4 CR 9, TN", county: "Shelby", stateCode: "TN", yearsDelinquent: 4,
  taxOwedCents: 500_000, propertyValueCents: 8_000_000, equityPercent: 94, valueProvenance: "assessed", risk: "critical", score: 71,
};

describe("the tax-delinquent page", () => {
  it("shows the figures the server sent", async () => {
    h.list.body = { leads: [LEAD], total: 1, summary: { total: 1, critical: 1, avgEquityPercent: 94, withEquity: 1 } };
    render(<TaxDelinquentPage />);
    await until("the row", () => document.body.textContent?.includes("PARK LEE"));
    const text = document.body.textContent ?? "";
    expect(text).toContain("$5,000");
    expect(text).toContain("Lot 4 CR 9, TN · Shelby, TN");
    expect(text).toContain("Score: 71");
    expect(byId("tile-total-leads")?.textContent).toBe("1");
    expect(byId("tile-critical")?.textContent).toBe("1");
  });

  it("an unknown is shown as unknown", async () => {
    const unknown = { ...LEAD, propertyAddress: "", county: "", stateCode: "", yearsDelinquent: null, taxOwedCents: null, propertyValueCents: null, equityPercent: null, valueProvenance: "none", risk: null, score: null };
    h.list.body = { leads: [unknown], total: 1, summary: { total: 1, critical: 0, avgEquityPercent: null, withEquity: 0 } };
    render(<TaxDelinquentPage />);
    await until("the row", () => document.body.textContent?.includes("PARK LEE"));
    const text = document.body.textContent ?? "";
    expect(text).toContain("Risk not known");
    expect(text).toContain("Not scored yet");
    expect(text).toContain("No property address on file · county not on file");
    expect(text).not.toMatch(/Score: 0/);
  });

  it("a failed read is an error with a retry, not an empty book of zeros", async () => {
    h.list = { status: 500, body: { error: "INTERNAL", message: "Something went wrong", statusCode: 500 } };
    render(<TaxDelinquentPage />);
    await until("the error", () => document.body.textContent?.includes("Couldn't load delinquent leads"));
    expect(document.body.textContent).not.toContain("No tax-delinquent leads found");
    expect(byId("tile-total-leads")?.textContent).toBe("—");
    expect(byId("tile-critical")?.textContent).toBe("—");
    expect(byId("tile-avg-equity")?.textContent).toBe("—");
  });

  it("an empty answer is still an empty list", async () => {
    render(<TaxDelinquentPage />);
    await until("the empty state", () => document.body.textContent?.includes("No tax-delinquent leads found"));
    expect(byId("tile-total-leads")?.textContent).toBe("0");
  });
});
