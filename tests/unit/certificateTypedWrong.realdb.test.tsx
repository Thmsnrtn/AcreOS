// @vitest-environment jsdom
/**
 * A tax certificate that was typed wrongly can be corrected, and the redemption
 * clock shows every certificate (2027-01-02). The REAL page on the REAL routes
 * on a REAL database, with the REAL nightly job and the app's own delete; only
 * the mail provider's edge is a mock. SYNTHETIC data; "today" is 2026-12-23.
 *
 *   C1  Amount, sale date, parcel, county, rate, number and type are corrected,
 *       and the interest, the redemption figure and the counts follow.
 *   C2  A deadline RangeMeridian computed is worked out again; one the customer
 *       entered is kept unless they enter another with its source.
 *   C3  One certificate per parcel and sale: a clash is refused in plain words,
 *       and one cancelled by mistake is corrected and made active, never twinned.
 *   C4  Redeemed, deed held, linked to a property, in a quiet-title case.
 *   C5  A notice already made keeps what it said and is marked; a corrected one
 *       can go out the same day.
 *   C6  The alerts and the history follow.
 *   L1  The list pages through every certificate, finds one by parcel, county or
 *       number, and its total is the count on top. Table and phone.
 */
import express from "express";
import request from "supertest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, noteQuietTitleCases, organizations, properties, systemAlerts, taxCertificates, taxEvents } from "@shared/schema";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

useRealDb("certificateTypedWrong.realdb.test.tsx");
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS, hookTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({
  org: { id: 0 },
  user: { id: "ctw-user", claims: { sub: "ctw-user" } },
  mobile: false,
  role: "owner",
  mailed: [] as Array<{ html: string; idempotencyKey: string }>,
  requests: [] as Array<{ method: string; url: string; body: unknown }>,
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next() }));
// The role gate is the route's own list of roles, asked about the role under test.
vi.mock("../../server/middleware/roleGuard", async (original) => ({
  ...(await original<object>()),
  requireRole: (roles: string[]) => (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) =>
    roles.includes(h.role) ? next() : res.status(403).json({ message: "forbidden" }),
}));
vi.mock("../../server/services/settlementRail/delivery", async (original) => ({
  ...(await original<object>()),
  deliverRailLetterByMail: vi.fn(async (a: { html: string; lane: string; idempotencyKey: string }) => {
    h.mailed.push(a);
    return { lane: a.lane, providerId: `ltr_synthetic_${h.mailed.length}`, testMode: true, alreadySent: false, expectedDeliveryDate: null };
  }),
}));
// The nightly job reads every organization's certificates; here it reads this file's.
vi.mock("../../server/services/onboarding/sampleFilters", async (original) => ({
  ...(await original<object>()),
  realTaxCertificate: () => eq(taxCertificates.organizationId, h.org.id),
}));
vi.mock("../../server/services/certificateEvents", () => ({
  emitCertAcquired: vi.fn(), emitCertRedeemed: vi.fn(), emitCertRedemptionApproaching: vi.fn(async () => undefined), emitCertForeclosureEligible: vi.fn(async () => undefined),
}));
vi.mock("@/lib/clerk-touch", () => ({ touchClerkSession: vi.fn(async () => undefined) }));
vi.mock("@/hooks/use-organization", () => ({ useUserPermissions: () => ({ data: { role: h.role } }) }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => ({ isMobile: h.mobile }), useIsTablet: () => ({ isTablet: false }) }));
vi.mock("@/components/page-shell", async () => {
  const react = await import("react");
  return { PageShell: ({ children }: { children: React.ReactNode }) => react.createElement("div", null, children) };
});

import { queryClient } from "../../client/src/lib/queryClient";
import RedemptionClockPage from "../../client/src/pages/redemption-clock";

