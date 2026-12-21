// @vitest-environment jsdom
/**
 * The offer-approval page counts the whole queue, not the rows it holds.
 *
 * The server lists pending approvals oldest first up to a cap and says how
 * many more wait (`pendingBeyond`). The page's "Pending (N)" is the queue's
 * size, it says when it shows only the oldest part of it, and it never reads
 * "No offers awaiting approval" while approvals wait. Deciding one still
 * moves it out of the queue at once (the optimistic patch reads the cached
 * `{ data }` list).
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ body: undefined as any, posts: [] as string[] }));

vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn(), usePageMeta: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }), toast: vi.fn() }));
vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import TeamOfferApprovalsPage from "../../client/src/pages/team-offer-approvals";

const approval = (id: number, status: string) => ({
  id, organizationId: 1, offerId: 9000 + id, submittedBy: `agent-${id}`, status,
  reviewerId: status === "pending" ? null : "reviewer", reviewerNotes: null,
  thresholdAmount: "100000", offerAmount: "150000",
  createdAt: "2026-12-01T00:00:00.000Z", decidedAt: status === "pending" ? null : "2026-12-02T00:00:00.000Z",
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (q: string) => ({ matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  h.posts = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      h.posts.push(String(url));
      const id = Number(String(url).match(/offer-approvals\/(\d+)\/decision/)?.[1]);
      h.body = {
        ...h.body,
        approvals: h.body.approvals.map((a: any) => (a.id === id ? { ...a, status: "approved" } : a)),
      };
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify(h.body), { status: 200, headers: { "Content-Type": "application/json" } });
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

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  await act(async () => root.render(<QueryClientProvider client={client}><TeamOfferApprovalsPage /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
}
const el = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("the offer approval page counts the queue", () => {
  it("prints the queue's size and says when it shows only the oldest part", async () => {
    h.body = { approvals: [approval(1, "pending"), approval(2, "pending"), approval(3, "approved")], pendingBeyond: 498 };
    await mount();
    expect(el("offer-approvals-pending-title")?.textContent).toBe("Pending (500)");
    expect(el("offer-approvals-pending-scope")?.textContent).toBe(
      "Showing the 2 oldest of 500 pending approvals. Decide these to see the rest.",
    );
    expect(el("offer-approvals-pending-empty")).toBeNull();
    expect(container.textContent).toContain("#9001");
    expect(container.textContent).toContain("Recently decided (1)");
  });

  it("a queue the page holds whole has no scope line", async () => {
    h.body = { approvals: [approval(1, "pending")], pendingBeyond: 0 };
    await mount();
    expect(el("offer-approvals-pending-title")?.textContent).toBe("Pending (1)");
    expect(el("offer-approvals-pending-scope")).toBeNull();
  });

  it("deciding an approval moves it out of the queue", async () => {
    h.body = { approvals: [approval(1, "pending"), approval(2, "pending")], pendingBeyond: 0 };
    await mount();
    const approve = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Approve"))!;
    await act(async () => { approve.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    expect(h.posts).toEqual(["/api/team-readiness/offer-approvals/1/decision"]);
    expect(el("offer-approvals-pending-title")?.textContent).toBe("Pending (1)");
    expect(container.textContent).toContain("Recently decided (1)");
  });

  it("an empty queue is the caught-up state", async () => {
    h.body = { approvals: [], pendingBeyond: 0 };
    await mount();
    expect(el("offer-approvals-pending-title")?.textContent).toBe("Pending (0)");
    expect(el("offer-approvals-pending-empty")).not.toBeNull();
  });
});
