// @vitest-environment jsdom
/**
 * An email or text campaign can be sent, and the person sees what happened.
 *
 * Before 2026-12-21 POST /api/campaigns/:id/send-email and /send-sms had no
 * caller: a customer could write and "Activate" an email campaign and nothing
 * ever went out.
 *
 * The REAL dialog is rendered and its fetch is wired to the REAL route
 * handlers, so every sentence asserted here is one the server wrote. The email
 * transport and the SMS sender are stubs that record; nothing is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

type Lead = Record<string, unknown> & { id: number; email: string | null; phone: string | null };
const S = vi.hoisted(() => ({
  leads: [] as Array<Record<string, unknown> & { id: number }>,
  campaign: {} as Record<string, unknown>,
  alreadySent: [] as number[],
  suppressed: [] as string[],
  failFor: [] as string[],
  emailIdentity: true,
  smsNumber: true,
  balance: 100_000,
  emails: [] as string[],
  texts: [] as string[],
  counted: [] as number[],
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/credits", () => ({
  creditService: {
    deductCredits: async (_o: number, cents: number) => (S.balance < cents ? null : ((S.balance -= cents), { id: 1, amountCents: -cents })),
    addCredits: async (_o: number, cents: number) => ((S.balance += cents), { id: 2 }),
    getBalance: async () => S.balance,
  },
  usageMeteringService: {},
}));
vi.mock("../../server/services/emailService", () => ({
  counterpartyEmailIdentityStatus: async () => ({ canSend: S.emailIdentity, ownSesCredentials: false }),
  emailService: {
    sendEmail: async (o: { to: string }) => {
      if (S.failFor.includes(o.to)) return { success: false, error: "Mailbox does not exist" };
      S.emails.push(o.to);
      return { success: true };
    },
  },
}));
vi.mock("../../server/services/emailSuppressions", () => ({
  filterSuppressed: async (emails: string[]) => ({ allowed: [], suppressed: emails.filter((e) => S.suppressed.includes(e)) }),
}));
vi.mock("../../server/services/smsService", () => ({
  orgHasConnectedSmsIdentity: async () => S.smsNumber,
  sendOrgSMS: async (o: { to: string }) => (S.texts.push(o.to), { success: true }),
}));
vi.mock("../../server/services/activation", () => ({ recordActivationEventAsync: () => undefined }));
vi.mock("../../server/storage", () => {
  const insert = () => ({ values: async () => [] });
  const db = {
    select: () => ({ from: () => ({ where: async () => S.alreadySent.map((leadId) => ({ leadId })) }) }),
    insert,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert }),
  };
  return {
    db,
    storage: {
      getCampaign: async () => S.campaign,
      getLead: async (_o: number, id: number) => S.leads.find((l) => l.id === id),
      updateCampaign: async () => undefined,
      recordCampaignSends: async (_o: number, _c: number, sent: number) => void S.counted.push(sent),
    },
  };
});

import { queryClient } from "../../client/src/lib/queryClient";
import { SendCampaignDialog } from "../../client/src/components/send-campaign-dialog";
import { CampaignsContent } from "../../client/src/components/campaigns-content";
import type { Campaign } from "../../shared/schema";

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
const routes = new Map<string, Handler>();
const requests: Array<{ url: string; key: string | null; leadIds: number[] }> = [];
/** Answers the Nth send request in place of the server (1-based). */
let mayCreate = true;
let priceFails = false;
let intercept: ((n: number) => Response | Error | null) | null = null;

async function serve(path: string, params: Record<string, string>, body?: unknown): Promise<Response> {
  const r = { statusCode: 200, body: undefined as unknown };
  const res = { status: (c: number) => ((r.statusCode = c), res), json: (b: unknown) => ((r.body = b), res), setHeader: () => res };
  await routes.get(path)!(
    { params, body, headers: {}, organization: { id: 5, settings: {} }, user: { id: "u1" }, isFounder: false },
    res,
  );
  return new Response(JSON.stringify(r.body), { status: r.statusCode, headers: { "Content-Type": "application/json" } });
}