const TODAY = "2026-12-23";
const tag = `ctw${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const county = `Synth${tag}`;
const orgIds: number[] = [];
let app: express.Express;
let db: typeof import("../../server/db").db;

const FL = { state: "FL", apn: "11-22-33", saleDate: "2026-01-10", purchaseAmountCents: 900_000 };
/** A state RangeMeridian has no rule for: the deadline is the customer's own. */
const OHIO = { state: "OH", apn: "OH-1", saleDate: "2026-02-01", purchaseAmountCents: 50_000, redemptionDeadline: "2027-02-01", redemptionDeadlineSource: "SYNTHETIC county notice" };
const add = (body: Record<string, unknown>) => request(app).post("/api/tax-certificates").send({ county, saleType: "lien", ...body });
const create = async (body: Record<string, unknown>): Promise<string> => {
  const r = await add(body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.certificate.id;
};
const patch = (id: string, body: object) => request(app).patch(`/api/tax-certificates/${id}`).send(body);
/** A correction that must be taken. */
const corrected = async (id: string, body: object) => {
  const r = await patch(id, body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
/** A correction that must be refused, leaving the certificate exactly as it was. */
const refused = async (id: string, body: object, status: number, words: RegExp) => {
  const before = await row(id);
  const r = await patch(id, body);
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect(JSON.stringify(r.body)).toMatch(words);
  expect(await row(id)).toEqual(before);
};
const row = async (id: string) => (await db.select().from(taxCertificates).where(eq(taxCertificates.id, id)))[0];
const list = async (query: string) => (await request(app).get(`/api/tax-certificates?${query}`)).body;
const ledger = async (id: string) => (await request(app).get(`/api/tax-certificates/${id}/ledger`)).body.ledger;
const expiries = (id: string) => db.select().from(taxEvents).where(and(eq(taxEvents.certificateId, id), eq(taxEvents.eventType, "redemption_expiry"))).orderBy(taxEvents.recordedAt);
const alerts = async (id: string) =>
  (await db.select().from(systemAlerts).where(sql`${systemAlerts.metadata}->>'certificateId' = ${id}`).orderBy(systemAlerts.id)).map((a) => ({ type: a.type, status: a.status, summary: String(a.metadata?.summary), deadline: a.metadata?.redemptionDeadline }));
/** `change` is saved by someone else between this request's first look and its own write. */
const savedMeanwhile = async (change: (tx: { query: (q: string, v: unknown[]) => Promise<unknown> }) => Promise<unknown>, send: () => PromiseLike<request.Response>) => {
  const { pool } = await import("../../server/db");
  const other = await pool.connect();
  try {
    await other.query("BEGIN");
    const me = (await other.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await change(other as never);
    const answer = Promise.resolve(send());
    for (let i = 0; (await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [me])).rows.length === 0; i++) {
      if (i > 400) throw new Error("the request never waited");
      await new Promise((done) => setTimeout(done, 25));
    }
    await other.query("COMMIT");
    return await answer;
  } finally {
    other.release();
  }
};
/** The certificate's alerts that are still open: at most one. */
const open = async (id: string) => (await alerts(id)).filter((a) => a.status === "new");
const night = async () => {
  const { runRedemptionClockRefresh } = await import("../../server/jobs/redemptionClockRefresh");
  expect((await runRedemptionClockRefresh()).errors).toBe(0);
};

// ── the page ────────────────────────────────────────────────────────────────
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let inFlight = 0;
/** Until the page has nothing outstanding; longer than the search box waits. */
const settle = async () => {
  for (let i = 0, quiet = 0; quiet < 25; i++) {
    if (i > 2_000) throw new Error("the page never settled");
    await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
    quiet = inFlight > 0 ? 0 : quiet + 1;
  }
};
const at = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const click = async (el: Element | null) => { expect(el).not.toBeNull(); await act(async () => { (el as HTMLElement).click(); }); await settle(); };
const typeIn = async (el: HTMLInputElement | null, value: string) => {
  expect(el).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** The page opens on Active; another status is answered in its place, still by the real route. */
async function mount(status = "active") {
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input).replace("status=active", `status=${status}`);
    const method = (init?.method ?? "GET").toLowerCase() as "get" | "post" | "patch";
    h.requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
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
/** The correction form of one certificate, opened from its row. */
async function openForm(id: string, apn: string, status = "active") {
  await mount(status);
  await click(document.querySelector(`[aria-label="Open the redemption clock for APN ${apn}"]`));
  await click(at("button-correct-certificate"));
  return (field: string) => document.getElementById(`correct-cert-${id}-${field}`) as HTMLInputElement | null;
}
const patches = () => h.requests.filter((r) => r.method === "patch").map((r) => r.body);

describe.runIf(realDbAvailable)("a certificate typed wrongly, and a clock that shows them all", () => {
  beforeAll(async () => {
    (await import("../../server/utils/clock")).setSimulatedClockOffset(Date.parse(`${TODAY}T15:00:00Z`) - Date.now());
    db = (await import("../../server/db")).db;
    for (const s of ["a", "b"]) {
      const [org] = await db.insert(organizations).values({ name: `${tag}-${s}`, slug: `${tag}-${s}`, ownerId: `${tag}-${s}`, timezone: "UTC" } as never).returning();
      orgIds.push(org.id);
    }
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { user: h.user, organization: h.org, organizationId: h.org.id }); next(); });
    (await import("../../server/routes-tax-certificates")).registerTaxCertificateRoutes(app);
    (await import("../../server/routes-tax-procedures")).registerTaxProcedureRoutes(app);
    h.org = { id: orgIds[0] };
    const notice = { value: "SYNTHETIC: certified mail to the owner of record.", source: "SYNTHETIC Code §9", asOf: "2026-11-01", basis: "county_practice", verification: "unverified" };
    expect((await request(app).post(`/api/tax-procedures/FL/${county}`).send({ fields: { noticeRequirements: notice } })).status).toBe(200);
  });
  afterAll(async () => {
    (await import("../../server/utils/clock")).setSimulatedClockOffset(0);
    for (const id of orgIds) {
      for (const t of ["system_alerts", "quiet_title_cases", "tax_certificates", "tax_procedure_objects", "properties"]) await db.execute(sql`DELETE FROM ${sql.identifier(t)} WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
    await (await import("../../server/db")).pool.end();
  });
  beforeEach(async () => {
    h.org = { id: orgIds[0] };
    h.mobile = false;
    h.role = "owner";
    h.mailed.length = 0;
    h.requests.length = 0;
    queryClient.clear();
    queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
    for (const t of [systemAlerts, noteQuietTitleCases, taxCertificates]) await db.delete(t).where(inArray(t.organizationId, orgIds));
  });
  afterEach(() => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; vi.unstubAllGlobals(); });

  // ── C1 ────────────────────────────────────────────────────────────────────
  it("$9,000 typed for $900: the interest, the redemption figure, the position record and the capital follow; the deadline does not move", async () => {
    const id = await create(FL);
    const before = (await list("status=active")).certificates[0];
    const r = await corrected(id, { purchaseAmountCents: 90_000 });
    expect(r.correction).toEqual({
      changes: [{ field: "purchaseAmountCents", from: 900_000, to: 90_000 }],
      deadline: { outcome: "unchanged", date: "2028-01-10" },
      noticesWithOldFacts: { count: 0, lastSentOn: null },
      propertyKeepsOwnFigures: false,
      quietTitleCaseUpdated: false,
    });
    const after = (await list("status=active")).certificates[0];
    expect(after.purchaseAmountCents).toBe(90_000);
    expect(after.currentInterestCents).toBe(Math.round(before.currentInterestCents / 10));
    expect(after.currentRedemptionAmountCents).toBe(90_000 + after.currentInterestCents);
    expect((await ledger(id)).lienAmount.amountCents).toBe(90_000);
    expect((await request(app).get("/api/tax-certificates/dashboard/summary")).body).toMatchObject({ activeCount: 1, totalCapitalCents: 90_000 });
    expect(await expiries(id)).toHaveLength(1);
  });

  it("the rate, the number and the type: each alone, and cleared again; the same values again are not a correction", async () => {
    const id = await create({ ...FL, bidDownRateBps: 1425, certificateNumber: "C-1" });
    await corrected(id, { bidDownRateBps: 525 });
    expect((await list("")).certificates[0].appliedRateBps).toBe(525);
    await corrected(id, { bidDownRateBps: null, certificateNumber: null, saleType: "deed" });
    expect(await row(id)).toMatchObject({ bidDownRateBps: null, certificateNumber: null, saleType: "deed", redemptionDeadline: "2028-01-10", state: "FL" });
    await refused(id, { saleType: "deed", apn: " 11-22-33 " }, 422, /Nothing was changed/);
  });

  it("is saved on its own, by an owner or admin, in their own organization, with values that can be read", async () => {
    const id = await create(FL);
    for (const body of [{ apn: "9", status: "redeemed" }, { apn: "9", state: "GA" }, { apn: "9", ownerName: "X" }, { apn: "  " }, { county: "" }, { saleDate: "2026-02-30" }, { purchaseAmountCents: -1 }, { bidDownRateBps: 10_001 }]) await refused(id, body, 422, /./);
    await refused(id, { saleDate: "2026-12-24" }, 422, /in the future/);
    h.role = "member";
    await refused(id, { apn: "9" }, 403, /forbidden/);
    h.role = "admin";
    h.org = { id: orgIds[1] };
    await refused(id, { apn: "9" }, 404, /./);
    h.org = { id: orgIds[0] };
    await corrected(id, { apn: "9" });
  });

  // ── C2 ────────────────────────────────────────────────────────────────────
  it("a computed deadline is worked out again from the new sale date and entered on the tax calendar with what it replaced", async () => {
    const id = await create(FL);
    expect((await corrected(id, { saleDate: "2025-01-10" })).correction.deadline).toEqual({ outcome: "recomputed", date: "2027-01-10" });
    expect(await row(id)).toMatchObject({ saleDate: "2025-01-10", redemptionDeadline: "2027-01-10", deadlineSource: "computed_preliminary" });
    const events = await expiries(id);
    expect(events.map((e) => e.eventDate)).toEqual(["2028-01-10", "2027-01-10"]);
    expect(events[1]).toMatchObject({ detail: { replaced: "2028-01-10" }, recordedBy: "ctw-user", ruleCited: { kind: "preliminary_state_rule", state: "FL" } });
    // Its deadline is RangeMeridian's to work out, not to type.
    await refused(id, { redemptionDeadline: "2027-06-01", redemptionDeadlineSource: "SYNTHETIC notice" }, 422, /works this deadline out from the sale date/);
  });

  it("an entered deadline is kept when the sale date changes, and moves only to another one entered with its source", async () => {
    const id = await create(OHIO);
    expect((await corrected(id, { saleDate: "2026-03-01" })).correction.deadline).toEqual({ outcome: "kept", date: "2027-02-01" });
    expect(await expiries(id)).toHaveLength(1);
    await refused(id, { redemptionDeadline: "2027-03-01" }, 422, /needs its source/);
    await refused(id, { redemptionDeadline: "2026-02-28", redemptionDeadlineSource: "SYNTHETIC notice" }, 422, /before the sale date/);
    expect((await corrected(id, { redemptionDeadline: "2027-03-01", redemptionDeadlineSource: "SYNTHETIC second notice" })).correction.deadline).toEqual({ outcome: "entered", date: "2027-03-01" });
    expect(await row(id)).toMatchObject({ redemptionDeadline: "2027-03-01", deadlineSource: "operator_entered" });
    expect((await expiries(id))[1]).toMatchObject({ eventDate: "2027-03-01", ruleCited: { kind: "county_record", source: "SYNTHETIC second notice" } });
    // The same where RangeMeridian has a rule of its own: the county's date was entered over it.
    await db.update(taxCertificates).set({ deadlineSource: "operator_entered", redemptionDeadline: "2028-03-03" }).where(eq(taxCertificates.id, await create(FL)));
    const entered = (await list("state=FL")).certificates[0].id;
    expect((await corrected(entered, { saleDate: "2026-01-20" })).correction.deadline).toEqual({ outcome: "kept", date: "2028-03-03" });
    const old = await create({ ...OHIO, apn: "OH-2", saleDate: "2024-02-01", redemptionDeadline: "2025-02-01" });
    await refused(old, { saleDate: "2026-02-01" }, 422, /deadline on record, 2025-02-01, is before that sale date\. Enter the right deadline too/);
  });

  it("with no redemption period the sale date stands in for the deadline and nothing goes on the calendar", async () => {
    const id = await create({ ...FL, state: "NC", saleType: "deed" });
    expect((await corrected(id, { saleDate: "2026-04-01" })).correction.deadline).toEqual({ outcome: "unchanged", date: "2026-04-01" });
    expect(await row(id)).toMatchObject({ redemptionDeadline: "2026-04-01", status: "deed_obtained" });
    // Sold today: nobody can redeem it, so the deed on record holds nothing back.
    expect((await corrected(id, { saleDate: TODAY })).certificate).toMatchObject({ redemptionDeadline: TODAY, status: "deed_obtained" });
    expect(await expiries(id)).toEqual([]);
    await refused(id, { redemptionDeadline: "2027-01-01", redemptionDeadlineSource: "SYNTHETIC" }, 422, /no redemption period/);
  });

  // ── C3 ────────────────────────────────────────────────────────────────────
  it("a clash with another certificate is refused in plain words, also when two are corrected to the same parcel at once", async () => {
    const [a, b, c] = [await create(FL), await create({ ...FL, apn: "B" }), await create({ ...FL, apn: "C" })];
    await refused(b, { apn: "11-22-33" }, 409, /already have another certificate for this parcel, county and sale date\. Nothing was changed/);
    await patch(a, { status: "redeemed", redeemedAt: "2026-06-01" });
    await refused(b, { apn: "11-22-33" }, 409, /marked Redeemed/);
    // Another organization's certificate for the parcel is not a clash.
    h.org = { id: orgIds[1] };
    await create({ ...FL, apn: "D" });
    h.org = { id: orgIds[0] };
    const both = await Promise.all([patch(b, { apn: "D" }), patch(c, { apn: "D" })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.message).toMatch(/already have another certificate/);
  });

  it("a certificate changed by someone else in the meantime is not overwritten", async () => {
    const id = await create(FL);
    const r = await savedMeanwhile((tx) => tx.query("UPDATE tax_certificates SET purchase_amount_cents = 5, updated_at = now() WHERE id = $1", [id]), () => patch(id, { apn: "ONE" }));
    expect([r.status, r.body.message]).toEqual([409, expect.stringMatching(/changed a moment ago.*Nothing was saved/)]);
    expect(await row(id)).toMatchObject({ apn: "11-22-33", purchaseAmountCents: 5 });
    expect((await ledger(id)).corrections).toBeUndefined();
  });

  it("another certificate that takes the parcel in the meantime is the same plain refusal, and nothing is left behind", async () => {
    const [id, other] = [await create(FL), await create({ ...FL, apn: "B" })];
    const r = await savedMeanwhile((tx) => tx.query("UPDATE tax_certificates SET apn = 'D' WHERE id = $1", [other]), () => patch(id, { apn: "D", saleDate: FL.saleDate }));
    expect([r.status, r.body.message]).toEqual([409, expect.stringMatching(/already have another certificate/)]);
    expect((await row(id)).apn).toBe("11-22-33");
    expect((await ledger(id)).corrections).toBeUndefined();
  });

  it("cancelled because it was typed wrongly: adding it again says what to do, and the same certificate is corrected and active again", async () => {
    const id = await create(FL);
    await patch(id, { status: "cancelled" });
    const again = await add(FL);
    expect(again.status).toBe(400);
    expect(again.body.message).toMatch(/already exists for this .*It is marked Cancelled\. .*Correct what was typed.*make it active again/);
    const preview = await request(app).post("/api/tax-certificates/import/preview").send({ rows: [{ ...FL, county, saleType: "lien" }] });
    expect(preview.body.rows[0].errors[0]).toMatch(/already on your redemption clock\. It is marked Cancelled/);
    // Left cancelled, it can still be corrected, and the right one added in its place.
    await corrected(id, { apn: "WRONG-ONE" });
    expect((await row(id)).status).toBe("cancelled");
    await create(FL);
    await refused(id, { apn: "11-22-33", status: "active" }, 409, /already have another/);
    const r = await corrected(id, { apn: "44-55", purchaseAmountCents: 90_000, status: "active" });
    expect(r.certificate).toMatchObject({ id, status: "active", apn: "44-55", purchaseAmountCents: 90_000 });
    expect(r.correction.changes).toContainEqual({ field: "status", from: "cancelled", to: "active" });
    expect((await list("status=active")).total).toBe(2);
  });

  it("made active again with nothing else to correct; a state with no redemption goes back to holding the deed", async () => {
    const id = await create(FL);
    await patch(id, { status: "cancelled" });
    expect((await corrected(id, { status: "active" })).correction.changes).toEqual([{ field: "status", from: "cancelled", to: "active" }]);
    const nc = await create({ ...FL, state: "NC", saleType: "deed" });
    await patch(nc, { status: "cancelled" });
    expect((await corrected(nc, { status: "active" })).certificate.status).toBe("deed_obtained");
  });

  // ── C4 ────────────────────────────────────────────────────────────────────
  it("redeemed: the amount can be corrected, what the county paid and the day stay, and a sale after the redemption is refused", async () => {
    const id = await create(FL);
    await patch(id, { status: "redeemed", redeemedAt: "2026-06-01", redeemedAmountCents: 95_000 });
    const r = await corrected(id, { purchaseAmountCents: 90_000, saleDate: "2026-02-10" });
    expect(r.certificate).toMatchObject({ status: "redeemed", redeemedAt: "2026-06-01", redeemedAmountCents: 95_000, purchaseAmountCents: 90_000, redemptionDeadline: "2028-02-10" });
    await refused(id, { apn: "9", status: "active" }, 422, /Only a cancelled certificate/);
    await refused(id, { saleDate: "2026-06-02" }, 422, /redeemed this certificate on 2026-06-01, which is before that sale date/);
  });

  it("deed held: a sale date that would still let the owner redeem is refused; one that would not is taken", async () => {
    const id = await create({ ...FL, saleDate: "2024-01-10" });
    await patch(id, { status: "deed_obtained" });
    expect((await row(id)).status).toBe("deed_obtained");
    await refused(id, { saleDate: "2024-12-23" }, 422, /the owner could still redeem until 2026-12-23/);
    expect((await corrected(id, { saleDate: "2024-12-22" })).certificate).toMatchObject({ status: "deed_obtained", redemptionDeadline: "2026-12-22" });
  });

  it("linked to a property: only that property's own parcel, and the property keeps its price; a deleted property holds nothing back", async () => {
    const id = await create(FL);
    const [prop] = await db.insert(properties).values({ organizationId: orgIds[0], apn: "112-244", county: `${county} County`, state: "FL", sizeAcres: "1", purchasePrice: "9000" } as never).returning();
    await db.update(taxCertificates).set({ propertyId: prop.id }).where(eq(taxCertificates.id, id));
    await refused(id, { apn: "77-88" }, 422, new RegExp(`linked to your property APN 112-244, ${county} County\\.`));
    await refused(id, { county: "Elsewhere" }, 422, /linked to your property/);
    const r = await corrected(id, { apn: "112-244", purchaseAmountCents: 90_000 });
    expect(r.correction.propertyKeepsOwnFigures).toBe(true);
    const [same] = await db.select().from(properties).where(eq(properties.id, prop.id));
    expect(Number(same.purchasePrice)).toBe(9000);
    const { storage } = await import("../../server/storage");
    await storage.deleteProperty(prop.id, orgIds[0]);
    expect((await corrected(id, { apn: "77-88", purchaseAmountCents: 80_000 })).correction.propertyKeepsOwnFigures).toBe(false);
  });

  it("a quiet-title case on the certificate follows the parcel", async () => {
    const id = await create(FL);
    const [qt] = await db.insert(noteQuietTitleCases).values({ organizationId: orgIds[0], certificateId: id, state: "FL", county, apn: FL.apn } as never).returning();
    expect((await corrected(id, { purchaseAmountCents: 1 })).correction.quietTitleCaseUpdated).toBe(false);
    expect((await corrected(id, { apn: "77-88", county: "Next" })).correction.quietTitleCaseUpdated).toBe(true);
    expect((await db.select().from(noteQuietTitleCases).where(eq(noteQuietTitleCases.id, qt.id)))[0]).toMatchObject({ apn: "77-88", county: "Next" });
  });

  it("a sample certificate keeps its parcel number, which is how the app knows it is one", async () => {
    const [s] = await db.insert(taxCertificates).values({ organizationId: orgIds[0], county, state: "FL", apn: "SAMPLE-1", saleType: "lien", saleDate: "2026-01-10", purchaseAmountCents: 1, redemptionDeadline: "2028-01-10", deadlineSource: "computed_preliminary" }).returning();
    await refused(s.id, { apn: "REAL-1" }, 422, /sample certificate/);
  });

  // ── C5 ────────────────────────────────────────────────────────────────────
  it("a notice mailed before the correction keeps its figures and is marked; the right one goes out the same day and is not", async () => {
    const id = await create({ ...FL, ownerName: "Pat Owner", ownerAddress: { line1: "12 Synthetic Way", city: "Tampa", state: "FL", zip: "33601" } });
    const send = () => request(app).post(`/api/tax-certificates/${id}/redemption-notice`).send({ delivery: "certified_mail" });
    expect((await send()).status).toBe(200);
    expect((await ledger(id)).notices[0].correctedSince).toBeUndefined();
    // The type is not on a notice, so a notice still agrees with the record.
    expect((await corrected(id, { saleType: "deed" })).correction.noticesWithOldFacts.count).toBe(0);
    expect((await corrected(id, { purchaseAmountCents: 90_000 })).correction.noticesWithOldFacts).toEqual({ count: 1, lastSentOn: TODAY });
    const r = await send();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(h.mailed).toHaveLength(2);
    // A key names one letter: the same one would be refused as changed content.
    expect(h.mailed[1].idempotencyKey).not.toBe(h.mailed[0].idempotencyKey);
    const figure = (html: string) => Number(/Redemption amount: \$([\d,.]+)/.exec(html)![1].replace(/,/g, ""));
    expect(figure(h.mailed[1].html)).toBeCloseTo(figure(h.mailed[0].html) / 10, 1);
    expect((await ledger(id)).notices.map((n: { correctedSince?: string }) => n.correctedSince)).toEqual([TODAY, undefined]);
    // One sent outside RangeMeridian earlier, and recorded only now, has the old figures too.
    await request(app).post(`/api/tax-certificates/${id}/ledger`).send({ kind: "redemption_notice_recorded", sentOn: "2026-12-01", method: "Certified mail", note: null, source: "SYNTHETIC receipt" });
    expect((await ledger(id)).notices.find((n: { sentOn: string }) => n.sentOn === "2026-12-01").correctedSince).toBe(TODAY);
  });

  // ── C6 ────────────────────────────────────────────────────────────────────
  it("the history says what changed, in the audit log and on the position record, and only for this certificate", async () => {
    const [id, other] = [await create(FL), await create({ ...FL, apn: "B" })];
    await corrected(id, { apn: "A-1", purchaseAmountCents: 90_000 });
    await corrected(id, { saleDate: "2026-01-11" });
    const l = await ledger(id);
    expect(l.corrections.map((c: { on: string; changes: unknown }) => [c.on, c.changes])).toEqual([
      [TODAY, [{ field: "purchaseAmountCents", from: 900_000, to: 90_000 }, { field: "apn", from: "11-22-33", to: "A-1" }]],
      [TODAY, [{ field: "saleDate", from: "2026-01-10", to: "2026-01-11" }, { field: "redemptionDeadline", from: "2028-01-10", to: "2028-01-11" }]],
    ]);
    expect((await ledger(other)).corrections).toBeUndefined();
    const entries = await db.select().from(auditLog).where(and(eq(auditLog.organizationId, orgIds[0]), sql`${auditLog.metadata}->>'certificateId' = ${id}`)).orderBy(auditLog.id);
    expect(entries.map((e) => [e.userId, e.action, e.entityType])).toEqual([["ctw-user", "update", "tax_certificate"], ["ctw-user", "update", "tax_certificate"]]);
    expect(entries[0].changes).toEqual({ before: { purchaseAmountCents: 900_000, apn: "11-22-33" }, after: { purchaseAmountCents: 90_000, apn: "A-1" }, fields: ["purchaseAmountCents", "apn"] });
  });

  it("the open alert names the corrected parcel, ends when the deadline moves away, and the night raises nothing twice", async () => {
    const id = await create({ ...FL, saleDate: "2025-01-10" }); // closes 2027-01-10: 18 days
    await night();
    expect(await open(id)).toMatchObject([{ type: "redemption_clock_30d", summary: expect.stringContaining("APN 11-22-33") }]);
    const raised = (await alerts(id)).length;
    // One the customer has seen stays seen when only the parcel is corrected.
    await db.update(systemAlerts).set({ status: "acknowledged" }).where(and(eq(systemAlerts.organizationId, orgIds[0]), eq(systemAlerts.status, "new")));
    await corrected(id, { apn: "66-77" });
    expect((await alerts(id)).filter((a) => a.status === "acknowledged")).toMatchObject([{ type: "redemption_clock_30d", summary: expect.stringContaining("APN 66-77") }]);
    await db.update(systemAlerts).set({ status: "new" }).where(and(eq(systemAlerts.organizationId, orgIds[0]), eq(systemAlerts.status, "acknowledged")));
    await corrected(id, { apn: "77-88" });
    expect(await open(id)).toMatchObject([{ type: "redemption_clock_30d", summary: expect.stringContaining(`${county} County, FL (APN 77-88)`) }]);
    await corrected(id, { saleDate: "2026-01-10" }); // closes 2028-01-10
    expect(await open(id)).toEqual([]);
    await night();
    expect(await alerts(id)).toHaveLength(raised);
    // Back to the first date: its alert was raised once and is never raised again, so it is opened again.
    await corrected(id, { saleDate: "2025-01-10" });
    expect(await open(id)).toMatchObject([{ type: "redemption_clock_30d", deadline: "2027-01-10" }]);
    await night();
    expect(await open(id)).toHaveLength(1);
    expect(await alerts(id)).toHaveLength(raised);
  });

  it("made active again, the certificate has its alert back; one the customer dismissed stays dismissed", async () => {
    const [id, other] = [await create({ ...FL, saleDate: "2025-01-10" }), await create({ ...FL, apn: "B", saleDate: "2025-01-10" })];
    await night();
    await db.update(systemAlerts).set({ status: "dismissed" }).where(sql`${systemAlerts.metadata}->>'certificateId' = ${other}`);
    for (const c of [id, other]) await patch(c, { status: "cancelled" });
    expect(await open(id)).toEqual([]);
    for (const c of [id, other]) await corrected(c, { status: "active" });
    expect(await open(id)).toMatchObject([{ type: "redemption_clock_30d" }]);
    expect(await open(other)).toEqual([]);
    // Corrected while it is cancelled, it stays quiet.
    await patch(id, { status: "cancelled" });
    await corrected(id, { apn: "Q" });
    expect(await open(id)).toEqual([]);
  });

  // ── the form ──────────────────────────────────────────────────────────────
  it("the form sends only what changed, says the deadline was worked out again, and the clock follows", async () => {
    const id = await create(FL);
    const f = await openForm(id, "11-22-33");
    expect([f("apn"), f("county"), f("sale-date"), f("amount")].map((e) => e!.value)).toEqual(["11-22-33", county, "2026-01-10", "9000.00"]);
    expect(f("deadline")).toBeNull();
    expect(at("correct-deadline-hint")!.textContent).toMatch(/Jan 10, 2028, is worked out from the sale date/);
    expect((at("button-save-correction") as HTMLButtonElement).disabled).toBe(true);
    await typeIn(f("amount"), "9,00");
    expect(at("correct-problem")!.textContent).toMatch(/dollars and cents/);
    await typeIn(f("amount"), "$900.00");
    await typeIn(f("sale-date"), "2025-01-10");
    await typeIn(f("apn"), "77-88");
    await click(at("button-save-correction"));
    expect(patches()).toEqual([{ apn: "77-88", saleDate: "2025-01-10", purchaseAmountCents: 90_000 }]);
    expect(at("correction-saved")!.textContent).toContain("Amount paid: $9,000.00 →changed to $900.00");
    expect(at("correction-deadline")!.textContent).toBe("The redemption deadline was worked out again from the new sale date: it is now Jan 10, 2027, not Jan 10, 2028.");
    expect(at("correction-notices")).toBeNull();
    await click(at("button-correction-done"));
    expect(at(`certificate-clock-${id}`)!.textContent).toContain("Redemption clock — APN 77-88");
    expect(at("clock-countdown")!.textContent).toBe("18 days to redemption expiry");
    expect(at(`certificate-row-${id}`)!.textContent).toMatch(/77-88.*Jan 10, 2027.*\$900\.00/);
    expect(at("ledger-corrections")!.textContent).toMatch(/Dec 23, 2026.*Parcel number: 11-22-33 →changed to 77-88/);
  });

  it("the form keeps an entered deadline and says so, and takes another only with where it came from", async () => {
    const id = await create(OHIO);
    const f = await openForm(id, "OH-1");
    expect(at("correct-deadline-hint")!.textContent).toMatch(/Feb 1, 2027, was entered from the county's records\. It is kept unless you change it here/);
    await typeIn(f("sale-date"), "2026-03-01");
    await click(at("button-save-correction"));
    expect(at("correction-deadline")!.textContent).toMatch(/still Feb 1, 2027, because you entered it/);
    await click(at("button-correction-done"));
    await click(at("button-correct-certificate"));
    await typeIn(f("deadline"), "2027-03-01");
    expect(at("correct-problem")!.textContent).toMatch(/Say where the new deadline comes from/);
    await typeIn(f("deadline-source"), "SYNTHETIC second notice");
    await click(at("button-save-correction"));
    expect(patches()[1]).toEqual({ redemptionDeadline: "2027-03-01", redemptionDeadlineSource: "SYNTHETIC second notice" });
    expect(at("correction-deadline")!.textContent).toBe("The redemption deadline is now Mar 1, 2027, as you entered it.");
  });

  it("the form shows a clash in the server's words and keeps what was typed; a notice with the old figures is named", async () => {
    await create({ ...FL, apn: "B" });
    const id = await create(FL);
    await request(app).post(`/api/tax-certificates/${id}/ledger`).send({ kind: "redemption_notice_recorded", sentOn: "2026-12-01", method: "Certified mail", note: null, source: "SYNTHETIC receipt" });
    const f = await openForm(id, "11-22-33");
    await typeIn(f("apn"), "B");
    await click(at("button-save-correction"));
    expect(at("correct-refused")!.textContent).toMatch(/^Not saved\. You already have another certificate for this parcel/);
    expect(f("apn")!.value).toBe("B");
    await typeIn(f("apn"), "77-88");
    await click(at("button-save-correction"));
    expect(at("correction-notices")!.textContent).toMatch(/A redemption notice already on record keeps the old figures \(sent Dec 1, 2026\)\. Nothing was sent again/);
    await click(at("button-correction-done"));
    expect(at("ledger-notice-old-figures")!.textContent).toMatch(/keeps the old figures: the certificate was corrected on Dec 23, 2026/);
  });

  it("a cancelled certificate is made active again from the form, unless the customer says not to", async () => {
    const id = await create(FL);
    await patch(id, { status: "cancelled" });
    const f = await openForm(id, "11-22-33", "cancelled");
    const box = () => f("reopen")!;
    expect(box().getAttribute("aria-checked")).toBe("true");
    await click(box());
    expect((at("button-save-correction") as HTMLButtonElement).disabled).toBe(true);
    await click(box());
    await click(at("button-save-correction"));
    expect(patches()).toEqual([{ status: "active" }]);
    expect((await row(id)).status).toBe("active");
  });

  it("a member who may not change a certificate is not offered the form", async () => {
    await create(FL);
    h.role = "viewer";
    vi.stubGlobal("fetch", vi.fn());
    const { CorrectCertificate } = await import("../../client/src/components/tax/CorrectCertificate");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const show = () => act(async () => { root!.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(CorrectCertificate, { key: h.role, certificateId: "x", label: "x", onCorrected: () => undefined }))); });
    await show();
    expect(at("button-correct-certificate")).toBeNull();
    h.role = "admin";
    await show();
    expect(at("button-correct-certificate")).not.toBeNull();
  });

  // ── L1 ────────────────────────────────────────────────────────────────────
  /** 520 active certificates, seven to a deadline, so a page edge falls between equal dates. */
  const many = async () => {
    await db.insert(taxCertificates).values(
      Array.from({ length: 520 }, (_, i) => {
        const day = new Date(Date.UTC(2028, 0, 1 + Math.floor(i / 7))).toISOString().slice(0, 10);
        return { organizationId: orgIds[0], state: i % 2 ? "FL" : "AZ", county: i === 519 ? "Last Place" : county, apn: `77-${String(i).padStart(4, "0")}`, certificateNumber: i === 518 ? "50%_off" : `N${i}`, saleType: "lien" as const, saleDate: "2026-01-10", purchaseAmountCents: 100, redemptionDeadline: day, deadlineSource: "operator_entered" as const };
      }),
    );
  };

  it("every certificate is reached by paging, once each, in deadline order, and the total is the count on top", async () => {
    await many();
    const seen: Array<{ id: string; redemptionDeadline: string }> = [];
    for (let page = 1; page <= 6; page++) {
      const r = await list(`status=active&page=${page}&pageSize=100`);
      expect(r).toMatchObject({ total: 520, page, pageSize: 100 });
      seen.push(...r.certificates);
    }
    expect(new Set(seen.map((c) => c.id)).size).toBe(520);
    expect(seen.map((c) => c.redemptionDeadline)).toEqual(seen.map((c) => c.redemptionDeadline).sort());
    expect((await request(app).get("/api/tax-certificates/dashboard/summary")).body.activeCount).toBe(520);
    // Past the end is the last page, and a page that cannot be read is the first.
    expect(await list("page=99&pageSize=100")).toMatchObject({ page: 6, total: 520 });
    expect(await list("page=x&pageSize=-1")).toMatchObject({ page: 1, pageSize: 500, total: 520 });
  });

  it("the search finds a parcel with or without its dashes, a county with or without the word, and a number; % and _ are only themselves", async () => {
    await many();
    const found = async (q: string) => (await list(`q=${encodeURIComponent(q)}&pageSize=100`)).total;
    expect([await found("77-0517"), await found("770517"), await found("77 0517"), await found("last place county"), await found("LAST"), await found("n517"), await found("50%_"), await found("%"), await found("_"), await found("7_0517"), await found("\\")]).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0]);
    expect((await list("q=77-05&state=FL")).total).toBe(10);
    h.org = { id: orgIds[1] };
    expect(await found("77-0517")).toBe(0);
  });

  it.each([["the table", false, "row"], ["the phone cards", true, "card"]])("on %s: it says how many there are, turns the page, and the search reaches the last one", async (_name, mobile, kind) => {
    await many();
    h.mobile = mobile;
    await mount();
    const shown = () => document.querySelectorAll(`[data-testid^="certificate-${kind}-"]`).length;
    expect(at("certificate-pages")!.textContent).toMatch(/Showing 1-100 of 520.*Page 1 of 6/);
    expect(shown()).toBe(100);
    for (let i = 0; i < 5; i++) await click(document.querySelector('[aria-label="Next page"]'));
    expect(at("certificate-pages")!.textContent).toMatch(/Showing 501-520 of 520/);
    expect(shown()).toBe(20);
    expect(document.body.textContent).toContain("77-0519");
    await typeIn(at("certificate-search") as HTMLInputElement, "770003");
    await settle();
    expect(shown()).toBe(1);
    expect(at("certificate-pages")).toBeNull();
    await typeIn(at("certificate-search") as HTMLInputElement, "nowhere");
    await settle();
    expect(document.body.textContent).toMatch(/No certificates match.*Nothing under Active matches "nowhere"/);
    await click(at("redemption-clock-clear-search"));
    expect(at("certificate-pages")!.textContent).toMatch(/Showing 1-100 of 520/);
  });
});
