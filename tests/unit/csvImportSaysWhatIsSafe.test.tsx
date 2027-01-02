// @vitest-environment jsdom
/**
 * After an import stops part-way, the advice on what to do next is true
 * (2026-12-31). It always said importing the same file again was safe, but only
 * a row with an APN is recognised as already imported: following it doubled
 * every lead that had none.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => [] as { title?: string; description?: string }[]);
vi.mock("@/hooks/use-toast", () => {
  const toast = (t: { title?: string }) => { toasts.push(t); };
  return { toast, useToast: () => ({ toast, toasts: [], dismiss() {} }) };
});

import { CsvImportSheet } from "@/components/leads/CsvImportSheet";
import { CSV_IMPORT_MAX_ROWS_PER_REQUEST as BATCH } from "@shared/leads/csvImportMapping";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const FAULT = { status: 500, body: { error: "INTERNAL", message: "It stopped", statusCode: 500 } };
let stop = FAULT;
let batchesAccepted: number;
const flush = (ms = 40) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const tid = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeEach(async () => {
  toasts.length = 0;
  stop = FAULT;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (!url.endsWith("/api/leads/csv-import")) return reply(200, { id: 1 });
    if (batchesAccepted-- <= 0) return reply(stop.status, stop.body);
    const sent = JSON.parse(String(init?.body)).rows.length;
    return reply(200, { imported: sent, skippedExisting: 0, skippedInvalid: 0, skippedDuplicateInFile: 0, errors: [] });
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })}>
        <CsvImportSheet open onOpenChange={() => {}} onImported={() => {}} />
      </QueryClientProvider>,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

/** A file one row longer than a request holds, so it goes in two; the second fails. */
async function importFile(apnOf: (row: number) => string) {
  const csv = ["First Name,Last Name,APN,State", ...Array.from({ length: BATCH + 1 }, (_, i) => `Pat,Person${i},${apnOf(i)},TX`)].join("\n");
  const input = tid("csv-importer-file") as HTMLInputElement;
  const file = new File([csv], "leads.csv", { type: "text/csv" });
  file.text ??= async () => csv;
  file.arrayBuffer ??= async () => new TextEncoder().encode(csv).buffer as ArrayBuffer;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush(150);
  await act(async () => { tid("csv-importer-submit")!.click(); });
  await flush(150);
  return toasts.at(-1)?.description ?? "";
}

describe("an import that stops part-way", () => {
  it("quotes a refusal as one sentence, without its code", async () => {
    batchesAccepted = 0;
    stop = { status: 400, body: { error: "BAD_REQUEST", message: "Your plan holds 500 leads.", statusCode: 400 } };
    expect(await importFile(() => "")).toMatch(/ were not imported: Your plan holds 500 leads\. Try again\.$/);
  });

  it("doesn't quote an error of ours", async () => {
    batchesAccepted = 0;
    expect(await importFile(() => "")).toMatch(/ were not imported: the request failed\. Try again\.$/);
  });

  it("says the same file is safe to import again when every imported row had an APN", async () => {
    batchesAccepted = 1;
    const said = await importFile((i) => `100-${i}`);
    expect(said).toContain(`Rows 1–${BATCH} were imported`);
    expect(said).toContain("Re-importing the same file is safe");
  });

  it("says to take the imported rows out when some had none, and how many would double", async () => {
    batchesAccepted = 1;
    const said = await importFile((i) => (i < 3 ? "" : `100-${i}`));
    expect(said).not.toContain("is safe");
    expect(said).toContain(`Take rows 1–${BATCH} out of the file`);
    expect(said).toContain("3 of them have no APN, so they would be added twice.");
  });

  it("says only to try again when nothing was imported", async () => {
    batchesAccepted = 0;
    const said = await importFile(() => "");
    expect(said).toMatch(/Try again\.$/);
    expect(said).not.toContain("Take rows");
  });
});
