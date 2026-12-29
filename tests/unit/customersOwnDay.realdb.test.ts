/**
 * A customer's day is their own, not UTC's. Real routes, real database, the
 * clock held at 02:00 UTC: 7pm the evening before in Los Angeles.
 *
 * Before 2026-12-28 the server read "today" as `toISOString().slice(0, 10)`,
 * so from 5pm Pacific a payoff quote charged a day of interest that had not
 * accrued, letters carried tomorrow's date, and rent, deadlines and a deposit
 * at risk all turned a day early. Each case runs the same facts for a lender in
 * Los Angeles and one on UTC, so a rule that ignored the zone fails one of them.
 * SYNTHETIC data only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("customersOwnDay.realdb.test.ts");

const zones = vi.hoisted(() => new Map<number, string>());

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: Record<string, unknown>, _res: unknown, next: () => void) => { req.user = { id: "test-operator" }; next(); } };
});
// As the real middleware does, the request carries the organization's own row.
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return {
    ...original,
    getOrCreateOrg: (req: { header: (n: string) => string; organization?: unknown }, _res: unknown, next: () => void) => {
      const id = Number(req.header("x-test-org-id"));
      req.organization = { id, timezone: zones.get(id) };
      next();
    },
  };
});
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/roleGuard")>();
  const pass = () => (_req: unknown, _res: unknown, next: () => void) => next();
  return { ...original, requireRole: pass, requireAdminOrAbove: pass };
});
// The nightly job reads every organization's certificates, and other files run it
// on the same database at the same time. The certificates made for it carry the
// sample prefix, which hides them from those runs; this keeps ours to our two.
vi.mock("../../server/services/onboarding/sampleFilters", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/services/onboarding/sampleFilters")>();
  const { inArray } = await import("drizzle-orm");
  const { taxCertificates } = await import("@shared/schema");
  return { ...original, realTaxCertificate: () => inArray(taxCertificates.organizationId, [...zones.keys()]) };
});

import express from "express";
import request from "supertest";

const tag = `cod${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
/** 7pm on July 14 in Los Angeles; already July 15 on UTC. */
const EVENING = "2026-07-15T02:00:00Z";

interface Org { id: number; propertyId: number; activeNote: number; paidNote: number; boughtNote: string; certId: string; leaseId: string; chargeId: string }
let la: Org;
let utc: Org;
let app: express.Express;

async function q(text: string): Promise<Array<Record<string, unknown>>> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Array<Record<string, unknown>> }).rows;
}
async function setNow(iso: string) {
  const { setSimulatedClockOffset } = await import("../../server/utils/clock");
  setSimulatedClockOffset(Date.parse(iso) - Date.now());
}
const send = (org: Org, method: "get" | "post", path: string, body?: object) =>
  request(app)[method](path).set("x-test-org-id", String(org.id)).send(body);

async function makeOrg(slug: string, timezone: string): Promise<Org> {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const [{ id }] = await db.insert(organizations).values({ name: `${slug} Lender`, slug, ownerId: `${slug}-o`, timezone } as never).returning();
  zones.set(id, timezone);
  const one = async (text: string) => (await q(text))[0].id;
  const propertyId = Number(await one(`INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, city)
    VALUES (${id}, '${slug}-apn', 'Test', 'TX', '1', 'owned', '1 Example Ln', 'Austin') RETURNING id`));
  const borrowerId = Number(await one(`INSERT INTO leads (organization_id, first_name, last_name, type, status, source)
    VALUES (${id}, 'Bea', '${slug}', 'borrower', 'active', 'import') RETURNING id`));
  // $36,500 at 10%: ten dollars of interest a day on a 365-day year.
  const note = (status: string, balance: string) =>
    one(`INSERT INTO notes (organization_id, borrower_id, property_id, original_principal, current_balance, interest_rate, term_months,
        monthly_payment, start_date, first_payment_date, next_payment_date, status, atr_exemption_code)
      VALUES (${id}, ${borrowerId}, ${propertyId}, '36500.00', '${balance}', '10', 360, '320.00', '2026-07-04T00:00:00Z',
        '2026-08-04T00:00:00Z', '2026-08-04T00:00:00Z', '${status}', 'raw_land') RETURNING id`);
  const boughtNote = String(await one(`INSERT INTO acquired_notes (organization_id, property_id, borrower_id, note_number, original_principal_cents,
      current_balance_cents, interest_rate_bps, term_months, payment_amount_cents, payment_due_day, origination_date, maturity_date,
      acquisition_date, acquisition_price_cents, payer_name)
    VALUES (${id}, ${propertyId}, ${borrowerId}, '${slug}-n1', 3650000, 3650000, 1000, 120, 48000, 1, '2026-07-04', '2036-07-01',
      '2026-07-05', 3000000, 'Test Payer') RETURNING id`));
  const certId = String(await one(`INSERT INTO tax_certificates (organization_id, state, county, apn, sale_type, sale_date, purchase_amount_cents,
      redemption_deadline, status)
    VALUES (${id}, 'FL', 'SYNTHETIC', '${slug}-c1', 'lien', '2024-07-14', 100000, '2026-07-14', 'active') RETURNING id`));
  const leaseId = String(await one(`INSERT INTO rental_leases (organization_id, property_id, unit_label, start_date, end_date, monthly_rent_cents,
      status, state, is_section_8, hap_portion_cents)
    VALUES (${id}, ${propertyId}, '3B', '2024-07-14', '2026-08-13', 140000, 'active', 'TX', true, 90000) RETURNING id`));
  const chargeId = String(await one(`INSERT INTO rent_charges (organization_id, lease_id, charged_for_month, due_date, amount_cents, paid_cents, balance_cents)
    VALUES (${id}, '${leaseId}', '2026-07-01', '2026-07-14', 140000, 0, 140000) RETURNING id`));
  await q(`INSERT INTO earnest_money_holds (organization_id, amount_cents, deposited_at, inspection_period_days, refundable_until_at, status)
    VALUES (${id}, 250000, '2026-07-15', 7, '2026-07-22', 'held')`);
  return { id, propertyId, activeNote: Number(await note("active", "36500.00")), paidNote: Number(await note("paid_off", "0.00")), boughtNote, certId, leaseId, chargeId };
}

