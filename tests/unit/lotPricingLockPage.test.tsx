// @vitest-environment jsdom
/**
 * /lot-pricing — the lock's review-date input and the no-decision notice
 * (subdivider item 1, founder call B-4 P1).
 *
 *   - the operator must ANSWER "when will you know?": a date, or "No set date".
 *     There is no default, and Lock stays disabled until one is given;
 *   - the answer goes to the server verbatim (a date as an ISO instant, "no set
 *     date" as null) — never a manufactured one;
 *   - when the server saved prices but recorded no decision (no feasibility
 *     scenario on file) the page says so, in the server's own words.
 *
 * 2026-12-31: Preview and Lock used the rules as last saved, whatever was on
 * the screen, and Lock replaced prices without a word. Both now save first and
 * stop if that fails, and a price already on a lot is shown before it changes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// 2026-12-23: this file mocked wouter's useLocation to answer with the query in
// it. The real one never does, so the page passed here and opened with no parcel
// for every visitor. The address is now real (see beforeEach).
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: any) => <div>{children}</div> }));

import LotPricingPage from "../../client/src/pages/lot-pricing";

/** Every change sent, in order. `posts` keeps only the locks, as the older tests read it. */
const sent: Array<{ method: string; url: string; body: any }> = [];
const posts: Array<{ url: string; body: any }> = [];
let lockResponse: Record<string, unknown>;
/** Lock answers used before `lockResponse`, for a refusal. */
let lockRefusals: unknown[];
let saveFails: boolean;
let grid: unknown[];
let saved: Record<string, any>;
let role: Record<string, boolean>;
const row = (id: number, now: number | null, asking: number, leftAlone: string | null = null) => ({
  childParcelId: id, childLotNumber: String(id), name: `Lot ${id}`, sizeAcres: 5, basePriceCents: asking, premiumPct: 0, matchedRules: [],
  askingPriceCents: asking, rulesPriceCents: asking, override: false, currentPriceCents: now, leftAlone,
});
const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  window.history.replaceState(null, "", "/lot-pricing?parcelId=1049");
  posts.length = 0;
  sent.length = 0;
  lockRefusals = [];
  saveFails = false;
  role = { canEditProperties: true };
  grid = [row(1, null, 5_000_000), row(2, null, 5_000_000)];
  saved = {
    rules: { id: "11", name: "Standard rural", basePriceSource: "fixed_per_acre", fixedPerAcreCents: 1_000_000, rules: [], lockedGrid: null, lockedAt: null },
    parentValue: { perAcreCents: 200_000, from: "purchase_price" },
    lots: [{ id: 1, childLotNumber: "1", name: "Lot 1", sizeAcres: 5, attributes: { acres: 5, frontage: 90 } }, { id: 2, childLotNumber: "2", name: "Lot 2", sizeAcres: 5, attributes: { acres: 5 } }],
  };
  lockResponse = { lockedGrid: [{}, {}], decisionSnapshotId: 9, decisionRecorded: true, decisionWhy: null };
  vi.stubGlobal("fetch", async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method && init.method !== "GET") {
      const body = JSON.parse(init.body as string);
      sent.push({ method: init.method, url: String(url).split("/1049/")[1], body });
      if (init.method === "PUT" && url.endsWith("/pricing-rules")) {
        if (saveFails) return answer({ message: "The rules could not be saved." }, 500);
        saved = { ...saved, rules: { ...saved.rules, id: saved.rules?.id ?? "12", ...body } };
        return answer({ rules: saved.rules });
      }
      if (url.endsWith("/preview")) return answer({ basePerAcreCents: 1_000_000, basePriceFrom: "fixed", grid });
      if (!url.endsWith("/lock")) return answer({});
      posts.push({ url, body });
      return lockRefusals.length > 0 ? answer(lockRefusals.shift(), 409) : answer(lockResponse);
    }
    if (String(url).includes("/api/me/permissions")) return answer({ role: "member", permissions: role });
    return answer(saved);
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const tick = async () => {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const render = async () => {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <LotPricingPage />
      </QueryClientProvider>,
    );
  });
  await tick();
};
const lockButton = () => [...host.querySelectorAll("button")].find((b) => /Lock grid/.test(b.textContent ?? ""))! as HTMLButtonElement;
const type = (selector: string, v: string) => {
  const el = document.querySelector<HTMLInputElement>(selector)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const setDate = (v: string) => type("#lot-lock-review-date", v);
/** Clicks a button anywhere on the page, dialogs included. */
const click = async (name: RegExp) => {
  const button = [...document.querySelectorAll("button")].find((b) => name.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
  expect(button, `no button ${name}`).toBeDefined();
  await act(async () => { button!.click(); });
  await tick();
};
const answerNoDate = () => act(async () => { host.querySelector<HTMLElement>("#lot-lock-no-review-date")!.click(); });
const dialog = () => document.querySelector('[role="alertdialog"]');
const steps = () => sent.map((s) => `${s.method} ${s.url}`);
const tomorrowPlus = (days: number) => {
  const t = new Date();
  t.setDate(t.getDate() + days);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
};

describe("lot pricing page — the lock asks for a review date", () => {
  it("has a labelled review-date input and a labelled 'No set date' choice, both UNANSWERED at first, and Lock is disabled", async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>("#lot-lock-review-date")!;
    expect(input, "no review-date input").not.toBeNull();
    expect(host.querySelector('label[for="lot-lock-review-date"]')?.textContent).toBe("Review date");
    expect(host.querySelector('label[for="lot-lock-no-review-date"]')?.textContent).toBe("No set date");
    expect(input.value, "the review date must have no default").toBe("");
    expect(host.querySelector('#lot-lock-no-review-date')?.getAttribute("aria-checked")).toBe("false");
    expect(lockButton().disabled).toBe(true);
  });

  it("a future date unlocks Lock and is sent as the operator's own instant; a past/today date does not", async () => {
    await render();
    setDate(tomorrowPlus(0));
    expect(lockButton().disabled, "today is not in the future").toBe(true);
    setDate(tomorrowPlus(30));
    expect(lockButton().disabled).toBe(false);
    await act(async () => { lockButton().click(); });
    await tick();
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe("/api/parcels/1049/pricing-rules/lock");
    expect(typeof posts[0].body.reviewDueAt).toBe("string");
    expect(new Date(posts[0].body.reviewDueAt).getTime()).toBeGreaterThan(Date.now());
    expect(host.querySelector('[data-testid="lot-lock-notice"]'), "a recorded decision shows no notice").toBeNull();
  });

  it("'No set date' is an answer: it unlocks Lock and sends null", async () => {
    await render();
    await act(async () => { host.querySelector<HTMLElement>("#lot-lock-no-review-date")!.click(); });
    expect(lockButton().disabled).toBe(false);
    await act(async () => { lockButton().click(); });
    await tick();
    expect(posts[0].body).toHaveProperty("reviewDueAt", null);
  });

  it("when prices saved but no decision was recorded, the page says so in the server's words", async () => {
    lockResponse = {
      lockedGrid: [{}],
      decisionSnapshotId: null,
      decisionRecorded: false,
      decisionWhy: "No feasibility scenario is on file for this parcel, so prices were saved and no decision was recorded.",
    };
    await render();
    await act(async () => { host.querySelector<HTMLElement>("#lot-lock-no-review-date")!.click(); });
    await act(async () => { lockButton().click(); });
    await tick();
    const notice = host.querySelector('[data-testid="lot-lock-notice"]')!;
    expect(notice, "no notice after a lock that recorded no decision").not.toBeNull();
    expect(notice.textContent).toContain("Prices saved — no decision recorded");
    expect(notice.textContent).toContain("No feasibility scenario is on file for this parcel");
  });
});

describe("lot pricing page — what is on the screen is what is used", () => {
  it("saved rules are not saved again", async () => {
    await render();
    await click(/Preview grid/);
    expect(steps()).toEqual(["POST pricing-rules/preview"]);
  });

  it("Preview and Lock save an unsaved change first, in dollars", async () => {
    await render();
    await answerNoDate();
    type("#lot-fixed-per-acre", "35,000");
    await click(/Lock grid/);
    expect(steps()).toEqual(["PUT pricing-rules", "POST pricing-rules/preview", "POST pricing-rules/lock"]);
    expect(sent[0].body).toMatchObject({ basePriceSource: "fixed_per_acre", fixedPerAcreCents: 3_500_000 });
    sent.length = 0;
    type("#lot-fixed-per-acre", "36000.50");
    await click(/Preview grid/);
    expect(steps()).toEqual(["PUT pricing-rules", "POST pricing-rules/preview"]);
    expect(sent[0].body.fixedPerAcreCents).toBe(3_600_050);
  });

  it("a save that fails stops both", async () => {
    saveFails = true;
    await render();
    await answerNoDate();
    type("#lot-fixed-per-acre", "35000");
    await click(/Lock grid/);
    await click(/Preview grid/);
    expect(steps()).toEqual(["PUT pricing-rules", "PUT pricing-rules"]);
  });

  it("a blank figure is asked for, not sent", async () => {
    await render();
    await answerNoDate();
    type("#lot-fixed-per-acre", "");
    expect(lockButton().disabled).toBe(true);
    expect(host.querySelector('[data-testid="lot-rules-problem"]')?.textContent).toBe("Enter the fixed price per acre, in dollars.");
  });
});

describe("lot pricing page — prices already on lots", () => {
  beforeEach(() => { grid = [row(1, 4_000_000, 5_000_000), row(2, null, 5_000_000), row(3, 3_000_000, 5_000_000, "Sold"), row(4, 5_000_000, 5_000_000)]; });
  const agreed = [{ lotId: 1, fromCents: 4_000_000, toCents: 5_000_000 }, { lotId: 2, fromCents: null, toCents: 5_000_000 }];

  it("asks first, with how many, which lots, old and new, and who is left alone", async () => {
    await render();
    await answerNoDate();
    await click(/Lock grid/);
    expect(posts, "locked without asking").toHaveLength(0);
    const text = dialog()?.textContent ?? "";
    expect(text).toContain("Replace 1 price?");
    expect(text).toContain("Locking replaces the list price on 1 lot and sets a first price on 1 lot.");
    for (const part of ["Lot 1", "$40,000", "$50,000", "Lot 2", "Lot 3: Sold"]) expect(text).toContain(part);
    expect(text, "a price that stays the same is not a change").not.toContain("Lot 4");
    await click(/^Cancel$/);
    expect(posts).toHaveLength(0);
    expect(dialog()).toBeNull();
  });

  it("sends what was agreed, then says what really changed", async () => {
    lockResponse = { ...lockResponse, changed: [row(1, 4_000_000, 5_000_000)], leftAlone: [row(2, null, 5_000_000, "Under contract"), row(3, 3_000_000, 5_000_000, "Sold")] };
    await render();
    await answerNoDate();
    await click(/Lock grid/);
    await click(/^Replace and lock$/);
    expect(posts[0].body.confirmed).toEqual(agreed);
    const result = host.querySelector('[data-testid="lot-lock-result"]')?.textContent ?? "";
    expect(result).toContain("1 list price changed");
    expect(result).toContain("Lot 2: Under contract");
    expect(dialog()).toBeNull();
  });

  it("when something moved since, it shows the new list and asks again", async () => {
    lockRefusals = [{ message: "Changed", details: { grid: [row(1, 4_500_000, 5_000_000)] } }];
    await render();
    await answerNoDate();
    await click(/Lock grid/);
    await click(/^Replace and lock$/);
    expect(dialog()?.textContent).toContain("so nothing was locked");
    expect(dialog()?.textContent).toContain("$45,000");
    await click(/^Replace and lock$/);
    expect(posts.map((p) => p.body.confirmed)).toEqual([agreed, [{ lotId: 1, fromCents: 4_500_000, toCents: 5_000_000 }]]);
  });
});

describe("lot pricing page — what the rules read", () => {
  it("a rule no lot has the fact for says so, and one with a fact doesn't", async () => {
    saved.rules.rules = [
      { attribute: "corner", operator: "==", threshold: true, premiumPct: 0.1 },
      { attribute: "frontage", operator: ">", threshold: 150, premiumPct: 0.08 },
      { attribute: "acres", operator: "<", threshold: 2, premiumPct: -0.1 },
    ];
    await render();
    expect([0, 1, 2].map((i) => !!host.querySelector(`[data-testid="lot-rule-${i}-unused"]`))).toEqual([true, false, false]);
  });

  it("records what a lot has", async () => {
    await render();
    await click(/^Edit Lot 1$/);
    await act(async () => { [...host.querySelectorAll<HTMLElement>('[data-testid="lot-facts-1"] [role="checkbox"]')][0].click(); });
    await click(/^Save$/);
    expect(steps()).toEqual(["PUT lots/1/pricing-facts"]);
    expect(sent[0].body).toMatchObject({ corner: true, view: false, frontage: 90 });
  });

  it("says the price comes from the purchase price when it does", async () => {
    saved.rules.basePriceSource = "avm_per_acre";
    saved.rules.fixedPerAcreCents = null;
    await render();
    expect(host.querySelector('[data-testid="lot-base-from"]')?.textContent).toBe("$2,000 an acre, from the parcel's purchase price, because no market value is recorded.");
  });

  it("a read-only member can look and change nothing", async () => {
    role = { canEditProperties: false };
    // A saved rule draws its own remove button.
    saved.rules.rules = [{ attribute: "acres", operator: ">", threshold: 4, premiumPct: 10, label: "Big lot" }];
    await render();
    expect(host.querySelector("#lot-rule-0-label")).not.toBeNull();
    await answerNoDate();
    expect(host.textContent).toContain("Your role can look at lot pricing but not change it.");
    const open = [...host.querySelectorAll("button")].filter((b) => /Save rules|Preview grid|Lock grid|^Edit|Add rule|Remove/.test(`${b.textContent} ${b.getAttribute("aria-label") ?? ""}`) && !b.disabled);
    expect(open.map((b) => b.textContent)).toEqual([]);
  });
});
