// @vitest-environment jsdom
/**
 * A phone at a live auction offers EVERY lot, once (2026-12-21). SYNTHETIC.
 *
 * The defect: a recorded tap set the lot to won or lost, the worksheet
 * refetched, the lot left the list — and the card moved on by an index into
 * that shrinking list, so B was skipped after A and D after C. Five lots,
 * three seen, then "you've worked through all 2 listings".
 *
 * courthouseBidDiscipline.test.tsx passes a static `listings` prop, so it
 * could not see it. Here the real worksheet page runs against a small fake
 * server that changes the acted lot's status, and every tap refetches.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { deriveMaxBid, type MaxBidRecord, type RightsStackInput } from "@shared/tax/maxBid";

const h = vi.hoisted(() => ({ mobile: true }));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => ({ isMobile: h.mobile }),
  useIsTablet: () => ({ isTablet: false }),
}));
vi.mock("@/components/page-shell", async () => {
  const react = await import("react");
  return { PageShell: ({ children }: { children: React.ReactNode }) => react.createElement("div", null, children) };
});
// AnimatePresence holds the old card until an exit animation jsdom never
// finishes; without it the card on screen is the lot the component is on.
vi.mock("framer-motion", async (original) => ({
  ...(await original<typeof import("framer-motion")>()),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
}));

import AuctionWorksheetPage from "../../client/src/pages/auction-worksheet";
import CourthouseModePage from "../../client/src/pages/courthouse-mode";
import { queryClient } from "../../client/src/lib/queryClient";
import { Toaster } from "../../client/src/components/ui/toaster";
import { toast } from "../../client/src/hooks/use-toast";

const golden = JSON.parse(readFileSync(path.join(__dirname, "../../shared/tax/golden/max-bid-golden.json"), "utf8")) as { cases: Array<{ input: RightsStackInput }> };
const derived = deriveMaxBid(golden.cases[0].input);
if (derived.status !== "derived") throw new Error("golden case A must derive");
const BASIS: MaxBidRecord = { input: golden.cases[0].input, maxBidCents: derived.maxBidCents, leavesNothing: false, lines: derived.lines, recordedAt: "2026-10-29T00:00:00.000Z", recordedByUserId: "u" };

type Lot = Record<string, unknown> & { id: number; status: string };
const lot = (id: number, extra: Record<string, unknown> = {}): Lot => ({
  id, apn: `LOT-${id}`, county: "Synth", state: "TX", address: null, minimumBid: "500.00", assessedValue: null, marketValue: null,
  acreage: null, status: "available", maxBidCents: null, walkAwayAboveCents: null, walkAwayCondition: null, partnerSplit: null,
  acquisitionSource: "auction", notes: null, maxBidBasis: null, discard: null, winningBid: null, ...extra,
});

let lots: Lot[];
/** "record" answers 201 and changes the lot; "queue" is the service worker's 202. */
let bidLogMode: "record" | "queue";
let worksheetDown: boolean;
/** Reads that answer 500. */
let broken: RegExp | null;
let sales: unknown[];
let wonCertificate: (body: any) => { status: number; body: unknown };
let wonHandoff: Record<string, unknown>;
let posts: Array<{ url: string; body: any }>;
let worksheetReads: number;
let host: HTMLDivElement;
let root: Root;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.mobile = true;
  lots = [1, 2, 3, 4, 5].map((i) => lot(i));
  bidLogMode = "record";
  worksheetDown = false;
  broken = null;
  sales = [];
  wonHandoff = { status: "created", certificateId: "c", redemptionDeadline: "2029-01-05", deadlineSource: "derived_preliminary", deadlineBasis: "b", citation: null, attorneyReviewed: false, caveat: "c" };
  wonCertificate = () => ({ status: 500, body: { message: "not stubbed" } });
  posts = [];
  worksheetReads = 0;
  Element.prototype.scrollIntoView = vi.fn();
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as never;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && broken?.test(url)) return json(500, { message: "down" });
    if (url.startsWith("/api/tax-researcher/auction-worksheet")) {
      worksheetReads++;
      return worksheetDown ? json(403, { message: "down" }) : json(200, { listings: lots.map((l) => ({ ...l })) });
    }
    if (method === "POST") {
      const body = JSON.parse(String(init!.body));
      posts.push({ url, body });
      const id = Number(url.match(/listings\/(\d+)\//)![1]);
      if (url.endsWith("/won-certificate")) {
        const r = wonCertificate(body);
        if (r.status < 300) lots = lots.map((l) => (l.id === id ? { ...l, hasCertificate: true } : l));
        return json(r.status, r.body);
      }
      if (bidLogMode === "queue") return json(202, { offline: true, queued: true });
      const won = body.action === "won";
      const acted = {
        ...lots.find((l) => l.id === id)!,
        status: won ? "won" : "lost",
        ...(won ? { winningBid: String(body.amountCents / 100), hasCertificate: wonHandoff.status === "created" } : {}),
      };
      // The lots tie on minimum bid, so an updated row may come back last.
      lots = [...lots.filter((l) => l.id !== id), acted];
      return json(201, { entry: { id: "e" }, certificate: won ? wonHandoff : null });
    }
    if (url.includes("/session-budget")) return json(200, { auctionId: 7, budgetCents: null, committedCents: 0, winsWithUnknownAmount: 0, wonCount: 0, remainingCents: null, overBudget: false, remainingIsUpperBound: false, moneyCustody: "none" });
    if (url === "/api/tax-researcher/auctions") return json(200, { auctions: sales, isEmpty: sales.length === 0 });
    if (url.includes("/bid-log")) return json(200, { entries: [] });
    if (url.startsWith("/api/tax-watches")) return json(200, { watches: [] });
    return json(404, { message: `not stubbed: ${url}` });
  }));
  window.history.pushState({}, "", "/auction-worksheet?auctionId=7");
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  act(() => { onlineManager.setOnline(true); });
  queryClient.clear();
  vi.unstubAllGlobals();
});

