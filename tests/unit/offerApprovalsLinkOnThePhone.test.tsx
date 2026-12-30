// @vitest-environment jsdom
/**
 * The phone's lead view links to the offer-approval queue too (founder
 * ruling 2026-12-21: the queue is reached from the record, never the nav).
 *
 * `/leads/:id` renders one of TWO layouts: the desktop body, or
 * `MobileLeadDetail` on a phone. The ruling's link was placed in the desktop
 * body only, so on a phone a lead with offers held for approval said
 * nothing about them. The population here is both layouts:
 *
 *   1. the lead route still chooses between exactly these two layouts;
 *   2. the phone layout, rendered for real, shows the link for THIS lead
 *      (asked by the lead's own id) when offers wait, and goes to the queue;
 *   3. with nothing waiting it shows no link, and the lead still renders.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ pending: 0, urls: [] as string[] }));

vi.mock("@/hooks/use-leads", () => ({
  useLead: (id: number) => ({
    data: { id, firstName: "Ada", lastName: "Quill", status: "new", score: 40, phone: null, email: null },
    isLoading: false,
    error: null,
    refetch: () => undefined,
  }),
  useUpdateLead: () => ({ mutate: () => undefined, mutateAsync: async () => undefined, isPending: false }),
}));

import { MobileLeadDetail } from "../../client/src/components/mobile/MobileLeadDetail";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  h.urls = [];
  vi.stubGlobal("fetch", async (url: string) => {
    h.urls.push(String(url));
    const body = String(url).includes("/offer-approvals/pending-for") ? { pending: h.pending } : String(url).endsWith("/photos") ? { photos: [] } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderPhone(leadId: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MobileLeadDetail leadId={leadId} />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && !h.urls.some((u) => u.includes("pending-for")); i++) {
    await act(async () => new Promise((r) => setTimeout(r, 5)));
  }
  await act(async () => new Promise((r) => setTimeout(r, 20)));
}
const link = () => container.querySelector<HTMLAnchorElement>('[data-testid="link-offer-approvals"]');

describe("the lead route has two layouts", () => {
  it("chooses between the desktop body and the phone layout", () => {
    const file = path.resolve(__dirname, "../../client/src/pages/lead-detail.tsx");
    const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const tags: string[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) tags.push(n.tagName.getText(sf));
      ts.forEachChild(n, visit);
    };
    visit(sf);
    // The desktop body carries its own link (offerApprovalsLinkOnTheRecord);
    // the phone layout is the other half of the population.
    expect(tags).toContain("MobileLeadDetail");
    expect(tags).toContain("OfferApprovalsLink");
  });
});

describe("the phone's lead view", () => {
  it("links to the queue when offers on this lead wait, asking by the lead's id", async () => {
    h.pending = 3;
    await renderPhone(41);
    expect(container.querySelector('[data-testid="mobile-lead-detail"]')).not.toBeNull();
    expect(h.urls.filter((u) => u.includes("pending-for"))).toEqual([
      expect.stringContaining("/api/team-readiness/offer-approvals/pending-for?leadId=41"),
    ]);
    expect(link()?.getAttribute("href")).toBe("/team/offer-approvals");
    expect(link()?.textContent).toContain("3 offers awaiting approval");
  });

  it("shows no link when nothing on the lead waits, and the lead still renders", async () => {
    h.pending = 0;
    await renderPhone(41);
    expect(container.querySelector('[data-testid="mobile-lead-detail"]')).not.toBeNull();
    expect(h.urls.some((u) => u.includes("pending-for?leadId=41"))).toBe(true);
    expect(link()).toBeNull();
  });
});
