// @vitest-environment jsdom
/**
 * A failed action's pop-up reads as sentences.
 *
 * `ApiError` starts its message with the status, about 380 screens hand that
 * message to a pop-up, and some add ". Your inputs are kept." after it. So a
 * refused offer read "400: There is no price to work from… then try again..
 * No credit charged." The words are tidied where the pop-up is drawn, which is
 * the one place all of them pass through. Real toaster, real pages.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React, { act } from "react";
import ts from "typescript";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/hooks/use-provider-status", () => ({ useProviderStatus: () => ({ isAvailable: () => true, known: true, failed: false }) }));

import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { stripComments } from "../helpers/stripComments";
import { Toaster } from "../../client/src/components/ui/toaster";
import { AIOfferGenerator } from "../../client/src/components/ai-offer-generator";
import { InlineError } from "../../client/src/components/inline-error";
import { InspectionForm } from "../../client/src/components/rentals/inspection-form";
import { SafeBulkDeleteDialog } from "../../client/src/components/safe-bulk-delete-dialog";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { toast } from "../../client/src/hooks/use-toast";
import { popUpText } from "../../client/src/lib/error-utils";
import { ApiError, queryClient } from "../../client/src/lib/queryClient";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const NO_PRICE = "There is no price to work from: no comparable sales were found. Add one on the property, then try again.";
let root: Root;
let box: HTMLDivElement;
let reply: () => { status: number; body: unknown };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { status, body } = init?.method === "POST" ? reply() : { status: 200, body: [] };
    return new Response(JSON.stringify(body), { status });
  }));
  queryClient.clear();
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); });
const show = (el: React.ReactElement) =>
  act(async () => root.render(<QueryClientProvider client={queryClient}><TooltipProvider>{el}<Toaster /></TooltipProvider></QueryClientProvider>));
const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const LAND = { id: 7, county: "Navajo", state: "AZ", sizeAcres: "10", latitude: "34", longitude: "-109" } as React.ComponentProps<typeof AIOfferGenerator>["property"];

describe("a pop-up reads as sentences", () => {
  it("a refused offer: no code in front, one full stop", async () => {
    reply = () => ({ status: 400, body: { error: "BAD_REQUEST", message: NO_PRICE, statusCode: 400 } });
    await show(<AIOfferGenerator property={LAND} />);
    await act(async () => at("button-generate-offers")!.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Couldn't generate offer suggestions"));
    expect(document.body.textContent).toContain(`${NO_PRICE} No credit charged.`);
    expect(document.body.textContent).not.toMatch(/400|\.\./);
  });

  it.each([
    ["comparable_sales", "From comparable sales nearby"],
    ["saved_market_value", "The market value saved on this property. No usable comparable sales were found."],
    ["county_assessment", "The county's assessed value plus 10%. No usable comparable sales were found."],
  ])("a worked-out offer says its value is from %s", async (marketValueSource, words) => {
    reply = () => ({ status: 200, body: {
      success: true, estimatedMarketValue: 44000, marketValueSource, suggestions: [], aiReasoning: "",
      marketAnalysis: { averagePricePerAcre: 0, medianPricePerAcre: 0, comparablesCount: 0, marketTrend: "unknown" },
      propertyScore: { totalScore: 0, grade: "N/A", factors: [] },
    } });
    await show(<AIOfferGenerator property={LAND} />);
    await act(async () => at("button-generate-offers")!.click());
    await vi.waitFor(() => expect(at("text-value-source")?.textContent).toBe(words));
    expect(at("text-estimated-value")!.textContent).toContain("44,000");
  });

  it("the title is tidied too, and a drawn description is left alone", async () => {
    await show(<></>);
    await act(async () => { toast({ title: "409: Already sent", description: <b>400: as drawn</b> }); });
    expect(document.body.textContent).toContain("Already sent");
    expect(document.body.textContent).not.toContain("409");
    expect(document.body.textContent).toContain("400: as drawn");
  });

  it.each([
    ["400: Name is required", "Name is required"],
    ["503: Down for a moment.. Try again.", "Down for a moment. Try again."],
    ["Really?. Nothing was changed.", "Really? Nothing was changed."],
    ["Stopped!.", "Stopped!"],
    ["Working on it... almost there", "Working on it... almost there"],
    ["Loading...", "Loading..."],
    ["250: acres is a lot", "250: acres is a lot"],
    ["Merged 2 of 3. 409: This lead changed.", "Merged 2 of 3. This lead changed."],
    ["412 letters were sent.", "412 letters were sent."],
    ["Lot 400: sold", "Lot 400: sold"],
    ["400: ", "400: "],
    ["See file..name", "See file..name"],
  ])("%s → %s", (raw, shown) => expect(popUpText(raw)).toBe(shown));

  /** Every `{…error.message…}` drawn as text on a page, by file. */
  const DRAWN_AS_IS: Record<string, string> = {
    "components/comps-analysis.tsx": "throws the server's sentence itself, no code",
    "components/error-boundary.tsx": "shown to developers only",
    "components/finance/NoteBorrowerSettings.tsx": "NoteUpdateRefused holds the server's sentence, no code",
    "components/leads/CsvImportSheet.tsx": "a row's own problem, not an error",
    "components/notes/NoteTapeImport.tsx": "a row's own problem, not an error",
    "components/parcels/buildability-screen.tsx": "throws the server's sentence itself, no code",
    "components/parcels/subdivision-decision-desk.tsx": "throws the server's sentence itself, no code",
    "components/query-error-state.tsx": "shown to developers only",
    "components/settings/download-data-section.tsx": "throws the server's sentence itself, no code",
    "components/tax/OwnerMailingAddress.tsx": "reads an ApiError's body first",
    "components/tax/UpdateCertificateStatus.tsx": "reads an ApiError's body first",
    "pages/auction-worksheet.tsx": "a row's own problem, not an error",
    "pages/help/kb-article.tsx": "read to tell a missing article, never shown",
    "pages/notes-tax-readiness.tsx": "the report's own list of problems",
  };
  it("a customer page draws an error's own message only where it carries no code", () => {
    const found = new Set<string>();
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "founder") walk(p); continue; }
        if (!e.name.endsWith(".tsx") || e.name.startsWith("founder-")) continue;
        const src = readFileSync(p, "utf8");
        if (!src.includes(".message")) continue;
        const file = ts.createSourceFile(p, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        const inText = (n: ts.Node): void => {
          if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n) || ts.isFunctionLike(n)) return;
          if (ts.isPropertyAccessExpression(n) && n.name.text === "message") {
            const of = n.expression.getText(file);
            if (/err|\be\b/i.test(of) && !/\bbody\b|errors\b/.test(of)) found.add(p.replace("client/src/", ""));
          }
          ts.forEachChild(n, inText);
        };
        const visit = (n: ts.Node): void => {
          if (ts.isJsxExpression(n) && n.expression && (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent))) inText(n.expression);
          ts.forEachChild(n, visit);
        };
        visit(file);
      }
    };
    walk("client/src");
    expect([...found].sort()).toEqual(Object.keys(DRAWN_AS_IS).sort());
  });

  it("nothing but the toaster draws a pop-up's words", () => {
    const readers: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && /<ToastDescription\b|\{[^}]*\btoasts\b[^}]*\}\s*=\s*useToast\(/.test(stripComments(readFileSync(p, "utf8")))) readers.push(p);
      }
    };
    walk("client/src");
    expect(readers).toEqual(["client/src/components/ui/toaster.tsx"]);
  });
});

describe("where the message is on the page itself", () => {
  it("a list that didn't load", async () => {
    await show(<InlineError message="503: The list is resting." testId="list-error" />);
    expect(at("list-error")!.textContent).toBe("The list is resting.");
  });

  it("a bulk delete whose preview was refused", async () => {
    reply = () => ({ status: 400, body: { error: "BAD_REQUEST", message: "Choose fewer leads.", statusCode: 400 } });
    await show(<SafeBulkDeleteDialog open onOpenChange={() => undefined} selectedIds={[1, 2]} />);
    await vi.waitFor(() => expect([...document.querySelectorAll("[role=alert]")].map((el) => el.textContent))
      .toContain("Couldn't load the preview. Choose fewer leads. No leads have been deleted."));
  });

  it("an inspection that was refused", async () => {
    await show(<InspectionForm saving={false} submitLabel="Save" onSubmit={() => undefined} onCancel={() => undefined}
      error={new ApiError(400, "That date hasn't come yet.", { error: "BAD_REQUEST", message: "That date hasn't come yet.", statusCode: 400 })} />);
    expect(at("inspection-error")!.textContent).toBe("That date hasn't come yet.");
  });
});
