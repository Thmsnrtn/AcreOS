/**
 * Cure 3 — the tenant DSAR drill (dsarDrill family).
 *
 * A rental tenant was not a DSAR subject at all: the founder routes took a
 * user or a lead, and tenants live in their own table, never as leads. So a
 * tenant's access request had no export and an erasure request had no path.
 * Founder rulings 2026-12-21 (desk comment 7912382250) set the terms:
 *   1. screening records are retained 2 years from the screening decision,
 *      configurable;
 *   2. the export covers the requesting tenant's own data only, never a
 *      co-tenant's;
 *   3. erasure opens on its own when the retention window lapses.
 *
 * Drives the REAL founder DSAR routes over the REAL services and a REAL
 * Postgres; only auth, org resolution and the logger are mocked.
 *
 * Fixtures (tag-scoped, every email `<p>+<tag>@example.test`):
 *   - Org T: one property, a JOINT lease L1 (tenant TA + co-tenant TB) and a
 *     SOLE lease L2 (TA alone). Charges on both. Payments on L1 by TA, by TB
 *     and unattributed; one unattributed payment on L2. A deposit, a
 *     maintenance ticket and a move-in inspection for TA. TA's screening was
 *     decided three years ago (lapsed under the default window).
 *   - Applicant TS in Org T with a screening opened today (inside its window).
 *   - Applicant TM in Org T whose screening result sits on the tenant row
 *     (written on create, today) with no screening row behind it.
 *   - Decoy: a tenant in Org D with TA's SAME email.
 *   - Tenant TH in Org H, which is under an org-wide legal hold.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("tenantDsarDrill.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireFounder: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const tag = `tenant-dsar-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const em = (p: string) => `${p}+${tag}@example.test`;
const DAY_MS = 86_400_000;
const CO_NAME = `CoTenant-${tag}`;
const DECOY_NAME = `Decoy-${tag}`;
const PI_HANDLE = `pi_tenant_${tag}`; // a processor reference: never exported

/* eslint-disable @typescript-eslint/no-explicit-any */
const ids = {
  orgT: 0, orgD: 0, orgH: 0,
  prop: 0, propH: 0,
  tA: "", tB: "", tS: "", tS2: "", tM: "", tD: "", tH: "",
  l1: "", l2: "",
  ltA1: "", ltB1: "", ltA2: "",
  chg1: "", chg2: "",
  payA: "", payB: "", payNullJoint: "", payNullSole: "",
  dep: "", ticket: "", insp: "",
  scrA: "", scrS: "", scrS2: "",
  hold: "",
};
const rec: Record<string, string> = {};
const lifecycleIds: string[] = [];

let app: express.Express;
let db: any;
let S: any;
let drizzle: any;

async function one<T = any>(q: Promise<T[]>): Promise<T> {
  const rows = await q;
  if (!rows[0]) throw new Error("expected a row");
  return rows[0];
}

async function newRecord(key: string, requestType: string, requesterEmail: string): Promise<void> {
  const row = await one(
    db
      .insert(S.dsarRequestsLifecycle)
      .values({
        requestType,
        requesterEmail,
        requesterIdentityVerified: true,
        slaDeadlineAt: new Date(Date.now() + DAY_MS),
        auditNotes: `tenant DSAR drill ${tag}`,
      })
      .returning(),
  );
  rec[key] = row.id;
  lifecycleIds.push(row.id);
}

const tenantSubject = (organizationId: number, tenantId: string) => ({ kind: "tenant", organizationId, tenantId });
const exportCall = (dsarId: string, subject: unknown) =>
  request(app).post(`/api/founder/dsar/${dsarId}/generate-export`).send({ subject });
const eraseCall = (dsarId: string, subject: unknown) =>
  request(app).post(`/api/founder/dsar/${dsarId}/execute-erasure`).send({ subject, confirm: "ERASE" });

