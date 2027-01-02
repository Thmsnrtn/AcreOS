// @vitest-environment jsdom
/**
 * The Contractors page records, lists and takes back payments, and edits a
 * contractor (2026-12-30). The page and its dialogs are the real ones; only the
 * page frame, the toast and the dropdown's pop-up are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("wouter", () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
}));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
const toasts = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>);
vi.mock("@/hooks/use-toast", () => ({ toast: () => undefined, useToast: () => ({ toast: (t: { title?: string }) => { toasts.push(t); } }) }));
vi.mock("@/components/ui/select", async () => {
  const R = await import("react");
  const Pick = R.createContext<(v: string) => void>(() => undefined);
  const pass = ({ children }: { children?: React.ReactNode }) => R.createElement(R.Fragment, null, children);
  return {
    Select: ({ onValueChange, children }: { onValueChange: (v: string) => void; children: React.ReactNode }) =>
      R.createElement(Pick.Provider, { value: onValueChange }, children),
    SelectTrigger: ({ id }: { id: string }) => R.createElement("span", { id }),
    SelectValue: () => null,
    SelectContent: pass,
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => {
      const pick = R.useContext(Pick);
      return R.createElement("button", { type: "button", "data-option": value, onClick: () => pick(value) }, children);
    },
  };
});

import ContractorsPage from "../../client/src/pages/contractors";
import { queryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base = {
  id: "c1", name: "Marcus", businessName: "Marcus LLC", legalEntityName: null, email: null, phone: null,
  address: { line1: "9 Oak St" }, taxIdMasked: "XX-XXX6789", taxIdType: "ein",
  ytdPaidCents: 900_050, ytdCountedCents: 800_000, lifetimePaidCents: 1_000_000, paidByYear: { 2024: 20_000, 2026: 900_050 },
};
const under = { ...base, id: "c2", name: "Dana", taxIdMasked: "—", ytdPaidCents: 59_960, ytdCountedCents: 59_960, lifetimePaidCents: 59_960, paidByYear: { 2024: 7_000_000, 2026: 59_960 } };
const payment = {
  id: "p1", amountCents: 100_050, paidAt: "2026-06-10", method: "card", memo: "Dumpster", rehabName: "1 Elm", excludedFrom1099: true,
};

let role: string;
let writes: Array<{ method: string; url: string; body: any }>;
let refuse: { status: number; message: string } | null;
let hold: Promise<void> | null;
let container: HTMLDivElement;
let root: Root;

const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const text = () => document.body.textContent ?? "";
const button = (name: string) => {
  const found = [...document.body.querySelectorAll("button")].filter((b) => (b.getAttribute("aria-label") ?? b.textContent) === name);
  expect(found.length, `button "${name}"`).toBeGreaterThan(0);
  return found[found.length - 1];
};
const has = (name: string) => [...document.body.querySelectorAll("button")].some((b) => (b.getAttribute("aria-label") ?? b.textContent) === name);
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); }); await flush(); };
const choose = (value: string) => click(document.body.querySelector(`[data-option="${value}"]`)!);
async function type(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function mount() {
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(ContractorsPage))); });
  await flush();
}

beforeEach(() => {
  role = "owner"; writes = []; refuse = null; hold = null; toasts.length = 0;
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (method !== "GET") {
      const body = JSON.parse(String(init?.body ?? "null"));
      writes.push({ method, url, body });
      if (hold) await hold;
      if (refuse) return reply({ error: "X", message: refuse.message, statusCode: refuse.status }, refuse.status);
      return reply({ payment: { ...payment, ...body } });
    }
    if (url === "/api/me/permissions") return reply({ role });
    if (url === "/api/rehabs") return reply({ rehabs: [{ id: "r1", name: "1 Elm" }] });
    if (url.endsWith("/payments")) return reply({ payments: [payment] });
    return reply({ contractors: [base, under], year: 2026, today: "2026-12-30", necThresholdCents: 60_000 });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

describe("Contractors page", () => {
  it("shows the year, what counts, and never says a form isn't needed", async () => {
    await mount();
    expect(text()).toContain("Paid in 2026");
    expect(text()).toContain("$9,000.50");
    expect(text()).toContain("$8,000.00 toward 1099-NEC");
    // $599.60 is under $600 and must not be rounded into looking over it.
    expect(text()).toContain("$599.60");
    expect(text()).toContain("1099-NEC (1)");
    expect(text()).toContain("A contractor under it may still need one.");
    expect(text()).not.toMatch(/(don't|do not) need to (file|send)|no (form|1099)[^.]* (needed|required)/i);
  });

  it("a past year shows its recorded totals, and no verdict about a form", async () => {
    await mount();
    expect([...document.querySelectorAll("[data-option^='20']")].map((o) => o.textContent)).toEqual(["2026", "2024"]);
    await choose("2024");
    expect(text()).toContain("Paid in 2024");
    // Dana was paid more that year, so Dana comes first.
    const rows = [...document.querySelectorAll("tbody tr")].map((r) => r.textContent ?? "");
    expect(rows[0]).toMatch(/Dana.*\$70,000\.00/);
    expect(rows[1]).toMatch(/Marcus.*\$200\.00/);
    expect(rows[1]).not.toContain("$9,000.50");
    expect(text()).toContain("The totals you recorded for 2024");
    expect(text()).not.toContain("1099 status");
    expect(text()).not.toMatch(/toward 1099-NEC|below current threshold|need W-9/);
    await choose("2026");
    expect(text()).toContain("1099 status");
  });

  it("the badge reads the counted money, not everything paid", async () => {
    base.ytdCountedCents = 100;
    try {
      await mount();
      expect(text()).toContain("1099-NEC (0)");
    } finally { base.ytdCountedCents = 800_000; }
  });

  it("records a payment: cents, date, how it was paid, project and note", async () => {
    await mount();
    await click(button("Record a payment to Marcus"));
    expect(text()).toContain("This does not add to the rehab's costs.");
    await type("contractor-pay-amount", "$8,000.25");
    await choose("check");
    expect(document.querySelector('[data-testid="contractor-pay-not-counted"]')).toBeNull();
    await choose("r1");
    await type("contractor-pay-memo", " Check 1042 ");
    await click(button("Record payment"));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: "POST", url: "/api/contractors/c1/payments" });
    expect(writes[0].body).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), amountCents: 800_025, paidAt: "2026-12-30", method: "check", rehabId: "r1", memo: "Check 1042" });
    expect(toasts[0].title).toBe("$8,000.25 to Marcus recorded");
    expect(document.getElementById("contractor-pay-amount")).toBeNull();
  });

  it("says a card payment is left out before it is saved", async () => {
    await mount();
    await click(button("Record a payment to Marcus"));
    await choose("card");
    expect(document.querySelector('[data-testid="contractor-pay-not-counted"]')?.textContent).toMatch(/left out of the 1099-NEC total.*1099-K.*ask your tax professional/);
  });

  it("asks for what is missing and sends nothing", async () => {
    await mount();
    await click(button("Record a payment to Marcus"));
    const alert = () => document.querySelector('[role="alert"]')?.textContent;
    const attempt = async () => { await click(button("Record payment")); return alert(); };
    expect(await attempt()).toBe("Enter the amount you paid.");
    await type("contractor-pay-amount", "0");
    expect(await attempt()).toBe("Enter an amount more than $0.");
    await type("contractor-pay-amount", "-5");
    expect(await attempt()).toMatch(/dollars and cents/);
    await type("contractor-pay-amount", "5");
    expect(await attempt()).toBe("Choose how it was paid.");
    await type("contractor-pay-date", "2026-12-31");
    expect(await attempt()).toMatch(/hasn't happened yet/);
    expect(writes).toEqual([]);
  });

  it("two clicks carry one id, and so does a retry after a refusal; the next form has its own", async () => {
    await mount();
    await click(button("Record a payment to Marcus"));
    await type("contractor-pay-amount", "5");
    await choose("cash");
    refuse = { status: 409, message: "This form already saved a payment." };
    let release = () => {};
    hold = new Promise((r) => { release = r; });
    const save = button("Record payment");
    await act(async () => { save.click(); save.click(); });
    release(); hold = null;
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("This form already saved a payment.");
    refuse = null;
    await click(button("Record payment"));
    expect(new Set(writes.map((w) => w.body.id)).size).toBe(1);
    const first = writes[0].body.id;
    await click(button("Record a payment to Marcus"));
    await type("contractor-pay-amount", "5");
    await choose("cash");
    await click(button("Record payment"));
    expect(writes[writes.length - 1].body.id).not.toBe(first);
  });

  it("lists payments and takes one back only after a yes", async () => {
    await mount();
    await click(button("Payments to Marcus"));
    expect(text()).toContain("Jun 10, 2026 · Credit or debit card · 1 Elm");
    expect(text()).toContain("Not in the 1099-NEC total");
    await click(button("Take back the $1,000.50 payment of Jun 10, 2026"));
    expect(writes).toEqual([]);
    await click(button("Take back"));
    expect(writes).toEqual([{ method: "DELETE", url: "/api/contractors/c1/payments/p1", body: null }]);
  });

  it("edits a contractor without showing or resending the tax ID on file", async () => {
    await mount();
    await click(button("Edit Marcus"));
    expect((document.getElementById("contractor-edit-tax-id") as HTMLInputElement).value).toBe("");
    expect(text()).toContain("XX-XXX6789 is on file. Leave this blank to keep it.");
    await type("contractor-edit-legalEntityName", "Marcus Construction LLC");
    await type("contractor-edit-zip", "78701");
    await click(button("Save"));
    expect(writes[0]).toMatchObject({ method: "PATCH", url: "/api/contractors/c1", body: { legalEntityName: "Marcus Construction LLC", address: { line1: "9 Oak St", zip: "78701" } } });
    expect(writes[0].body).not.toHaveProperty("taxIdEncrypted");
  });

  it("asks for nine digits, then sends the tax ID that was typed", async () => {
    await mount();
    await click(button("Edit Dana"));
    await type("contractor-edit-tax-id", "12-34");
    await click(button("Save"));
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/nine digits/);
    expect(writes).toEqual([]);
    await type("contractor-edit-tax-id", "12-3456789");
    await click(button("Save"));
    expect(writes[0].body).toMatchObject({ taxIdEncrypted: "12-3456789", taxIdType: "ein" });
  });

  it("a view-only teammate sees the payments and no way to change them", async () => {
    role = "viewer";
    await mount();
    for (const b of ["Record a payment to Marcus", "Edit Marcus", "Add contractor"]) expect(has(b), b).toBe(false);
    await click(button("Payments to Marcus"));
    expect(text()).toContain("$1,000.50");
    expect(has("Take back the $1,000.50 payment of Jun 10, 2026")).toBe(false);
  });
});