const flush = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function mount(page: React.ComponentType = AuctionWorksheetPage) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(page))); });
  await flush();
}
const q = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const click = async (el: HTMLElement | null) => { expect(el).not.toBeNull(); await act(async () => { el!.click(); }); await flush(); };
const type = async (sel: string, value: string) => {
  const el = document.querySelector<HTMLInputElement>(sel)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** The parcel number on the card, or null when no card is showing. */
const onScreen = () => host.querySelector(".font-mono.text-2xl")?.textContent ?? null;
const progress = () => host.querySelector("span.tabular-nums.text-muted-foreground")?.textContent;
const ALL_FIVE = ["LOT-1", "LOT-2", "LOT-3", "LOT-4", "LOT-5"];

type Act = "pass" | "outbid" | "skip" | "won";
async function doAct(a: Act) {
  await click(q(`courthouse-action-${a}`));
  if (a === "won") {
    await type("#courthouse-paid", "600");
    await click(q("courthouse-confirm-won"));
  }
}
/** Act on every card until none is left; returns the lots offered, in order. */
async function workThrough(acts: Act[]) {
  const seen: Array<string | null> = [];
  for (let i = 0; onScreen() !== null && i < 12; i++) {
    seen.push(onScreen());
    await doAct(acts[i % acts.length]);
  }
  return seen;
}

describe("five lots are each offered exactly once", () => {
  it.each<[string, Act[]]>([
    ["Pass on every lot", ["pass"]],
    ["Outbid on every lot", ["outbid"]],
    ["Won on every lot", ["won"]],
    ["a mix, ending on a recorded last lot", ["pass", "skip", "outbid", "won", "pass"]],
  ])("recorded taps: %s", async (_name, acts) => {
    await mount();
    expect(await workThrough(acts)).toEqual(ALL_FIVE);
    // Vacuity guard: the acted lots really left the list by refetch.
    const recorded = acts.length === 1 ? 5 : 4;
    expect(lots.filter((l) => l.status !== "available")).toHaveLength(recorded);
    expect(worksheetReads).toBe(1 + recorded);
    expect(posts.map((p) => Number(p.url.match(/listings\/(\d+)\//)![1]))).toEqual(recorded === 5 ? [1, 2, 3, 4, 5] : [1, 3, 4, 5]);
    expect(host.textContent).toContain(recorded === 5 ? "Auction complete" : "You've worked through all 5 listings");
  });

  it("the same holds on /courthouse-mode", async () => {
    window.history.pushState({}, "", "/courthouse-mode");
    await mount(CourthouseModePage);
    expect(await workThrough(["pass"])).toEqual(ALL_FIVE);
  });

  it("offline: the tap is sent to the service worker, kept, and the next lot is offered", async () => {
    bidLogMode = "queue";
    await mount();
    // The phone KNOWS it is offline. The default network mode would hold the
    // request in memory and freeze the screen on lot 1.
    await act(async () => { onlineManager.setOnline(false); });
    expect(await workThrough(["pass", "won"])).toEqual(ALL_FIVE);
    expect(posts).toHaveLength(5);
    expect(lots.every((l) => l.status === "available")).toBe(true); // nothing recorded yet
    expect(host.textContent).toContain("You've worked through all 5 listings");
  });

  it("kept taps that reach the server mid-auction do not move the card", async () => {
    bidLogMode = "queue";
    await mount();
    await doAct("pass");
    await doAct("pass");
    expect([onScreen(), progress()]).toEqual(["LOT-3", "3 / 5"]);
    lots = lots.map((l) => (l.id <= 2 ? { ...l, status: "lost" } : l));
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["/api/tax-researcher/auction-worksheet"] }); });
    await flush();
    expect([onScreen(), progress()]).toEqual(["LOT-3", "3 / 5"]);
    bidLogMode = "record";
    expect(await workThrough(["pass"])).toEqual(["LOT-3", "LOT-4", "LOT-5"]);
  });

  it("Skip writes nothing and offers every lot", async () => {
    await mount();
    expect(await workThrough(["skip"])).toEqual(ALL_FIVE);
    expect(posts).toEqual([]);
    expect(host.textContent).toContain("You've worked through all 5 listings");
  });

  it("the last lot: recorded after skips, 'Review again' offers only what is still open", async () => {
    await mount();
    expect(await workThrough(["skip", "pass", "skip", "pass", "pass"])).toEqual(ALL_FIVE);
    await click([...host.querySelectorAll("button")].find((b) => b.textContent === "Review again")!);
    expect(progress()).toBe("1 / 2");
    expect(await workThrough(["pass"])).toEqual(["LOT-1", "LOT-3"]);
    expect(host.textContent).toContain("Auction complete");
  });
});

describe("the phone gets the whole listing", () => {
  it("a discarded lot is not offered, and a derived max keeps its basis", async () => {
    const discard = { reason: "landlocked", note: null, discardedAt: "x", discardedByUserId: null, priorStatus: "available", reopened: null };
    lots = [lot(1, { maxBidCents: BASIS.maxBidCents, maxBidBasis: BASIS }), lot(2, { status: "discarded", discard }), lot(3)];
    await mount();
    expect(q("max-bid-derived-1")).not.toBeNull();
    expect(host.textContent).not.toContain("no basis recorded");
    expect(await workThrough(["skip"])).toEqual(["LOT-1", "LOT-3"]);
  });

  it("a refresh that fails mid-auction keeps the bidder on the lot, and says so", async () => {
    await mount();
    await doAct("skip");
    worksheetDown = true;
    await doAct("pass");
    expect(q("courthouse-stale")).not.toBeNull();
    expect([onScreen(), progress()]).toEqual(["LOT-3", "3 / 5"]);
  });
});

describe("the win sheet", () => {
  it("sends owner-occupied when ticked, and nothing about it when not", async () => {
    await mount();
    await click(q("courthouse-action-won"));
    await type("#courthouse-paid", "600");
    await click(q("courthouse-owner-occupied"));
    await click(q("courthouse-confirm-won"));
    await doAct("won"); // the tick does not carry over to the next lot
    expect(posts.map((p) => p.body)).toEqual([
      { action: "won", amountCents: 60_000, ownerOccupiedAtSale: true },
      { action: "won", amountCents: 60_000 },
    ]);
  });

  it("closes when the card changes under it: the amount is never recorded on the next lot", async () => {
    await mount();
    await click(q("courthouse-action-won"));
    await type("#courthouse-paid", "600");
    lots = lots.map((l) => (l.id === 1 ? { ...l, status: "lost" } : l)); // recorded on another device
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["/api/tax-researcher/auction-worksheet"] }); });
    await flush();
    expect(onScreen()).toBe("LOT-2");
    expect(q("courthouse-won-sheet")).toBeNull();
  });
});

