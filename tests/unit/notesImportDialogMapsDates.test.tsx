// @vitest-environment jsdom
/**
 * The originated-notes import dialog can map the dates the importer needs.
 *
 * It offered neither required date nor any "where does this loan stand" column,
 * so a file with other header names was refused with no way to fix it on screen.
 * This renders the REAL dialog, gives it a file, and reads what it sends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NotesImportDialog } from "../../client/src/components/notes-import-dialog";

// The persona word needs a signed-in session; nothing here reads it.
vi.mock("../../client/src/hooks/use-persona", () => ({ useTerm: () => "Collateral", usePersona: () => undefined }));

let container: HTMLDivElement;
let root: Root;
const sent: FormData[] = [];
const ALL_IN = { totalRows: 1, successCount: 1, errorCount: 0, errors: [] as Array<{ row: number; error: string }> };
let answer = ALL_IN;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sent.length = 0;
  answer = ALL_IN;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes("/api/import/notes")) {
      sent.push(init!.body as FormData);
      return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(NotesImportDialog, { open: true, onOpenChange: () => undefined })));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const q = <T extends Element>(sel: string) => document.body.querySelector<T>(sel);
async function upload(csv: string | Uint8Array<ArrayBuffer>) {
  await act(async () => q<HTMLButtonElement>('[data-testid="notes-import-intent-originated"]')!.click());
  const input = q<HTMLInputElement>("#notes-csv-input")!;
  Object.defineProperty(input, "files", { value: [new File([csv], "book.csv", { type: "text/csv" })] });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 50));
  });
}
const chosen = (col: string) => q(`[aria-label="RangeMeridian field for ${col}"]`)?.textContent;

async function pressImport() {
  const go = [...document.body.querySelectorAll("button")].find((b) => /^Import\b/.test(b.textContent ?? ""))!;
  await act(async () => {
    go.click();
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe("Import notes — I originated these notes", () => {
  it("detects the dates under a servicer's own header names and sends them mapped", async () => {
    await upload(
      "Borrower Last Name,Note Start Date,First Due Date,Next Due,Paid Thru,Late Fee,Due Day,Property Address\n" +
      "Synth,2024-01-01,2024-02-01,2027-01-01,2026-12-01,25,1,12 Main St",
    );
    expect(chosen("Note Start Date")).toBe("Start Date *");
    expect(chosen("First Due Date")).toBe("First Payment Date *");
    expect(chosen("Next Due")).toBe("Next Payment Date");
    expect(chosen("Paid Thru")).toBe("Paid Through Date");
    // The importer stores neither, so the dialog says so instead of dropping them.
    expect(chosen("Due Day")).toBe("— Skip this column —");
    expect(chosen("Property Address")).toBe("— Skip this column —");
    expect(q('[data-testid="notes-import-seasoned-hint"]')?.textContent).toMatch(/Next Payment Date or Paid Through\s+Date, and Current Balance/);

    await pressImport();
    expect(sent).toHaveLength(1);
    expect(sent[0].get("intent")).toBe("originated");
    expect(JSON.parse(String(sent[0].get("fieldMap")))).toEqual({
      "Borrower Last Name": "borrowerLastName",
      "Note Start Date": "startDate",
      "First Due Date": "firstPaymentDate",
      "Next Due": "nextPaymentDate",
      "Paid Thru": "paidThroughDate",
      "Late Fee": "lateFeeAmount",
    });
  });

  it("reads one Borrower column as the whole name, and says so when nothing came in", async () => {
    answer = { totalRows: 1, successCount: 0, errorCount: 1, errors: [{ row: 2, error: "Start Date is required" }] };
    await upload("Borrower,Original Principal\nJane Synth,20000");
    expect(chosen("Borrower")).toBe("Borrower Full Name (one column)");

    await pressImport();
    expect(JSON.parse(String(sent[0].get("fieldMap")))).toEqual({ Borrower: "borrowerName", "Original Principal": "originalPrincipal" });
    expect(q('[role="alert"]')?.textContent).toContain("No notes were imported");
    expect(document.body.textContent).toContain("Start Date is required");
    expect(document.body.textContent).not.toContain("Import complete");
  });

  // Added 2026-12-28: Excel's "CSV (Comma delimited)" is windows-1252, and the
  // preview cut a quoted name at its comma, which moved every later column.
  it("previews an Excel file with an accented, quoted name as it was typed", async () => {
    const text = 'Borrower Name,Original Principal\n"Peña, José",20000';
    await upload(Uint8Array.from(text, (c) => c.charCodeAt(0)));
    expect(chosen("Borrower Name")).toBe("Borrower Full Name (one column)");
    expect(document.body.textContent).toContain("Peña, José");
    expect(document.body.textContent).toContain("20000");
  });

  it("still says the import is complete when notes came in", async () => {
    await upload("Borrower Name,Original Principal\nJane Synth,20000");
    await pressImport();
    expect(document.body.textContent).toContain("Import complete");
    expect(document.body.textContent).not.toContain("No notes were imported");
  });
});
