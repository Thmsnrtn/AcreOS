// @vitest-environment jsdom
/**
 * Quiet-title "Open case" no longer asks for a UUID: it picks from the org's own
 * certificates. The POST contract is unchanged, the server still gates, and the
 * unnamed status filter has an accessible name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QuietTitleCertificatePicker } from "../../client/src/components/tax/QuietTitleCertificatePicker";
import { certificateEligibility, certificateOptionLabel, type PickerCertificate } from "../../client/src/lib/quietTitleCertificates";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const TODAY = new Date().toISOString().slice(0, 10);
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const cert = (over: Partial<PickerCertificate>): PickerCertificate => ({
  id: "11111111-1111-4111-8111-111111111111", state: "FL", county: "Marion", apn: "12-34-567",
  certificateNumber: "0001", status: "deed_obtained", redemptionDeadline: day(-30), ...over,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

async function mount(byStatus: Record<string, PickerCertificate[]>, onChange = vi.fn()) {
  const fetchMock = vi.fn(async (url: string) => {
    const status = new URL(url, "http://x").searchParams.get("status") ?? "";
    return { ok: true, status: 200, json: async () => ({ certificates: byStatus[status] ?? [] }) } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(<QueryClientProvider client={qc}><QuietTitleCertificatePicker id="qt-cert" value="" onChange={onChange} /></QueryClientProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { fetchMock, onChange };
}

describe("certificate picker", () => {
  it("lists the org's certificates as state · county · APN · certificate number, and picking one hands back its id", async () => {
    const a = cert({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
    const b = cert({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", state: "AL", county: "Jefferson", apn: "99-88", certificateNumber: null, status: "active", redemptionDeadline: day(40) });
    const { onChange } = await mount({ deed_obtained: [a], active: [b] });
    const select = container.querySelector<HTMLSelectElement>('[data-testid="qt-cert-select"]')!;
    const labels = Array.from(select.options).map((o) => o.textContent);
    expect(labels).toContain("FL · Marion · 12-34-567 · Cert 0001");
    expect(labels.some((l) => l?.startsWith("AL · Jefferson · 99-88") && !l.includes("Cert"))).toBe(true);
    // The UUID is the value, never shown as the label.
    expect(labels.join("|")).not.toContain(a.id);
    // Not-yet-expired is listed but cannot be chosen, and says why.
    const alOpt = Array.from(select.options).find((o) => o.value === b.id)!;
    expect(alOpt.disabled).toBe(true);
    expect(alOpt.textContent).toContain(`Still redeemable until ${day(40)}`);
    const faOpt = Array.from(select.options).find((o) => o.value === a.id)!;
    expect(faOpt.disabled).toBe(false);
    await act(async () => { select.value = a.id; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onChange).toHaveBeenCalledWith(a.id);
    // The label is attached to the control.
    expect(container.querySelector(`label[for="qt-cert"]`)).toBeTruthy();
    expect(container.textContent).not.toContain("UUID");
  });

  it("a certificate returned under two statuses is listed once", async () => {
    const a = cert({});
    await mount({ deed_obtained: [a], expired_to_deed: [a] });
    expect(container.querySelectorAll('[data-testid="qt-cert-select"] option[value="' + a.id + '"]')).toHaveLength(1);
  });

  it("with no certificates it says so and links to the redemption clock's Add certificate", async () => {
    await mount({});
    expect(container.querySelector('[data-testid="qt-cert-select"]')).toBeNull();
    expect(container.querySelector('[data-testid="qt-cert-empty"]')!.textContent).toMatch(/no tax certificates/i);
    expect(container.querySelector('[data-testid="qt-cert-add-link"]')!.getAttribute("href")).toBe("/redemption-clock?action=new");
  });

  it("asks only the certificates endpoint (org-scoped on the server) — no other source", async () => {
    const { fetchMock } = await mount({});
    for (const [url] of fetchMock.mock.calls) expect(String(url)).toMatch(/^\/api\/tax-certificates\?status=/);
  });
});

describe("eligibility mirrors the server's quiet-title gate", () => {
  it("redemption day itself is still redeemable; the day after is not", () => {
    expect(certificateEligibility(cert({ redemptionDeadline: TODAY }), TODAY).eligible).toBe(false);
    expect(certificateEligibility(cert({ redemptionDeadline: day(-1) }), TODAY).eligible).toBe(true);
  });
  it("redeemed / cancelled are never eligible, whatever the date", () => {
    for (const status of ["redeemed", "cancelled"]) expect(certificateEligibility(cert({ status, redemptionDeadline: day(-400) }), TODAY).eligible).toBe(false);
  });
  it("label omits a missing certificate number rather than printing null", () => {
    expect(certificateOptionLabel(cert({ certificateNumber: null }))).toBe("FL · Marion · 12-34-567");
  });
});

describe("the page", () => {
  const read = (p: string) => stripComments(readFileSync(join(__dirname, "../..", p), "utf8"));
  it("no longer asks for a UUID, keeps the POST contract, and names the status filter", () => {
    const src = read("client/src/pages/quiet-title.tsx");
    expect(src).not.toMatch(/UUID of the tax certificate|copy the row's id|Certificate ID/);
    expect(src).toContain("<QuietTitleCertificatePicker");
    expect(src).toMatch(/certificateId,\s*\n\s*deedRecordationDate: deedDate/);
    expect(src).toMatch(/<SelectTrigger[^>]*aria-label="[^"]+"/);
  });
  it("the certificates list is org-scoped in the route the picker reads", () => {
    const src = read("server/routes-tax-certificates.ts");
    const start = src.indexOf('"/api/tax-certificates",');
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("app.get(", start);
    expect(next).toBeGreaterThan(start);
    expect(src.slice(start, next)).toContain("eq(taxCertificates.organizationId, orgId)");
  });
  it("the redemption clock opens Add certificate on ?action=new", () => {
    expect(read("client/src/pages/redemption-clock.tsx")).toMatch(/useState\(new URLSearchParams\(clockSearch\)\.get\("action"\) === "new"\)/);
  });
});
