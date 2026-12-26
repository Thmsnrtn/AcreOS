// @vitest-environment jsdom
/**
 * The Offers page says what the offer-mail worker really does.
 *
 * Until 2026-12-21 every generated letter had no text, "Queue offer" promised
 * "nothing is mailed", and the worker silently bounced it back to Draft with a
 * reason the page never showed. A letter WITH text is really mailed and paid
 * for. Also here: "All statuses" hid every lead, and the average offer was
 * diluted by leads that cannot be priced.
 *
 * The real page and the real dialogs; only the network is scripted.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ api: vi.fn(), list: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/queryClient", async (original) => {
  const real = await original<typeof import("../../client/src/lib/queryClient")>();
  return { ...real, apiRequest: h.api, fetchJsonArray: h.list };
});
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock("@/components/required-disclaimer", () => ({ RequiredDisclaimer: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
// Filters as native selects: Radix's needs pointer APIs jsdom lacks.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: React.PropsWithChildren<{ value: string; onValueChange: (v: string) => void }>) => {
    const options = React.Children.toArray(children);
    return <select data-value={value} value={value} onChange={(e) => onValueChange(e.target.value)}>{options}</select>;
  },
  SelectTrigger: () => null, SelectValue: () => null,
  SelectContent: ({ children }: React.PropsWithChildren) => <><option value="">placeholder</option>{children}</>,
  SelectItem: ({ value, children }: React.PropsWithChildren<{ value: string }>) => <option value={value}>{children}</option>,
}));
import { queryClient } from "../../client/src/lib/queryClient";
import OffersPage from "../../client/src/pages/offers";

type Letter = { id: number; leadId: number; propertyId: number; offerAmount: string; status: string; deliveryMethod: string; letterContent: string | null; responseNotes: string | null };
const letter = (id: number, over: Partial<Letter> = {}): Letter => ({
  id, leadId: 1, propertyId: 1, offerAmount: "25000", status: "draft", deliveryMethod: "direct_mail", letterContent: null, responseNotes: null, ...over,
});
const LEADS = [1, 2, 3, 4].map((id) => ({ id, firstName: `Seller${id}`, lastName: "Fixture", status: id === 4 ? "contacted" : "new" }));
/** Leads 1 and 2 have an assessed value; 3 has a property without one; 4 has no property. */
const PROPERTIES = [
  { id: 1, sellerId: 1, address: "1 Dirt Rd", assessedValue: "100000" },
  { id: 2, sellerId: 2, address: "2 Dirt Rd", assessedValue: "100000" },
  { id: 3, sellerId: 3, address: "3 Dirt Rd", assessedValue: null },
];
const OWN = { lob: { lane: "own_account" }, houseRates: { postcard: 90, letter: 126 } };
const HOUSE = { lob: { lane: "house" }, houseRates: { postcard: 90, letter: 126 } };
const REFUSED = { lob: { lane: "refused", message: "Verify your return address first." }, houseRates: { postcard: 90, letter: 126 } };

let letters: Letter[];
let lane: object | null;
let root: Root;
let container: HTMLDivElement;
const calls = (method: string) => h.api.mock.calls.filter(([m]) => m === method);

