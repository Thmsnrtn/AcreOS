// @vitest-environment jsdom
/**
 * The Letter's "this week" report states how many support tickets Pax
 * handled without the founder and how many reached the founder — and says
 * "no data yet" for a week with no tickets, never 0%.
 *
 * Mounts the real LetterFounderWeek with the report computeFounderWeek()
 * serves on GET /api/founder/letter/week (built by the real projection and
 * round-tripped through JSON, as the wire carries it) and reads the DOM.
 * (@testing-library/react is not a dependency; mounted via react-dom/client.)
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LetterFounderWeek } from "../../client/src/components/founder/LetterFounderWeek";
import { projectFounderWeek, type FounderWeekFacts } from "../../shared/outcomes/founderWeek";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const ago = (d: number) => new Date(NOW - d * DAY);

function report(over: Partial<FounderWeekFacts>) {
  const facts: FounderWeekFacts = {
    nowMs: NOW,
    asks: [],
    decisions: [],
    sends: [],
    supportEscalations: [],
    appeals: [],
    supportResolved: [],
    supportEscalationCards: [],
    subscriptionEvents: [],
    mrrNow: { cents: 0, payingOrgs: 0, basis: "list_price" },
    mrrSnapshots: [],
    dealsClosed: [],
    notePayments: [],
    ...over,
  };
  return JSON.parse(JSON.stringify(projectFounderWeek(facts)));
}

async function mount(payload: unknown): Promise<HTMLElement | null> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async () => payload } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: qc }, React.createElement(LetterFounderWeek)));
  });
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return container.querySelector('[data-testid="letter-support-handled"]');
}

const pax = (ticketId: number, d: number) => ({ ticketId, resolvedAt: ago(d), resolutionType: "auto_fixed", resolvedBy: "pax" });

describe("support handled without the founder, on the Letter", () => {
  it("states the counts and the share", async () => {
    const block = await mount(
      report({
        supportResolved: [pax(1, 1), pax(2, 1), pax(3, 2), pax(4, 9)],
        supportEscalationCards: [{ sourceTicketId: 7, createdAt: ago(1), status: "pending", resolvedBy: null }],
      }),
    );
    expect(block).not.toBeNull();
    const items = [...block!.querySelectorAll("li")].map((li) => li.textContent);
    expect(items).toEqual([
      "Support tickets this week: Pax resolved 3 tickets without you and 1 ticket reached you (75% handled without you).",
      "Last week: Pax resolved 1 ticket without you and 0 tickets reached you (100% handled without you).",
    ]);
  });

  it("a week with no tickets says \"no data yet\" and prints no percentage", async () => {
    const block = await mount(report({}));
    expect(block).not.toBeNull();
    expect(block!.textContent).toContain("Support tickets this week: no data yet.");
    expect(block!.textContent).toContain("Last week: no data yet.");
    expect(block!.textContent).not.toMatch(/\d+\s*%/);
  });

  it("an unreadable source says \"not measured\" and prints no number", async () => {
    const block = await mount(report({ supportResolved: null }));
    expect(block).not.toBeNull();
    expect(block!.textContent).toContain("not measured");
    expect(block!.textContent!.replace("Support tickets handled without you", "")).not.toMatch(/\d/);
  });
});
