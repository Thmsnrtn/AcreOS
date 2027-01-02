// @vitest-environment jsdom
/**
 * Today's top card says what the account holds. It called every open deal a
 * contract to assign, priced a wholesaler's contracts as "spread", called
 * parcels still being bought "projects in progress", told a note investor with
 * no notes that every note was current, and never mentioned a landlord's rent.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Persona } from "../../shared/models/auth";

vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "wholesaler", useTerm: (k: string) => k, useVocabulary: () => (k: string) => k }));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ open: vi.fn() }) }));
vi.mock("@/components/ui/tooltip", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return { Tooltip: Pass, TooltipTrigger: Pass, TooltipContent: () => null, TooltipProvider: Pass };
});

import { FirstDealCard } from "../../client/src/components/today/FirstDealCard";
import { getTodayLayout, type TodayLedeData } from "../../client/src/components/today/TodayLayout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lede = (persona: Persona, over: Partial<TodayLedeData> = {}) => {
  const Lede = getTodayLayout(persona).Lede!;
  const data = { pendingPayments30: 0, lateCount: 0, openDealsCount: 0, openDealsValue: 0, agreedDealsCount: 0, ...over };
  return renderToStaticMarkup(<Lede data={data} />).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
};

describe("Today's top card", () => {
  it("a wholesaler's open offers are not contracts, and a price is not spread", () => {
    const open = lede("wholesaler", { openDealsCount: 3, openDealsValue: 90_000 });
    expect(open).toContain("3 open deals, none under contract yet");
    expect(open).not.toContain("assign before");
    const agreed = lede("wholesaler", { openDealsCount: 3, openDealsValue: 90_000, agreedDealsCount: 1 });
    expect(agreed).toContain("1 deal under contract");
    expect(open + agreed).not.toMatch(/spread|\$/);
  });

  it("parcels and flips being bought are named as purchases", () => {
    expect(lede("subdivider", { openDealsCount: 2, openDealsValue: 90_000 })).toMatch(/2 parcels you're buying · \$90,000 on the table/);
    expect(lede("fix_flipper", { openDealsCount: 1, openDealsValue: 90_000 })).toMatch(/1 flip you're buying · \$90,000 on the table/);
  });

  it("only an agreed deal is ready to become a note", () => {
    expect(lede("note_originator", { openDealsCount: 2 })).toContain("2 open deals, none agreed yet");
    expect(lede("note_originator", { openDealsCount: 2, agreedDealsCount: 1 })).toContain("1 agreed deal to structure into a note");
  });

  it("a note investor with no notes isn't told every note is current", () => {
    const acquired = { activeNotes: 0, lateCount: 0, undeterminableCount: 0 } as unknown as NonNullable<TodayLedeData["acquired"]>;
    const empty = lede("note_investor", { openNotesCount: 0, acquired });
    expect(empty).toContain("No open notes on your book yet");
    expect(empty).not.toMatch(/current/i);
    for (const held of [{ openNotesCount: 1, acquired }, { openNotesCount: 0, acquired: { ...acquired, activeNotes: 1 } }, { openNotesCount: 0, acquired: null }]) {
      expect(lede("note_investor", held)).not.toContain("No open notes");
    }
  });

  it("a landlord's rent leads once a lease is on file", () => {
    const rent = { activeLeases: 2, sampleLeases: 0, collectedCents: 120_000, billedCents: 240_000, lateCents: 60_000, lateLeases: 1 };
    const late = lede("landlord", { rent, openDealsCount: 4 });
    expect(late).toContain("$1,200 rent in, of $2,400 charged this month");
    expect(late).toContain("$600 late on 1 lease");
    expect(lede("landlord", { rent: { ...rent, lateCents: 0, lateLeases: 0 } })).toContain("No rent is late across 2 active leases.");
    expect(lede("landlord", { rent: { ...rent, billedCents: 0, lateCents: 0 } })).toContain("nothing charged for it yet");
    expect(lede("landlord", { rent: { ...rent, activeLeases: 0 } }), "owed by someone who left").toContain("$600 late");
    for (const none of [null, { ...rent, activeLeases: 0, lateCents: 0 }]) expect(lede("landlord", { rent: none, openDealsCount: 4 })).not.toContain("rent in");
    expect(lede("landlord", { rentUnavailable: true })).toContain("couldn't be read just now");
  });
});

describe("the first-deal card", () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    document.body.innerHTML = "";
    localStorage.clear();
  });
  const draw = async () => {
    const step = { step: "offer", ordinal: 3, totalSteps: 7, title: "Make an offer", detail: "d", cta: { label: "Go", href: "/deals" }, day: 200, withinProgram: false };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: async () => step } } });
    qc.setQueryData(["/api/today/first-deal"], step);
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(<QueryClientProvider client={qc}><FirstDealCard /></QueryClientProvider>));
    return host;
  };

  it("can be put away, and stays away on the next visit", async () => {
    const host = await draw();
    expect(host.textContent).toContain("Make an offer");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="first-deal-put-away"]')!.click());
    expect(host.textContent).toBe("");
    act(() => root?.unmount());
    expect((await draw()).textContent).toBe("");
  });
});