const BLOCKED = { status: "blocked", code: "redemption_deadline_required", message: "No encoded rule.", state: "WY", ruleCoverage: "not_encoded", needsRedemptionDeadline: true };

describe("a win with no certificate can be finished", () => {
  it("on the phone, in Courthouse Mode, with the date RangeMeridian will not invent", async () => {
    wonHandoff = BLOCKED;
    wonCertificate = (body) => body.redemptionDeadline
      ? { status: 201, body: { certificate: { status: "created", certificateId: "c1", redemptionDeadline: body.redemptionDeadline, deadlineSource: "operator_supplied", deadlineBasis: "Entered by the operator", citation: null, attorneyReviewed: false, caveat: "c" } } }
      : { status: 400, body: { error: "BAD_REQUEST", message: "No encoded rule.", details: { code: BLOCKED.code, needsRedemptionDeadline: true }, statusCode: 400 } };
    await mount();
    expect(q("unfinished-certificates")).toBeNull();
    await doAct("won");
    expect(onScreen()).toBe("LOT-2"); // the auction carries on
    expect(q("unfinished-certificates")!.textContent).toMatch(/1 win has no certificate yet.*LOT-1/);

    await click(q("button-finish-certificate-1"));
    expect(q("finish-certificate-1")!.textContent).toContain("$600.00"); // the recorded amount, not re-typed
    await click(q("button-create-certificate-1"));
    expect(q("cert-blocked-1")!.textContent).toContain("No encoded rule.");
    await type("#won-deadline-1", "2028-03-01");
    await click([...q("cert-blocked-1")!.querySelectorAll("button")].find((b) => b.textContent === "Create certificate")!);
    expect(posts.slice(1)).toEqual([
      { url: "/api/tax-researcher/listings/1/won-certificate", body: { wonAmountCents: 60_000 } },
      { url: "/api/tax-researcher/listings/1/won-certificate", body: { wonAmountCents: 60_000, redemptionDeadline: "2028-03-01" } },
    ]);
    // The lot has left the unfinished list; the confirmation is still there.
    expect(q("unfinished-certificates")).toBeNull();
    expect(q("cert-created-1")!.textContent).toContain("2028-03-01");
  });

  it("on the desktop row, after a reload; a won lot that has its certificate offers nothing", async () => {
    h.mobile = false;
    lots = [lot(1, { status: "won", winningBid: "600.00", hasCertificate: false }), lot(2, { status: "won", winningBid: "600.00", hasCertificate: true }), lot(3)];
    wonCertificate = () => ({ status: 201, body: { certificate: { ...wonHandoff } } });
    await mount();
    expect(q("button-finish-certificate-2")).toBeNull();
    expect(q("button-finish-certificate-3")).toBeNull();
    await click(q("button-finish-certificate-1"));
    await click(document.querySelector<HTMLElement>('[aria-label="Parcel was owner-occupied at the sale"]'));
    await click(q("button-create-certificate-1"));
    expect(posts).toEqual([{ url: "/api/tax-researcher/listings/1/won-certificate", body: { wonAmountCents: 60_000, ownerOccupiedAtSale: true } }]);
    expect(q("cert-created-1")!.textContent).toContain("2029-01-05");
    expect(q("button-finish-certificate-1")).toBeNull();
  });

  it("recording a win on the desktop sends the owner-occupied tick", async () => {
    h.mobile = false;
    await mount();
    await click(q("button-won-1"));
    await type('[data-testid="input-won-amount-1"]', "600");
    await click(document.querySelector<HTMLElement>('[aria-label="Parcel was owner-occupied at the sale"]'));
    await click(q("button-confirm-won-1"));
    expect(posts).toEqual([{ url: "/api/tax-researcher/listings/1/bid-log", body: { action: "won", amountCents: 60_000, ownerOccupiedAtSale: true } }]);
  });
});

