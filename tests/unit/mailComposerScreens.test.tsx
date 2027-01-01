// @vitest-environment jsdom
/**
 * The mail composer, its In-flight list and the return address card, as the
 * customer meets them (defects found 2026-12-30): Send was on with nothing
 * written, picking a template did nothing to the message, a held mailing read
 * "sent" and could only be cancelled from the page that made it, a failed one
 * was not shown, and an address edited after its check offered no Verify.
 *
 * The real components are rendered; `fetch` is the only thing answered here.
 */
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const T = vi.hoisted(() => ({ toasts: [] as Array<{ title?: string; description?: string }> }));
vi.mock("../../client/src/hooks/use-toast", () => {
  const toast = (t: { title?: string; description?: string }) => T.toasts.push(t);
  return { toast, useToast: () => ({ toast, toasts: [], dismiss: () => undefined }) };
});

import { queryClient } from "../../client/src/lib/queryClient";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import ComposeTab from "../../client/src/pages/outreach/mail/compose";
import InFlightTab from "../../client/src/pages/outreach/mail/in-flight";
import { MailSettingsContent } from "../../client/src/components/mail-settings-content";
import { plainMailFailure } from "../../shared/outreach/mailFailure";

const HOUR = 3_600_000;
type Call = { method: string; url: string; body: Record<string, unknown> };
let calls: Call[];
let shipments: Array<Record<string, unknown>>;
let templates: Array<Record<string, unknown>>;
let addresses: Array<Record<string, unknown>>;
let recentlyMailed: number;
let maySend: boolean;
let cancelAnswer: () => Response;

const shipment = (over: Record<string, unknown>) => ({
  id: 7, status: "queued", pieceType: "postcard_4x6", speed: "standard", provider: "lob", pieceCount: 2, perPieceCents: 75, totalCents: 150,
  savedVsLobCents: 0, deliveryEtaDays: 5, label: "June owners", queuedAt: new Date().toISOString(), leavesAt: new Date(Date.now() + HOUR).toISOString(),
  sentAt: null, cancelledAt: null, stageCounts: {}, problem: null, ...over,
});
const quote = () => ({
  perPieceCents: 75, totalCents: 750, pieceCount: 10, savedVsLobCents: 0, deliveryEtaDays: 5, provider: "lob", audienceDigest: "d1",
  recentlyMailedCount: recentlyMailed, recentlyMailedFraction: recentlyMailed / 10, recentlyMailedLeftOut: 0, sampleRecipients: [], outreachCheck: [],
});
function respond({ url, method }: Call): Response {
  if (url.includes("/api/me/permissions")) return Response.json({ role: "owner", permissions: { canCreateCampaign: maySend } });
  if (url.includes("/mail/quote")) return Response.json(quote());
  if (url.includes("/mail/templates")) return Response.json(templates);
  if (url.includes("/mail/cancel/")) return cancelAnswer();
  if (url.includes("/mail/queue")) return Response.json({ shipmentId: 9, leavesAt: new Date(Date.now() + HOUR).toISOString(), holdWindowMinutes: 60, quote: quote() }, { status: 201 });
  if (url.includes("/mail/shipments")) return Response.json({ shipments });
  if (url.includes("/api/mail-identities") && method === "GET") return Response.json(addresses);
  if (url.includes("/mail/lane"))
    return Response.json({
      lob: { lane: "own_account" }, ownKeys: { lob: true, postgrid: false }, houseRates: { postcard: 75, letter: 120 }, housePrices: [],
      purchasedCredits: 0, pricingRule: { cardFeeAllowance: 0, marginFloor: 0 }, houseConfigured: false, senderIdentity: null,
    });
  if (url.includes("/api/saved-views")) return Response.json([]);
  return Response.json({});
}

let container: HTMLDivElement;
let root: Root;
const $ = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => document.body.textContent ?? "";
const settle = (ms = 30) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await settle();
  expect(ok(), text().slice(0, 1500)).toBe(true);
};
const click = async (el: HTMLElement | null) => {
  expect(el).not.toBeNull();
  await act(async () => el!.click());
};
const type = (id: string, value: string) =>
  act(async () => {
    const el = $(id) as HTMLInputElement | HTMLTextAreaElement;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const show = async (ui: ReactElement) => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><TooltipProvider>{ui}</TooltipProvider></QueryClientProvider>));
};
const message = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
const send = () => $("button-send") as HTMLButtonElement;

