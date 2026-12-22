// @vitest-environment jsdom
/**
 * Borrower portal hunt 2026-12-21, finding 3: the lender had nowhere to see
 * which Form 1098s are ready, which are missing what, or to record a
 * borrower's tax id. Through the real panel, served by a stubbed API.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Form1098Panel } from "../../client/src/components/notes/Form1098Panel";

const YEAR = new Date().getFullYear() - 1;
const line = (over: Record<string, unknown>) => ({
  source: "originated", loanId: "1", noteRef: "NOTE-1", borrowerName: "Ana Ruiz", borrowerTaxIdMasked: "•••-••-7635",
  status: "ready", missing: [], missingCodes: [], notRequiredReason: null, box1Cents: 400_000, box2Cents: 10_000_000, issuedAt: null, changedSinceIssued: false, ...over,
});
const MISSING = line({
  loanId: "2", noteRef: "NOTE-2", borrowerName: "Bea Rowe", status: "missing", borrowerTaxIdMasked: null, box1Cents: null, box2Cents: null,
  missingCodes: ["BORROWER_TIN_MISSING", "PROPERTY_SECURING_MORTGAGE_UNKNOWN"], missing: ["the borrower has no taxpayer identification number on file (collect a Form W-9)", "the property is not known"],
});

let root: Root;
let container: HTMLDivElement;
let calls: Array<{ method: string; url: string; body: unknown }>;
let loans: unknown[];
let refusal: null | { status: number; body: unknown };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  calls = [];
  refusal = null;
  loans = [line({}), MISSING];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (refusal) return new Response(JSON.stringify(refusal.body), { status: refusal.status });
    const body = url.startsWith("/api/accounting/1098-batch?") ? { taxYear: YEAR, loans, formPdfs: [{ noteRef: "NOTE-1", pdfBase64: "JVBERg==" }] } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<QueryClientProvider client={new QueryClient()}><Form1098Panel /></QueryClientProvider>));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const at = <T extends HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const press = async (id: string) => { act(() => at<HTMLButtonElement>(id)!.click()); await settle(); };

describe("the lender's Form 1098 list", () => {
  it("asks nothing until the button is pressed, then shows what is ready and what is missing", async () => {
    expect(calls).toEqual([]);
    await press("button-check-1098s");
    expect(calls[0]).toMatchObject({ method: "POST", url: `/api/accounting/1098-batch?taxYear=${YEAR}` });
    expect(at("form-1098-ready-NOTE-1")!.textContent).toContain("Ana Ruiz · Note #1");
    expect(at("form-1098-ready-NOTE-1")!.textContent).toContain("$4,000.00");
    expect(at("link-1098-pdf-NOTE-1")!.getAttribute("href")).toContain("JVBERg==");
    const missing = at("form-1098-missing-NOTE-2")!.textContent!;
    expect(missing).toContain("The borrower has no taxpayer identification number on file");
    expect(missing).toContain("The property is not known");
  });

  it("issues the ready ones and reads the list again; an issued one that has changed asks again", async () => {
    await press("button-check-1098s");
    loans = [line({ issuedAt: "2026-01-20T18:00:00.000Z" }), MISSING];
    await press("button-issue-1098-NOTE-1");
    expect(calls[1]).toMatchObject({ method: "POST", url: "/api/accounting/1098-batch/issue", body: { taxYear: YEAR, noteRefs: ["NOTE-1"] } });
    expect(at("form-1098-issued-NOTE-1")!.textContent).toContain("Issued Jan 20, 2026");
    expect(at("button-issue-all-1098s")).toBeNull();

    loans = [line({ issuedAt: "2026-01-20T18:00:00.000Z", changedSinceIssued: true })];
    await press("button-check-1098s");
    expect(at("form-1098-changed-NOTE-1")!.textContent).toContain("have changed since you issued");
    expect(at("button-issue-1098-NOTE-1")!.textContent).toContain("Issue again");
  });

  it("records a tax id only when it is one, and never leaves it on screen", async () => {
    await press("button-check-1098s");
    const input = at<HTMLInputElement>("input-borrower-tax-id-NOTE-2")!;
    const type = (v: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector(`label[for="${input.id}"]`)!.textContent).toContain("Borrower's tax ID");
    type("41288");
    await press("button-save-tax-id-NOTE-2");
    expect(container.textContent).toContain("SSN must be in the format XXX-XX-XXXX");
    expect(calls).toHaveLength(1);
    type("412887635");
    await press("button-save-tax-id-NOTE-2");
    expect(calls[1]).toEqual({ method: "PUT", url: "/api/accounting/1098-batch/borrower-tax-id", body: { noteId: 2, taxIdType: "SSN", taxId: "412-88-7635" } });
    expect(at<HTMLInputElement>("input-borrower-tax-id-NOTE-2")!.value).toBe("");
    expect(calls[2].url).toContain("1098-batch?");
  });

  it("a refusal is shown as one, with the way to the lender's own tax details when that is it", async () => {
    refusal = { status: 422, body: { error: "tax_identity_missing", message: "Organization 5 has no EIN on file", statusCode: 422 } };
    await press("button-check-1098s");
    expect(at("form-1098-error")!.querySelector("a")!.getAttribute("href")).toBe("/settings/tax-identity");
    refusal = { status: 500, body: { error: "INTERNAL", message: "Something broke", statusCode: 500 } };
    await press("button-check-1098s");
    expect(at("form-1098-error")!.textContent).toContain("Something broke");
    expect(at("form-1098-error")!.querySelector("a")).toBeNull();
  });
});