// 2026-12-31: a save made with no signal is kept, not recorded, and only the
// phone's one-lot screen said so. These buttons said "logged" and "recorded".
describe("the worksheet's own bid buttons, with no signal", () => {
  const Page = () => React.createElement(React.Fragment, null, React.createElement(AuctionWorksheetPage), React.createElement(Toaster));
  const kept = () => {
    expect(document.body.textContent).toContain("Kept on this phone — not recorded yet");
    expect(document.body.textContent).not.toMatch(/Bid of \$[\d,.]+ logged|Win recorded|needs one more detail/);
  };
  beforeEach(() => {
    h.mobile = false;
    bidLogMode = "queue";
    toast({ title: "(nothing said yet)" }); // one message shows at a time, and the last test's would still be up
  });

  it("a bid is said to be kept, and its box closes", async () => {
    await mount(Page);
    await click(q("button-bid-1"));
    await type('[data-testid="input-bid-amount-1"]', "1200");
    await click(q("button-confirm-bid-1"));
    expect(posts).toEqual([{ url: "/api/tax-researcher/listings/1/bid-log", body: { action: "bid", amountCents: 120_000 } }]);
    kept();
    expect(q("input-bid-amount-1")).toBeNull();
  });

  it("a win is said to be kept, with nothing asked about a certificate", async () => {
    await mount(Page);
    await click(q("button-won-1"));
    await type('[data-testid="input-won-amount-1"]', "600");
    await click(q("button-confirm-won-1"));
    kept();
    expect(q("input-won-amount-1")).toBeNull();
  });

  it.each(["Pass", "Outbid"])("%s is said to be kept", async (label) => {
    await mount(Page);
    await click([...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent!.trim() === label)!);
    expect(posts).toHaveLength(1);
    kept();
  });

  it("with signal, a bid says it is logged", async () => {
    bidLogMode = "record";
    await mount(Page);
    await click(q("button-bid-1"));
    await type('[data-testid="input-bid-amount-1"]', "1200");
    await click(q("button-confirm-bid-1"));
    expect(document.body.textContent).toMatch(/Bid of \$1,200(\.00)? logged/);
  });
});

