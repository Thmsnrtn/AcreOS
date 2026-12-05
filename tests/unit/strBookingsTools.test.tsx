// @vitest-environment jsdom
/**
 * The Bookings tab's two newly reachable tools, through their REAL paths:
 *
 *   - Import a CSV → POST /api/properties/:id/reservations/import. The file is
 *     read in the browser, the preview states what was understood and what was
 *     left out BEFORE anything is sent, the posted payload carries integer cents
 *     with blanks omitted (never 0), and the server's report is rendered as
 *     plain sentences — including a count mismatch and a server refusal that
 *     names the line in the operator's file.
 *   - Turnover cleaning → POST …/turnovers/generate + GET …/turnovers, with
 *     Skeleton / EmptyState / QueryErrorState and plain refusal sentences.
 *
 * The real panel, real apiRequest and real query client run; only the network,
 * the property picker and Radix Select (which jsdom cannot drive) are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("../../client/src/components/property-combobox", () => ({
  PropertyCombobox: (p: { onChange: (id: number) => void }) =>
    React.createElement("button", { type: "button", "data-testid": "pick-property", onClick: () => p.onChange(7) }, "pick"),
}));

// Radix Select → a native <select> carrying the trigger's id / aria-label.
vi.mock("../../client/src/components/ui/select", () => {
  const SelectTrigger = (_p: unknown) => null;
  const Select = ({ value, onValueChange, disabled, children }: any) => {
    const kids = React.Children.toArray(children) as any[];
    const trigger = kids.find((c) => c?.type === SelectTrigger);
    return React.createElement(
      "select",
      {
        id: trigger?.props.id,
        "aria-label": trigger?.props["aria-label"],
        value: value ?? "",
        disabled,
        onChange: (e: any) => onValueChange(e.target.value),
      },
      React.createElement("option", { value: "" }, ""),
      ...kids.filter((c) => c?.type !== SelectTrigger),
    );
  };
  return {
    Select,
    SelectTrigger,
    SelectValue: () => null,
    SelectContent: ({ children }: any) => React.createElement(React.Fragment, null, children),
    SelectItem: ({ value, children }: any) => React.createElement("option", { value }, children),
  };
});

import { BookingsPanel } from "../../client/src/components/rentals/bookings-panel";
import { getQueryFn, queryClient } from "../../client/src/lib/queryClient";

const json = (status: number, b: unknown) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

const ROW = {
  id: "r1", propertyId: 7, unitId: null, guestName: "Ana", channel: "airbnb",
  checkIn: "2026-10-01", checkOut: "2026-10-04", nights: 3,
  grossBookingCents: 45000, cleaningFeeCents: null, taxesCents: null, payoutCents: null, status: "booked",
};
const METRICS = {
  metrics: { bookedNights: 0, availableNights: null, occupancyBps: null, roomRevenueCents: 0, adrCents: null, revparCents: null },
  window: { start: "2026-10-01", end: "2026-10-31", nights: 30 }, activeUnitCount: 0, availableUnitNights: null, reservationCount: 0,
};
const line = (key: string, label: string, kind: string, amountCents: number | null) =>
  ({ key, label, kind, amountCents, available: amountCents !== null });

let calls: Array<{ method: string; url: string; body: any }>;
let respond: (method: string, url: string) => Response | Promise<Response>;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls = [];
  Element.prototype.scrollIntoView = vi.fn();
  if (!window.matchMedia) {
    window.matchMedia = (query: string) => ({
      matches: false, media: query, onchange: null, addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    }) as any;
  }
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = String(input);
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
    return respond(method, url);
  }));
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { queryFn: getQueryFn({ on401: "throw" }), retry: false, gcTime: 0, staleTime: 0 },
    mutations: { retry: false },
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const $ = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const byTestId = (id: string) => $(`[data-testid="${id}"]`);
async function click(el: HTMLElement | null) {
  expect(el).not.toBeNull();
  await act(async () => { el!.click(); });
  await flush();
}
async function setValue(el: HTMLElement | null, value: string) {
  expect(el).not.toBeNull();
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
async function mountWithProperty() {
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(BookingsPanel)));
  });
  await click(byTestId("pick-property"));
}
const listCalls = () => calls.filter((c) => c.method === "GET" && c.url === "/api/properties/7/reservations");


const METRICS_EMPTY = {
  metrics: { bookedNights: 0, availableNights: null, occupancyBps: null, roomRevenueCents: 0, adrCents: null, revparCents: null },
  window: { start: "2026-10-01", end: "2026-10-31", nights: 30 }, activeUnitCount: 0, availableUnitNights: null, reservationCount: 0,
};

function base(extra: (method: string, url: string) => Response | Promise<Response> | undefined) {
  respond = (method, url) => {
    const r = extra(method, url);
    if (r) return r;
    if (url === "/api/properties/7/reservations") return json(200, { reservations: [], count: 0 });
    if (url.startsWith("/api/properties/7/str-metrics")) return json(200, METRICS_EMPTY);
    return json(404, { error: "not_found", message: url });
  };
}

async function chooseFile(csv: string, name = "stays.csv") {
  const input = $("#import-file") as HTMLInputElement;
  const file = new File([csv], name, { type: "text/csv" });
  // jsdom's File has no .text(); the component reads the file the way a browser does.
  if (!(file as any).text) (file as any).text = async () => csv;
  await act(async () => {
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

const CSV = [
  "Guest name,Check-in,Check-out,Gross earnings,Cleaning fee,Notes",
  "Ana Ruiz,2026-10-01,2026-10-04,\"$1,050.00\",95,x",
  "Bo Lee,10/10/2026,10/12/2026,400,,y",
  "Cy Dunn,2026-10-20,2026-10-20,100,,z",
].join("\n");

describe("Import a CSV — POST /api/properties/:id/reservations/import", () => {
  it("previews what was understood and left out, posts integer cents with blanks omitted, and reports in plain sentences", async () => {
    base((method, url) => method === "POST" && url === "/api/properties/7/reservations/import"
      ? json(200, { createdCount: 1, duplicateCount: 1, skippedRowCount: 0, skippedRows: [], rowsSubmitted: 2 }) : undefined);
    await mountWithProperty();
    await click(byTestId("button-import-stays"));
    expect(byTestId("import-stays-form")).not.toBeNull();
    expect(calls.some((c) => c.method === "POST"), "nothing is sent on open").toBe(false);

    await setValue($("#import-channel"), "airbnb");
    await chooseFile(CSV);
    expect(byTestId("import-preview-summary")!.textContent).toMatch(/2 stays are ready to import from stays\.csv; 1 row was left out/);
    expect(byTestId("import-problems")!.textContent).toMatch(/Line 4: check-out is not after check-in/);
    expect(byTestId("import-preview")!.textContent).toMatch(/Ignored columns: Notes/);
    expect(calls.some((c) => c.method === "POST"), "choosing a file sends nothing").toBe(false);

    const listsBefore = calls.filter((c) => c.method === "GET" && c.url === "/api/properties/7/reservations").length;
    await click(byTestId("button-import-stays-submit"));
    expect(calls.filter((c) => c.method === "GET" && c.url === "/api/properties/7/reservations").length, "the stays list refreshes after an import").toBeGreaterThan(listsBefore);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toBe("/api/properties/7/reservations/import");
    expect(post?.body).toEqual({
      channel: "airbnb",
      rows: [
        { guestName: "Ana Ruiz", checkIn: "2026-10-01", checkOut: "2026-10-04", grossBookingCents: 105000, cleaningFeeCents: 9500 },
        { guestName: "Bo Lee", checkIn: "2026-10-10", checkOut: "2026-10-12", grossBookingCents: 40000 },
      ],
    });
    const report = byTestId("import-report")!.textContent!;
    expect(report).toMatch(/Imported 1 stay\. 1 was already recorded and left alone\. 0 rows were skipped\./);
    expect(byTestId("import-mismatch")).toBeNull();
  });

  it("a file with no check-out column is refused in a sentence and can never be submitted", async () => {
    base(() => undefined);
    await mountWithProperty();
    await click(byTestId("button-import-stays"));
    await chooseFile("Guest,Arrival\nAna,2026-10-01");
    expect(byTestId("import-missing-columns")!.textContent).toMatch(/couldn't find a check-out column in stays\.csv, so nothing can be imported/);
    expect(byTestId("button-import-stays-submit")).not.toBeNull();
    expect((byTestId("button-import-stays-submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("an empty file is refused in a sentence", async () => {
    base(() => undefined);
    await mountWithProperty();
    await click(byTestId("button-import-stays"));
    await chooseFile("Guest,Check-in,Check-out");
    expect(byTestId("import-read-error")!.textContent).toMatch(/has no stays in it/);
  });

  it("more readable rows than the server accepts is refused before sending", async () => {
    base(() => undefined);
    await mountWithProperty();
    await click(byTestId("button-import-stays"));
    const rows = Array.from({ length: 501 }, (_, i) => `G${i},2026-10-01,2026-10-03`);
    await chooseFile(["Guest,Check-in,Check-out", ...rows].join("\n"));
    expect(byTestId("import-too-many")!.textContent).toMatch(/501 readable stays.*up to 500 at a time/);
    expect((byTestId("button-import-stays-submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("a server counts mismatch is called out, not hidden", async () => {
    base((method) => method === "POST"
      ? json(200, { createdCount: 1, duplicateCount: 0, skippedRowCount: 0, skippedRows: [], rowsSubmitted: 2 }) : undefined);
    await mountWithProperty();
    await click(byTestId("button-import-stays"));
    await chooseFile(CSV);
    await click(byTestId("button-import-stays-submit"));
    expect(byTestId("import-mismatch")!.textContent).toMatch(/counts don't add up \(1 of 2 accounted for\)/);
  });

  it("a server skip is shown with its reason", async () => {
    base((method) => method === "POST"
      ? json(200, { createdCount: 1, duplicateCount: 0, skippedRowCount: 1, skippedRows: [{ row: 2, reason: "invalid_dates", message: "check-out is not after check-in, so no stay was recorded for this row." }], rowsSubmitted: 2 }) : undefined);
    await mountWithProperty();
    await click(byTestId("button-import-stays"));
    await chooseFile(CSV);
    await click(byTestId("button-import-stays-submit"));
    expect(byTestId("import-report")!.textContent).toMatch(/1 row was skipped/);
    expect(byTestId("import-report")!.textContent).toMatch(/Row 2 of what we sent: check-out is not after check-in/);
  });

  it("a server validation refusal names the line in the operator's file, in plain words", async () => {
    base((method) => method === "POST"
      ? json(422, { error: "VALIDATION_FAILED", message: "Some fields need a fix:", statusCode: 422, details: [{ path: ["rows", 1, "checkIn"], message: "Invalid date" }] }) : undefined);
    await mountWithProperty();
    await click(byTestId("button-import-stays"));
    await chooseFile(CSV);
    await click(byTestId("button-import-stays-submit"));
    expect(byTestId("import-refusal")!.textContent).toBe("Line 3 of your file (checkIn) was refused: Invalid date.");
    expect(byTestId("import-report")).toBeNull();
  });

  it("a property-not-found refusal is shown as the server's own sentence", async () => {
    base((method) => method === "POST" ? json(404, { error: "NOT_FOUND", message: "Property not found", statusCode: 404 }) : undefined);
    await mountWithProperty();
    await click(byTestId("button-import-stays"));
    await chooseFile(CSV);
    await click(byTestId("button-import-stays-submit"));
    expect(byTestId("import-refusal")!.textContent).toBe("Property not found.");
  });
});

describe("Turnover cleaning — POST …/turnovers/generate + GET …/turnovers", () => {
  const TASK = { id: "t1", title: "Turnover cleaning — checkout 2026-10-04", status: "open", createdAt: "2026-10-04T00:00:00Z" };

  it("shows a skeleton while loading, then the empty state, and generates for booked + checked-in stays by default", async () => {
    let release!: (r: Response) => void;
    let generated = false;
    base((method, url) => {
      if (method === "GET" && url === "/api/properties/7/turnovers") {
        return generated ? json(200, { turnovers: [TASK], count: 1 }) : new Promise<Response>((r) => { release = r; });
      }
      if (method === "POST" && url === "/api/properties/7/turnovers/generate") {
        generated = true;
        return json(200, { createdCount: 1, existingCount: 2, createdTicketIds: ["t1"], candidateCount: 3 });
      }
      return undefined;
    });
    await mountWithProperty();
    await click(byTestId("button-turnovers"));
    expect($('[data-testid="turnover-panel"] .animate-pulse, [data-testid="turnover-panel"] [class*="skeleton"]')).not.toBeNull();
    await act(async () => { release(json(200, { turnovers: [], count: 0 })); });
    await flush();
    expect(byTestId("turnover-empty")).not.toBeNull();

    const turnoverGets = () => calls.filter((c) => c.method === "GET" && c.url === "/api/properties/7/turnovers").length;
    const before = turnoverGets();
    await click(byTestId("button-generate-turnovers"));
    expect(turnoverGets(), "the task list refreshes after generating").toBeGreaterThan(before);
    const post = calls.find((c) => c.method === "POST");
    expect(post).toEqual({ method: "POST", url: "/api/properties/7/turnovers/generate", body: { statuses: ["booked", "checked_in"] } });
    expect(byTestId("turnover-report")!.textContent).toBe("Created 1 cleaning task; 2 stays already had one.");
    expect(byTestId("turnover-list")!.textContent).toMatch(/Turnover cleaning — checkout 2026-10-04/);
    expect(byTestId("turnover-empty")).toBeNull();
  });

  it("'every stay' sends the route's default (an empty body), and zero candidates is said plainly", async () => {
    base((method, url) => {
      if (method === "GET" && url === "/api/properties/7/turnovers") return json(200, { turnovers: [], count: 0 });
      if (method === "POST") return json(200, { createdCount: 0, existingCount: 0, createdTicketIds: [], candidateCount: 0 });
      return undefined;
    });
    await mountWithProperty();
    await click(byTestId("button-turnovers"));
    await setValue($("#turnover-scope"), "all");
    await click(byTestId("button-generate-turnovers"));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({});
    expect(byTestId("turnover-report")!.textContent).toBe("No stays matched, so no tasks were created.");
  });

  it("a failed list read is a retryable error, never an empty list", async () => {
    base((method, url) => method === "GET" && url === "/api/properties/7/turnovers"
      ? json(500, { error: "internal", message: "boom", statusCode: 500 }) : undefined);
    await mountWithProperty();
    await click(byTestId("button-turnovers"));
    expect(byTestId("turnover-error")).not.toBeNull();
    expect(byTestId("turnover-empty")).toBeNull();
  });

  it("a server refusal on generate is shown as a plain sentence", async () => {
    base((method, url) => {
      if (method === "GET" && url === "/api/properties/7/turnovers") return json(200, { turnovers: [], count: 0 });
      if (method === "POST") return json(404, { error: "NOT_FOUND", message: "Property not found", statusCode: 404 });
      return undefined;
    });
    await mountWithProperty();
    await click(byTestId("button-turnovers"));
    await click(byTestId("button-generate-turnovers"));
    expect(byTestId("turnover-refusal")!.textContent).toBe("Property not found.");
    expect(byTestId("turnover-report")).toBeNull();
  });
});
