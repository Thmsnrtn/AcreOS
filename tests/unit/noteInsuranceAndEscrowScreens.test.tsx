// @vitest-environment jsdom
/**
 * The compliance card on a bought note and the Compliance watch on Tax
 * readiness, the real components (hunt 6, findings 1, 2 and 12).
 *
 * Before: a policy that ran out showed a green "Verified", as did a note nobody
 * had checked; a failed request read "All policies current."; the hand-typed
 * escrow balance read as if payments moved it; and a blanked field was kept
 * under a "Saved" message.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const h = vi.hoisted(() => ({
  toasts: [] as Array<{ title: string; description?: string; variant?: string }>,
  replies: {} as Record<string, { status: number; body: unknown }>,
  sent: [] as Array<{ url: string; body: Record<string, unknown> }>,
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: (t: (typeof h.toasts)[number]) => void h.toasts.push(t) }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
vi.mock("@/components/notes/Form1098Panel", () => ({ Form1098Panel: () => null }));

import { NoteComplianceCard } from "../../client/src/components/note-compliance-card";
import NotesTaxReadinessPage from "../../client/src/pages/notes-tax-readiness";
import { insuranceStanding } from "../../shared/notes/hazardInsurance";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const text = () => container.textContent ?? "";

beforeEach(() => {
  h.toasts = [];
  h.sent = [];
  h.replies = {};
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input).split("?")[0];
    if (init?.method === "PATCH") h.sent.push({ url, body: JSON.parse(String(init.body)) });
    const reply = init?.method === "PATCH" ? { status: 200, body: {} } : (h.replies[url] ?? { status: 500, body: { message: "x" } });
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
async function render(node: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => root.render(React.createElement(QueryClientProvider, { client }, node)));
  await flush();
}
async function press(label: string, nth = 0) {
  const b = [...container.querySelectorAll("button")].filter((el) => el.textContent?.trim() === label)[nth];
  expect(b, label).toBeTruthy();
  await act(async () => b.click());
  await flush();
}
async function type(id: string, value: string) {
  const el = document.getElementById(id) as HTMLInputElement;
  expect(container.querySelector(`label[for="${id}"]`), `a label for ${id}`).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

type Card = React.ComponentProps<typeof NoteComplianceCard>;
const CARD: Card = {
  noteId: "n1", today: "2026-12-02", insuranceStatus: "verified", insuranceCarrier: "Acme Mutual", insurancePolicyNumber: "P-1", insuranceExpiresAt: "2027-12-01",
  taxEscrowEnabled: true, taxEscrowBalanceCents: 0, taxEscrowBalanceChangedOn: null, escrowInPaymentsCents: 176_000,
  taxDisbursementDueDate: "2027-05-01", taxDisbursementAmountCents: 240_000, taxAuthorityName: "Pinal County",
};
const card = (over: Partial<Card> = {}) => render(React.createElement(NoteComplianceCard, { ...CARD, ...over }));
const LAPSED = { insuranceExpiresAt: "2026-12-01" };

describe("the note's insurance and tax escrow card", () => {
  it("a policy that ran out says so, not Verified", async () => {
    await card(LAPSED);
    expect(text()).toContain("Lapsed 1 day ago");
    expect(text()).toContain("uninsured loss risk");
    expect(text()).not.toContain("Verified");
  });

  it("a current policy is Verified with no warning; nothing on file is Not checked", async () => {
    await card();
    expect(text()).toContain("Verified");
    expect(text()).not.toMatch(/risk|overdue/i);
    await card({ insuranceCarrier: null, insurancePolicyNumber: null, insuranceExpiresAt: null });
    expect(text()).toContain("Not checked");
    expect(text()).not.toContain("Verified");
  });

  it("the tax bill's days are counted from the organization's day", async () => {
    await card({ taxDisbursementDueDate: "2026-12-02" });
    expect(text()).toContain("Due today");
    await card({ taxDisbursementDueDate: "2026-12-01" });
    expect(text()).toContain("Overdue by 1 day");
  });

  it("says the balance was typed in, and shows the escrow in payments apart from it", async () => {
    await card({ taxEscrowBalanceCents: 50_000, taxEscrowBalanceChangedOn: "2026-03-03" });
    expect(text()).toMatch(/Balance you typed in\$500Last changed Mar 3, 2026/);
    expect(text()).toContain("Escrow in recorded payments$1,760All payments to date, less any that bounced");
    expect(text()).toContain("don't add the two together");
  });

  it("claims no date when none was recorded, and no total when the payments did not load", async () => {
    await card({ escrowInPaymentsCents: null });
    expect(text()).not.toContain("Last changed");
    expect(text()).toContain("Escrow in recorded paymentsDidn't load");
  });

  it("blanked insurance fields are sent as cleared", async () => {
    await card(LAPSED);
    await press("Edit", 0);
    await type("ins-carrier", "");
    await type("ins-policy", " ");
    await type("ins-expires", "");
    await press("Save");
    expect(h.sent).toEqual([
      { url: "/api/notes/n1", body: { insuranceStatus: "verified", insuranceCarrier: null, insurancePolicyNumber: null, insuranceExpiresAt: null } },
    ]);
    expect(h.toasts).toEqual([{ title: "Saved" }]);
  });

  it("blanked tax fields are sent as cleared", async () => {
    await card();
    await press("Edit", 1);
    await type("tax-due-date", "");
    await type("tax-amount", "");
    await type("tax-authority", "");
    await press("Save");
    expect(h.sent[0].body).toEqual({
      taxEscrowEnabled: true, taxEscrowBalanceCents: 0, taxDisbursementDueDate: null, taxDisbursementAmountCents: null, taxAuthorityName: null,
    });
  });

  it("an amount that can't be read is refused, not cleared", async () => {
    await card();
    await press("Edit", 1);
    await type("tax-amount", "2.4k");
    await press("Save");
    expect(h.sent).toEqual([]);
    expect(h.toasts[0]).toMatchObject({ title: "Couldn't save", variant: "destructive" });
  });

  it("the form opens on what the note holds now, so an old copy can't wipe it", async () => {
    await card({ insuranceCarrier: null, taxAuthorityName: null });
    await press("Edit", 0);
    await type("ins-policy", "");
    await press("Cancel");
    await card();
    await press("Edit", 0);
    await press("Save");
    expect(h.sent[0].body).toMatchObject({ insuranceCarrier: "Acme Mutual", insurancePolicyNumber: "P-1", insuranceExpiresAt: "2027-12-01" });
    await press("Edit", 1);
    await press("Save");
    expect(h.sent[1].body).toMatchObject({ taxAuthorityName: "Pinal County", taxDisbursementAmountCents: 240_000 });
  });

  it("saving one half leaves the other half's edit open", async () => {
    await card();
    await press("Edit", 1);
    await type("tax-authority", "Maricopa County");
    await press("Edit", 0);
    await press("Save", 0);
    expect((document.getElementById("tax-authority") as HTMLInputElement).value).toBe("Maricopa County");
  });
});

describe("Compliance watch on Tax readiness", () => {
  const INSURANCE = "/api/notes/insurance-watch";
  const ESCROW = "/api/notes/escrow-disbursements";
  const ok = (body: unknown) => ({ status: 200, body });
  const listed = (id: string, insuranceExpiresAt: string) => ({
    id, noteNumber: id, payerName: "Ada Reyes",
    insurance: insuranceStanding({ insuranceStatus: "verified", insuranceCarrier: "A", insurancePolicyNumber: null, insuranceExpiresAt }, "2026-12-02"),
  });
  const TAX = { id: "t1", noteNumber: "T-1", payerName: "Bo Lind", taxDisbursementDueDate: "2026-12-20", taxDisbursementAmountCents: 240_000, taxAuthorityName: null };
  const watch = () => container.querySelector('[data-testid="compliance-watch"]')?.textContent ?? null;
  async function page(insurance: { status: number; body: unknown }, escrow: { status: number; body: unknown }) {
    h.replies = { [INSURANCE]: insurance, [ESCROW]: escrow };
    await render(React.createElement(NotesTaxReadinessPage));
  }

  it("says how long ago each policy lapsed", async () => {
    await page(ok({ notes: [listed("N-1", "2026-11-29"), listed("N-2", "2026-12-12")], withoutDateCount: 0 }), ok({ notes: [] }));
    expect(watch()).toContain("Insurance — 2 notes");
    expect(watch()).toContain("Lapsed 3 days ago");
    expect(watch()).toContain("Expires in 10 days");
  });

  it("a failed insurance request is an error with a retry, never an all-clear", async () => {
    await page({ status: 500, body: {} }, ok({ notes: [TAX] }));
    expect(watch()).toContain("Couldn't load the insurance list");
    expect(watch()).not.toMatch(/all policies|no policy|0 notes/i);
    expect(watch()).toContain("Bo Lind");
    h.replies[INSURANCE] = ok({ notes: [listed("N-1", "2026-11-29")], withoutDateCount: 0 });
    const retry = container.querySelector<HTMLButtonElement>('[data-testid="compliance-watch"] button[aria-label="Retry"]')!;
    await act(async () => retry.click());
    await flush();
    expect(watch()).toContain("Lapsed 3 days ago");
  });

  it("the card is still there when both requests fail", async () => {
    await page({ status: 500, body: {} }, { status: 500, body: {} });
    expect(watch()).toContain("Couldn't load the insurance list");
    expect(watch()).toContain("Couldn't load the tax disbursements list");
    expect(watch()).not.toContain("No upcoming disbursements");
  });

  it("notes with no expiry date are counted, not passed as fine", async () => {
    await page(ok({ notes: [], withoutDateCount: 1 }), ok({ notes: [] }));
    expect(watch()).toContain("1 note has no insurance expiry date on file");
  });

  it("nothing to say, nothing shown", async () => {
    await page(ok({ notes: [], withoutDateCount: 0 }), ok({ notes: [] }));
    expect(watch()).toBeNull();
  });
});
