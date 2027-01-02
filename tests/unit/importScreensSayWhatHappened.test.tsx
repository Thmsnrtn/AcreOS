// @vitest-environment jsdom
/**
 * The import screens show what the import did (2026-12-21): real preview
 * counts, how many rows were skipped and why, a background import's own counts,
 * a way to undo a documents import, and an imported file on its lead.
 *
 * Renders the real components over a fetch double.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }), toast }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));

import { ImportExportManager } from "../../client/src/components/import-export";
import { LeadDocuments } from "../../client/src/components/leads/LeadDocuments";
import DataImportPage from "../../client/src/pages/data-import";
import { queryClient } from "../../client/src/lib/queryClient";

type Reply = { status?: number; body: unknown };
let replies: Record<string, Reply | Reply[]> = {};
const calls: string[] = [];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  replies = { "GET /api/import/leads/columns": { body: { columns: ["firstName", "email"] } } };
  calls.length = 0;
  toast.mockReset();
  queryClient.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${(init?.method ?? "GET").toUpperCase()} ${String(input).split("?")[0]}`;
    calls.push(key);
    const r = replies[key];
    const reply = Array.isArray(r) ? (r.length > 1 ? r.shift()! : r[0]) : r;
    return new Response(JSON.stringify(reply?.body ?? {}), { status: reply?.status ?? 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (el: React.ReactElement) => act(async () => root.render(<QueryClientProvider client={queryClient}>{el}</QueryClientProvider>));
const settle = async (until: () => boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (!until() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  expect(until(), document.body.textContent ?? "").toBe(true);
};
const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");
const click = (el: Element | null | undefined) => act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const button = (name: RegExp) => [...document.querySelectorAll("button")].find((b) => name.test(b.textContent ?? ""));
const pick = (input: HTMLInputElement) =>
  act(async () => {
    Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "list.csv", { type: "text/csv" })] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

const PREVIEW = {
  totalRows: 1200, validRows: 1197, invalidRows: 3, columns: ["Email"], ignoredColumns: [],
  rows: [{ rowNumber: 2, data: { Email: "a@b.test" }, valid: true, errors: [] }, { rowNumber: 1102, data: { Email: "" }, valid: false, errors: ["First name is required"] }],
};
const SKIPPED = [
  { reason: "A lead with this email is already in RangeMeridian", count: 23, rows: [4, 9] },
  { reason: "Asked not to be contacted", count: 1, rows: [30] },
];

async function previewThenImport() {
  await render(<ImportExportManager />);
  await pick(container.querySelector<HTMLInputElement>('input[type="file"]')!);
  await settle(() => !!container.querySelector('[data-testid="import-preview"]'));
}

describe("Settings > Import", () => {
  it("shows the whole file's counts and says the rows below are a part of it", async () => {
    replies["POST /api/import/leads/preview"] = { body: PREVIEW };
    await previewThenImport();
    expect(text()).toMatch(/Total: 1,200 rows.*Valid: 1,197.*Invalid: 3/);
    expect(text()).toContain("The counts cover the whole file.");
    expect(text()).toContain("Row 1102: First name is required");
  });

  it("says how many rows were skipped and why, and refreshes the list it changed", async () => {
    replies["POST /api/import/leads/preview"] = { body: PREVIEW };
    replies["POST /api/import/leads"] = { body: { totalRows: 1200, successCount: 1173, errorCount: 3, errors: [], skipReasons: SKIPPED } };
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await previewThenImport();
    await click(container.querySelector('[data-testid="button-confirm-import"]'));
    await settle(() => !!container.querySelector('[data-testid="import-result"]'));
    expect(text()).toContain("24 rows skipped:");
    expect(text()).toContain("23: A lead with this email is already in RangeMeridian (rows 4, 9 and 21 more)");
    expect(text()).toContain("1: Asked not to be contacted (row 30)");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/leads"] });
  });

  it("waits for a background import and shows its own counts", async () => {
    replies["POST /api/import/leads/preview"] = { body: PREVIEW };
    replies["POST /api/import/leads"] = { status: 202, body: { jobId: 7, status: "queued" } };
    replies["GET /api/import/jobs/7"] = { body: { status: "completed", totalRows: 1200, successCount: 1173, errorCount: 3, errors: [], result: { skipReasons: SKIPPED } } };
    await previewThenImport();
    await click(container.querySelector('[data-testid="button-confirm-import"]'));
    await settle(() => !!container.querySelector('[data-testid="import-result"]'));
    expect(text()).toContain("Success: 1,173");
    expect(text()).toContain("24 rows skipped:");
  });

  it("a background import that stopped part way never says nothing changed", async () => {
    replies["POST /api/import/leads/preview"] = { body: PREVIEW };
    replies["POST /api/import/leads"] = { status: 202, body: { jobId: 7, status: "queued" } };
    replies["GET /api/import/jobs/7"] = { body: { status: "failed", errorMessage: "The import stopped.", totalRows: 1200, successCount: 500, errorCount: 0, errors: [] } };
    await previewThenImport();
    await click(container.querySelector('[data-testid="button-confirm-import"]'));
    await settle(() => toast.mock.calls.length > 0);
    // One toast shows at a time: the app-wide handler's comes first and this one replaces it.
    expect(toast.mock.calls.at(-1)![0].description).toBe("The import stopped. 500 rows were imported before it stopped.");
  });
});

describe("/import", () => {
  const job = (over: object) => ({
    id: 5, kind: "documents", status: "completed", filename: "docs.zip", totalRows: 3, processedRows: 3, successCount: 2, errorCount: 1, duplicatesSkipped: 0,
    errors: [{ row: 3, error: "No property with APN 9" }], createdAt: "2026-12-20T00:00:00Z", ...over,
  });

  it("undoes a documents import after asking, and names the file that was not imported", async () => {
    replies["GET /api/import/jobs"] = [{ body: { jobs: [job({})] } }, { body: { jobs: [job({ result: { undoneAt: "2026-12-21T00:00:00Z" } })] } }];
    replies["POST /api/import/jobs/5/undo"] = { body: { removed: 1, keptOnHold: 1 } };
    await render(<DataImportPage />);
    await settle(() => !!button(/Undo this import/));
    expect(text()).toContain("No property with APN 9");
    await click(button(/Undo this import/));
    expect(calls).not.toContain("POST /api/import/jobs/5/undo");
    await click(document.querySelector('[data-testid="button-confirm-action"]'));
    await settle(() => text().includes("Undone: its files were removed."));
    expect(toast.mock.calls[0][0].description).toBe("1 file removed. 1 kept, because the record is under a legal hold.");
    expect(button(/Undo this import/)).toBeUndefined();
  });

  it("says which rows of a message history were left out, and who had said stop", async () => {
    replies["GET /api/import/jobs"] = { body: { jobs: [job({ kind: "communications", errorCount: 412, result: { optedOut: 2, stopsWithoutPhone: ["jo@x.test"] }, errors: [{ row: 7, error: "The date is empty" }] })] } };
    await render(<DataImportPage />);
    await settle(() => /Row 7: The date is empty/.test(text()));
    expect(text()).toContain("And 411 more.");
    expect(text()).toContain("2 leads had asked you to stop in these texts and are now marked do not contact.");
    expect(text()).toContain("have no working phone number saved, so nothing was marked: jo@x.test. Add their number, then upload this file again.");
  });

  it("says how many more had said stop than the fifty it names", async () => {
    replies["GET /api/import/jobs"] = { body: { jobs: [job({ kind: "communications", errors: [], result: { optedOut: 0, stopsWithoutPhone: ["jo@x.test"], moreStopsWithoutPhone: 1200 } })] } };
    await render(<DataImportPage />);
    await settle(() => text().includes("jo@x.test"));
    expect(text()).toContain("jo@x.test, and 1,200 more, who show here once these are done. Add their number");
  });

  it("offers no undo for a leads import, and says why its rows were skipped", async () => {
    replies["GET /api/import/jobs"] = { body: { jobs: [job({ kind: "leads", errors: [], result: { skipReasons: SKIPPED } })] } };
    await render(<DataImportPage />);
    await settle(() => text().includes("24 rows skipped:"));
    expect(button(/Undo this import/)).toBeUndefined();
  });
});

describe("a lead's imported documents", () => {
  const DOC = { id: "11", fileName: "deed.pdf", byteSize: 10, createdAt: "2026-12-20T12:00:00Z" };

  it("lists each file with its own download", async () => {
    replies["GET /api/leads/7/documents"] = { body: { total: 1, storageAvailable: true, documents: [DOC] } };
    await render(<LeadDocuments leadId={7} />);
    await settle(() => text().includes("deed.pdf"));
    expect(container.querySelector('a[aria-label="Download deed.pdf"]')!.getAttribute("href")).toBe("/api/leads/7/documents/11/download");
  });

  it("shows nothing for none, and an error as an error", async () => {
    replies["GET /api/leads/7/documents"] = { body: { total: 0, storageAvailable: true, documents: [] } };
    await render(<LeadDocuments leadId={7} />);
    await settle(() => calls.length > 0);
    expect(container.textContent).toBe("");
    replies["GET /api/leads/8/documents"] = { status: 500, body: { message: "x" } };
    await render(<LeadDocuments leadId={8} />);
    await settle(() => !!container.querySelector('[data-testid="lead-documents-error"]'), 15_000);
  }, 20_000);
});
