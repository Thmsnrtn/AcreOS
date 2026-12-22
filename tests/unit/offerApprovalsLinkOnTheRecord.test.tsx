// @vitest-environment jsdom
/**
 * The lead and opportunity detail views link to the offer-approval queue
 * when that record has offers waiting (founder ruling 2026-12-21; no nav
 * entry).
 *
 *   1. the link says how many offers on THIS record wait, and goes to
 *      /team/offer-approvals; it asks for this record's count, by its id;
 *   2. with nothing waiting, or for a member the queue refuses (403), there
 *      is no link at all;
 *   3. both detail pages render it for their own record: the lead page by
 *      the lead's id, the deal page by the deal's property (offers hang off
 *      a lead or a property, not a deal). Checked by parsing the JSX, so a
 *      comment naming the component cannot stand in for rendering it.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OfferApprovalsLink } from "../../client/src/components/offer-approvals-link";

const h = vi.hoisted(() => ({ status: 200, body: { pending: 0 } as unknown, urls: [] as string[] }));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  h.urls = [];
  vi.stubGlobal("fetch", async (url: string) => {
    h.urls.push(String(url));
    return new Response(JSON.stringify(h.body), { status: h.status, headers: { "Content-Type": "application/json" } });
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

async function render(el: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={client}>{el}</QueryClientProvider>);
  });
  for (let i = 0; i < 20 && h.urls.length === 0; i++) await act(async () => new Promise((r) => setTimeout(r, 5)));
  await act(async () => new Promise((r) => setTimeout(r, 20)));
}
const link = () => container.querySelector<HTMLAnchorElement>('[data-testid="link-offer-approvals"]');

describe("the offer-approval link on a record", () => {
  it("says how many offers on this lead wait, and goes to the queue", async () => {
    h.status = 200;
    h.body = { pending: 2 };
    await render(<OfferApprovalsLink leadId={41} />);
    expect(h.urls).toHaveLength(1);
    expect(h.urls[0]).toContain("/api/team-readiness/offer-approvals/pending-for?leadId=41");
    expect(link()?.getAttribute("href")).toBe("/team/offer-approvals");
    expect(link()?.textContent).toContain("2 offers awaiting approval");
  });

  it("asks by property for an opportunity, and reads one offer in the singular", async () => {
    h.status = 200;
    h.body = { pending: 1 };
    await render(<OfferApprovalsLink propertyId={77} />);
    expect(h.urls[0]).toContain("pending-for?propertyId=77");
    expect(link()?.textContent).toContain("1 offer awaiting approval");
  });

  it("shows nothing when nothing on the record waits", async () => {
    h.status = 200;
    h.body = { pending: 0 };
    await render(<OfferApprovalsLink leadId={41} />);
    expect(h.urls).toHaveLength(1);
    expect(link()).toBeNull();
  });

  it("shows nothing to a member the queue refuses", async () => {
    h.status = 403;
    h.body = { error: "FORBIDDEN", message: "This action requires admin or owner privileges." };
    await render(<OfferApprovalsLink leadId={41} />);
    expect(h.urls).toHaveLength(1);
    expect(link()).toBeNull();
  });
});

describe("both detail pages render it for their own record", () => {
  /** Every <OfferApprovalsLink …/> in the file, with the text of each prop. */
  const usages = (rel: string) => {
    const file = path.resolve(__dirname, "../..", rel);
    const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const out: Record<string, string>[] = [];
    const visit = (n: ts.Node) => {
      if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText(sf) === "OfferApprovalsLink") {
        const props: Record<string, string> = {};
        for (const a of n.attributes.properties) {
          if (ts.isJsxAttribute(a) && a.initializer) props[a.name.getText(sf)] = a.initializer.getText(sf);
        }
        out.push(props);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  };

  it("the lead page, by the lead's id", () => {
    expect(usages("client/src/pages/lead-detail.tsx")).toEqual([{ leadId: "{id}" }]);
  });

  it("the deal page, by the deal's property", () => {
    expect(usages("client/src/pages/deal-detail.tsx")).toEqual([{ propertyId: "{dealWithProperty.propertyId}" }]);
  });
});