async function fetchMock(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  if (url.startsWith("/api/leads?")) {
    const data = S.leads;
    return new Response(JSON.stringify({ data, total: data.length, page: 1, pageSize: 50, totalPages: 1 }), { status: 200 });
  }
  if (url === "/api/pricing/rates" && priceFails) return new Response(JSON.stringify({ message: "down" }), { status: 500 });
  if (url === "/api/pricing/rates") return serve("get /api/pricing/rates", {});
  const m = url.match(/^\/api\/campaigns\/9\/(send-email|send-sms)$/);
  if (m && init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { leadIds: number[] };
    requests.push({ url, key: new Headers(init.headers).get("Idempotency-Key"), leadIds: body.leadIds });
    const instead = intercept?.(requests.length) ?? null;
    if (instead instanceof Error) throw instead;
    return instead ?? serve(`post /api/campaigns/:id/${m[1]}`, { id: "9" }, body);
  }
  if (url === "/api/campaigns" && !init?.method) return new Response(JSON.stringify([S.campaign]), { status: 200 });
  if (url === "/api/me/permissions") return new Response(JSON.stringify({ role: "x", permissions: { canCreateCampaign: mayCreate } }), { status: 200 });
  if (url.includes("/api/leads/paginated")) {
    return new Response(JSON.stringify({ data: [], nextCursor: null, hasMore: false, total: 0 }), { status: 200 });
  }
  // The analytics panel under the drawer: absent here, and it says so itself.
  if (/\/analytics$/.test(url)) return new Response(JSON.stringify({ error: "NOT_FOUND", message: "Campaign not found" }), { status: 404 });
  // The rest of the Campaigns page's reads: this file is not about them.
  if ((init?.method ?? "GET") === "GET") return new Response("[]", { status: 200 });
  throw new Error(`unexpected request ${init?.method ?? "GET"} ${url}`);
}

const lead = (id: number, extra: Record<string, unknown> = {}): Lead => ({
  id, firstName: `F${id}`, lastName: `L${id}`, email: `lead${id}@example.test`, phone: `+1512555${String(id).padStart(4, "0")}`,
  doNotContact: false, optOutDate: null, tcpaConsent: true, consentSource: "written", timezone: "America/Chicago", ...extra,
});

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const el = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = (id: string) => el(id)?.textContent ?? null;
async function settle(until: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!until() && Date.now() < end) await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  expect(until(), document.body.textContent ?? "").toBe(true);
}
async function click(id: string) {
  expect(el(id), id).not.toBeNull();
  await act(async () => el(id)!.click());
}
async function open(channel: "email" | "sms") {
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <SendCampaignDialog campaign={S.campaign as unknown as Campaign} channel={channel} onClose={onClose} />
      </QueryClientProvider>,
    ),
  );
  await settle(() => el("list-recipients") !== null);
}
/** Tick everyone who can be ticked, review, and press Send. */
async function sendToAll() {
  await click("checkbox-recipient-all");
  await click("button-review-send");
  await click("button-confirm-campaign-send");
  await settle(() => el("send-result") !== null);
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", fetchMock);
  if (routes.size === 0) {
    const { registerCampaignRoutes } = await import("../../server/routes-campaigns");
    const app: Record<string, unknown> = {};
    for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
      app[m] = (path: string, ...args: unknown[]) => routes.set(`${m} ${path}`, args[args.length - 1] as Handler);
    }
    registerCampaignRoutes(app as never);
  }
  Object.assign(S, {
    leads: [], alreadySent: [], suppressed: [], failFor: [], emailIdentity: true, smsNumber: true, balance: 100_000, emails: [], texts: [], counted: [],
    campaign: { id: 9, name: "October list", type: "email", subject: "About your parcel", content: "Hi {{firstName}}" },
  });
  requests.length = 0;
  intercept = null;
  mayCreate = true;
  priceFails = false;
  onClose.mockClear();
  queryClient.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
}, 120_000);
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// 2026-12-31: the last tab was "Completed", a status no code ever writes, so it
// could never hold anything.
describe("the campaign tabs", () => {
  const show = async () => {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><CampaignsContent /></QueryClientProvider>));
    await settle(() => el("card-campaign-9") !== null);
  };
  async function tab(name: string) {
    const t = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((x) => x.textContent === name);
    expect(t, name).toBeDefined();
    await act(async () => { t!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    await settle(() => t!.getAttribute("data-state") === "active");
  }
  it.each([
    ["mail that went out and stays active", { type: "direct_mail", status: "active", totalSent: 3 }],
    ["a finished email send", { status: "sent", totalSent: 12 }],
  ])("Sent holds %s, which is no longer Planned", async (_n, over) => {
    S.campaign = { ...S.campaign, scheduledDate: "2026-12-01T00:00:00Z", ...over };
    await show();
    await tab("Sent");
    expect(el("card-campaign-9")).not.toBeNull();
    await tab("Planned");
    expect(el("card-campaign-9")).toBeNull();
  });
  it("a campaign nobody has received is not in Sent, and the tab says so", async () => {
    S.campaign = { ...S.campaign, status: "active", totalSent: 0 };
    await show();
    await tab("Sent");
    expect(el("card-campaign-9")).toBeNull();
    expect(text("text-no-sent-campaigns")).toContain("Nothing sent yet.");
    expect([...document.querySelectorAll('[role="tab"]')].map((x) => x.textContent)).not.toContain("Completed");
  });
});

