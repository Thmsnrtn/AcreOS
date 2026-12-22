// @vitest-environment jsdom
/**
 * The dedupe page asks for the merge's purpose and sends it.
 *
 * POST /api/leads/merge is LEDGERED (founder ruling 2026-12-15, 1(c)): it
 * refuses a merge without a purpose code. A page that never sent one would
 * make every merge a 400, which is the "built but unwired" failure. So this
 * drives the REAL page:
 *   - the confirm button stays disabled until a purpose is chosen;
 *   - nothing is preselected;
 *   - every merge request carries the chosen code;
 *   - cancelling clears the choice, so the next cluster starts unchosen.
 *
 * Radix Select does not open in jsdom, so it is replaced by a native <select>
 * fed by the page's own SelectItems. The values and labels are still the
 * page's (SKIP_TRACE_PURPOSES).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; url: string; body: unknown }>,
}));

vi.mock("@/lib/queryClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../client/src/lib/queryClient")>()),
  apiRequest: vi.fn(async (method: string, url: string, body?: unknown) => {
    h.calls.push({ method, url, body });
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  }),
}));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: React.ReactNode }) => (
    <select data-testid="purpose-native-select" value={value} onChange={(e) => onValueChange(e.target.value)}>
      <option value="">Select a purpose…</option>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
}));

import LeadsDedupePage from "../../client/src/pages/leads-dedupe";

beforeAll(() => {
  (globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});

const CLUSTERS = {
  clusters: [
    {
      matchType: "email",
      matchValue: "ann@example.com",
      leads: [
        { id: 1, firstName: "Ann", lastName: "Owner", status: "new", source: "list", lastContactedAt: null },
        { id: 2, firstName: "Ann", lastName: "Owner", status: "new", source: "import", lastContactedAt: null },
        { id: 3, firstName: "Ann", lastName: "Owner", status: "new", source: "web", lastContactedAt: null },
      ],
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  h.calls.length = 0;
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: () => {
          throw new Error("unexpected fetch");
        },
      },
    },
  });
  qc.setQueryData(["/api/leads/duplicate-clusters"], CLUSTERS);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <LeadsDedupePage />
      </QueryClientProvider>,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

const byText = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text || b.textContent?.includes(text));
const confirmButton = () => document.querySelector<HTMLButtonElement>('[data-testid="button-confirm-action"]');
const purposeSelect = () => document.querySelector<HTMLSelectElement>('[data-testid="purpose-native-select"]');

async function openDialog() {
  const review = byText("Review merge");
  expect(review, "the cluster's merge button").toBeTruthy();
  await act(async () => review!.click());
}
async function choose(value: string) {
  const sel = purposeSelect()!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    setter.call(sel, value);
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("the dedupe merge asks for its purpose", () => {
  it("the confirm button is disabled until a purpose is chosen, and none is preselected", async () => {
    await openDialog();
    expect(document.querySelector('[data-testid="dedupe-merge-purpose"]')).toBeTruthy();
    expect(purposeSelect()!.value).toBe("");
    expect(confirmButton()!.disabled).toBe(true);
    await choose("account_review");
    expect(confirmButton()!.disabled).toBe(false);
  });

  it("every merge request carries the chosen purpose code", async () => {
    await openDialog();
    await choose("legitimate_business_need");
    await act(async () => confirmButton()!.click());
    const merges = h.calls.filter((c) => c.url === "/api/leads/merge");
    expect(merges).toHaveLength(2);
    for (const m of merges) {
      expect(m.method).toBe("POST");
      expect(m.body).toMatchObject({ primaryId: 1, purposeCode: "legitimate_business_need" });
    }
    expect(merges.map((m) => (m.body as { duplicateId: number }).duplicateId).sort()).toEqual([2, 3]);
  });

  it("cancelling clears the choice, so the next merge starts unchosen", async () => {
    await openDialog();
    await choose("collection");
    const cancel = document.querySelector<HTMLButtonElement>('[data-testid="button-confirm-cancel"]')!;
    await act(async () => cancel.click());
    expect(h.calls.filter((c) => c.url === "/api/leads/merge")).toHaveLength(0);
    await openDialog();
    expect(purposeSelect()!.value).toBe("");
    expect(confirmButton()!.disabled).toBe(true);
  });
});
