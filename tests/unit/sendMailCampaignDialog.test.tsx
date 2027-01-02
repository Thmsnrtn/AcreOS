// @vitest-environment jsdom
/**
 * Mailing a campaign starts with nobody picked, says who is left out and what
 * it costs before anything is sent, and never shows "0 mailed" as a success.
 *
 * The real campaigns page, drawer and dialogs are rendered. Only fetch is
 * answered here; what the server answers is proved in
 * campaignMailGoesToWhoWasPicked.test.ts. Nothing is mailed.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { queryClient } from "../../client/src/lib/queryClient";

vi.mock("../../client/src/components/campaign-analytics", () => ({ CampaignAnalytics: () => null }));
vi.mock("../../client/src/components/settings/mail-lane-card", () => ({ MailLaneCard: () => null }));

const lead = (id: number, firstName: string, over: object = {}) => ({
  id, firstName, lastName: "Lee", type: "seller", address: "1 Elm", city: "Austin", state: "TX", zip: "78701", ...over,
});
const LEADS = [
  lead(1, "Ana"),
  lead(2, "Bo", { type: "buyer" }),
  lead(3, "Cy", { zip: null }),
  lead(4, "Di", { mailOptOutDate: "2026-01-01" }),
  lead(5, "Ed", { doNotContact: true }),
];
const QUOTE = {
  lane: "house", refusal: null, perPieceCost: 125, totalCost: 125, recipientCount: 1, leftOut: [], pieceType: "postcard_4x6",
  isTestMode: false, purchasedCredits: 1000, hasEnoughCredits: true, creditsNeeded: 0,
};
const SENT = { success: true, isTestMode: false, piecesQueued: 1, piecesFailed: 0, piecesUnconfirmed: 0, totalCost: 1.25, refunded: 0, leftOut: [], message: "1 mailed." };

let campaign: Record<string, unknown>;
let quote: object;
let sendAnswer: { status: number; body: object };
let role: object;
let orders: object[];
let asked: string[];
let sent: Array<{ url: string; method: string; body: Record<string, unknown> }>;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  campaign = { id: 4, organizationId: 1, name: "Fall", type: "direct_mail", status: "draft", totalSent: 0, totalResponded: 0, spent: "0", budget: null, subject: "Your land", content: "Hi {{firstName}}", scheduledDate: null };
  quote = QUOTE;
  sendAnswer = { status: 200, body: SENT };
  role = { role: "owner", permissions: { canCreateCampaign: true } };
  sent = [];
  orders = [];
  asked = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method !== "GET") {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      sent.push({ url, method, body });
      if (url.endsWith("/pre-send-check")) return answer(quote);
      if (url.endsWith("/send-direct-mail")) return answer(sendAnswer.body, sendAnswer.status);
      if (url.endsWith("/test-send")) return answer({ error: "BAD_REQUEST", message: "The test email was not sent. Your sending domain is not verified.", statusCode: 400 }, 400);
      if (method === "PUT") return answer((campaign = { ...campaign, ...body }));
      return answer({});
    }
    asked.push(url);
    if (url.startsWith("/api/mailing-orders")) return answer(orders);
    if (url.startsWith("/api/leads?")) return answer({ data: LEADS, total: LEADS.length, page: 1, pageSize: 50, totalPages: 1 });
    if (/\/api\/campaigns(\?|$)/.test(url)) return answer([campaign]);
    if (url.includes("/api/me/permissions")) return answer(role);
    if (url.includes("/mail-attribution")) return answer({ totalSent: 0, totalCostCents: 0, attributedResponses: 0, responseRate: null, costPerResponse: null, estimatedDeliveryDate: null, industryBenchmark: null });
    if (url.includes("/api/campaigns/") || url === "/api/ab-tests") return answer([]);
    return answer({});
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = (id: string) => byId(id)?.textContent ?? null;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
const click = async (id: string) => {
  const el = byId(id);
  expect(el, id).not.toBeNull();
  await act(async () => el!.click());
  await settle();
};
const type = async (id: string, value: string) => {
  const el = byId(id) as HTMLInputElement | HTMLTextAreaElement;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
async function openDrawer() {
  const { CampaignsContent } = await import("../../client/src/components/campaigns-content");
  await act(async () => root.render(<TooltipProvider><QueryClientProvider client={queryClient}><CampaignsContent /></QueryClientProvider></TooltipProvider>));
  await settle();
  await click("card-campaign-4");
}
async function toConfirm() {
  await openDrawer();
  await click("button-send-mail");
  await click("checkbox-recipient-1");
  await click("button-review-mail");
}
const mailings = () => sent.filter((s) => s.url.endsWith("/send-direct-mail"));

describe("who is mailed", () => {
  it("starts with nobody; 'everyone' passes over buyers and people mail cannot reach", async () => {
    await openDrawer();
    await click("button-send-mail");
    expect(text("text-recipient-count")).toBe("0 leads chosen");
    expect((byId("button-review-mail") as HTMLButtonElement).disabled).toBe(true);
    for (const id of [3, 4, 5]) expect((byId(`checkbox-recipient-${id}`) as HTMLButtonElement).disabled, String(id)).toBe(true);
    expect(text("list-recipients")).toContain("No complete mailing address");
    await click("checkbox-recipient-all");
    expect(text("text-recipient-count")).toBe("1 lead chosen");
    await click("button-review-mail");
    expect(sent.find((s) => s.url === "/api/campaigns/4/pre-send-check")?.body).toEqual({ pieceType: "postcard_4x6", leadIds: [1] });
    await click("button-confirm-send");
    expect(mailings().map((s) => s.body)).toEqual([{ pieceType: "postcard_4x6", leadIds: [1] }]);
  });

  it("a buyer ticked by name is mailed", async () => {
    await openDrawer();
    await click("button-send-mail");
    await click("checkbox-recipient-2");
    await click("button-review-mail");
    await click("button-confirm-send");
    expect(mailings()[0].body.leadIds).toEqual([2]);
  });
});

describe("what it costs", () => {
  const sendDisabled = () => (byId("button-confirm-send") as HTMLButtonElement).disabled;

  it("house mail shows purchased credits, and stops when they are short", async () => {
    quote = { ...QUOTE, purchasedCredits: 100, hasEnoughCredits: false, creditsNeeded: 25 };
    await toConfirm();
    expect(text("text-mail-price")).toContain("You have $1.00 of purchased credits. You need $0.25 more.");
    expect(sendDisabled()).toBe(true);
  });

  it("own-account mail says that account bills it", async () => {
    quote = { ...QUOTE, lane: "own_account", perPieceCost: 0, totalCost: 0, purchasedCredits: null };
    await toConfirm();
    expect(text("text-mail-price")).toBe("Printed and billed by your own mail account. No RangeMeridian credits are needed.");
    expect(text("text-mail-is-real")).toContain("real mail");
    expect(sendDisabled()).toBe(false);
  });

  it("a refusal and the people left out are said before the send", async () => {
    quote = { ...QUOTE, refusal: "The campaign's content still says [Your Name].", recipientCount: 0, leftOut: [{ reason: "Missing from the lead: county", count: 12, leads: ["Ana Lee"] }] };
    await toConfirm();
    expect(text("text-mail-refusal")).toContain("[Your Name]");
    expect(text("list-mail-left-out")).toContain("12 leads left out");
    expect(text("list-mail-left-out")).toContain("Ana Lee and 11 more");
    expect(sendDisabled()).toBe(true);
  });
});

describe("the result", () => {
  it("says how many were mailed and who was left out", async () => {
    sendAnswer.body = { ...SENT, leftOut: [{ reason: "Not mailed: address undeliverable", count: 1, leads: ["Bo Lee"] }] };
    await toConfirm();
    await click("button-confirm-send");
    expect(text("text-mail-sent")).toBe("1 piece mailed.");
    expect(text("mail-send-result")).toContain("$1.25 of purchased credits charged.");
    expect(text("list-mail-left-out")).toContain("Bo Lee");
  });

  it.each([
    ["everyone left out", 409, { error: "ALL_RECIPIENTS_FILTERED", message: "x", statusCode: 409, leftOut: [{ reason: "Already mailed in the last 90 days", count: 1, leads: ["Ana Lee"] }] }],
    ["every piece refused", 200, { ...SENT, success: false, piecesQueued: 0, totalCost: 0, message: "Nothing was mailed. 1 left out.", leftOut: [{ reason: "Not mailed: bad", count: 1, leads: ["Ana Lee"] }] }],
  ])("%s is not shown as a success", async (_name, status, body) => {
    sendAnswer = { status, body };
    await toConfirm();
    await click("button-confirm-send");
    expect(byId("dialog-send-mail")!.querySelector("h2")!.textContent).toBe("Nothing was mailed");
    expect(text("text-mail-sent")).toContain("Nothing was mailed");
    expect(text("list-mail-left-out")).toContain("Ana Lee");
  });

  it("a mailing still going out says so, claims no final number, and the campaign shows it", async () => {
    sendAnswer = { status: 200, body: { ...SENT, inProgress: true, piecesQueued: 40, totalCost: 375, message: "This mailing is going out now: 40 of 300 done so far." } };
    await toConfirm();
    orders = [mailing({ status: "sending", sentPieces: 40, completedAt: null })];
    await click("button-confirm-send");
    expect(byId("dialog-send-mail")!.querySelector("h2")!.textContent).toBe("Your mail is going out");
    expect(text("text-mail-sent")).toContain("40 of 300 done so far");
    expect(text("mail-send-result")).not.toMatch(/charged|pieces mailed/);
    expect(text("mailing-9")).toContain("Mailing now: 40 of 300");
  });

  it("an answer that never came does not claim nothing was sent", async () => {
    sendAnswer = { status: 500, body: { error: "INTERNAL_ERROR", message: "x", statusCode: 500 } };
    await toConfirm();
    await click("button-confirm-send");
    expect(text("text-mail-send-error")).toContain("some of this mail may have gone out");
    expect(text("text-mail-send-error")).toContain("Look at Mailings on the campaign");
    expect(asked.filter((u) => u === "/api/mailing-orders?campaignId=4")).toHaveLength(2); // read again after the error
    expect(byId("mail-send-result")).toBeNull();
  });
});

const mailing = (over: object = {}) => ({
  id: 9, status: "completed", mailType: "letter", totalPieces: 300, sentPieces: 300, failedPieces: 0, testPieces: 0,
  errorMessage: null, completedAt: "2026-06-01T10:05:00Z", createdAt: "2026-06-01T10:00:00Z", ...over,
});

describe("the campaign's mailings", () => {
  const STOPPED = "This mailing stopped before it was finished. 120 pieces were mailed and 180 were not.";
  it.each([
    ["all mailed", {}, "300 of 300 mailed"],
    ["stopped part-way", { sentPieces: 120, failedPieces: 180, errorMessage: STOPPED }, `120 of 300 mailed`],
    ["nothing mailed", { status: "failed", sentPieces: 0, failedPieces: 300 }, "Nothing was mailed"],
    ["a test", { sentPieces: 0, testPieces: 300 }, "Test only. Nothing was printed"],
    ["an older test, counted as sent", { testPieces: 300 }, "Test only. Nothing was printed"],
    ["going out", { status: "sending", sentPieces: 38, failedPieces: 2, completedAt: null }, "Mailing now: 40 of 300"],
    ["a test going out", { status: "sending", sentPieces: 0, testPieces: 40, completedAt: null }, "Sending a test: 40 of 300"],
    ["not started", { status: "pending", sentPieces: 0, completedAt: null }, "Getting ready to mail 300"],
    ["being settled", { status: "settling", sentPieces: 40, completedAt: null }, "Stopped part-way. Working out what was mailed"],
  ])("%s", async (_name, over, line) => {
    orders = [mailing(over)];
    await openDrawer();
    expect(text("mailing-9")).toContain(line);
    expect(text("mailing-9")!.includes(STOPPED)).toBe("errorMessage" in over);
  });

  it("an internal note on an order that never started is not shown", async () => {
    orders = [mailing({ status: "failed", sentPieces: 0, completedAt: null, errorMessage: "raw note" })];
    await openDrawer();
    expect(text("mailing-9")).toContain("Nothing was mailed");
    expect(text("mailing-9")).not.toContain("raw note");
  });

  it("a campaign with no mailings shows no empty box", async () => {
    await openDrawer();
    expect(byId("list-mailings")).toBeNull();
    expect(container.textContent + document.body.textContent!).not.toContain("Mailings");
  });

  it("one going out is read again until it is done, and then the campaign's own numbers are", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    try {
      orders = [mailing({ status: "sending", sentPieces: 40, completedAt: null })];
      const { CampaignMailings } = await import("../../client/src/components/campaign-mailings");
      await act(async () => root.render(<QueryClientProvider client={queryClient}><CampaignMailings campaignId={4} /></QueryClientProvider>));
      await pass(100);
      expect(text("mailing-9")).toContain("40 of 300");
      const refreshed = vi.spyOn(queryClient, "invalidateQueries");
      orders = [mailing()];
      await pass(5_100);
      expect(text("mailing-9")).toContain("300 of 300 mailed");
      expect(refreshed).toHaveBeenCalledWith({ queryKey: ["/api/campaigns"] });
      const reads = asked.length;
      await pass(30_000);
      expect(asked).toHaveLength(reads);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the drawer", () => {
  it("shows the new state after Activate", async () => {
    await openDrawer();
    expect(text("button-toggle-status")).toContain("Activate");
    await click("button-toggle-status");
    expect(sent.at(-1)).toMatchObject({ method: "PUT", body: { status: "active" } });
    expect(text("button-toggle-status")).toContain("Pause");
  });

  it("edits a campaign nobody has received, and shows the new words", async () => {
    await openDrawer();
    await click("button-edit-campaign");
    await type("input-edit-content", "Hi, I am [Your Name] with {{offerAmount}}");
    expect(text("text-copy-needs-words")).toContain("[Your Name], {{offerAmount}}");
    await type("input-edit-content", "Hi, I am Pat");
    expect(byId("text-copy-needs-words")).toBeNull();
    await click("button-save-campaign");
    const put = sent.find((s) => s.method === "PUT")!;
    expect(put.body).toEqual({ name: "Fall", subject: "Your land", content: "Hi, I am Pat", scheduledDate: null, budget: null });
    expect(byId("dialog-edit-campaign")).toBeNull();
    expect(container.textContent).toContain("Hi, I am Pat");
  });

  it("offers no edit once somebody has received it", async () => {
    campaign.totalSent = 1;
    await openDrawer();
    expect(byId("button-edit-campaign")).toBeNull();
  });

  it("offers no send or edit to a role that cannot send", async () => {
    role = { role: "member", permissions: { canCreateCampaign: false } };
    await openDrawer();
    expect((byId("button-send-mail") as HTMLButtonElement).disabled).toBe(true);
    expect(byId("button-edit-campaign")).toBeNull();
  });

  it("offers no A/B test", async () => {
    await openDrawer();
    expect(document.body.textContent).not.toMatch(/A\/B|variant/i);
  });
});
