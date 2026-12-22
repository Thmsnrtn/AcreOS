// @vitest-environment jsdom
/**
 * The lead-dedupe page states the server's cluster and duplicate totals, not
 * the length of the list it renders (DEFECT-0171).
 *
 * The header read "{clusters.length} clusters found · {sum} duplicates ready
 * to merge." over the at-most-100 clusters the route sends. The real page is
 * rendered against a served payload listing 2 clusters out of 106.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

import LeadsDedupePage from "../../client/src/pages/leads-dedupe";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const cluster = (n: number, size: number) => ({
  matchType: "phone",
  matchValue: `30355500${n}`,
  leads: Array.from({ length: size }, (_, k) => ({ id: n * 10 + k, organizationId: 1, firstName: `Owner${n}`, lastName: `Copy${k}`, phone: `30355500${n}` })),
});

async function render(body: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["/api/leads/duplicate-clusters"], body);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <LeadsDedupePage />
      </QueryClientProvider>,
    );
  });
  return container;
}

describe("lead dedupe page totals", () => {
  it("states 106 clusters and 107 duplicates, and says it lists the largest, from a list of 2", async () => {
    const page = await render({ clusters: [cluster(1, 3), cluster(2, 2)], totalClusters: 106, totalDuplicates: 107 });
    expect(page.querySelector('[data-testid="text-dedupe-totals"]')?.textContent).toBe("106 clusters found · 107 duplicates ready to merge.");
    expect(page.querySelector('[data-testid="text-dedupe-scope"]')?.textContent).toBe("Showing the 2 largest. Merge these to see the rest.");
  });

  it("a whole list states its own totals and no scope line", async () => {
    const page = await render({ clusters: [cluster(1, 3), cluster(2, 2)], totalClusters: 2, totalDuplicates: 3 });
    expect(page.querySelector('[data-testid="text-dedupe-totals"]')?.textContent).toBe("2 clusters found · 3 duplicates ready to merge.");
    expect(page.querySelector('[data-testid="text-dedupe-scope"]')).toBeNull();
  });

  it("no clusters reads as the clean empty state", async () => {
    const page = await render({ clusters: [], totalClusters: 0, totalDuplicates: 0 });
    expect(page.textContent).toContain("No duplicates found");
    expect(page.querySelector('[data-testid="text-dedupe-totals"]')).toBeNull();
  });
});