beforeAll(() => {
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  Element.prototype.scrollIntoView ??= () => undefined;
  Element.prototype.hasPointerCapture ??= () => false;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
beforeEach(() => {
  calls = [];
  shipments = [];
  templates = [];
  addresses = [];
  recentlyMailed = 0;
  maySend = true;
  cancelAnswer = () => Response.json({ shipmentId: 7, status: "cancelled" });
  T.toasts.length = 0;
  queryClient.clear();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : {} };
    calls.push(call);
    return respond(call);
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const lastQuote = () => calls.filter((c) => c.url.includes("/mail/quote")).at(-1)?.body.audienceFilter;

describe("compose", () => {
  it("Send is off until there is a message, and says so", async () => {
    await show(<ComposeTab />);
    await type("input-states", "tx");
    await until(() => lastQuote() !== undefined && text().includes("10"));
    await settle(500);
    expect(send().disabled).toBe(true);
    expect($("text-send-needs-message")?.textContent).toBe("Write your message first.");
    await type("textarea-copy", "   ");
    await settle(500);
    expect(send().disabled).toBe(true);
    await type("textarea-copy", "Hi {firstName}");
    await until(() => !send().disabled);
    expect($("text-send-needs-message")).toBeNull();
  });

  it("Use puts the template's text in the message box, where it can be edited; there is no Compare", async () => {
    templates = [{ id: 5, name: "Spring", copy: "Hello from spring", campaigns: 1, sends: 10 }];
    await show(<ComposeTab />);
    await until(() => text().includes("Spring"));
    expect(text()).not.toContain("Compare");
    await click([...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Use") ?? null);
    expect(message().value).toBe("Hello from spring");
    await type("textarea-copy", "Hello from summer");
    expect(message().value).toBe("Hello from summer");
  });

  // Added 2026-12-31: picking a template replaced typed words without asking.
  it("a template asks before it replaces words the customer typed, and only then", async () => {
    templates = [
      { id: 5, name: "Spring", copy: "Hello from spring", campaigns: 1, sends: 10 },
      { id: 6, name: "Fall", copy: "Hello from fall", campaigns: 1, sends: 10 },
    ];
    await show(<ComposeTab />);
    await until(() => text().includes("Spring") && text().includes("Fall"));
    // Nothing typed, then another template's untouched text: no question.
    await click($("template-use-5"));
    await click($("template-use-6"));
    expect($("confirm-dialog-title")).toBeNull();
    expect(message().value).toBe("Hello from fall");

    await type("textarea-copy", "My own words");
    await click($("template-use-5"));
    expect($("confirm-dialog-title")?.textContent).toBe("Replace your message?");
    expect($("confirm-dialog-description")?.textContent).toContain("Spring");
    expect(message().value).toBe("My own words");
    await click($("button-confirm-cancel"));
    expect(message().value).toBe("My own words");
    expect($("template-use-5")?.textContent).toBe("Use");

    await click($("template-use-5"));
    await click($("button-confirm-action"));
    expect(message().value).toBe("Hello from spring");
    expect($("template-use-5")?.textContent).toBe("Selected");
    await until(() => $("confirm-dialog-title") === null);
  });

  it("a template with no words of its own leaves the typed message alone and asks nothing", async () => {
    templates = [{ id: 5, name: "Blank", copy: "", campaigns: 1, sends: 10 }];
    await show(<ComposeTab />);
    await until(() => text().includes("Blank"));
    await type("textarea-copy", "My own words");
    await click($("template-use-5"));
    expect($("confirm-dialog-title")).toBeNull();
    expect($("template-use-5")?.textContent).toBe("Selected");
    expect(message().value).toBe("My own words");
  });

  it("with no templates, promises no save", async () => {
    await show(<ComposeTab />);
    await until(() => text().includes("No templates yet"));
    expect(text()).not.toMatch(/save your first/i);
  });

  it("land, owner, buyers and recent mail are separate choices, and each reaches the server", async () => {
    await show(<ComposeTab />);
    await type("input-states", "TX");
    await type("input-counties", "Hidalgo");
    await until(() => lastQuote() !== undefined);
    expect(lastQuote()).toEqual({ states: ["TX"], counties: ["Hidalgo"] });
    await type("input-owner-states", "ca, 12");
    await click($("checkbox-include-buyers"));
    await click($("checkbox-skip-recent"));
    await until(() => Boolean((lastQuote() as { skipRecentlyMailed?: boolean }).skipRecentlyMailed));
    expect(lastQuote()).toEqual({ states: ["TX"], counties: ["Hidalgo"], ownerStates: ["CA"], includeBuyers: true, skipRecentlyMailed: true });
  });

  it("asked about people mailed recently, the customer can leave them out", async () => {
    recentlyMailed = 5;
    await show(<ComposeTab />);
    await type("input-states", "TX");
    await type("textarea-copy", "Hi");
    await until(() => !send().disabled);
    await click(send());
    await until(() => $("button-leave-out-recent") !== null);
    await click($("button-leave-out-recent"));
    await until(() => Boolean((lastQuote() as { skipRecentlyMailed?: boolean }).skipRecentlyMailed));
    expect(calls.some((c) => c.url.includes("/mail/queue"))).toBe(false);
  });
});

describe("in flight", () => {
  it("a held mailing says when it leaves, never 'sent', and can be cancelled here", async () => {
    shipments = [shipment({})];
    await show(<InFlightTab />);
    await until(() => $("button-cancel-7") !== null);
    expect($("shipment-card-7")!.textContent).toMatch(/leaves /);
    expect($("shipment-card-7")!.textContent).not.toMatch(/\bsent\b/i);
    await click($("button-cancel-7"));
    await until(() => T.toasts.length > 0);
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/api/outreach/mail/cancel/7"))).toBe(true);
    expect(T.toasts[0].title).toBe("Mailing cancelled");
  });

  it("a refused cancel says why, and never says it was cancelled", async () => {
    shipments = [shipment({})];
    cancelAnswer = () => Response.json({ error: "CONFLICT", message: "This mailing is no longer on hold, so it can't be cancelled.", statusCode: 409 }, { status: 409 });
    await show(<InFlightTab />);
    await until(() => $("button-cancel-7") !== null);
    await click($("button-cancel-7"));
    await until(() => T.toasts.length > 0);
    expect(T.toasts).toEqual([expect.objectContaining({ variant: "destructive", description: "This mailing is no longer on hold, so it can't be cancelled." })]);
    // …and the list is read again, because it was out of date.
    await until(() => calls.filter((c) => c.url.endsWith("/mail/shipments")).length > 1);
  });

  it("someone who may not send mail is not offered Cancel", async () => {
    maySend = false;
    shipments = [shipment({})];
    await show(<InFlightTab />);
    await until(() => $("shipment-card-7") !== null && calls.some((c) => c.url.includes("permissions")));
    await until(() => $("button-cancel-7") === null);
  });

  it.each([
    ["all", "The credits it cost came back."],
    ["some", "Some of the credits it cost came back."],
    ["none", "The credits it cost have not come back."],
    [null, null],
  ])("a failed mailing says so and why; credits %s", async (creditsReturned, words) => {
    shipments = [shipment({ status: "failed", problem: { reason: "The address is not deliverable.", creditsReturned } })];
    await show(<InFlightTab />);
    await until(() => $("shipment-problem-7") !== null);
    const said = $("shipment-problem-7")!.textContent!;
    expect(said).toContain("This mailing did not go out.");
    expect(said).toContain("The address is not deliverable.");
    if (words) expect(said).toContain(words);
    else expect(said).not.toMatch(/credits/i);
    expect($("shipment-card-7")!.textContent).not.toMatch(/\bsent\b/i);
    expect($("button-cancel-7")).toBeNull();
  });
});

describe("why a mailing did not go", () => {
  it.each([
    ['PostGrid /letters failed: 422 {"error":{"type":"validation_error","message":"key pg_live_1 bad"}}', "Something went wrong while handing it to the mail provider."],
    ["Lob is not configured (LOB_LIVE_API_KEY / LOB_TEST_API_KEY unset).", "Something went wrong while handing it to the mail provider."],
    ['Failed query: update "mail_shipments" set "status" = $1', "Something went wrong while handing it to the mail provider."],
    ["MailRouter.route: every viable provider failed. Last error: Failed to send letter: to address is undeliverable", "The mail provider refused an address in this mailing."],
    ["MailRouter.route: no viable provider matches constraints (lob=over_budget_or_volume).", "No mail provider could take this mailing."],
    ["1 of 3 piece(s) were mailed; 2 could not be — socket hang up at 10.0.0.4", "1 of 3 pieces were mailed. Something went wrong while handing it to the mail provider."],
    ["partially sent: 1 of 3 piece(s) accepted by lob; 2 failed and were refunded — boom", "1 of 3 pieces were mailed. Something went wrong while handing it to the mail provider."],
    [null, "Something went wrong while handing it to the mail provider."],
  ])("%s is never repeated to the customer", (stored, told) => {
    expect(plainMailFailure(stored)).toBe(told);
  });

  it.each([
    "Your own Lob key could not be read, so nothing was mailed. Reconnect it in Settings → Your provider keys.",
    "RangeMeridian mail prints letters of up to 6 pages, and this letter is 9. Use your own Lob key (Settings → Your provider keys) to send it.",
    "RangeMeridian mail couldn't lay this letter out to count its pages, so nothing was charged or mailed. Try again.",
  ])("a sentence of ours is shown whole: %s", (ours) => {
    expect(plainMailFailure(`MailRouter.route: every viable provider failed. Last error: Failed to send letter: ${ours}`)).toBe(ours);
  });
});

describe("return addresses", () => {
  const address = (over: Record<string, unknown>) => ({
    id: 3, name: "Main", companyName: "Mesa Land LLC", addressLine1: "PO Box 100", addressLine2: null, city: "Tucson", state: "AZ", zipCode: "85701",
    country: "US", isDefault: true, isActive: true, verifiedAt: null, ...over,
  });
  const menu = async () => {
    await until(() => text().includes("Mesa Land LLC"));
    await act(async () => void $("button-actions-3")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await until(() => document.querySelector('[role="menu"]') !== null);
    return document.querySelector('[role="menu"]')!.textContent ?? "";
  };
  it.each([["draft", true], ["pending_verification", true], ["failed", true], ["verified", false]])("%s: Verify offered = %s", async (status, offered) => {
    addresses = [address({ status })];
    await show(<MailSettingsContent />);
    expect(/verify/i.test(await menu())).toBe(offered);
  });
});
