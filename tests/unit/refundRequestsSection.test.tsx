// @vitest-environment jsdom
/**
 * "Refund requests" on the founder's Decisions page, rendered. The words come
 * from the real server function (refundWords), so what is checked here is what
 * the founder reads for each kind of request, and what a press sends.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import type { RefundRequest } from "@shared/schema";
import ts from "typescript";
import { readFileSync } from "node:fs";
import { ON_DECISIONS } from "../../server/services/refunds/refundAlerts";
import { refundWords, type OtherRefund } from "../../server/services/refunds/refundWords";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: { title: string }) => toasts.push(t.title) }), toast: vi.fn() }));

import { queryClient } from "../../client/src/lib/queryClient";
import { RefundRequestsSection } from "../../client/src/components/founder/RefundRequestsSection";

const LIST = "/api/founder/refund-requests";
const correction = (kind: string) => ({ correction: { kind, subscriptionId: "sub_1", invoiceId: "in_1", refundedBeforeCents: 0 } });
const guarantee = (failed: string[] = []) => ({ failed, firstCharge: { chargeId: "ch_1" } });

function item(over: Partial<RefundRequest>, others: OtherRefund[] = [], overdue = false) {
  const row = {
    id: 41, organizationId: 7, userId: null, stripeChargeId: "ch_1", stripePaymentIntentId: null, amountCents: 61_250, reason: "It isn't for me",
    status: "pending", autoApproved: false, processedAt: null, processedBy: null, stripeRefundId: null, createdAt: new Date(Date.now() - 3 * 86_400_000),
    eligibility: null, brake: null, dueAt: null, attempts: 0, lastError: null, deniedReason: null, ...over,
  } as RefundRequest;
  return { ...row, organizationName: "Acme Land", overdue, words: refundWords(row, "Acme Land", others) };
}

let host: HTMLDivElement;
let root: Root;
let queue: unknown[] = [];
let listStatus = 200;
let sent: Array<{ url: string; body: unknown }> = [];
let answer: () => Response | Promise<Response>;
const realFetch = globalThis.fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };
const text = () => host.textContent?.replace(/\s+/g, " ") ?? "";
const buttons = () => Array.from(host.querySelectorAll("button"));
const button = (label: string) => buttons().find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
const press = async (label: string) => {
  expect(button(label), label).toBeTruthy();
  await act(async () => button(label).click());
  await settle();
};
const type = async (value: string) => {
  const box = host.querySelector("textarea")!;
  expect(host.querySelector(`label[for="${box.id}"]`)).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const show = async (...items: unknown[]) => {
  queue = items;
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(RefundRequestsSection))); });
  await settle();
};

beforeEach(() => {
  sent = [];
  toasts.length = 0;
  listStatus = 200;
  answer = () => { queue = []; return json({ ok: true }); };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET") return listStatus === 200 ? json({ requests: queue, count: queue.length }) : json({ message: "no" }, listStatus);
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return answer();
  }) as typeof fetch;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  globalThis.fetch = realFetch;
});

describe("what each kind of request says", () => {
  const cases: Array<[string, ReturnType<typeof item>, string[], string[]]> = [
    ["a refund we owe, over the limit", item({ brake: "B8", eligibility: correction("plan_overlap") }), ["We owe them what the older plan charged", "It's over $500, and refunds that size wait for your yes."], ["Approve", "Deny"]],
    ["a charge after the plan ended, while refunds are paused", item({ brake: "B7", eligibility: correction("charged_after_refund") }), ["their card was charged again", "Automatic refunds paused because too many went out at once. The limit is 10 refunds or $5,000 in 24 hours."], ["Approve", "Deny"]],
    ["asked for after the 30 days", item({ brake: "B5", eligibility: guarantee(["E3"]) }), ["They asked for their first payment back. They wrote: “It isn't for me”", "more than 30 days after the payment, so our guarantee doesn't cover it."], ["Approve", "Deny"]],
    ["a second guarantee refund", item({ brake: "B1", eligibility: guarantee(["E3", "E6"]) }, [{ id: 3, status: "processed", amountCents: 4900, stripeChargeId: "ch_0", eligibility: null }]), ["They already had one refund under our guarantee, and it covers only one. They asked more than 30 days"], ["Approve", "Deny"]],
    ["held behind a request that is gone", item({ brake: "B1", eligibility: guarantee() }), ["Another refund for this charge was in the way. It isn't any more."], ["Approve", "Deny"]],
    ["Stripe did not show the charge as paid", item({ brake: "B5", eligibility: { ...guarantee(["E3"]), execution: { releasedAt: "2026-12-30T00:00:00Z" } } }), ["Stripe didn't show this payment as completed", "Approving looks again first."], ["Approve", "Deny"]],
    ["already part refunded", item({ brake: "B3", eligibility: guarantee(["E4"]) }), ["already refunded in Stripe. Approving can't send this. If money is still owed, refund it on this charge in Stripe, then close this request."], ["Close request"]],
    ["disputed", item({ brake: "B2", eligibility: guarantee(["E4"]) }), ["disputed this payment with their bank", "Approving can't send this. Wait until the dispute is over."], ["Close request"]],
    ["another request refunded the charge", item({ brake: "B8", eligibility: correction("plan_overlap") }, [{ id: 40, status: "processed", amountCents: 1000, stripeChargeId: "ch_1", eligibility: null }]), ["Request #40 already refunded $10 of this charge", "Approving can't send this."], ["Close request"]],
    ["another request for the charge is open", item({ brake: "B1", eligibility: guarantee() }, [{ id: 40, status: "uncertain", amountCents: 1000, stripeChargeId: "ch_1", eligibility: null }]), ["Request #40 for the same charge isn't settled yet. Settle that one first"], ["Deny"]],
    ["no charge on record", item({ stripeChargeId: null }), ["They asked for a refund.", "no record of which payment"], ["Close request"]],
    ["retries used up", item({ autoApproved: true, attempts: 3, lastError: "No such key", eligibility: guarantee() }), ["Sending it failed 3 times, so we stopped trying. No money has moved.", "Last error: No such key"], ["Approve", "Deny"]],
    ["still retrying", item({ autoApproved: true, attempts: 1, lastError: "timeout", eligibility: guarantee() }), ["We'll try again on our own, so you can leave this one."], ["Approve", "Deny"]],
    ["approved once, and it failed", item({ brake: "B8", attempts: 1, lastError: "try later", eligibility: correction("plan_overlap") }), ["The last try to send it failed before any money moved.", "Last error: try later"], ["Approve", "Deny"]],
    ["outcome unknown", item({ status: "uncertain", brake: "B6", lastError: "Request timed out", eligibility: guarantee() }), ["never got a clear answer, so the money may or may not have gone back. We won't send it again on our own.", "If it was refunded, we mark it as refunded, end any paid plan they have, and email them.", "nothing is sent unless you approve it", "Last error: Request timed out"], ["Stripe shows it was refunded", "Stripe shows it wasn't"]],
    ["sent but not saved", item({ status: "uncertain", brake: "B6", stripeRefundId: "re_9", eligibility: correction("plan_overlap") }), ["Stripe told us refund re_9 went out, but we couldn't save that here.", "If it was refunded, we mark it as refunded and email them. Their plan doesn't change."], ["Stripe shows it was refunded", "Stripe shows it wasn't"]],
    ["stuck", item({ status: "processing", eligibility: guarantee() }), ["We started sending it and never finished"], ["Stripe shows it was refunded", "Stripe shows it wasn't"]],
    ["checked, and not refunded", item({ brake: "B6", attempts: 1, lastError: "Stripe may or may not have refunded", eligibility: { ...guarantee(), execution: { lastAttemptAt: "2026-12-29T00:00:00Z", resolution: { at: "2026-12-30T00:00:00Z" } } } }), ["Stripe was checked and showed this had not gone out"], ["Approve", "Deny"]],
  ];
  it.each(cases)("%s", async (_name, it, says, offers) => {
    await show(it);
    expect(text()).toContain("Refund requests (1)");
    expect(text()).toContain("$612.50 · Acme Land");
    expect(text()).toContain("opened 3 days ago");
    for (const s of says) expect(text()).toContain(s);
    expect(buttons().map((b) => b.textContent)).toEqual(offers);
    if (it.stripeChargeId) expect(text()).toContain("Stripe charge ch_1");
    expect(text()).not.toMatch(/\bbrake\b|predicate|\b[BE][1-8]\b|\/api\/|undefined|null/i);
    if (_name.startsWith("checked")) expect(text()).not.toContain("Last error"); // it is about before the check
  });

  it("overdue is said only when it is", async () => {
    await show(item({}, [], true), { ...item({}), id: 42 });
    expect(text().match(/Overdue/g)).toHaveLength(1);
    expect(host.querySelector('[data-testid="refund-request-41"]')?.textContent).toContain("Overdue");
  });

  it("nothing waiting: nothing shown", async () => {
    await show();
    expect(host.innerHTML).toBe("");
  });

  it("a failed load is an error with a retry, not an empty queue", async () => {
    listStatus = 403;
    await show(item({}));
    expect(text()).toContain("Refund requests");
    expect(text()).not.toContain("Acme Land");
    listStatus = 200;
    await act(async () => buttons()[0].click());
    await settle();
    expect(text()).toContain("Acme Land");
  });
});

describe("where the alerts send the founder", () => {
  it("is this section, on the Decisions page", async () => {
    const page = "client/src/pages/founder-decisions.tsx";
    const rendered: string[] = [];
    const walk = (n: ts.Node): void => {
      if (ts.isJsxSelfClosingElement(n)) rendered.push(n.tagName.getText());
      ts.forEachChild(n, walk);
    };
    walk(ts.createSourceFile(page, readFileSync(page, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
    expect(rendered.filter((n) => n === "RefundRequestsSection")).toHaveLength(1);
    await show(item({}));
    const named = /"(.+)" on the Decisions page/.exec(ON_DECISIONS)![1];
    expect(text().startsWith(named)).toBe(true);
  });
});

describe("deciding", () => {
  it("approve asks first, naming the amount, and a double click sends once", async () => {
    let let_go: () => void = () => undefined;
    answer = () => new Promise((done) => { let_go = () => { queue = []; done(json({ ok: true, bundleErrors: [] })); }; });
    await show(item({ brake: "B5", eligibility: guarantee(["E3"]) }), { ...item({}), id: 42 });
    await press("Approve");
    expect(sent).toEqual([]);
    expect(text()).toContain("Send $612.50 back to Acme Land? Stripe returns it the way they paid, any paid plan they have ends, and we email them.");
    const yes = button("Yes, send $612.50");
    await act(async () => { yes.click(); yes.click(); });
    await settle();
    expect(sent.map((s) => s.url)).toEqual([`${LIST}/41/approve`]);
    expect(buttons().every((b) => b.disabled)).toBe(true); // the other request's too
    await act(async () => let_go());
    await settle();
    expect(toasts).toEqual(["$612.50 sent back"]);
    expect(host.innerHTML).toBe("");
    expect(sent).toHaveLength(1);
  });

  it("cancel sends nothing", async () => {
    await show(item({ eligibility: correction("plan_overlap"), brake: "B8" }));
    await press("Approve");
    expect(text()).toContain("Their plan doesn't change.");
    await press("Cancel");
    expect(button("Yes, send $612.50")).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("deny needs a reason, and says the customer is emailed it", async () => {
    await show(item({ brake: "B5", eligibility: guarantee(["E3"]) }));
    await press("Deny");
    expect(text()).toContain("No money goes back. We email the customer your reason exactly as you write it.");
    expect(text()).toContain("Reason (the customer reads this)");
    expect(button("Deny and email them").disabled).toBe(true);
    await type("   ");
    expect(button("Deny and email them").disabled).toBe(true);
    await type(" It was 60 days ago. ");
    await press("Deny and email them");
    expect(sent).toEqual([{ url: `${LIST}/41/deny`, body: { reason: "It was 60 days ago." } }]);
  });

  it("a refund nobody asked for: denying it emails nobody, and the screen says so", async () => {
    await show(item({ brake: "B8", eligibility: correction("plan_overlap") }));
    await press("Deny");
    expect(text()).toContain("Nobody is emailed, because they didn't ask for this refund.");
    expect(text()).not.toContain("We email the customer");
    expect(text()).not.toContain("the customer reads this");
    expect(buttons().map((b) => b.textContent)).toEqual(["Approve", "Deny", "Yes, with this reason", "Cancel"]);
  });

  it.each([["Stripe shows it was refunded", "Yes, it was refunded", "refunded"], ["Stripe shows it wasn't", "Yes, it wasn't refunded", "not_refunded"]])("%s", async (label, yes, outcome) => {
    await show(item({ status: "uncertain" }));
    await press(label);
    expect(sent).toEqual([]);
    await press(yes);
    expect(sent).toEqual([{ url: `${LIST}/41/resolve-uncertain`, body: { outcome, reason: "" } }]);
  });

  it("the server's refusal is shown, with what the request says now", async () => {
    await show(item({ brake: "B5", eligibility: guarantee(["E3"]) }));
    answer = () => {
      queue = [item({ brake: "B3", eligibility: guarantee(["E3"]) })];
      return json({ error: "Conflict", message: "Nothing was sent: $10.00 of the charge was already refunded.", statusCode: 409 }, 409);
    };
    await press("Approve");
    await press("Yes, send $612.50");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Nothing was sent: $10.00 of the charge was already refunded.");
    expect(buttons().map((b) => b.textContent)).toEqual(["Close request"]);
    expect(toasts).toEqual([]);
  });

  it("no answer is not called a failure, also when the request has left the list", async () => {
    await show(item({}));
    answer = () => { queue = []; throw new TypeError("Failed to fetch"); };
    await press("Approve");
    await press("Yes, send $612.50");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("this may have gone through");
  });

  it("a refund that went out while something after it failed says both", async () => {
    await show(item({}));
    answer = () => { queue = []; return json({ ok: true, bundleErrors: ["downgrade failed: x"] }); };
    await press("Approve");
    await press("Yes, send $612.50");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("$612.50 sent back, but what follows it didn't all work: downgrade failed: x");
  });

  it("a typed reason survives a failed send", async () => {
    await show(item({ brake: "B5", eligibility: guarantee(["E3"]) }));
    answer = () => json({ message: "Something broke on our side." }, 500);
    await press("Deny");
    await type("Too late");
    await press("Deny and email them");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Something broke on our side.");
    expect(host.querySelector("textarea")?.value).toBe("Too late");
    expect(button("Deny and email them").disabled).toBe(false);
  });
});
