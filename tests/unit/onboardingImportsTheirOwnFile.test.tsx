// @vitest-environment jsdom
/**
 * The setup wizard imports a customer's own lead list, and moves on only when
 * leads are really in (2026-12-21).
 *
 * Its import button had its own uploader. It offered .xlsx and could not
 * read one, knew only exact header names (a county list's "Owner Name" failed
 * every row), and went on to "Your workspace is ready" whatever happened,
 * including "0 imported". It now opens the importer the Leads page uses.
 *
 * 2027-01-02: the button is now offered only to the types whose own list is
 * seller leads, so the wizard here belongs to a land investor.
 *
 * The real wizard and the real importer are rendered; only `fetch` is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import fs from "node:fs";
import path from "node:path";
import OnboardingV2 from "../../client/src/pages/onboarding-v2";
import { queryClient } from "../../client/src/lib/queryClient";
import { AI_DISCLOSURE_VERSION } from "../../client/src/components/onboarding/AiDisclosureDialog";

const ONBOARDING_ASSET: unknown = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../../client/public/onboarding-verticals.json"), "utf8"),
);
// A county list, as counties head them.
const COUNTY_CSV = "Owner Name,Mailing Address,Parcel ID,County,State\nSMITH FAMILY TRUST,1 Elm St,114-20-007,Travis,TX\nJONES MARY,2 Oak St,114-20-008,Travis,TX\n";

type Row = Record<string, string>;
let container: HTMLDivElement;
let root: Root;
let sentRows: Row[];
let steps: Array<{ stepId: number; data?: Record<string, unknown> }>;
let answerImport: (rows: Row[]) => { imported: number; skippedExisting: number };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sentRows = [];
  steps = [];
  answerImport = (rows) => ({ imported: rows.length, skippedExisting: 0 });
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.includes("/api/me/ai-disclosure/status")) return json({ disclosed: true, version: AI_DISCLOSURE_VERSION, at: "2026-11-01T00:00:00Z" });
    if (url.includes("/api/onboarding/status")) return json({ completed: false, currentStep: 1, data: { businessType: "land_flipper" } });
    if (url.includes("/onboarding-verticals.json")) return json(ONBOARDING_ASSET);
    if (url.includes("/api/onboarding/complete-step")) { steps.push(body); return json({}); }
    if (/\/api\/lead-imports\/batches\/\d+\/undo/.test(url)) return json({ removed: sentRows.length, kept: [] });
    if (url.includes("/api/lead-imports/batches")) return json({ id: 9 });
    if (url.includes("/api/leads/csv-import")) {
      sentRows.push(...body.rows);
      return json({ skippedInvalid: 0, skippedDuplicateInFile: 0, skippedSuppressed: 0, errors: [], importBatchId: 9, ...answerImport(body.rows) });
    }
    return json({});
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
async function until(cond: () => unknown, what: string) {
  const deadline = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  }
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 400)); });
const click = (el: HTMLElement | null | undefined) => act(async () => { el!.click(); });
const onDataStep = () => byId("card-load-sample-data") !== null;
const onReadyStep = () => byId("button-finish-onboarding") !== null;

async function importFile(name = "county.csv", text = COUNTY_CSV) {
  await click(button("Import seller leads"));
  await until(() => document.querySelector('input[type="file"]'), "the importer");
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File([text], name, { type: "text/csv" });
  Object.defineProperty(file, "text", { value: async () => text });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await until(() => byId("csv-importer-submit"), "the mapping preview");
  await click(byId("csv-importer-submit"));
  await until(() => byId("csv-importer-close"), "the result");
}

async function mountOnDataStep() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Router hook={memoryLocation({ path: "/onboarding-v2" }).hook}><OnboardingV2 /></Router>
      </QueryClientProvider>,
    );
  });
  await until(onDataStep, "the data step");
}

describe("the setup wizard's own-file import", () => {
  it("reads a county list, and goes on once its leads are in", async () => {
    await mountOnDataStep();
    await importFile();
    expect(sentRows.map((r) => r.ownerName)).toEqual(["SMITH FAMILY TRUST", "JONES MARY"]);
    expect(sentRows[0]).toMatchObject({ address: "1 Elm St", apn: "114-20-007", county: "Travis" });
    await click(byId("csv-importer-close"));
    await until(onReadyStep, "the ready step");
    expect(container.textContent).toContain("Your leads are imported");
    expect(steps).toEqual([{ stepId: 1, data: { dataImported: true, csvImported: true } }]);
  });

  it("stays on the step, and says so, when the file added no leads", async () => {
    answerImport = (rows) => ({ imported: 0, skippedExisting: rows.length });
    await mountOnDataStep();
    await importFile();
    await click(byId("csv-importer-close"));
    await settle();
    expect(onDataStep()).toBe(true);
    expect(onReadyStep()).toBe(false);
    expect(byId("text-csv-import-outcome")!.textContent).toContain("No new leads came in");
    expect(steps).toEqual([]);
    expect(button("Set up data later")).toBeDefined();
  });

  it("stays on the step when the import was undone", async () => {
    await mountOnDataStep();
    await importFile();
    await click(byId("csv-importer-undo-button"));
    await until(() => byId("csv-importer-undo-result"), "the undo");
    await click(byId("csv-importer-close"));
    await settle();
    expect(onDataStep()).toBe(true);
    expect(steps).toEqual([]);
  });

  it("opening the importer and closing it again changes nothing", async () => {
    await mountOnDataStep();
    await click(button("Import seller leads"));
    await until(() => document.querySelector('input[type="file"]'), "the importer");
    await click(button("Close"));
    await settle();
    expect(onDataStep()).toBe(true);
    expect(byId("text-csv-import-outcome")).toBeNull();
    expect(steps).toEqual([]);
  });
});
