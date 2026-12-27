// @vitest-environment jsdom
/**
 * "Update status" on the redemption clock panel (2026-12-21). The clock told
 * the customer to "record it here" and there was no control; PATCH
 * /api/tax-certificates/:id had no caller. Renders the REAL panel with the
 * app's own query client and reads the requests it sends.
 *   1. Redeemed sends the date and the amount in integer cents; a missing or
 *      future date and an unreadable amount cannot be sent;
 *   2. Deed held is off while redeemable; past the deadline a refusal is shown
 *      in the server's words;
 *   3. the facts form sends only what changed;
 *   4. a save refreshes every read of certificates, and Today's queue;
 *   5. the control is offered to exactly the roles the server accepts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { redemptionClock } from "@shared/tax/clock";

vi.mock("@/lib/clerk-touch", () => ({ touchClerkSession: vi.fn(async () => undefined) }));

import { queryClient } from "../../client/src/lib/queryClient";
import { CertificateClockPanel } from "../../client/src/components/tax/CertificateClockPanel";

const DEADLINE = "2027-04-01";
const clockOn = (today: string) =>
  redemptionClock({ saleType: "lien", status: "active", saleDate: "2026-04-01", redemptionDeadline: DEADLINE, deadlineSource: "operator_entered", deadlineBasis: "SYNTHETIC", purchaseAmountCents: 500_000, today, procedurePeriod: null, quietTitle: null });
const CERT = { status: "active", redeemedAt: null, redeemedAmountCents: null, ownerOccupiedAtSale: null, scraTollingApplied: null };

let root: Root;
let host: HTMLDivElement;
let patches: Array<Record<string, unknown>>;
let refusal: { status: number; message: string } | null;

const settle = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const at = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const byId = (suffix: string) => document.getElementById(`cert-status-c1-${suffix}`) as HTMLInputElement;
const click = async (el: HTMLElement | null) => { expect(el).not.toBeNull(); await act(async () => { el!.click(); }); await settle(); };
const type = async (el: HTMLInputElement | HTMLSelectElement, value: string) => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};

async function mount({ today = "2026-12-31", role = "owner", cert = CERT }: { today?: string; role?: string | null; cert?: Record<string, unknown> } = {}) {
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (init?.method === "PATCH") {
      expect(input).toBe("/api/tax-certificates/c1");
      patches.push(JSON.parse(String(init.body)));
      return refusal ? json({ error: "UNPROCESSABLE", message: refusal.message, statusCode: refusal.status }, refusal.status) : json({ certificate: cert });
    }
    if (input === "/api/me/permissions") return role === null ? json({ error: "INTERNAL", message: "x", statusCode: 500 }, 500) : json({ role, permissions: {} });
    if (input === "/api/tax-certificates/c1/clock") return json(clockOn(today));
    if (input === "/api/tax-certificates/c1") return json({ certificate: cert });
    return json({ error: "NOT_FOUND", message: "not in this test", statusCode: 404 }, 404);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(CertificateClockPanel, { certificateId: "c1", label: "APN SYNTH-1", onClose: () => undefined }))); });
  await settle();
}
const openDialog = () => click(at("button-update-certificate-status"));

beforeEach(() => {
  patches = [];
  refusal = null;
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  // Radix reads this; jsdom has none.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("Update status on the redemption clock", () => {
  it("Redeemed sends the date and the amount in cents, and every read of certificates is refreshed", async () => {
    await mount();
    const elsewhere = [
      ["/api/tax-certificates", "active", ""],
      ["/api/tax-certificates/dashboard/summary"],
      ["/api/tax-certificates", "quiet-title-picker"],
      ["/api/tax-certificates/c1/ledger"],
      ["/api/tax-certificates/c1/clock"],
      ["/api/today", "?since=&tz=0"],
    ];
    for (const k of elsewhere) queryClient.setQueryData(k, (old: unknown) => old ?? { seeded: true });
    queryClient.setQueryData(["/api/leads"], { seeded: true });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await openDialog();
    const save = at("button-save-certificate-status") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await click(byId("redeemed"));
    expect(at("status-problem")!.textContent).toMatch(/Enter the date/);
    expect(save.disabled).toBe(true);
    await type(byId("date"), "2099-01-01");
    expect(at("status-problem")!.textContent).toMatch(/in the future/);
    await type(byId("date"), "2026-11-03");
    await type(byId("amount"), "about 5k");
    expect(at("status-problem")!.textContent).toMatch(/dollars and cents/);
    expect((at("button-save-certificate-status") as HTMLButtonElement).disabled).toBe(true);
    await type(byId("amount"), "$5,612.35");
    expect(at("status-problem")).toBeNull();
    await click(at("button-save-certificate-status"));
    expect(patches).toEqual([{ status: "redeemed", redeemedAt: "2026-11-03", redeemedAmountCents: 561_235 }]);
    // The dialog closed, and the refresh covered every one of them.
    expect(byId("redeemed")).toBeNull();
    const filters = invalidate.mock.calls.map((c) => c[0]!);
    const covered = (key: unknown[]) => filters.some((f) => queryClient.getQueryCache().findAll(f).some((q) => JSON.stringify(q.queryKey) === JSON.stringify(key)));
    for (const k of elsewhere) expect(covered(k), JSON.stringify(k)).toBe(true);
    expect(covered(["/api/leads"])).toBe(false);
  });

  // 2026-12-21: a blank used to be filled with Eighty Chains's own computed payoff, which then read as money received.
  it("an amount left blank is sent as not known, never as zero, and the form says so", async () => {
    await mount();
    await openDialog();
    await click(byId("redeemed"));
    await type(byId("date"), "2026-11-03");
    expect(document.getElementById("cert-status-c1-amount-hint")!.textContent).toMatch(/leave it blank, the amount shows as not recorded/);
    await click(at("button-save-certificate-status"));
    expect(patches).toEqual([{ status: "redeemed", redeemedAt: "2026-11-03", redeemedAmountCents: null }]);
  });

  it("Deed held is off through the deadline day, with the reason", async () => {
    await mount({ today: DEADLINE });
    await openDialog();
    expect(byId("deed").disabled).toBe(true);
    expect(at("deed-held-why")!.textContent).toMatch(/the owner can still redeem through .*2027/);
    await click(byId("deed"));
    expect((at("button-save-certificate-status") as HTMLButtonElement).disabled).toBe(true);
    expect(patches).toEqual([]);
  });

  it("once it has expired Deed held is sent, and a refusal is shown in the server's words", async () => {
    refusal = { status: 422, message: "SCRA tolling is flagged on this certificate: SYNTHETIC reason." };
    await mount({ today: "2027-04-02" });
    await openDialog();
    expect(at("deed-held-why")).toBeNull();
    await click(byId("deed"));
    await click(at("button-save-certificate-status"));
    expect(patches).toEqual([{ status: "deed_obtained" }]);
    expect(at("certificate-status-refused")!.textContent).toBe("Not saved. SCRA tolling is flagged on this certificate: SYNTHETIC reason.");
    expect(at("certificate-status-refused")!.getAttribute("role")).toBe("alert");
  });

  it("Cancelled sends only the status", async () => {
    await mount();
    await openDialog();
    await click(byId("cancelled"));
    await click(at("button-save-certificate-status"));
    expect(patches).toEqual([{ status: "cancelled" }]);
  });

  it("corrections send only the fact that changed, never the status", async () => {
    await mount({ cert: { ...CERT, scraTollingApplied: true } });
    await openDialog();
    expect((at("button-save-certificate-facts") as HTMLButtonElement).disabled).toBe(true);
    expect((byId("occupied") as unknown as HTMLSelectElement).selectedOptions[0].textContent).toBe("Not recorded");
    await type(byId("occupied") as unknown as HTMLSelectElement, "yes");
    await click(at("button-save-certificate-facts"));
    await openDialog();
    await click(byId("scra"));
    await click(at("button-save-certificate-facts"));
    expect(patches).toEqual([{ ownerOccupiedAtSale: true }, { scraTollingApplied: false }]);
  });

  it("is offered to exactly the roles the server accepts, and stays live when the role could not be read", async () => {
    const { REDEMPTION_CLOCK_ROLES } = await import("../../server/services/tax/certificateClock");
    const roles = ["owner", "admin", "member", "viewer", "va"] as const;
    for (const role of roles) {
      await mount({ role });
      expect(at("clock-countdown"), `${role}: the panel rendered`).not.toBeNull();
      expect(at("button-update-certificate-status") !== null, role).toBe(REDEMPTION_CLOCK_ROLES.includes(role));
      act(() => root.unmount());
      host.remove();
      queryClient.clear();
    }
    await mount({ role: null });
    expect(at("button-update-certificate-status")).not.toBeNull();
  });
});
