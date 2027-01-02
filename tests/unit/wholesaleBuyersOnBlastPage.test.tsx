// @vitest-environment jsdom
/**
 * The Buyer blasts page lets a wholesaler add cash buyers and match them, and
 * says what a blast really did. Renders the real page and dialogs; only the
 * network, the router and the two searchable pickers are stood in for.
 *
 * Before this, the page had no way to add a buyer or run matching, so every
 * blast reached nobody; the Buyer column was always blank; and a blast where
 * some sends failed was announced with the number attempted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

const h = vi.hoisted(() => ({ blastId: null as string | null, toasts: [] as Array<Record<string, any>> }));

vi.mock("wouter", () => ({
  useRoute: () => (h.blastId ? [true, { id: h.blastId }] : [false, null]),
  useLocation: () => ["/", () => undefined],
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) }));
vi.mock("../../client/src/hooks/use-toast", () => {
  const toast = (t: Record<string, unknown>) => h.toasts.push(t);
  return { useToast: () => ({ toast }), toast };
});
vi.mock("../../client/src/components/property-combobox", () => ({
  propertyLabel: () => "7 Test Rd",
  PropertyCombobox: (p: any) =>
    React.createElement("button", { type: "button", id: p.id, "aria-label": p["aria-label"], "data-value": p.value ?? "", onClick: () => p.onChange(7, { id: 7 }) }, p.placeholder),
}));
vi.mock("../../client/src/components/record-pickers", () => ({
  LeadCombobox: (p: any) => React.createElement("button", { type: "button", id: p.id, "aria-label": p["aria-label"], onClick: () => p.onChange(31) }, "pick lead 31"),
}));

import BuyerBlastsPage from "../../client/src/pages/buyer-blasts";
import { queryClient } from "../../client/src/lib/queryClient";

type Reply = { status?: number; body: unknown };
let container: HTMLDivElement;
let root: Root;
const calls: Array<{ url: string; method: string; body: any }> = [];
let routes: Array<{ method: string; url: RegExp; reply: (body: any) => Reply }> = [];
const realFetch = globalThis.fetch;

const on = (method: string, url: RegExp, reply: Reply | ((body: any) => Reply)) =>
  routes.unshift({ method, url, reply: typeof reply === "function" ? reply : () => reply });
const sentTo = (method: string, url: RegExp) => calls.filter((c) => c.method === method && url.test(c.url)).map((c) => c.body);
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const byId = (id: string) => document.getElementById(id) as HTMLInputElement;
const page = () => document.body.textContent ?? "";
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
}
async function click(el: HTMLElement | null) {
  expect(el, "control to click").not.toBeNull();
  act(() => el!.click());
  await settle();
}
function type(id: string, value: string) {
  const el = byId(id);
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function open() {
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(BuyerBlastsPage)));
  });
  await settle();
}

const BEA = {
  id: 4, leadId: 31, name: "Bea Buyer", email: "bea@x.test", optedOut: false, isActive: true,
  targetStates: ["AZ"], targetCounties: ["Apache"], priceRangeMin: 5000, priceRangeMax: 60000,
  acreageMin: null, acreageMax: 40, financingType: "cash", lastContactDate: null,
};
const CY = { ...BEA, id: 5, leadId: 32, name: "Cy Buyer", email: null, lastContactDate: "2026-12-01T15:00:00.000Z" };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.blastId = null;
  h.toasts.length = 0;
  calls.length = 0;
  routes = [];
  queryClient.clear();
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  on("GET", /\/api\/buyer-blasts$/, { body: { blasts: [] } });
  on("GET", /\/api\/buyer-profiles$/, { body: { buyers: [], total: 0 } });
  globalThis.fetch = vi.fn(async (url: any, init?: RequestInit) => {
    const u = String(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: u, method, body });
    const r = routes.find((x) => x.method === method && x.url.test(u));
    const reply = r ? r.reply(body) : { status: 404, body: { message: `no stub for ${method} ${u}` } };
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  globalThis.fetch = realFetch;
});

describe("adding a buyer", () => {
  it("creates the lead as a buyer, then the buy box on it, and records no consent", async () => {
    on("POST", /\/api\/leads$/, { status: 201, body: { id: 77 } });
    on("POST", /\/api\/ai\/buyer-matching\/profile$/, { body: { id: 9 } });
    await open();
    await click(q("add-buyer"));
    type("buyer-first", "Dee");
    type("buyer-last", "Cash");
    type("buyer-email", "dee@x.test");
    type("buyer-states", "az, nm");
    type("buyer-counties", "Apache, Navajo");
    type("buyer-max-price", "$60,000");
    type("buyer-min-acres", "2.5");
    await click(q("buyer-save"));

    expect(sentTo("POST", /\/api\/leads$/)).toEqual([{ type: "buyer", firstName: "Dee", lastName: "Cash", email: "dee@x.test", phone: null }]);
    expect(sentTo("POST", /buyer-matching\/profile$/)).toEqual([
      { leadId: 77, targetStates: ["AZ", "NM"], targetCounties: ["Apache", "Navajo"], priceRangeMax: 60000, acreageMin: 2.5, financing: true },
    ]);
    expect(q("buyer-form"), "the dialog closes").toBeNull();
    expect(calls.filter((c) => c.method === "GET" && /buyer-profiles$/.test(c.url)).length, "the list is read again").toBeGreaterThan(1);
  });

  it("a buy box that fails to save is retried on the same lead, not on a second one", async () => {
    let tries = 0;
    on("POST", /\/api\/leads$/, { status: 201, body: { id: 77 } });
    on("POST", /buyer-matching\/profile$/, () => (++tries === 1 ? { status: 500, body: { message: "boom" } } : { body: { id: 9 } }));
    await open();
    await click(q("add-buyer"));
    type("buyer-first", "Dee");
    await click(q("buyer-save"));
    expect(q("buyer-form-error")).not.toBeNull();
    expect(q("buyer-lead-saved")).not.toBeNull();
    await click(q("buyer-save"));
    expect(sentTo("POST", /\/api\/leads$/)).toHaveLength(1);
    expect(sentTo("POST", /buyer-matching\/profile$/).map((b) => b.leadId)).toEqual([77, 77]);
    expect(q("buyer-form")).toBeNull();
  });

  it("uses a lead already on file, and refuses one that is already a buyer", async () => {
    on("POST", /buyer-matching\/profile$/, { body: { id: 9 } });
    await open();
    await click(q("add-buyer"));
    await click(byId("buyer-source-existing"));
    await click(byId("buyer-lead"));
    await click(q("buyer-save"));
    expect(sentTo("POST", /\/api\/leads$/)).toEqual([]);
    expect(sentTo("POST", /buyer-matching\/profile$/)).toEqual([{ leadId: 31, financing: true }]);

    on("GET", /\/api\/buyer-profiles$/, { body: { buyers: [BEA], total: 1 } });
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ["/api/buyer-profiles"] }); });
    await settle();
    await click(q("add-buyer"));
    await click(byId("buyer-source-existing"));
    await click(byId("buyer-lead"));
    await click(q("buyer-save"));
    expect(q("buyer-form-error")?.textContent).toMatch(/already on your buyer list/);
    expect(sentTo("POST", /buyer-matching\/profile$/)).toHaveLength(1);
  });

  it("a figure it can't read is refused, never saved as something else", async () => {
    await open();
    await click(q("add-buyer"));
    type("buyer-first", "Dee");
    type("buyer-max-price", "60k");
    await click(q("buyer-save"));
    expect(q("buyer-form-error")?.textContent).toMatch(/dollar amounts/);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});

describe("the buyer list", () => {
  beforeEach(() => on("GET", /\/api\/buyer-profiles$/, { body: { buyers: [BEA, CY], total: 2 } }));

  it("shows each buy box, last contact as a date or unknown, and who a blast can't reach", async () => {
    await open();
    const bea = q("buyer-4")!.textContent!;
    expect(bea).toContain("Bea Buyer");
    expect(bea).toContain("AZ · Apache (counties) · $5,000 to $60,000 · up to 40 ac · cash");
    expect(bea).toContain("Last contact: unknown");
    expect(bea).not.toMatch(/stale/i);
    const cy = q("buyer-5")!.textContent!;
    expect(cy).toContain("Last contact: Dec 1, 2026");
    expect(cy).toContain("No email, so a blast can't reach them");
  });

  it("edits a buy box: the form opens on what is stored, and a cleared line is cleared", async () => {
    on("PATCH", /\/api\/buyer-profiles\/4$/, { body: { buyer: { id: 4 } } });
    await open();
    await click(q("edit-buyer-4"));
    expect(byId("buyer-max-price").value).toBe("60000");
    type("buyer-max-price", "80000");
    type("buyer-counties", "");
    await click(q("buyer-save"));
    expect(sentTo("PATCH", /buyer-profiles\/4$/)).toEqual([
      { targetStates: ["AZ"], targetCounties: null, priceRangeMin: 5000, priceRangeMax: 80000, acreageMin: null, acreageMax: 40, financing: true },
    ]);
  });

  it("a failed read is an error with a retry, not an empty list", async () => {
    on("GET", /\/api\/buyer-profiles$/, { status: 403, body: { message: "Owners and admins only" } });
    await open();
    expect(page()).toContain("Couldn't load your buyers");
    expect(page()).not.toContain("Add your first cash buyer");
  });
});

describe("matching", () => {
  beforeEach(() => on("GET", /\/api\/buyer-profiles$/, { body: { buyers: [BEA, CY], total: 2 } }));

  it("says what it costs and what it can set off, matches the property, and opens the blast on it", async () => {
    on("POST", /buyer-matching\/match$/, {
      body: [
        { id: 1, buyerProfileId: 4, matchScore: 91, matchReasons: ["Property in preferred county: Apache"], potentialConcerns: [] },
        { id: 2, buyerProfileId: 5, matchScore: 88, matchReasons: [], potentialConcerns: [] },
      ],
    });
    await open();
    expect(q("match-cost-note")!.textContent).toMatch(/no AI, no credits and no paid data/);
    expect(q("match-cost-note")!.textContent).toMatch(/can email the buyer/);
    expect((q("find-matches") as HTMLButtonElement).disabled).toBe(true);
    await click(byId("match-property"));
    await click(q("find-matches"));
    expect(sentTo("POST", /buyer-matching\/match$/)).toEqual([{ propertyId: 7 }]);
    const results = q("match-results")!.textContent!;
    expect(results).toContain("2 buyers matched. 1 can get a blast");
    expect(results).toContain("Bea Buyer");
    expect(results).toContain("Property in preferred county: Apache");

    await click(q("blast-matches"));
    expect(byId("bb-property").getAttribute("data-value")).toBe("7");
    expect(calls.some((c) => /blast-buyers/.test(c.url)), "nothing is sent by opening it").toBe(false);
  });

  it("a refusal shows the server's reason", async () => {
    on("POST", /buyer-matching\/match$/, { status: 400, body: { message: "This property is sold — it can't be offered to buyers." } });
    await open();
    await click(byId("match-property"));
    await click(q("find-matches"));
    expect(q("match-error")!.textContent).toContain("This property is sold");
    expect(q("match-results")).toBeNull();
  });
});

describe("what a blast says it did", () => {
  async function send(blast: { sentCount: number; failedCount: number; status: string }) {
    on("POST", /blast-buyers$/, (body) =>
      body.dryRun
        ? { body: { recipientCount: 3, recipients: [{ buyerProfileId: 4, name: "Bea Buyer", email: "b@x.test", matchScore: 91 }], suppressedCount: 0 } }
        : { status: 201, body: { recipientCount: 3, blast: { id: "b1", ...blast } } });
    await open();
    await click(q("new-blast-button"));
    await click(byId("bb-property"));
    type("bb-subject", "Land");
    type("bb-body", "Five acres");
    await click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Preview") ?? null);
    await click(q("confirm-send-blast"));
    return h.toasts[h.toasts.length - 1];
  }

  it("some failed: both counts, not the number attempted", async () => {
    const t = await send({ sentCount: 2, failedCount: 1, status: "sent" });
    expect(t.title).toBe("Blast partly sent");
    expect(t.description).toContain("Sent to 2 buyers. The send to 1 buyer failed.");
  });

  it("all sent: the sent count", async () => {
    const t = await send({ sentCount: 3, failedCount: 0, status: "sent" });
    expect(t).toMatchObject({ title: "Blast sent", description: "Sent to 3 buyers." });
  });

  it("none sent: a failure", async () => {
    const t = await send({ sentCount: 0, failedCount: 3, status: "failed" });
    expect(t).toMatchObject({ title: "Blast failed. Nothing was sent", variant: "destructive" });
  });

  it("changing the audience after the preview turns Send off until it is previewed again", async () => {
    // (2027-01-01) One recipient, named: Send counts the ticked names now, and the server always sends them.
    on("POST", /blast-buyers$/, { body: { recipientCount: 1, recipients: [{ buyerProfileId: 4, name: "Bea Buyer", email: "b@x.test", matchScore: 91 }], suppressedCount: 0 } });
    await open();
    await click(q("new-blast-button"));
    await click(byId("bb-property"));
    type("bb-subject", "Land");
    type("bb-body", "Five acres");
    await click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Preview") ?? null);
    expect((q("confirm-send-blast") as HTMLButtonElement).disabled).toBe(false);
    type("bb-score", "10");
    expect((q("confirm-send-blast") as HTMLButtonElement).disabled).toBe(true);
  });

  it("names who said no and lists everyone else with a tick; an unticked buyer is not sent it", async () => {
    const recipients = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ buyerProfileId: n, name: `Buyer ${n}`, email: `b${n}@x.test`, matchScore: 90 }));
    on("POST", /blast-buyers$/, (body) =>
      body.dryRun
        ? { body: { recipientCount: 7, recipients, declinedCount: 1, declined: [{ buyerProfileId: 9, name: "Nora No" }], suppressedCount: 0, noEmail: [{ buyerProfileId: 11, name: "Noel Nomail" }], otherFinancingCount: 2 } }
        : { status: 201, body: { recipientCount: 6, blast: { id: "b1", sentCount: 6, failedCount: 0, status: "sent" } } });
    await open();
    await click(q("new-blast-button"));
    await click(byId("bb-property"));
    type("bb-subject", "Land");
    type("bb-body", "Five acres");
    const preview = () => click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Preview") ?? null);
    await preview();
    expect(q("blast-declined")!.textContent).toBe("1 left out: this buyer said no to this propertyNora No");
    expect(q("blast-no-email")!.textContent).toBe("1 left out: no email address on fileNoel Nomail");
    expect(q("blast-other-financing")!.textContent).toBe('2 left out: not marked as cash buyersChoose "Any financing" above to include them.');
    const ticks = () => [...document.querySelectorAll<HTMLInputElement>('[data-testid^="blast-buyer-"]')];
    expect(ticks()).toHaveLength(7);
    expect(ticks()[6].closest("label")!.textContent).toContain("Buyer 7");
    const sendButton = () => q("confirm-send-blast") as HTMLButtonElement;
    expect(sendButton().textContent).toContain("Send to 7 buyers");

    for (const t of ticks()) await click(t);
    expect(sendButton().disabled).toBe(true);
    for (const t of ticks().slice(0, 6)) await click(t);
    expect(sendButton().textContent).toContain("Send to 6 buyers");
    await click(sendButton());
    expect(sentTo("POST", /blast-buyers$/).filter((b) => !b.dryRun).map((b) => b.leaveOutBuyerIds)).toEqual([[7]]);
  });

  it("a new audience starts with everyone ticked", async () => {
    on("POST", /blast-buyers$/, { body: { recipientCount: 1, recipients: [{ buyerProfileId: 4, name: "Bea Buyer", email: "b@x.test", matchScore: 91 }], suppressedCount: 0 } });
    await open();
    await click(q("new-blast-button"));
    await click(byId("bb-property"));
    type("bb-subject", "Land");
    type("bb-body", "Five acres");
    const preview = () => click(Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Preview") ?? null);
    await preview();
    await click(q("blast-buyer-4"));
    type("bb-score", "10");
    await preview();
    expect((q("blast-buyer-4") as HTMLInputElement).checked).toBe(true);
  });

  it("the sent blast names each buyer and gives each failure's reason", async () => {
    h.blastId = "b1";
    const base = { email: "b@x.test", matchScore: 91, sentAt: null, respondedAt: null, responseNotes: null };
    on("GET", /\/api\/buyer-blasts\/b1$/, {
      body: {
        blast: { id: "b1", propertyId: 7, subject: "Land", bodySnapshot: null, recipientCount: 2, sentCount: 1, failedCount: 1, repliedCount: 0 },
        recipients: [
          { ...base, id: "r1", buyerProfileId: 4, status: "sent", failureReason: null, buyerFirstName: "Bea", buyerLastName: "Buyer" },
          { ...base, id: "r2", buyerProfileId: 5, status: "failed", failureReason: "Mailbox refused", buyerFirstName: "", buyerLastName: "" },
        ],
      },
    });
    await open();
    const cells = Array.from(document.querySelectorAll("tbody tr")).map((r) => r.querySelector("td")!.textContent);
    expect(cells).toEqual(["Bea Buyer", "Buyer #5"]);
    expect(page()).toContain("Mailbox refused");
    expect(page()).toContain("1 sent · 1 failed");
  });
});