beforeEach(() => {
  vi.resetAllMocks();
  letters = [];
  lane = OWN;
  h.list.mockImplementation(async (url: string) => (url === "/api/offer-letters" ? letters : []));
  h.api.mockImplementation(async (method: string, url: string) => {
    if (url === "/api/outreach/mail/lane") {
      if (!lane) throw new Error("lane unavailable");
      return new Response(JSON.stringify(lane));
    }
    if (method === "GET") return new Response(JSON.stringify(LEADS.find((l) => url === `/api/leads/${l.id}`) ?? {}));
    return new Response("{}");
  });
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (String(input).includes("/api/properties")) return new Response(JSON.stringify({ data: PROPERTIES }));
    return new Response(JSON.stringify({ data: LEADS, total: 4, page: 1, pageSize: 100, totalPages: 1 }));
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
async function mount() {
  await act(async () => root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><OffersPage /></QueryClientProvider>));
  await settle();
}
const at = <T extends HTMLElement>(testId: string) => {
  const el = document.querySelector<T>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`no ${testId}`);
  return el;
};
async function click(testId: string) { await act(async () => at(testId).click()); await settle(); }
async function tab(name: string) {
  await act(async () => { at(`tab-${name}`).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await settle();
}

describe("a draft with no text", () => {
  it("cannot be queued, and says why before the click", async () => {
    letters = [letter(7)];
    await mount();
    expect(at<HTMLButtonElement>("button-send-7").disabled).toBe(true);
    expect(at<HTMLButtonElement>("button-send-7-card").disabled).toBe(true);
    expect(at("row-offer-7").textContent).toContain("This letter has no text yet");
    expect(at("card-offer-7").textContent).toContain("This letter has no text yet");
    await click("checkbox-offer-7");
    expect(at<HTMLButtonElement>("button-send-selected").disabled).toBe(true);
  });

  it("can be written and saved, and saving mails nothing", async () => {
    letters = [letter(7)];
    await mount();
    await click("button-letter-7");
    const box = at<HTMLTextAreaElement>("textarea-offer-letter");
    expect(document.querySelector(`label[for="${box.id}"]`)?.textContent).toBe("Letter");
    const type = async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await type("Dear {{owner_name}}, I offer {offerPrice}. [Your Name]");
    expect(at("text-letter-refusal").textContent).toContain("{{owner_name}}, [Your Name]");
    expect(at("text-letter-refusal").textContent).not.toContain("{offerPrice}");
    await type("Dear {firstName},\nI offer {offerPrice}.");
    expect(document.querySelector('[data-testid="text-letter-refusal"]')).toBeNull();
    await click("button-save-letter");
    expect(calls("PUT")).toEqual([["PUT", "/api/offer-letters/7", { letterContent: "Dear {firstName},\nI offer {offerPrice}." }]]);
    expect(calls("POST")).toEqual([]);
    expect(h.toast.mock.calls.at(-1)![0].description).toBe("Nothing is mailed until you queue it.");
  });
});

describe("a letter the worker returned", () => {
  it("shows the reason on its row", async () => {
    const reason = "Mail send failed (2026-12-21): the recipient has no complete mailing address on their lead record";
    letters = [letter(7, { letterContent: "Hello", responseNotes: reason }), letter(8, { status: "responded", responseNotes: "Wants $30k" })];
    await mount();
    expect(at("row-offer-7").textContent).toContain(reason);
    expect(at("card-offer-7").textContent).toContain(reason);
    // Only a bounce is a bounce: another status's notes are not called one.
    expect(at("row-offer-8").textContent).not.toContain("Last attempt");
  });
});

describe("the confirm says the letter is mailed and who pays, before the click", () => {
  it.each([
    ["own Lob account", OWN, "Each letter prints on your own Lob account, which bills you for it."],
    ["Eighty Chains mail", HOUSE, "paid from your purchased credits: 126 credits for a one-page letter"],
    ["an unknown lane", null, "on your own Lob account if one is connected (Lob bills you), otherwise as Eighty Chains mail from your purchased credits"],
  ])("%s", async (_name, summary, payment) => {
    lane = summary;
    letters = [letter(7, { letterContent: "Dear {firstName}, I offer {offerPrice}." })];
    await mount();
    await click("button-send-7");
    const said = at("confirm-dialog-description").textContent!;
    expect(said).toContain("prints your $25,000.00 offer to Seller1 Fixture for 1 Dirt Rd and mails it");
    expect(said).toContain("can't be called back");
    expect(said).toContain(payment);
    expect(said).not.toMatch(/nothing is mailed|only marks/i);
    expect(calls("POST")).toEqual([]);
    await click("button-confirm-action");
    expect(calls("POST")).toEqual([["POST", "/api/offer-letters/7/send"]]);
    const toast = h.toast.mock.calls.at(-1)![0];
    expect(`${toast.title} ${toast.description}`).toContain("prints and mails it");
    expect(`${toast.title} ${toast.description}`).not.toMatch(/not been sent|Nothing is mailed/i);
  });

  it("a mail lane that would refuse the letter is said, not promised", async () => {
    lane = REFUSED;
    letters = [letter(7, { letterContent: "Hello" })];
    await mount();
    await click("button-send-7");
    const said = at("confirm-dialog-description").textContent!;
    expect(said).toContain("Verify your return address first.");
    expect(said).toContain("comes back to Draft");
    expect(said).not.toContain("mails it");
  });

  it("a bulk queue mails only the finished drafts, and counts only those", async () => {
    letters = [letter(7, { letterContent: "Hello" }), letter(8), letter(9, { status: "sent", letterContent: "Hello" })];
    await mount();
    for (const id of [7, 8, 9]) await click(`checkbox-offer-${id}`);
    await click("button-send-selected");
    const said = at("confirm-dialog-description").textContent!;
    expect(at("confirm-dialog-title").textContent).toBe("Mail 1 offer?");
    expect(said).toContain("prints 1 letter, offering $25,000.00 in total");
    expect(said).toContain("2 of your selection are left out");
    await click("button-confirm-action");
    expect(calls("POST")).toEqual([["POST", "/api/offer-letters/7/send"]]);
  });
});

describe("the Templates tab", () => {
  it("does not promise a merge that never happens", async () => {
    await mount();
    await tab("templates");
    const text = container.textContent!;
    expect(text).toContain("Eighty Chains does not merge a template into it");
    expect(text).not.toMatch(/Pax merges|on every send/);
  });
});

describe("the batch calculator", () => {
  const statusFilter = () => [...container.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "negotiating"))!;
  async function filter(value: string) {
    const select = statusFilter();
    await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();
  }

  it("All statuses shows every lead again", async () => {
    await mount();
    await tab("calculator");
    await filter("new");
    expect(container.querySelectorAll('[data-testid^="lead-select-"]')).toHaveLength(3);
    await filter("all");
    expect(container.querySelectorAll('[data-testid^="lead-select-"]')).toHaveLength(4);
    await click("button-select-all-leads");
    expect(at("text-preview-count").textContent).toBe("4");
  });

  it("averages the leads that can be priced and names how many cannot", async () => {
    await mount();
    await tab("calculator");
    await click("button-select-all-leads");
    // 25% of $100,000 twice; the other two have no assessed value.
    expect(at("text-preview-total").textContent).toBe("$50,000.00");
    expect(at("text-preview-avg").textContent).toBe("$25,000.00");
    expect(at("text-preview-unpriced").textContent).toContain("2 of 4 can't be priced");
    await click("button-clear-selection");
    await click("checkbox-lead-1");
    expect(document.querySelector('[data-testid="text-preview-unpriced"]')).toBeNull();
  });
});