describe.runIf(realDbAvailable)("a customer's day is their own: real routes, real database, 7pm in Los Angeles", () => {
  beforeAll(async () => {
    la = await makeOrg(`${tag}la`, "America/Los_Angeles");
    utc = await makeOrg(`${tag}u`, "UTC");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-notes")).registerNoteRoutes(app);
    (await import("../../server/services/settlementRail/routes")).registerSettlementRailRoutes(app);
    (await import("../../server/routes-tax-certificates")).registerTaxCertificateRoutes(app);
    (await import("../../server/routes-rentals")).registerRentalRoutes(app);
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    (await import("../../server/routes-earnest-money")).registerEarnestMoneyRoutes(app);
    (await import("../../server/routes-rent-roll-import")).registerRentRollImportRoutes(app);
  });
  beforeEach(() => setNow(EVENING));
  afterEach(async () => (await import("../../server/utils/clock")).setSimulatedClockOffset(0));
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    await deleteOrgRows(db as never, [la?.id, utc?.id].filter(Boolean));
    await q(`DELETE FROM organizations WHERE slug LIKE '${tag}%'`).catch(() => undefined);
    await pool.end();
  });

  it("a payoff quote charges interest to the lender's day, not one day more", async () => {
    for (const path of [(o: Org) => o.activeNote, (o: Org) => o.boughtNote]) {
      const [west, zulu] = [await send(la, "get", `/api/notes/${path(la)}/payoff`), await send(utc, "get", `/api/notes/${path(utc)}/payoff`)];
      expect([west.status, zulu.status], JSON.stringify(west.body)).toEqual([200, 200]);
      expect(west.body).toMatchObject({ asOf: "2026-07-14", accruedInterestCents: 10_000, totalPayoffCents: 3_660_000 });
      expect(zulu.body).toMatchObject({ asOf: "2026-07-15", accruedInterestCents: 11_000, totalPayoffCents: 3_661_000 });
    }
  });

  it("a recorded payoff quote is good to the lender's day", async () => {
    const res = await send(la, "post", `/api/notes/${la.boughtNote}/payoff/quotes`, {});
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await q(`SELECT payoff_date::text AS d, total_payoff_cents::int AS t FROM note_payoff_quotes WHERE organization_id = ${la.id}`))
      .toEqual([{ d: "2026-07-14", t: 3_660_000 }]);
  });

  it("the payoff letter is quoted to, and dated, the lender's day", async () => {
    const downloaded = await send(utc, "post", `/api/notes/${utc.boughtNote}/payoff-letter`, { delivery: "download" });
    expect(downloaded.status).toBe(200);
    const west = await send(la, "post", `/api/notes/${la.activeNote}/payoff-letter`, { delivery: "download" });
    expect(west.status).toBe(200);
    const day = async (o: Org) => (await q(`SELECT payoff_date::text AS d FROM note_payoff_quotes WHERE organization_id = ${o.id} ORDER BY quoted_at DESC LIMIT 1`))[0].d;
    expect([await day(la), await day(utc)]).toEqual(["2026-07-14", "2026-07-15"]);

    const { generatePayoffLetter } = await import("../../server/services/settlementRail/payoffLetter");
    for (const noteId of [String(la.activeNote), la.boughtNote]) {
      const letter = await generatePayoffLetter({ organizationId: la.id, noteId, payoffDate: new Date("2026-07-20T00:00:00Z"), channel: "operator_api", quotedByUserId: null, paymentInstructions: null });
      expect(letter!.artifact.html).toContain("2026-07-14");
      expect(letter!.artifact.html).not.toContain("2026-07-15");
    }
  });

  it("a lien release is dated the lender's day", async () => {
    const { generateLienRelease } = await import("../../server/services/settlementRail/lienRelease");
    const release = async (o: Org) => (await generateLienRelease({ organizationId: o.id, noteId: String(o.paidNote), createdByUserId: null })).artifact.html;
    const west = await release(la);
    expect(west).toContain("2026-07-14");
    expect(west).not.toContain("2026-07-15");
    expect(await release(utc)).toContain("2026-07-15");
  });

  it("a certificate can still be redeemed on its deadline, on the page and through Pax", async () => {
    const page = async (o: Org) => (await send(o, "get", `/api/tax-certificates/${o.certId}/clock`)).body;
    expect(await page(la)).toMatchObject({ phase: "redeemable", daysToDeadline: 0 });
    expect((await page(utc)).daysToDeadline).toBe(-1);
    expect((await page(utc)).phase).not.toBe("redeemable");
    const { paxGetTaxCertificate, paxGetTaxCertificateClock } = await import("../../server/ai/taxCertificateTools");
    for (const [org, today] of [[la, "2026-07-14"], [utc, "2026-07-15"]] as const) {
      expect(await paxGetTaxCertificate(org.id, org.certId)).toMatchObject({ ok: true, data: { asOf: today } });
      const pax = await paxGetTaxCertificateClock(org.id, org.certId);
      expect(JSON.stringify(pax)).toContain(`"daysToDeadline":${(await page(org)).daysToDeadline}`);
    }
  });

  it("the nightly job calls a certificate foreclosure-eligible only once the holder's own day is past the deadline", async () => {
    for (const o of [la, utc]) {
      await q(`INSERT INTO tax_certificates (organization_id, state, county, apn, sale_type, sale_date, purchase_amount_cents, redemption_deadline, deadline_source, status)
        VALUES (${o.id}, 'FL', 'SYNTHETIC', 'SAMPLE-${tag}${o.id}', 'lien', '2024-07-14', 100000, '2026-07-14', 'operator_entered', 'active')`);
    }
    const { runRedemptionClockRefresh } = await import("../../server/jobs/redemptionClockRefresh");
    const eligible = async (o: Org) => (await q(`SELECT id FROM system_alerts WHERE organization_id = ${o.id} AND type = 'cert_foreclosure_eligible'
      AND metadata->>'certificateId' IN (SELECT id::text FROM tax_certificates WHERE apn LIKE 'SAMPLE-${tag}%')`)).length;
    await setNow("2026-07-15T03:15:00Z"); // when it runs: 8:15pm on the deadline in Los Angeles
    await runRedemptionClockRefresh();
    expect([await eligible(la), await eligible(utc)]).toEqual([0, 1]);
    await setNow("2026-07-16T03:15:00Z");
    await runRedemptionClockRefresh();
    expect([await eligible(la), await eligible(utc)]).toEqual([1, 1]);
  });

  it("rent due today is not late, so no late fee is proposed", async () => {
    const west = await send(la, "get", `/api/rent-charges/${la.chargeId}/late-fee-proposal`);
    const zulu = await send(utc, "get", `/api/rent-charges/${utc.chargeId}/late-fee-proposal`);
    expect([west.status, zulu.status], JSON.stringify(west.body)).toEqual([200, 200]);
    expect([west.body.daysLate, zulu.body.daysLate]).toEqual([0, 1]);
  });

  it("rent paid by card in the evening is received that day", async () => {
    const { postRentCheckoutPayment } = await import("../../server/services/rental/rentCollection");
    for (const [o, day] of [[la, "2026-07-14"], [utc, "2026-07-15"]] as const) {
      const posted = await postRentCheckoutPayment({
        organizationId: o.id, leaseId: o.leaseId, source: "stripe_webhook",
        stripeSession: { id: `cs_${tag}_${o.id}`, amount_total: 5_000, payment_status: "paid", payment_intent: null, metadata: { leaseId: o.leaseId, organizationId: String(o.id) } },
      });
      expect(posted).toMatchObject({ outcome: "posted", payment: { receivedAt: day } });
      expect((await send(o, "get", "/api/rent-ledger/summary")).body).toMatchObject({ since: day, totalCents: 5_000 });
    }
  });

  it("a demand letter is dated, and counts days late, by the lender's day", async () => {
    const { financeAgentService } = await import("../../server/services/financeAgent");
    await setNow("2026-09-15T02:00:00Z");
    const letter = async (o: Org) => (await financeAgentService.sendManualReminder(o.activeNote, o.id, "demand_letter")).document!.text;
    const [west, zulu] = [await letter(la), await letter(utc)];
    expect(west.split("\n")[0]).toBe("September 14, 2026");
    expect(zulu.split("\n")[0]).toBe("September 15, 2026");
    expect(west).toContain("41 day(s) past due");
    expect(zulu).toContain("42 day(s) past due");
  });

  it("the earnest money at-risk window opens on the customer's day", async () => {
    const west = await send(la, "get", "/api/earnest-money/at-risk?withinDays=7");
    const zulu = await send(utc, "get", "/api/earnest-money/at-risk?withinDays=7");
    expect(west.body).toMatchObject({ asOf: "2026-07-14", horizonIso: "2026-07-21", totalAtRiskCents: 0 });
    expect(zulu.body).toMatchObject({ asOf: "2026-07-15", horizonIso: "2026-07-22", totalAtRiskCents: 250_000 });
  });

  it("leases expiring and Section 8 recertifications count from the customer's day", async () => {
    const expiring = async (o: Org) => (await send(o, "get", "/api/rentals/leases/expiring?within=60")).body.leases[0];
    expect((await expiring(la)).daysToExpiry).toBe(30);
    expect((await expiring(utc)).daysToExpiry).toBe(29);
    // The recertification falls on the lease's July 14 anniversary. This list
    // answered every request with an error until 2026-12-28.
    const due = async (o: Org) => {
      const res = await send(o, "get", "/api/rentals/section-8/recerts-due?within=60");
      expect(res.status).toBe(200);
      return res.body.leases;
    };
    expect(await due(la)).toEqual([expect.objectContaining({ nextRecertDate: "2026-07-14", daysUntilRecert: 0 })]);
    expect(await due(utc)).toEqual([]);
    // A lease in its first year is due at its first anniversary, not before.
    await setNow("2024-09-01T12:00:00Z");
    expect(await due(utc)).toEqual([]);
    await setNow("2025-07-01T12:00:00Z");
    expect(await due(utc)).toEqual([expect.objectContaining({ nextRecertDate: "2025-07-14", daysUntilRecert: 13 })]);
  });

  it("on the evening of December 31 it is still this year", async () => {
    await setNow("2027-01-01T02:00:00Z");
    const roll = { state: "TX", units: [{ unit: "A", tenantFirst: "Pat", tenantLast: "Sample", rentCents: 120_000 }] };
    const months: Record<string, unknown> = {};
    for (const [name, o] of [["la", la], ["utc", utc]] as const) {
      const [p] = await q(`INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES (${o.id}, '${tag}-${name}-roll', 'Test', 'TX', '0.2', 'owned') RETURNING id`);
      const res = await send(o, "post", `/api/parcels/${p.id}/rent-roll/import`, roll);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      [months[name]] = await q(`SELECT rl.start_date::text AS started, rc.charged_for_month::text AS month FROM rental_leases rl JOIN rent_charges rc ON rc.lease_id = rl.id WHERE rl.property_id = ${p.id}`);
    }
    expect(months).toEqual({ la: { started: "2026-12-31", month: "2026-12-01" }, utc: { started: "2027-01-01", month: "2027-01-01" } });
  });

  it("the day of a request inside a transaction is read through that transaction", async () => {
    const { db } = await import("../../server/db");
    const { orgTodayIso } = await import("../../server/utils/orgToday");
    const { organizations } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const undo = new Error("undo");
    await db.transaction(async (tx) => {
      expect(await orgTodayIso(la.id, new Date(EVENING), tx)).toBe("2026-07-14");
      // A zone only this transaction has set is the one it reads.
      await tx.update(organizations).set({ timezone: "UTC" }).where(eq(organizations.id, la.id));
      expect(await orgTodayIso(la.id, new Date(EVENING), tx)).toBe("2026-07-15");
      throw undo;
    }).catch((err) => { if (err !== undo) throw err; });
    // An organization that is not there reads as UTC, never as another's day.
    expect(await orgTodayIso(-1, new Date(EVENING))).toBe("2026-07-15");
  });
});
