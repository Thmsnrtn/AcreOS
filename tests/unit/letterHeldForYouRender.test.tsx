// @vitest-environment jsdom
/**
 * What the system held for the founder is VISIBLE while the founder looks.
 *
 * Every /api/founder/* request passes requireClerkMFA, which records an
 * `mfa.pass` audit row for the founder BEFORE the handler runs, and
 * founderAway.awayStatus() reads that row as the freshest activity. So any
 * founder surface always receives `away: false`. The Decisions door shipped
 * its "held for you" banner gated on `data.away.away`, which therefore could
 * never render: cards held while the founder was gone stayed invisible on
 * their return. These mount the real components with the payload a founder
 * request actually gets (away: false, cards still held) and read the DOM.
 * (@testing-library/react is not a dependency; mounted via react-dom/client.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { LetterHeldForYou } from "../../client/src/components/founder/LetterHeldForYou";
import { DecisionDefaultsSection } from "../../client/src/components/founder/DecisionDefaultsSection";
import { computeAwayStatus, type HeldForFounder } from "../../shared/decisions/awayPosture";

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

const NOW = Date.parse("2026-12-18T12:00:00Z");
/** What a founder request sees: activity seconds ago (its own mfa.pass row). */
const PRESENT = computeAwayStatus({ route: new Date(NOW - 1000) }, 3, NOW);
const HELD: HeldForFounder = {
  count: 2,
  items: [
    { id: 11, itemType: "lead_followup", recommendedActionLabel: "Send the follow-up", heldAt: "2026-12-16T09:00:00Z", heldBy: "autonomous_executor", reason: "away" },
    { id: 12, itemType: "price_change", recommendedActionLabel: "Lower to $40k", heldAt: "2026-12-17T09:00:00Z", heldBy: "decision_default_apply", reason: "away" },
  ],
};

async function mount(element: React.ReactElement, payloadFor: (key: string) => unknown): Promise<string> {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }: { queryKey: QueryKey }) => payloadFor(String(queryKey[0])),
      },
    },
  });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: qc }, element));
  });
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return container.textContent ?? "";
}

describe("the founder is present (away: false) and cards are still held", () => {
  it("precondition: a founder request reads as not away", () => {
    expect(PRESENT.away).toBe(false);
  });

  it("the Letter lists them", async () => {
    const text = await mount(React.createElement(LetterHeldForYou), () => ({ away: PRESENT, held: HELD }));
    expect(text).toContain("2 decisions are held for you");
    expect(text).toContain("Lead followup — Send the follow-up (held 2026-12-16)");
    expect(text).toContain("Price change — Lower to $40k (held 2026-12-17)");
    expect(text).not.toContain("You've been away");
  });

  it("the Decisions door shows its held banner and queue", async () => {
    const text = await mount(React.createElement(DecisionDefaultsSection), () => ({ classes: [], away: PRESENT, held: HELD }));
    expect(container.querySelector('[data-testid="away-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="held-queue"]')?.querySelectorAll("li").length).toBe(2);
    expect(text).toContain("2 decisions are held for you");
  });
});

describe("honest edges", () => {
  it("a failed held read is not measured, never 'nothing held' (Letter)", async () => {
    const text = await mount(React.createElement(LetterHeldForYou), () => ({ away: PRESENT, held: null }));
    expect(text).toContain("Held for you: not measured");
    expect(text).not.toContain("Nothing is held");
  });

  it("a failed held read raises the Decisions banner as not measured", async () => {
    const text = await mount(React.createElement(DecisionDefaultsSection), () => ({ classes: [], away: PRESENT, held: null }));
    expect(container.querySelector('[data-testid="away-banner"]')).not.toBeNull();
    expect(text).toContain("not measured");
  });

  it("nothing held: the Letter says so in one line and the Decisions door shows no banner", async () => {
    const empty: HeldForFounder = { count: 0, items: [] };
    const letter = await mount(React.createElement(LetterHeldForYou), () => ({ away: PRESENT, held: empty }));
    expect(letter).toContain("Nothing is held for you.");
    act(() => root.unmount());
    root = createRoot(container);
    await mount(React.createElement(DecisionDefaultsSection), () => ({ classes: [], away: PRESENT, held: empty }));
    expect(container.querySelector('[data-testid="away-banner"]')).toBeNull();
  });
});
