// @vitest-environment jsdom
/**
 * The Today overnight-matches panel, rendered in each of its honest states.
 *
 * Only the network edge is faked (fetch); the query hook and the component are
 * real, so the panel must actually call GET /api/today/overnight-matches and
 * render what it returns: the matches with APN, county, state, score, grade,
 * top signals and the named unknowns, plus the run time; or the no-run /
 * no-buy-box / nothing-new / failed-read states, each with a real link.
 *
 * The fence, the route and the mount are pinned in
 * overnightMatchesReachToday.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("wouter", () => ({
  Link: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { OvernightMatches } from "../../client/src/components/today/OvernightMatches";

let root: Root | null = null;
let container: HTMLDivElement;
let fetched: string[] = [];

function mockApi(body: unknown, status = 200) {
  fetched = [];
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    return new Response(JSON.stringify(body), { status });
  });
}

async function render() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
        // mirrors the production default queryFn: key segments joined into the URL
        queryFn: async ({ queryKey }) => {
          const res = await fetch((queryKey as string[]).join("/"), { credentials: "include" });
          if (!res.ok) throw new Error(String(res.status));
          return res.json();
        },
      },
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={client}>
        <OvernightMatches />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

const $ = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const RUN_AT = "2026-12-18T01:07:00.000Z";

describe("overnight matches panel", () => {
  it("lists the matches with APN, place, score, grade, signals, named unknowns and the run time", async () => {
    mockApi({
      state: "matches",
      listingsConsidered: 40,
      runAt: RUN_AT,
      matches: [
        { listingId: 9, apn: "123-45-678", county: "Mohave", state: "AZ", score: 91, grade: "A", topSignals: ["Tax Delinquent", "Out-of-State Owner"], unknownSignals: ["ownership tenure", "permit activity"] },
        { listingId: 10, apn: "222-33-444", county: "Pima", state: "AZ", score: 64, grade: "C", topSignals: [], unknownSignals: [] },
      ],
    });
    await render();
    expect(fetched).toEqual(["/api/today/overnight-matches"]);
    expect($("overnight-matches")).not.toBeNull();
    expect($("overnight-matches-count")?.textContent).toBe("2");
    const first = $("overnight-match-9")?.textContent ?? "";
    expect(first).toContain("APN 123-45-678 · Mohave, AZ");
    expect(first).toContain("91");
    expect(first).toContain("A");
    expect(first).toContain("Tax Delinquent · Out-of-State Owner");
    expect($("overnight-match-9-unknown")?.textContent).toBe("Not known: ownership tenure, permit activity");
    expect($("overnight-match-10-unknown")).toBeNull();
    expect($("overnight-matches-run-at")?.textContent).toMatch(/^Run .*2026/);
    expect(container.textContent).toMatch(/Nothing was added to your\s+leads/);
    expect($("overnight-matches-open-listings")?.getAttribute("href")).toBe("/auction-worksheet");
  });

  it("no run yet: says so, and links to the lot-list import and the buy box", async () => {
    mockApi({ state: "no_run", listingsConsidered: 0, matches: [], runAt: null });
    await render();
    expect($("overnight-matches-no-run")).not.toBeNull();
    expect(container.textContent).toContain("No overnight match yet");
    const hrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(expect.arrayContaining(["/auction-worksheet", "/counties"]));
    expect($("overnight-matches-run-at")).toBeNull();
  });

  it("no buy box: says how to set one, with the run time", async () => {
    mockApi({ state: "no_buy_box", listingsConsidered: 0, matches: [], runAt: RUN_AT });
    await render();
    expect($("overnight-matches-no-buy-box")).not.toBeNull();
    expect(container.textContent).toContain("found no buy box for your workspace");
    expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toContain("/counties");
    expect($("overnight-matches-run-at")).not.toBeNull();
  });

  it("a run with nothing new: names how many listings it read, with the run time", async () => {
    mockApi({ state: "no_matches", listingsConsidered: 12, matches: [], runAt: RUN_AT });
    await render();
    expect($("overnight-matches-none")).not.toBeNull();
    expect(container.textContent).toContain("read 12 available tax-sale listings against your buy box");
    expect($("overnight-matches-run-at")).not.toBeNull();
    expect($("overnight-matches")).toBeNull();
  });

  it.each([
    ["the Today payload's shape", { queue: [], brief: null, meta: {} }],
    ["an unknown state", { state: "maybe", listingsConsidered: 0, matches: [], runAt: null }],
    ["matches with no list", { state: "matches", listingsConsidered: 3, matches: [], runAt: RUN_AT }],
  ])("a payload it cannot read (%s) is shown as a failed read, not a list or an empty state", async (_l, body) => {
    mockApi(body);
    await render();
    expect($("query-error-state")).not.toBeNull();
    expect(container.textContent).toContain("Couldn't read last night's matches");
    expect($("overnight-matches")).toBeNull();
    expect($("overnight-matches-no-run")).toBeNull();
  });

  it("a failed read is an error with retry, never an empty state", async () => {
    mockApi({ message: "boom" }, 500);
    await render();
    expect($("query-error-state")).not.toBeNull();
    expect($("overnight-matches-no-run")).toBeNull();
    expect($("overnight-matches-none")).toBeNull();
  });
});
