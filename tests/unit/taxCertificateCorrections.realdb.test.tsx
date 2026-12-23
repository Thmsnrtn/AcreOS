// @vitest-environment jsdom
/**
 * Tax certificates that are over, addressed, quoted and corrected (2026-12-21).
 * The REAL page component on the REAL certificate routes on a REAL database: the
 * page's requests are answered by the express app, nothing in between is faked.
 * Only the mail provider edge is a mock, and it records what it was handed.
 * SYNTHETIC data; "today" is fixed at 2026-12-23.
 *
 *   T1  A redeemed certificate stops earning and is never overdue: the list, the
 *       detail, the payoff calculator, the position record, the clock, the
 *       summary counts (also Finance's and Today's) and Pax all agree.
 *       Worked example: Tennessee, $5,000 sold 2025-12-01, redeemed 2026-06-01.
 *   T2  The owner's address can be typed on create and added later,
 *       and the refused notice offers the place to add it.
 *   T3  The county's payoff figure is the one on the notice; AcreOS's own says
 *       which later taxes it leaves out. Worked example: Iowa, $1,000 a year ago
 *       plus $900 of later taxes.
 *   T4  A mistyped later-tax payment is taken off by ONE linked correcting entry.
 */
import express from "express";
import request from "supertest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("taxCertificateCorrections.realdb.test.tsx");
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({
  org: { id: 0 },
  user: { id: "txc-user", claims: { sub: "txc-user" } },
  mobile: false,
  mailed: [] as Array<{ html: string; recipient: unknown; lane: string }>,
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/services/settlementRail/delivery", async (original) => ({
  ...(await original<object>()),
  deliverRailLetterByMail: vi.fn(async (a: { html: string; recipient: unknown; lane: string }) => {
    h.mailed.push(a);
    return { lane: a.lane, providerId: `ltr_synthetic_${h.mailed.length}`, testMode: true, alreadySent: false, expectedDeliveryDate: null };
  }),
}));
vi.mock("@/lib/clerk-touch", () => ({ touchClerkSession: vi.fn(async () => undefined) }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => ({ isMobile: h.mobile }), useIsTablet: () => ({ isTablet: false }) }));
vi.mock("@/components/page-shell", async () => {
  const react = await import("react");
  return { PageShell: ({ children }: { children: React.ReactNode }) => react.createElement("div", null, children) };
});

import { queryClient } from "../../client/src/lib/queryClient";
import RedemptionClockPage from "../../client/src/pages/redemption-clock";