async function tenantRow(id: string) {
  return one(db.select().from(S.tenants).where(drizzle.eq(S.tenants.id, id)));
}
async function countWhere(table: string, column: string, value: string): Promise<number> {
  const r = await db.execute(
    drizzle.sql`SELECT count(*)::int AS n FROM ${drizzle.sql.identifier(table)} WHERE ${drizzle.sql.identifier(column)} = ${value}`,
  );
  return Number(r.rows[0].n);
}
async function setScreeningWindow(organizationId: number, days: number | null) {
  const settings = days === null ? {} : { retentionPolicies: { tenantScreenings: { enabled: true, retentionDays: days } } };
  await db.update(S.organizations).set({ settings } as any).where(drizzle.eq(S.organizations.id, organizationId));
}

/** Every string anywhere in a JSON value. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out));
  return out;
}
function keys(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => keys(x, out));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      keys(x, out);
    }
  }
  return out;
}

describe.runIf(realDbAvailable)("tenant DSAR drill (Cure 3)", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    S = await import("@shared/schema");
    drizzle = await import("drizzle-orm");
    const { registerPrivacyDsarRoutes } = await import("../../server/routes-privacy-dsar");

    const org = async (suffix: string) =>
      (await one(db.insert(S.organizations).values({ name: `${tag}-${suffix}`, slug: `${tag}-${suffix}`.toLowerCase(), ownerId: `${tag}-owner` } as any).returning())).id as number;
    ids.orgT = await org("T");
    ids.orgD = await org("D");
    ids.orgH = await org("H");

    const property = async (organizationId: number, apn: string) =>
      (await one(db.insert(S.properties).values({ organizationId, apn, county: "Travis", state: "TX", sizeAcres: "0.25" } as any).returning())).id as number;
    ids.prop = await property(ids.orgT, `TEN-${tag}`);
    ids.propH = await property(ids.orgH, `TENH-${tag}`);

    const tenant = async (organizationId: number, values: Record<string, unknown>) =>
      (await one(db.insert(S.tenants).values({ organizationId, ...values } as any).returning())).id as string;
    const threeYearsAgo = new Date(Date.now() - 3 * 365 * DAY_MS);
    // TA's screening result on the tenant row was written with the row,
    // three years ago: lapsed with its screening.
    ids.tA = await tenant(ids.orgT, {
      createdAt: threeYearsAgo, updatedAt: threeYearsAgo,
      firstName: "Tess", lastName: "Applicant", email: em("ta"), phone: "555-0200",
      dateOfBirth: "1990-04-01", governmentIdLast4: "4321", status: "active",
      smsConsent: true, smsConsentAt: new Date(), notes: `tenant note ${tag}`,
      screeningCreditScore: 701, screeningCriteriaMet: true,
    });
    ids.tB = await tenant(ids.orgT, { firstName: CO_NAME, lastName: "Joint", email: em("tb"), phone: "555-0201", status: "active" });
    ids.tS = await tenant(ids.orgT, { firstName: "Sam", lastName: "Screened", email: em("ts"), status: "applicant" });
    ids.tS2 = await tenant(ids.orgT, { firstName: "Dee", lastName: "Cided", email: em("ts2"), status: "applicant" });
    // A screening result written on create (POST /api/tenants, org-level
    // attestation only) with NO screening row behind it, today.
    ids.tM = await tenant(ids.orgT, { firstName: "Mia", lastName: "Mirror", email: em("tm"), status: "denied", screeningCreditScore: 590, screeningCriteriaMet: false });
    ids.tD = await tenant(ids.orgD, { firstName: DECOY_NAME, lastName: "Decoy", email: em("ta"), status: "active" });
    ids.tH = await tenant(ids.orgH, { firstName: "Hana", lastName: "Held", email: em("th"), status: "active" });

    const lease = async (organizationId: number, propertyId: number) =>
      (await one(db.insert(S.rentalLeases).values({ organizationId, propertyId, startDate: "2024-01-01", monthlyRentCents: 150000, state: "TX" } as any).returning())).id as string;
    ids.l1 = await lease(ids.orgT, ids.prop);
    ids.l2 = await lease(ids.orgT, ids.prop);
    const leaseTenant = async (leaseId: string, tenantId: string) =>
      (await one(db.insert(S.leaseTenants).values({ organizationId: ids.orgT, leaseId, tenantId } as any).returning())).id as string;
    ids.ltA1 = await leaseTenant(ids.l1, ids.tA);
    ids.ltB1 = await leaseTenant(ids.l1, ids.tB);
    ids.ltA2 = await leaseTenant(ids.l2, ids.tA);

    const charge = async (leaseId: string) =>
      (await one(db.insert(S.rentCharges).values({ organizationId: ids.orgT, leaseId, chargedForMonth: "2024-02-01", dueDate: "2024-02-01", amountCents: 150000, balanceCents: 0 } as any).returning())).id as string;
    ids.chg1 = await charge(ids.l1);
    ids.chg2 = await charge(ids.l2);
    const payment = async (leaseId: string, payorTenantId: string | null, extra: Record<string, unknown> = {}) =>
      (await one(db.insert(S.rentPayments).values({ organizationId: ids.orgT, leaseId, payorTenantId, amountCents: 75000, receivedAt: "2024-02-01", ...extra } as any).returning())).id as string;
    ids.payA = await payment(ids.l1, ids.tA, { stripePaymentIntentId: PI_HANDLE });
    ids.payB = await payment(ids.l1, ids.tB, { notes: `paid by ${CO_NAME}` });
    ids.payNullJoint = await payment(ids.l1, null);
    ids.payNullSole = await payment(ids.l2, null);

    ids.dep = (await one(db.insert(S.securityDeposits).values({ organizationId: ids.orgT, leaseId: ids.l1, tenantId: ids.tA, heldCents: 150000 } as any).returning())).id;
    ids.ticket = (await one(db.insert(S.maintenanceTickets).values({ organizationId: ids.orgT, propertyId: ids.prop, leaseId: ids.l1, submittedByTenantId: ids.tA, title: `leak ${tag}` } as any).returning())).id;
    ids.insp = (await one(db.insert(S.moveInspections).values({ organizationId: ids.orgT, propertyId: ids.prop, leaseId: ids.l1, tenantId: ids.tA, kind: "move_in", inspectionDate: "2024-01-01" } as any).returning())).id;

    const screening = async (tenantId: string, values: Record<string, unknown>) =>
      (await one(db.insert(S.tenantScreenings).values({ organizationId: ids.orgT, tenantId, purposeOfUse: "tenant_screening", requestingUserId: `${tag}-operator`, attestationVersion: "drill", ...values } as any).returning())).id as string;
    ids.scrA = await screening(ids.tA, { outcome: "denied", creditScore: 701, attestedAt: threeYearsAgo, updatedAt: threeYearsAgo, createdAt: threeYearsAgo });
    ids.scrS = await screening(ids.tS, {});
    // Opened three years ago, DECIDED (denied) thirty days ago: the window
    // runs from the decision, so this one is still held.
    ids.scrS2 = await screening(ids.tS2, { outcome: "denied", attestedAt: threeYearsAgo, createdAt: threeYearsAgo, updatedAt: new Date(Date.now() - 30 * DAY_MS) });

    ids.hold = (await one(db.insert(S.legalHolds).values({ organizationId: ids.orgH, caseRef: `TEN-${tag}`, scope: "org_wide", notes: tag } as any).returning())).id;

    await newRecord("A_access", "access", em("ta"));
    await newRecord("A_erase", "erasure", em("ta"));
    await newRecord("S_erase", "erasure", em("ts"));
    await newRecord("H_erase", "erasure", em("th"));
    await newRecord("S2_erase", "erasure", em("ts2"));
    await newRecord("M_erase", "erasure", em("tm"));

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = { id: `${tag}-founder`, email: em("founder") };
      next();
    });
    registerPrivacyDsarRoutes(app as any);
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
    for (const o of [ids.orgT, ids.orgD, ids.orgH].filter((x) => x > 0)) {
      await run(sql`DELETE FROM rent_payments WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM rent_charges WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM security_deposits WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM maintenance_tickets WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM move_inspections WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM lease_tenants WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM rental_leases WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM tenant_screenings WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM tenants WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM properties WHERE organization_id = ${o}`);
      await run(sql`UPDATE legal_holds SET status = 'released', released_at = now(), release_reason = ${`tenant drill cleanup ${tag}`} WHERE organization_id = ${o}`);
      await run(sql`DELETE FROM legal_holds WHERE organization_id = ${o}`);
    }
    for (const id of lifecycleIds) await run(sql`DELETE FROM dsar_requests_lifecycle WHERE id = ${id}`);
    for (const o of [ids.orgT, ids.orgD, ids.orgH].filter((x) => x > 0)) await run(sql`DELETE FROM organizations WHERE id = ${o}`);
    if (errors.length > 0) throw new Error(`tenant DSAR drill cleanup left residue (tag ${tag}):\n${errors.join("\n")}`);
  });

  it("1. candidates: the requester's email finds the tenant in each org, ids and flags only", async () => {
    const res = await request(app).get(`/api/founder/dsar/${rec.A_access}/subject-candidates`);
    expect(res.status).toBe(200);
    const mine = (res.body.tenants as any[]).filter((t) => t.organizationId === ids.orgT || t.organizationId === ids.orgD);
    expect(mine.map((t) => `${t.organizationId}:${t.tenantId}`).sort()).toEqual(
      [`${ids.orgT}:${ids.tA}`, `${ids.orgD}:${ids.tD}`].sort(),
    );
    expect(mine.every((t) => t.erased === false)).toBe(true);
    expect(JSON.stringify(res.body.tenants)).not.toContain(em("ta"));
  });

  it("2. export: the tenant's own records, complete, and nothing of a co-tenant or another org", async () => {
    const res = await exportCall(rec.A_access, tenantSubject(ids.orgT, ids.tA));
    expect(res.status).toBe(200);
    const body = typeof res.body === "object" && res.body.domains ? res.body : JSON.parse(res.text);
    expect(body.subject).toEqual({ kind: "tenant", organizationId: ids.orgT, tenantId: ids.tA });
    const d = body.domains;
    expect(Object.keys(d).sort()).toEqual(
      ["tenant_leases", "tenant_profile", "tenant_property_condition", "tenant_rent_ledger", "tenant_screenings", "tenant_security_deposits"],
    );
    expect(d.tenant_profile.map((r: any) => r.id)).toEqual([ids.tA]);
    expect(d.tenant_profile[0].email).toBe(em("ta"));
    expect(d.tenant_screenings.map((r: any) => r.id)).toEqual([ids.scrA]);
    const byTable = (rows: any[], table: string) => rows.filter((r) => r.table === table).map((r) => r.record.id).sort();
    expect(byTable(d.tenant_leases, "lease_tenants")).toEqual([ids.ltA1, ids.ltA2].sort());
    expect(byTable(d.tenant_leases, "rental_leases")).toEqual([ids.l1, ids.l2].sort());
    expect(byTable(d.tenant_rent_ledger, "rent_charges")).toEqual([ids.chg1, ids.chg2].sort());
    // Ruling 2: TA's own payment and the unattributed one on the lease TA
    // holds alone. Never TB's payment, never the unattributed one on the
    // joint lease (it could be TB's).
    expect(byTable(d.tenant_rent_ledger, "rent_payments")).toEqual([ids.payA, ids.payNullSole].sort());
    expect(d.tenant_security_deposits.map((r: any) => r.id)).toEqual([ids.dep]);
    expect(byTable(d.tenant_property_condition, "maintenance_tickets")).toEqual([ids.ticket]);
    expect(byTable(d.tenant_property_condition, "move_inspections")).toEqual([ids.insp]);

    const text = strings(body);
    for (const forbidden of [CO_NAME, em("tb"), ids.tB, ids.ltB1, ids.payB, ids.payNullJoint, DECOY_NAME, ids.tD, PI_HANDLE]) {
      expect(text).not.toContain(forbidden);
    }
    expect(keys(body)).not.toContain("stripePaymentIntentId");
    expect(body.exclusions.map((e: any) => e.domain)).toContain("co_tenant_data");
  });

  it("3. a screening inside its window refuses erasure by name, with the date it opens; nothing changes", async () => {
    const before = await tenantRow(ids.tS);
    const res = await eraseCall(rec.S_erase, tenantSubject(ids.orgT, ids.tS));
    expect(res.status).toBe(422);
    expect(res.body.details.reason).toBe("RETENTION_REQUIRED_SCREENING_RECORDS");
    expect(res.body.details.screeningIds).toEqual([ids.scrS]);
    expect(res.body.details.tenantRowScreeningHeld).toBe(false);
    expect(res.body.details.retentionDays).toBe(730);
    const opensAt = Date.parse(res.body.details.opensAt);
    expect(Math.abs(opensAt - (Date.now() + 730 * DAY_MS))).toBeLessThan(DAY_MS);
    expect(await tenantRow(ids.tS)).toEqual(before);
    expect(await countWhere("tenant_screenings", "id", ids.scrS)).toBe(1);
  });

  it("3b. the window runs from the screening DECISION, not from when the screening was opened", async () => {
    const res = await eraseCall(rec.S2_erase, tenantSubject(ids.orgT, ids.tS2));
    expect(res.status).toBe(422);
    expect(res.body.details.reason).toBe("RETENTION_REQUIRED_SCREENING_RECORDS");
    expect(res.body.details.screeningIds).toEqual([ids.scrS2]);
    const opensAt = Date.parse(res.body.details.opensAt);
    expect(Math.abs(opensAt - (Date.now() - 30 * DAY_MS + 730 * DAY_MS))).toBeLessThan(DAY_MS);
    expect(await countWhere("tenant_screenings", "id", ids.scrS2)).toBe(1);
  });

  it("3c. a screening result on the tenant row with no screening row behind it is held too; nothing changes", async () => {
    const before = await tenantRow(ids.tM);
    const res = await eraseCall(rec.M_erase, tenantSubject(ids.orgT, ids.tM));
    expect(res.status).toBe(422);
    expect(res.body.details.reason).toBe("RETENTION_REQUIRED_SCREENING_RECORDS");
    expect(res.body.details.screeningIds).toEqual([]);
    expect(res.body.details.tenantRowScreeningHeld).toBe(true);
    const opensAt = Date.parse(res.body.details.opensAt);
    expect(Math.abs(opensAt - (Date.now() + 730 * DAY_MS))).toBeLessThan(DAY_MS);
    expect(await tenantRow(ids.tM)).toEqual(before);
    expect(before.screeningCreditScore).toBe(590);
  });

  it("4. the window is configurable: lengthened, a lapsed screening is held again", async () => {
    await setScreeningWindow(ids.orgT, 5000);
    try {
      const res = await eraseCall(rec.A_erase, tenantSubject(ids.orgT, ids.tA));
      expect(res.status).toBe(422);
      expect(res.body.details.reason).toBe("RETENTION_REQUIRED_SCREENING_RECORDS");
      expect(res.body.details.screeningIds).toEqual([ids.scrA]);
      expect(res.body.details.retentionDays).toBe(5000);
      expect((await tenantRow(ids.tA)).email).toBe(em("ta"));
    } finally {
      await setScreeningWindow(ids.orgT, null);
    }
  });

  it("5. once the window has lapsed, erasure opens: identity anonymized, screening deleted, ledger kept and named", async () => {
    const res = await eraseCall(rec.A_erase, tenantSubject(ids.orgT, ids.tA));
    expect(res.status).toBe(200);
    expect(res.body.erased).toBe(true);
    const report = res.body.report;
    expect(report.tenantsAnonymized).toBe(1);
    expect(report.screeningsDeleted).toBe(1);
    const sorted = (a: string[]) => [...a].sort();
    expect(sorted(report.retainedRecords.lease_tenants)).toEqual(sorted([ids.ltA1, ids.ltA2]));
    expect(sorted(report.retainedRecords.rental_leases)).toEqual(sorted([ids.l1, ids.l2]));
    expect(sorted(report.retainedRecords.rent_charges)).toEqual(sorted([ids.chg1, ids.chg2]));
    expect(sorted(report.retainedRecords.rent_payments)).toEqual(sorted([ids.payA, ids.payNullSole]));
    expect(report.retainedRecords.security_deposits).toEqual([ids.dep]);
    expect(report.retainedRecords.maintenance_tickets).toEqual([ids.ticket]);
    expect(report.retainedRecords.move_inspections).toEqual([ids.insp]);
    expect(res.body.retained.map((r: any) => r.domain).sort()).toEqual(
      ["tenant_leases", "tenant_property_condition", "tenant_rent_ledger", "tenant_security_deposits"],
    );

    const t = await tenantRow(ids.tA);
    expect(t.email).toBe(`deleted-tenant-${ids.tA}@gdpr-deleted.invalid`);
    expect([t.firstName, t.lastName]).toEqual(["[Deleted]", "[Tenant]"]);
    for (const k of ["phone", "dateOfBirth", "governmentIdLast4", "notes", "screeningCreditScore", "screeningCriteriaMet", "smsConsentAt"]) {
      expect(t[k]).toBeNull();
    }
    expect(t.smsConsent).toBe(false);
    expect(await countWhere("tenant_screenings", "id", ids.scrA)).toBe(0);
    // The ledger rows are kept.
    for (const [table, id] of [["rent_payments", ids.payA], ["rent_charges", ids.chg1], ["security_deposits", ids.dep], ["lease_tenants", ids.ltA1]] as const) {
      expect(await countWhere(table, "id", id)).toBe(1);
    }
    // The co-tenant and the decoy are untouched.
    expect((await tenantRow(ids.tB)).firstName).toBe(CO_NAME);
    expect((await tenantRow(ids.tD)).email).toBe(em("ta"));
    expect(await countWhere("tenant_screenings", "id", ids.scrS)).toBe(1);
  });

  it("6. a second erasure is refused as already erased, and changes nothing", async () => {
    const before = await tenantRow(ids.tA);
    const res = await eraseCall(rec.A_erase, tenantSubject(ids.orgT, ids.tA));
    expect(res.status).toBe(422);
    expect(res.body.details.reason).toBe("SUBJECT_ALREADY_ERASED");
    expect(await tenantRow(ids.tA)).toEqual(before);
  });

  it("7. an org-wide legal hold refuses tenant erasure (423) and changes nothing", async () => {
    const before = await tenantRow(ids.tH);
    const res = await eraseCall(rec.H_erase, tenantSubject(ids.orgH, ids.tH));
    expect(res.status).toBe(423);
    expect(res.body.details.holdId).toBe(ids.hold);
    expect(await tenantRow(ids.tH)).toEqual(before);
  });

  it("8. a tenant id from another org is not found, not erased", async () => {
    const res = await eraseCall(rec.A_erase, tenantSubject(ids.orgT, ids.tD));
    expect(res.status).toBe(404);
    expect((await tenantRow(ids.tD)).email).toBe(em("ta"));
  });
});