describe("the campaign's own page reaches the send", () => {
  async function openCampaign() {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><CampaignsContent /></QueryClientProvider>));
    await settle(() => el("card-campaign-9") !== null);
    await click("card-campaign-9");
    await settle(() => el("button-send-campaign") !== null);
  }

  it.each([
    ["email", "Send email"],
    ["sms", "Send texts"],
  ])("an %s campaign has a Send button that opens the dialog", async (type, label) => {
    S.campaign = { ...S.campaign, type, status: "active" };
    S.leads = [lead(1)];
    await openCampaign();
    expect(text("button-send-campaign")).toContain(label);
    await click("button-send-campaign");
    await settle(() => el("dialog-send-campaign") !== null);
    expect(requests).toEqual([]);
  });

  it("a role that may not send sees why the button is off", async () => {
    S.campaign = { ...S.campaign, status: "draft" };
    mayCreate = false;
    await openCampaign();
    await settle(() => el("text-send-needs-role") !== null);
    expect((el("button-send-campaign") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("email campaign", () => {
  it("says it really sends and what it costs, and sends nothing until that is confirmed", async () => {
    S.leads = Array.from({ length: 12 }, (_, i) => lead(i + 1));
    await open("email");
    await click("checkbox-recipient-all");
    expect(text("text-recipient-count")).toBe("12 leads chosen");
    await click("button-review-send");
    expect(text("text-send-is-real")).toContain("This really sends. 12 leads will get this email now");
    await settle(() => (text("text-send-cost") ?? "").includes("$0.12"));
    expect(requests).toEqual([]);
    await click("button-confirm-campaign-send");
    await settle(() => el("send-result") !== null);
    expect(S.emails).toHaveLength(12);
    // Two short requests, not one that outlives the 30-second limit.
    expect(requests.map((r) => r.leadIds.length)).toEqual([10, 2]);
    // Rewritten 2027-01-01 (was one sum per request, lost when a restart cut
    // the request off): each email is added to the campaign's total as it goes.
    expect(S.counted).toEqual(Array(12).fill(1));
    expect(text("text-send-sent")).toBe("12 emails sent.");
    expect(text("text-send-charged")).toBe("$0.12 of credits charged.");
  });

  it("a price that cannot be read says so and can be read again; no price is made up", async () => {
    priceFails = true;
    S.leads = [lead(1)];
    await open("email");
    await click("checkbox-recipient-all");
    await settle(() => el("button-retry-send-cost") !== null);
    expect(text("text-send-cost")).toContain("The price could not be read.");
    expect(text("text-send-cost")).not.toContain("$");
    priceFails = false;
    await click("button-retry-send-cost");
    await settle(() => (text("text-send-cost") ?? "").includes("$0.01"));
    expect(el("button-retry-send-cost")).toBeNull();
    expect(requests).toEqual([]);
  });

  it("names who was skipped and why, and what failed", async () => {
    S.leads = [
      lead(1),
      lead(2, { email: null }),
      lead(3, { doNotContact: true }),
      lead(4, { optOutDate: "2026-09-01T00:00:00Z" }),
      lead(5),
      lead(6),
      lead(7),
    ];
    S.suppressed = ["lead5@example.test"];
    S.alreadySent = [6];
    S.failFor = ["lead7@example.test"];
    await open("email");
    // Not choosable, with the reason on the row.
    expect(el("list-recipients")!.textContent).toContain("No email address");
    expect(el("list-recipients")!.textContent).toContain("Do not contact");
    await sendToAll();
    expect(requests[0].leadIds).toEqual([1, 4, 5, 6, 7]);
    const skipped = text("list-send-skipped")!;
    expect(skipped).toContain("1: Lead has opted out of all communications");
    expect(skipped).toContain("1: On your suppression list");
    expect(skipped).toContain("1: Already sent this campaign");
    expect(text("list-send-failed")).toContain("lead7@example.test: Mailbox does not exist");
    expect(text("text-send-sent")).toBe("1 email sent.");
    expect(text("text-send-charged")).toBe("$0.01 of credits charged.");
    expect(S.emails).toEqual(["lead1@example.test"]);
  });

  it("no connected identity: the server's sentence, nothing sent, nothing charged", async () => {
    S.leads = Array.from({ length: 11 }, (_, i) => lead(i + 1));
    S.emailIdentity = false;
    await open("email");
    await sendToAll();
    expect(text("text-send-stopped")).toContain("no verified sending domain or connected email account yet");
    expect(text("text-send-stopped")).toContain("11 leads not tried.");
    expect(text("text-send-sent")).toBe("0 emails sent.");
    expect(text("text-send-charged")).toBe("No RangeMeridian credits charged.");
    expect(requests).toHaveLength(1);
    expect(S.emails).toEqual([]);
  });

  it("too few credits part-way: what went out is kept, the shortage and its next step are shown", async () => {
    S.leads = Array.from({ length: 12 }, (_, i) => lead(i + 1));
    S.balance = 11;
    await open("email");
    await sendToAll();
    expect(text("text-send-sent")).toBe("10 emails sent.");
    expect(text("text-send-stopped")).toContain("This email send needs $0.02 of prepaid credit and this account has $0.01");
    expect(el("text-send-stopped")!.querySelector("a")?.getAttribute("href")).toBe("/settings#account");
  });

  it("a group nobody in can be sent to does not end the send", async () => {
    S.leads = Array.from({ length: 21 }, (_, i) => lead(i + 1, i < 10 ? { optOutDate: "2026-09-01T00:00:00Z" } : {}));
    S.alreadySent = Array.from({ length: 10 }, (_, i) => i + 11);
    await open("email");
    await sendToAll();
    expect(text("text-send-stopped")).toBeNull();
    expect(text("list-send-skipped")).toContain("10: Lead has opted out");
    expect(text("list-send-skipped")).toContain("10: Already sent this campaign");
    expect(S.emails).toEqual(["lead21@example.test"]);
  });

  it("a lost connection is reported as unknown, and trying again repeats the same request", async () => {
    S.leads = Array.from({ length: 15 }, (_, i) => lead(i + 1));
    intercept = (n) => (n === 2 ? new TypeError("Failed to fetch") : null);
    await open("email");
    await sendToAll();
    expect(text("text-send-sent")).toBe("10 emails sent.");
    expect(text("text-send-stopped")).toContain("some of them may have been reached");
    expect(text("text-send-stopped")).toContain("5 leads with no answer.");
    await click("button-send-remaining");
    await settle(() => text("text-send-sent") === "15 emails sent.");
    expect(requests[2]).toEqual(requests[1]);
    expect(requests[1].key).toBeTruthy();
    expect(requests[1].key).not.toBe(requests[0].key);
    expect(text("text-send-stopped")).toBeNull();
  });
});

describe("text campaign", () => {
  beforeEach(() => {
    S.campaign = { id: 9, name: "October texts", type: "sms", subject: null, content: "Hi {{firstName}}" };
    // Noon in Chicago: outside quiet hours whatever time the suite runs.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-16T17:00:00Z"), shouldAdvanceTime: true });
  });

  it("texts only leads with written consent, and says why the others were skipped", async () => {
    S.leads = [
      lead(1),
      lead(2, { tcpaConsent: false, consentSource: null }),
      lead(3, { consentSource: "phone" }),
      lead(4, { phone: null }),
      lead(5),
    ];
    S.alreadySent = [5];
    await open("sms");
    expect(el("list-recipients")!.textContent).toContain("No phone number");
    await sendToAll();
    expect(S.texts).toEqual(["+15125550001"]);
    expect(text("text-send-sent")).toBe("1 text sent.");
    const skipped = text("list-send-skipped")!;
    expect(skipped).toContain("1: No TCPA consent on record");
    expect(skipped).toContain("is not written (source: phone)");
    expect(skipped).toContain("1: Already sent this campaign");
    expect(text("text-send-charged")).toBe("No RangeMeridian credits charged.");
  });

  it("no connected number: the server's sentence, and nothing is sent on RangeMeridian's account", async () => {
    S.leads = [lead(1)];
    S.smsNumber = false;
    await open("sms");
    await sendToAll();
    expect(text("text-send-stopped")).toContain("Connect your own Twilio/SMS number before sending campaign texts");
    expect(S.texts).toEqual([]);
  });

  it("a group with no consent at all is a skip with the reasons, not a stop", async () => {
    S.leads = [1, 2, 3, 4, 5].map((i) => lead(i, { tcpaConsent: false, consentSource: null })).concat(lead(6));
    await open("sms");
    await sendToAll();
    expect(text("text-send-stopped")).toBeNull();
    expect(text("list-send-skipped")).toContain("5: No TCPA consent on record");
    expect(S.texts).toEqual(["+15125550006"]);
  });
});
