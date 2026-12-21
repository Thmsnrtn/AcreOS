/**
 * Founder ruling 14 (2026-12-21, desk comment 7920873362): deleting a tenant
 * goes through the erasure path. One deletion door for tenants, no bypass.
 *
 * Before: `DELETE /api/tenants/:id` ran `db.delete(tenants)`. The schema
 * cascades that to the tenant's screenings and lease links, so a screening
 * still inside its FCRA retention window, or a tenant under a legal hold, was
 * gone in one call, and the DSAR erasure path's refusals never ran.
 *
 * Now the route erases through `eraseTenant`, the tenant half of
 * `eraseDsarSubject`, the path the founder DSAR
 * route takes, so it refuses exactly as that path does:
 *   - a screening inside its retention window (2 years from the decision,
 *     configurable), or a screening result on the tenant row inside it
 *     → 422 RETENTION_REQUIRED_SCREENING_RECORDS, nothing written;
 *   - an org-wide legal hold → 423, nothing written;
 *   - past retention, no hold → the row is anonymized, lapsed screenings are
 *     deleted, and the lease, lease link and rent ledger are kept;
 *   - a second delete → 422 SUBJECT_ALREADY_ERASED;
 *   - another org's tenant → 404, untouched.
 *
 * Drives the REAL rentals route over the REAL services and a REAL Postgres;
 * only auth, org resolution and the logger are mocked. The static pin that
 * no raw tenant delete is left is tests/unit/noRawTenantDelete.test.ts.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("tenantDeleteGoesThroughErasure.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireFounder: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const tag = `tenant-del-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const em = (p: string) => `${p}+${tag}@example.test`;
const DAY_MS = 86_400_000;

/* eslint-disable @typescript-eslint/no-explicit-any */
const ids = {
  orgA: 0, orgB: 0, orgH: 0, prop: 0,
  tWindow: "", tMirror: "", tPast: "", tNone: "", tHeld: "",
  scrWindow: "", scrPast: "",
  lease: "", link: "", charge: "", payment: "",
};

let app: express.Express;
let db: any;
let S: any;
let drizzle: any;

async function one<T = any>(q: Promise<T[]>): Promise<T> {
  const rows = await q;
  if (!rows[0]) throw new Error("expected a row");
  return rows[0];
}
const del = (orgId: number, tenantId: string) =>
  request(app).delete(`/api/tenants/${tenantId}`).set("x-test-org", String(orgId));
async function tenantRow(id: string) {
  const rows = await db.select().from(S.tenants).where(drizzle.eq(S.tenants.id, id));
  return rows[0] ?? null;
}
async function screeningExists(id: string): Promise<boolean> {
  const rows = await db.select({ id: S.tenantScreenings.id }).from(S.tenantScreenings).where(drizzle.eq(S.tenantScreenings.id, id));
  return rows.length === 1;
}
async function auditOutcomes(tenantId: string): Promise<string[]> {
  const r = await db.execute(
    drizzle.sql`SELECT metadata->>'outcome' AS outcome FROM audit_events WHERE action = 'tenant.erasure' AND target_type = 'tenant' AND target_id = ${tenantId} ORDER BY created_at`,
  );
  return r.rows.map((x: any) => x.outcome);
}