describe("a read that failed is not an empty figure", () => {
  const SALE = { id: 7, county: "Synth", state: "TX", auctionDate: "2027-01-05", auctionType: "deed", auctionFormat: "in_person", ruleCoverage: "not_encoded", redemptionMathEncoded: false, attorneyReviewed: false, lotCount: 5, sessionBudgetCents: null, depositRequiredCents: null, venueName: null, status: "scheduled", caveat: "" };
  const BUDGET = /session-budget/;
  const asShipped = queryClient.getDefaultOptions();
  // The app's own pauses between attempts are not what is under test.
  beforeEach(() => queryClient.setDefaultOptions({ ...asShipped, queries: { ...asShipped.queries, retry: false } }));
  afterEach(() => queryClient.setDefaultOptions(asShipped));

  it("Courthouse Mode doesn't call an unread budget 'Not set'", async () => {
    broken = BUDGET;
    await mount();
    expect(q("session-budget-compact")!.textContent).toBe("Capital left in this sessionCouldn't load");
  });

  it("the sale's budget says it couldn't load, and a retry brings it back", async () => {
    h.mobile = false;
    sales = [SALE];
    broken = BUDGET;
    await mount();
    expect(q("error-state-session-budget")).not.toBeNull();
    expect(q("session-budget")).toBeNull();
    broken = null;
    await click(q("error-state-session-budget-retry-button"));
    expect(q("session-budget")!.textContent).toContain("Not set");
  });

  it("sales that couldn't be read are not an empty list of sales", async () => {
    h.mobile = false;
    broken = /tax-researcher\/auctions$/;
    await mount();
    expect(q("error-state-sales")).not.toBeNull();
  });

  it("a lot's bid log and the win form say what they couldn't read", async () => {
    h.mobile = false;
    broken = /session-budget|bid-log/;
    lots = [lot(1)];
    await mount();
    await click(host.querySelector<HTMLElement>('button[aria-label="Expand"]'));
    expect(q("error-state-bid-log")).not.toBeNull();
    expect(host.textContent).not.toContain("No bid actions logged yet");
    await click([...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Won") ?? null);
    expect(q("text-budget-unknown")).not.toBeNull();
  });

  it("a budget that was read brings no warning to the win form", async () => {
    h.mobile = false;
    lots = [lot(1)];
    await mount();
    await click(host.querySelector<HTMLElement>('button[aria-label="Expand"]'));
    expect(host.textContent).toContain("No bid actions logged yet");
    await click([...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Won") ?? null);
    expect(q("text-budget-unknown")).toBeNull();
  });
});
