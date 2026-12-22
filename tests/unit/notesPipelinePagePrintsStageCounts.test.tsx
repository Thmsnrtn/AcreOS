// @vitest-environment jsdom
/**
 * The Note acquisition pipeline prints the server's stage counts, not a tally
 * of the cards it holds (at most the 200 most recently updated). A stage whose
 * rows are all older than the cards still shows its count, says how many of
 * them are shown, and does not claim "None"; a terminal stage holding only
 * older rows is not hidden as empty.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ body: undefined as unknown }));

vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn(), usePageMeta: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import NotesPipelinePage from "../../client/src/pages/notes-pipeline";

const card = (id: string, stage: string) => ({
  id, stage, payerName: `Payer ${id}`, propertyAddress: null, proposedFaceValueCents: null,
  proposedAcquisitionPriceCents: null, bpoValueCents: null, sourcedFrom: null,
  createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z",
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (q: string) => ({ matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(h.body), { status: 200, headers: { "Content-Type": "application/json" } }));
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
  await act(async () => root.render(<QueryClientProvider client={client}><NotesPipelinePage /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
}
const el = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const count = (stage: string) => el(`stage-count-${stage}`)?.firstChild?.textContent?.trim();

describe("the note acquisition pipeline prints the book's stage counts", () => {
  it("counts come from the server, and a short stage says so", async () => {
    h.body = {
      acquisitions: [card("d1", "diligence"), card("d2", "diligence")],
      stageCounts: { sourcing: 3187, diligence: 2, passed: 41 },
      total: 3230,
    };
    await mount();
    expect(count("sourcing")).toBe("3187");
    expect(count("diligence")).toBe("2");
    expect(el("stage-shown-sourcing")?.textContent).toBe("Showing the 0 most recently updated of 3187.");
    expect(el("stage-shown-diligence")).toBeNull();
    // A terminal stage with only older rows is shown, with its count.
    expect(count("passed")).toBe("41");
    // A terminal stage the book does not hold stays hidden.
    expect(el("stage-count-on_book")).toBeNull();
    // A stage that has rows never says "None".
    const sourcingSection = el("stage-count-sourcing")!.closest("div")!.parentElement!;
    expect(sourcingSection.textContent).not.toContain("None");
    expect(el("acquisition-row-d1")).not.toBeNull();
  });

  it("a book whose rows are all older than the cards is not the empty state", async () => {
    h.body = { acquisitions: [], stageCounts: { passed: 5 }, total: 5 };
    await mount();
    expect(container.textContent).not.toContain("No acquisitions in flight");
    expect(count("passed")).toBe("5");
  });

  it("an empty book is the empty state", async () => {
    h.body = { acquisitions: [], stageCounts: {}, total: 0 };
    await mount();
    expect(container.textContent).toContain("No acquisitions in flight");
  });
});