describe.runIf(realDbAvailable)("DELETE /api/tenants/:id erases through the erasure path (ruling 14)", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    S = await import("@shared/schema");
    drizzle = await import("drizzle-orm");
    const { registerRentalRoutes } = await import("../../server/routes-rentals");

    const org = async (suffix: string) =>
      (await one(db.insert(S.organizations).values({ name: `${tag}-${suffix}`, slug: `${tag}-${suffix}`.toLowerCase(), ownerId: `${tag}-owner` } as any).returning())).id as number;
    ids.orgA = await org("A");
    ids.orgB = await org("B");
    ids.orgH = await org("H");
    ids.prop = (await one(db.insert(S.properties).values({ organizationId: ids.orgA, apn: `TDEL-${tag}`, county: "Travis", state: "TX", sizeAcres: "0.25" } as any).returning())).id;

    const tenant = async (organizationId: number, values: Record<string, unknown>) =>
      (await one(db.insert(S.tenants).values({ organizationId, ...values } as any).returning())).id as string;
    const threeYearsAgo = new Date(Date.now() - 3 * 365 * DAY_MS);
    ids.tWindow = await tenant(ids.orgA, { firstName: "Wren", lastName: "Window", email: em("w"), status: "denied" });
    // A screening result written on the row today, with no screening row.
    ids.tMirror = await tenant(ids.orgA, { firstName: "Mo", lastName: "Mirror", email: em("m"), status: "denied", screeningCreditScore: 580, screeningCriteriaMet: false });
    ids.tPast = await tenant(ids.orgA, {
      createdAt: threeYearsAgo, updatedAt: threeYearsAgo,
      firstName: "Pat", lastName: "Past", email: em("p"), phone: "555-0300", dateOfBirth: "1988-02-02",
      status: "former", notes: `note ${tag}`, screeningCreditScore: 690, screeningCriteriaMet: true,
    });
    ids.tNone = await tenant(ids.orgA, { firstName: "Nell", lastName: "None", email: em("n"), status: "active" });
    ids.tHeld = await tenant(ids.orgH, { firstName: "Hal", lastName: "Held", email: em("h"), status: "active" });

    const screening = async (tenantId: string, values: Record<string, unknown>) =>
      (await one(db.insert(S.tenantScreenings).values({ organizationId: ids.orgA, tenantId, purposeOfUse: "tenant_screening", requestingUserId: `${tag}-op`, attestationVersion: "ruling14", ...values } as any).returning())).id as string;
    // Decided thirty days ago: inside the 2-year window.
    ids.scrWindow = await screening(ids.tWindow, { outcome: "denied", attestedAt: threeYearsAgo, createdAt: threeYearsAgo, updatedAt: new Date(Date.now() - 30 * DAY_MS) });
    // Decided three years ago: lapsed.
    ids.scrPast = await screening(ids.tPast, { outcome: "approved", attestedAt: threeYearsAgo, createdAt: threeYearsAgo, updatedAt: threeYearsAgo });

    ids.lease = (await one(db.insert(S.rentalLeases).values({ organizationId: ids.orgA, propertyId: ids.prop, startDate: "2023-01-01", monthlyRentCents: 120000, state: "TX" } as any).returning())).id;
    ids.link = (await one(db.insert(S.leaseTenants).values({ organizationId: ids.orgA, leaseId: ids.lease, tenantId: ids.tPast } as any).returning())).id;
    ids.charge = (await one(db.insert(S.rentCharges).values({ organizationId: ids.orgA, leaseId: ids.lease, chargedForMonth: "2023-02-01", dueDate: "2023-02-01", amountCents: 120000, balanceCents: 0 } as any).returning())).id;
    ids.payment = (await one(db.insert(S.rentPayments).values({ organizationId: ids.orgA, leaseId: ids.lease, payorTenantId: ids.tPast, amountCents: 120000, receivedAt: "2023-02-01" } as any).returning())).id;

    await db.insert(S.legalHolds).values({ organizationId: ids.orgH, caseRef: `TDEL-${tag}`, scope: "org_wide", notes: tag } as any);

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const orgId = Number(req.header("x-test-org"));
      (req as any).user = { id: `${tag}-operator`, email: em("operator") };
      (req as any).organization = { id: orgId };
      (req as any).organizationId = orgId;
      next();
    });
    registerRentalRoutes(app as any);
  });

  afterAll(async () => {
    if (!db) return;
    const { sql } = drizzle;
    const errors: string[] = [];
    const run = async (q: unknown) => {
      try {
        await db.execute(q);
      } catch (e) {
        errors.push((e as Error).message);
      }
    };
    for (const o of [ids.orgA, ids.orgB, ids.orgH].filter((x) => x > 0)) {
      await run(sql`DELETE FROM rent_payments WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM rent_charges WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM lease_tenants WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM rental_leases WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM tenant_screenings WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM tenants WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM properties WHERE organization_id = ${o}`);
      await run(sql`UPDATE legal_holds SET status = 'released', released_at = now(), release_reason = ${`tenant delete cleanup ${tag}`} WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM legal_holds WHERE organization_id = ${o}`);
    }
    for (const o of [ids.orgA, ids.orgB, ids.orgH].filter((x) => x > 0)) await run(sql`DELETE FROM organizations WHERE id = ${o}`);
    if (errors.length > 0) throw new Error(`tenant delete cleanup left residue (tag ${tag}):\n${errors.join("\n")}`);
  });

  it("a screening inside its retention window refuses the delete, and nothing is written", async () => {
    const res = await del(ids.orgA, ids.tWindow);
    expect(res.status).toBe(422);
    expect(res.body.details.reason).toBe("RETENTION_REQUIRED_SCREENING_RECORDS");
    // Fixed customer copy, never the DSAR operator's thrown wording (which
    // names "the export"); the date erasure opens travels in details.
    expect(res.body.message).toBe(
      "This tenant has screening records the law requires you to keep for a set period after the screening decision, so it can't be deleted yet. Deletion opens on its own when that period ends. Nothing was changed.",
    );
    expect(res.body.message).not.toMatch(/export/i);
    expect(typeof res.body.details.opensAt).toBe("string");
    expect(res.body.details.screeningIds).toEqual([ids.scrWindow]);
    const row = await tenantRow(ids.tWindow);
    expect(row?.firstName).toBe("Wren");
    expect(row?.email).toBe(em("w"));
    expect(await screeningExists(ids.scrWindow)).toBe(true);
    expect(await auditOutcomes(ids.tWindow)).toEqual(["RETENTION_REQUIRED_SCREENING_RECORDS"]);
  });

  it("a screening result on the tenant row inside its window refuses the same way", async () => {
    const res = await del(ids.orgA, ids.tMirror);
    expect(res.status).toBe(422);
    expect(res.body.details.reason).toBe("RETENTION_REQUIRED_SCREENING_RECORDS");
    expect(res.body.details.tenantRowScreeningHeld).toBe(true);
    const row = await tenantRow(ids.tMirror);
    expect(row?.firstName).toBe("Mo");
    expect(row?.screeningCreditScore).toBe(580);
  });

  it("a legal hold refuses the delete with 423, naming the hold, and nothing is written", async () => {
    const res = await del(ids.orgH, ids.tHeld);
    expect(res.status).toBe(423);
    expect(res.body.details.caseRef).toBe(`TDEL-${tag}`);
    // A customer route: fixed copy, never the internal hold sentence.
    expect(res.body.message).toBe("This record is under an active legal hold, so it can't be deleted. Nothing was changed.");
    const row = await tenantRow(ids.tHeld);
    expect(row?.firstName).toBe("Hal");
    expect(row?.email).toBe(em("h"));
    expect(await auditOutcomes(ids.tHeld)).toEqual(["refused_legal_hold"]);
  });

  it("another org's tenant reads as not found and is untouched", async () => {
    const res = await del(ids.orgB, ids.tPast);
    expect(res.status).toBe(404);
    expect((await tenantRow(ids.tPast))?.firstName).toBe("Pat");
  });

  it("past retention with no hold, the delete ERASES: row anonymized, lapsed screening gone, lease and ledger kept", async () => {
    const res = await del(ids.orgA, ids.tPast);
    expect(res.status).toBe(200);
    expect(res.body.deleted).toBe(true);
    expect(res.body.erased).toBe(true);
    expect(res.body.id).toBe(ids.tPast);
    expect(res.body.report.tenantsAnonymized).toBe(1);
    expect(res.body.report.screeningsDeleted).toBe(1);
    expect(res.body.report.retainedRecords.lease_tenants).toEqual([ids.link]);
    expect(res.body.report.retainedRecords.rental_leases).toEqual([ids.lease]);
    expect(res.body.report.retainedRecords.rent_charges).toEqual([ids.charge]);
    expect(res.body.report.retainedRecords.rent_payments).toEqual([ids.payment]);

    // Erased, not deleted: the kept lease and ledger still point at the row.
    const row = await tenantRow(ids.tPast);
    expect(row).not.toBeNull();
    expect(row.firstName).toBe("[Deleted]");
    expect(row.email).toBe(`deleted-tenant-${ids.tPast}@gdpr-deleted.invalid`);
    expect(row.phone).toBeNull();
    expect(row.dateOfBirth).toBeNull();
    expect(row.notes).toBeNull();
    expect(row.screeningCreditScore).toBeNull();
    expect(await screeningExists(ids.scrPast)).toBe(false);
    const link = await db.select().from(S.leaseTenants).where(drizzle.eq(S.leaseTenants.id, ids.link));
    expect(link).toHaveLength(1);
    const pay = await db.select().from(S.rentPayments).where(drizzle.eq(S.rentPayments.id, ids.payment));
    expect(pay[0]?.payorTenantId).toBe(ids.tPast);
    expect(await auditOutcomes(ids.tPast)).toEqual(["erased"]);
  });

  it("a tenant with no screening at all is erased the same way, never hard-deleted", async () => {
    const res = await del(ids.orgA, ids.tNone);
    expect(res.status).toBe(200);
    expect(res.body.report.screeningsDeleted).toBe(0);
    const row = await tenantRow(ids.tNone);
    expect(row).not.toBeNull();
    expect(row.firstName).toBe("[Deleted]");
  });

  it("a second delete is refused by name: already erased, nothing changed", async () => {
    const res = await del(ids.orgA, ids.tPast);
    expect(res.status).toBe(422);
    expect(res.body.details.reason).toBe("SUBJECT_ALREADY_ERASED");
    expect(res.body.message).toBe("This tenant has already been deleted. Nothing was changed.");
  });
});