const TODAY = "2026-12-23";
const tag = `txc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const county = `Synth${tag}`;
const orgIds: number[] = [];
let app: express.Express;

const setOffset = async (ms: number) => (await import("../../server/utils/clock")).setSimulatedClockOffset(ms);
const base = { county, saleType: "lien" as const, ownerName: "Pat Owner" };
const ADDRESS = { line1: "12 Synthetic Way Unit 4", city: "Des Moines", state: "IA", zip: "50309" };
const create = async (body: Record<string, unknown>): Promise<string> => {
  const r = await request(app).post("/api/tax-certificates").send({ ...base, ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.certificate.id;
};
const patch = (id: string, body: object) => request(app).patch(`/api/tax-certificates/${id}`).send(body);
const listed = async (id: string, status = "all") =>
  (await request(app).get(`/api/tax-certificates?status=${status}`)).body.certificates.find((c: { id: string }) => c.id === id);
const ledger = async (id: string) => (await request(app).get(`/api/tax-certificates/${id}/ledger`)).body.ledger;
const pay = async (id: string, amountCents: number, source = "SYNTHETIC receipt"): Promise<string> => {
  const r = await request(app).post(`/api/tax-certificates/${id}/ledger`).send({ kind: "subsequent_tax_paid", paidOn: "2026-09-01", amountCents, taxYear: "2025", source });
  expect(r.status).toBe(200);
  return r.body.ledger.subsequentTaxes.payments.find((p: { amountCents: number; corrected?: unknown }) => p.amountCents === amountCents && !p.corrected).id;
};
const correct = (certId: string, entryId: string, body: object = { source: "typed it twice" }) =>
  request(app).post(`/api/tax-certificates/${certId}/ledger/${entryId}/correction`).send(body);

// ── the page ────────────────────────────────────────────────────────────────
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let inFlight = 0;
/** Until the page has nothing outstanding, and a little longer for what that renders. */
const settle = async () => {
  for (let i = 0, quiet = 0; quiet < 6; i++) {
    if (i > 1_000) throw new Error("the page never settled");
    await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
    quiet = inFlight > 0 ? 0 : quiet + 1;
  }
};
const at = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const click = async (el: Element | null) => { expect(el).not.toBeNull(); await act(async () => { (el as HTMLElement).click(); }); await settle(); };
const type = async (id: string, value: string) => {
  const el = document.getElementById(id) as HTMLInputElement;
  expect(el, id).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** The page opens on Active; this answers its list request with the status under test, still from the real route. */
async function mount(status = "active") {
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input).replace("status=active", `status=${status}`);
    const method = (init?.method ?? "GET").toLowerCase() as "get" | "post" | "patch";
    inFlight++;
    const r = await request(app)[method](url).set("Content-Type", "application/json").send(init?.body ? String(init.body) : undefined).then((x) => x, (e) => e).finally(() => { inFlight--; });
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(RedemptionClockPage))); });
  await settle();
}
const openClock = (apn: string) => click(document.querySelector(`[aria-label="Open the redemption clock for APN ${apn}"]`));

describe.runIf(realDbAvailable)("tax certificates: over, addressed, quoted and corrected", () => {
  beforeAll(async () => {
    await setOffset(Date.parse(`${TODAY}T15:00:00Z`) - Date.now());
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    for (const s of ["a", "b"]) {
      const [org] = await db.insert(organizations).values({ name: `${tag}-${s}`, slug: `${tag}-${s}`, ownerId: `${tag}-${s}` } as never).returning();
      orgIds.push(org.id);
    }
    h.org = { id: orgIds[0] };
    const { registerTaxCertificateRoutes } = await import("../../server/routes-tax-certificates");
    const { registerTaxProcedureRoutes } = await import("../../server/routes-tax-procedures");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { user: h.user, organization: h.org, organizationId: h.org.id }); next(); });
    registerTaxCertificateRoutes(app);
    registerTaxProcedureRoutes(app);
    const notice = { value: "SYNTHETIC: certified mail to the owner of record.", source: "SYNTHETIC Code §9", asOf: "2026-11-01", basis: "county_practice", verification: "unverified" };
    for (const st of ["IA", "TN"]) expect((await request(app).post(`/api/tax-procedures/${st}/${county}`).send({ fields: { noticeRequirements: notice } })).status).toBe(200);
  });
  afterAll(async () => {
    await setOffset(0);
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const id of orgIds) {
      for (const t of ["tax_certificates", "tax_procedure_objects", "properties"]) await db.execute(sql`DELETE FROM ${sql.identifier(t)} WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
    await pool.end();
  });
  beforeEach(async () => {
    h.org = { id: orgIds[0] };
    h.mobile = false;
    h.mailed.length = 0;
    queryClient.clear();
    queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`DELETE FROM tax_certificates WHERE organization_id = ${orgIds[0]}`);
  });
  afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; vi.unstubAllGlobals(); });

  // ── T1 ────────────────────────────────────────────────────────────────────
  const tennessee = (apn = `${tag}-TN`) => create({ state: "TN", apn, saleDate: "2025-12-01", purchaseAmountCents: 500_000 });

  it("Tennessee, still active: it earns to today and is 22 days overdue", async () => {
    const id = await tennessee();
    expect(await listed(id)).toMatchObject({ currentInterestCents: 63_573, currentRedemptionAmountCents: 563_573, daysRemaining: -22 });
    expect((await request(app).get("/api/tax-certificates/dashboard/summary")).body).toMatchObject({ activeCount: 1, overdueCount: 1, totalCapitalCents: 500_000 });
  });

  it("Tennessee, redeemed 2026-06-01 for $5,298.97: every reader stops the interest and none calls it overdue", async () => {
    const id = await tennessee();
    expect((await patch(id, { status: "redeemed", redeemedAt: "2026-06-01", redeemedAmountCents: 529_897 })).status).toBe(200);
    const stopped = { currentInterestCents: null, currentRedemptionAmountCents: null, daysRemaining: null };

    const row = await listed(id, "redeemed");
    expect(row).toMatchObject({ ...stopped, redeemedAt: "2026-06-01", redeemedAmountCents: 529_897, preliminary: false });
    expect(row.amountRefusalReason).toMatch(/redeemed this certificate on 2026-06-01, so it no longer earns interest/);
    expect((await request(app).get(`/api/tax-certificates/${id}`)).body.redemptionAmount).toMatchObject({ interestCents: null, totalRedemptionCents: null });
    // The calculator stops too, and still answers for the day it was redeemed: what the county's payoff is checked against.
    const asOf = async (d: string) => (await request(app).get(`/api/tax-certificates/${id}/redemption-amount${d}`)).body.totalRedemptionCents;
    expect([await asOf(""), await asOf("?asOf=2026-06-02"), await asOf("?asOf=2026-06-01")]).toEqual([null, null, 529_897]);
    expect((await ledger(id)).interest).toEqual({ status: "not_computed", why: expect.stringMatching(/no longer earns interest/) });
    expect((await request(app).get(`/api/tax-certificates/${id}/clock`)).body).toMatchObject({ phase: "redeemed", daysToDeadline: null, capitalTiedUpCents: 0 });
    // Finance's certificates hero and the page header read this one summary.
    expect((await request(app).get("/api/tax-certificates/dashboard/summary")).body).toMatchObject({ activeCount: 0, overdueCount: 0, within30Count: 0, within90Count: 0, totalCapitalCents: 0 });
    // Pax (chat and support) reads it the same way.
    const { paxGetTaxCertificate, paxGetTaxCertificates } = await import("../../server/ai/taxCertificateTools");
    const one = await paxGetTaxCertificate(orgIds[0], id);
    expect(one).toMatchObject({ ok: true, data: { certificate: { ...stopped, redeemedAt: "2026-06-01", redeemedAmountCents: 529_897 } } });
    expect(await paxGetTaxCertificates(orgIds[0], { status: "redeemed" })).toMatchObject({ ok: true, data: { certificates: [stopped] } });
  });

  it.each([["the table", false], ["the phone cards", true]])("on %s: the day and what the county paid, no interest, no overdue", async (_name, mobile) => {
    const id = await tennessee();
    await patch(id, { status: "redeemed", redeemedAt: "2026-06-01", redeemedAmountCents: 529_897 });
    h.mobile = mobile;
    await mount("redeemed");
    const text = at(`certificate-${mobile ? "card" : "row"}-${id}`)!.textContent!;
    expect(at("certificate-redeemed")!.textContent).toMatch(/^\$5,298\.97 paidRedeemed Jun 1, 2026$/);
    expect(text).not.toMatch(/overdue|635\.73|5,635\.73/i);
  });

  it("an amount left blank is not filled with AcreOS's own figure: the page and the record say it was not recorded", async () => {
    const id = await tennessee();
    const r = await patch(id, { status: "redeemed", redeemedAt: "2026-06-01" });
    expect(r.body.certificate).toMatchObject({ status: "redeemed", redeemedAt: "2026-06-01", redeemedAmountCents: null });
    await mount("redeemed");
    expect(at("certificate-redeemed")!.textContent).toMatch(/^amount not recordedRedeemed Jun 1, 2026$/);
    // Added later, then cleared again: both stick.
    expect((await patch(id, { status: "redeemed", redeemedAmountCents: 529_897 })).body.certificate).toMatchObject({ redeemedAt: "2026-06-01", redeemedAmountCents: 529_897 });
    expect((await patch(id, { redeemedAmountCents: null })).body.certificate.redeemedAmountCents).toBeNull();
  });

  it("every status that is not active stops the same way", async () => {
    const { TAX_CERT_STATUSES } = await import("@shared/schema");
    const over = TAX_CERT_STATUSES.filter((s) => s !== "active");
    expect(over).toHaveLength(4);
    const id = await tennessee();
    for (const status of over) {
      expect((await patch(id, { status })).status, status).toBe(200);
      expect(await listed(id), status).toMatchObject({ status, currentInterestCents: null, currentRedemptionAmountCents: null, daysRemaining: null });
      await mount(status);
      expect(at(`certificate-row-${id}`)!.textContent, status).not.toMatch(/overdue|\+\$/i);
      act(() => root!.unmount()); host!.remove(); root = null; queryClient.clear();
    }
  });

  // ── T2 ────────────────────────────────────────────────────────────────────
  const iowa = (extra: Record<string, unknown> = {}) => create({ state: "IA", apn: `${tag}-IA`, saleDate: "2025-12-23", purchaseAmountCents: 100_000, ...extra });
  const send = (id: string, body: object = {}) => request(app).post(`/api/tax-certificates/${id}/redemption-notice`).send({ delivery: "certified_mail", ...body });

  it("the refused notice offers the address form; once saved the notice goes to that address, and saving mailed nothing", async () => {
    const id = await iowa();
    await mount();
    await openClock(`${tag}-IA`);
    expect(at("button-enter-owner-address")).toBeNull();
    await click(at("button-send-notice"));
    expect(at("notice-outcome")!.textContent).toMatch(/cannot be mailed\. Enter them with the button below/);
    expect(h.mailed).toEqual([]);
    await click(at("button-enter-owner-address"));
    const f = `cert-owner-${id}`;
    expect((document.getElementById(`${f}-name`) as HTMLInputElement).value).toBe("Pat Owner");
    await type(`${f}-line1`, ADDRESS.line1);
    await type(`${f}-city`, ADDRESS.city);
    await type(`${f}-state`, "ia");
    expect(at("owner-address-problem")!.textContent).toMatch(/ZIP code/);
    expect((at("button-save-owner-address") as HTMLButtonElement).disabled).toBe(true);
    await type(`${f}-zip`, ADDRESS.zip);
    await click(at("button-save-owner-address"));
    expect((await listed(id)).ownerAddress).toEqual(ADDRESS);
    expect(h.mailed).toEqual([]);
    expect(at("notice-outcome")).toBeNull();
    await click(at("button-send-notice"));
    expect(h.mailed).toHaveLength(1);
    expect(h.mailed[0]).toMatchObject({ lane: "certified_mail", recipient: { name: "Pat Owner", address: ADDRESS } });
  });

  it("the Add certificate form takes the address, and holds back one with a part missing", async () => {
    await mount();
    await click(at("add-certificate-button"));
    await type("cert-state", "TN"); await type("cert-county", county); await type("cert-apn", `${tag}-NEW`);
    await type("cert-sale-date", "2026-10-01"); await type("cert-purchase", "4,200.00"); await type("cert-owner", "Pat Owner");
    await type("cert-owner-address-line1", ADDRESS.line1);
    expect((at("confirm-add-certificate") as HTMLButtonElement).disabled).toBe(true);
    await type("cert-owner-address-city", ADDRESS.city); await type("cert-owner-address-state", "IA"); await type("cert-owner-address-zip", ADDRESS.zip);
    await click(at("confirm-add-certificate"));
    const rows = (await request(app).get("/api/tax-certificates")).body.certificates;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ apn: `${tag}-NEW`, purchaseAmountCents: 420_000, ownerAddress: ADDRESS });
  });

  it("the server refuses part of an address on create and update, and null clears one", async () => {
    const part = { line1: "12 Synthetic Way", city: " ", state: "IA" };
    const r = await request(app).post("/api/tax-certificates").send({ ...base, state: "IA", apn: `${tag}-P`, saleDate: "2025-12-23", purchaseAmountCents: 1, ownerAddress: part });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body.details)).toContain("the owner's mailing address needs its city, ZIP code");
    const id = await iowa({ ownerAddress: ADDRESS });
    expect((await patch(id, { ownerAddress: part })).status).toBe(422);
    expect((await listed(id)).ownerAddress).toEqual(ADDRESS);
    expect((await patch(id, { ownerAddress: null })).body.certificate.ownerAddress).toBeNull();
  });

  it("an import still carries no address; the certificate takes one afterwards", async () => {
    const row = { state: "TN", county, apn: `${tag}-I1`, saleType: "lien", saleDate: "2026-10-01", purchaseAmountCents: 10_000, ownerName: "A. Owner" };
    const refused = await request(app).post("/api/tax-certificates/import/preview").send({ rows: [{ ...row, ownerAddress: ADDRESS }] });
    expect(refused.body.rows[0].errors).toEqual([expect.stringContaining('"ownerAddress" is not a column a certificate import carries')]);
    expect((await request(app).post("/api/tax-certificates/import").send({ rows: [row] })).body).toEqual({ created: 1 });
    const [cert] = (await request(app).get("/api/tax-certificates")).body.certificates;
    expect(cert.ownerAddress).toBeNull();
    expect((await patch(cert.id, { ownerAddress: ADDRESS })).body.certificate.ownerAddress).toEqual(ADDRESS);
  });

  // ── T3 ────────────────────────────────────────────────────────────────────
  it("Iowa, $1,000 a year ago plus $900 of later taxes: AcreOS's own figure says what it leaves out", async () => {
    const id = await iowa({ ownerAddress: ADDRESS });
    await pay(id, 90_000);
    const r = await send(id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.notice.amountCents).toBe(123_984);
    expect(h.mailed[0].html).toMatch(/Redemption amount: \$1,239\.84 — computed by Eighty Chains .*does not include \$900\.00 of later taxes the certificate holder recorded paying/);
  });

  it("Iowa with the county's figure: the notice states the county's, its date and its source, and records them", async () => {
    const id = await iowa({ ownerAddress: ADDRESS });
    await pay(id, 90_000);
    await mount();
    await openClock(`${tag}-IA`);
    const n = `notice-${id}`;
    expect(document.querySelector(`label[for="${n}-amount"]`)!.textContent).toBe("The county's payoff figure $ (used on the notice instead of our own)");
    await type(`${n}-amount`, "2,211.05");
    expect(at("notice-amount-problem")!.textContent).toMatch(/both the amount and where it comes from/);
    await type(`${n}-amount-source`, "SYNTHETIC treasurer's payoff letter");
    await type(`${n}-amount-as-of`, "2026-12-20");
    expect(at("notice-amount-problem")).toBeNull();
    await click(at("button-send-notice"));
    expect(h.mailed).toHaveLength(1);
    expect(h.mailed[0].html).toContain("Redemption amount: $2,211.05 — the county's figure as of 2026-12-20, supplied by the operator from the county's records — source: SYNTHETIC treasurer's payoff letter");
    expect(h.mailed[0].html).not.toMatch(/1,239\.84|computed by Eighty Chains from its encoded state rule/);
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const e = (await db.execute(sql`SELECT detail FROM tax_events WHERE certificate_id = ${id} AND event_type = 'redemption_notice_recorded'`)).rows[0] as { detail: Record<string, unknown> };
    expect(e.detail).toMatchObject({ amountCents: 221_105, amountBasis: "operator_supplied", amountBasisText: expect.stringContaining("the county's figure as of 2026-12-20") });
  });

  it("a date with no figure and a date in the future are refused, and nothing is mailed", async () => {
    const id = await iowa({ ownerAddress: ADDRESS });
    expect((await send(id, { redemptionAmountAsOf: "2026-12-20" })).status).toBe(422);
    expect((await send(id, { redemptionAmountCents: 1, redemptionAmountSource: "SYNTHETIC", redemptionAmountAsOf: "2026-12-24" })).status).toBe(422);
    expect(h.mailed).toEqual([]);
  });

  // ── T4 ────────────────────────────────────────────────────────────────────
  it("on the page: a mistyped payment is taken off the total and stays on the record, struck through, with why", async () => {
    const id = await iowa();
    await pay(id, 900_000);
    await mount();
    await openClock(`${tag}-IA`);
    expect(at("ledger-subsequent-taxes")!.textContent).toMatch(/^\$9,000\.00/);
    await click(at("button-correct-tax-payment"));
    expect((at("button-confirm-correct-tax-payment") as HTMLButtonElement).disabled).toBe(true);
    await type(document.querySelector<HTMLInputElement>('[data-testid="tax-payment"] input')!.id, "typed 9,000 for 900");
    await click(at("button-confirm-correct-tax-payment"));
    expect(at("ledger-subsequent-taxes")!.textContent).toMatch(/^\$0\.00/);
    expect(at("tax-payment-corrected")!.querySelector("s")!.textContent).toMatch(/\$9,000\.00/);
    expect(at("tax-payment-corrected")!.textContent).toMatch(/taken off the total .*: typed 9,000 for 900/);
    expect(at("button-correct-tax-payment")).toBeNull();
  });

  it("the correction is a linked, negative entry; the total, the property's costs, the notice and Pax all net it out", async () => {
    const id = await iowa({ ownerAddress: ADDRESS });
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { properties, taxCertificates } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const [prop] = await db.insert(properties).values({ organizationId: orgIds[0], apn: `${tag}-IA`, county, state: "IA", sizeAcres: "1" } as never).returning({ id: properties.id });
    await db.update(taxCertificates).set({ propertyId: prop.id }).where(eq(taxCertificates.id, id));
    const wrong = await pay(id, 900_000);
    await pay(id, 90_000);
    const r = await correct(id, wrong);
    expect(r.status).toBe(200);
    expect(r.body.ledger.subsequentTaxes.totalCents).toBe(90_000);
    const rows = (await db.execute(sql`SELECT organization_id AS org, event_date::text AS d, detail, recorded_by AS by FROM tax_events WHERE certificate_id = ${id} AND detail ? 'correctsEntryId'`)).rows;
    expect(rows).toEqual([{ org: orgIds[0], d: "2026-09-01", detail: { amountCents: -900_000, taxYear: "2025", correctsEntryId: wrong }, by: "txc-user" }]);

    const history = (await request(app).get(`/api/properties/${prop.id}/tax-history`)).body.history;
    expect(history.moneyIn).toMatchObject({ purchaseCents: 100_000, subsequentTaxesCents: 90_000, totalCents: 190_000 });
    expect(history.positions[0].events.filter((e: { eventType: string }) => e.eventType === "subsequent_tax_paid").map((e: { correction: string | null }) => e.correction).sort()).toEqual(["taken_off", "takes_off", null].sort());
    await send(id);
    expect(h.mailed[0].html).toContain("does not include $900.00 of later taxes");
    const { paxGetTaxCertificateLedger } = await import("../../server/ai/taxCertificateTools");
    expect(await paxGetTaxCertificateLedger(orgIds[0], id)).toMatchObject({ ok: true, data: { ledger: { subsequentTaxes: { totalCents: 90_000 } } } });
  });

  it("once per payment, even when pressed twice at the same moment; a correction cannot itself be corrected", async () => {
    const id = await iowa();
    const wrong = await pay(id, 900_000);
    const both = await Promise.all([correct(id, wrong), correct(id, wrong), correct(id, wrong)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await ledger(id)).subsequentTaxes.totalCents).toBe(0);
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const c = (await db.execute(sql`SELECT id FROM tax_events WHERE certificate_id = ${id} AND detail ? 'correctsEntryId'`)).rows as Array<{ id: string }>;
    expect(c).toHaveLength(1);
    expect((await correct(id, c[0].id)).status).toBe(404);
    expect((await ledger(id)).subsequentTaxes.totalCents).toBe(0);
  });

  it("needs a reason, a payment on this certificate, and this organization", async () => {
    const id = await iowa();
    const other = await tennessee();
    const wrong = await pay(id, 900_000);
    expect((await correct(id, wrong, { source: "  " })).status).toBe(422);
    expect((await correct(id, "not-an-id")).status).toBe(404);
    expect((await correct(other, wrong)).status).toBe(404);
    h.org = { id: orgIds[1] };
    expect((await correct(id, wrong)).status).toBe(404);
    h.org = { id: orgIds[0] };
    expect((await ledger(id)).subsequentTaxes.totalCents).toBe(900_000);
  });
});

describe("one computation", () => {
  it("no server file computes a certificate's running amount except the shared standing", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(process.cwd(), "server");
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f));
    expect(files.length).toBeGreaterThan(500);
    const callers = files.filter((f) => {
      const source = readFileSync(join(dir, f), "utf8");
      return source.includes("computeRedemptionAmount") && /\bcomputeRedemptionAmount\s*\(/.test(stripComments(source));
    });
    expect(callers.sort()).toEqual(["services/redemptionClock.ts", "services/tax/certificateStanding.ts"]);
  });
});
