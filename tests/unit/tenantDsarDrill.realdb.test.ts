/**
 * Tenant-subject DSAR drill (desk cure 3, 2026-12-20 re-pass of Buy-and-Hold
 * bar (f): "no tenant-subject DSAR/erasure path exists"). The LQ-11 drill's
 * shape (dsarDrill.realdb.test.ts), for the subject kind it never covered.
 *
 * Drives the REAL founder DSAR routes (`registerPrivacyDsarRoutes`) over the
 * REAL services and a REAL Postgres built from this repo, through express +
 * supertest. Only auth, org resolution and the logger are mocked.
 *
 * Fixtures are synthetic, tag-scoped (`tenant-dsar-<ts>-<rand>`), every email
 * is `<p>+<tag>@example.test`. Subjects:
 *   - T_A  tenant of record in Org A: a lease (lease_tenants), a rent charge,
 *          a payment it made, a security deposit, a move-in inspection, a
 *          screening;
 *   - T_B  DECOY in Org B with the SAME email as T_A (its own screening);
 *   - T_P  applicant in Org A — screened, never leased;
 *   - T_H  applicant in Org H, which is under an org_wide legal hold;
 *   - L_A  a BORROWER lead in Org A with T_A's email (a note names it) — it
 *          pins the lead candidate's borrower flag, which shared the tenant
 *          flag's defect (below).
 *
 * Proves, end to end:
 *   1. subject-candidates lists BOTH T_A and T_B (separate subjects per org),
 *      flags T_A as on a lease and L_A as a borrower, and carries no email.
 *      Both flags were correlated `exists` subqueries that Drizzle rendered
 *      with UNQUALIFIED columns ("tenant_id" = "id"), so each compared the
 *      inner table with itself and read false — the founder's borrower badge
 *      and S-1 pre-warning had never shown. Red on that code; green fixed;
 *   2. T_A's export holds every tenant domain, only Org A rows, none of T_B's;
 *      and T_B cannot be selected under Org A's id (404) though its email
 *      matches;
 *   3. T_A's erasure is refused RETENTION_REQUIRED_LEASE_RECORDS, the tenant
 *      row is unchanged, and the audit row names the outcome;
 *   4. T_P's erasure anonymizes the tenant row, keeps the screening (declared
 *      retain), and reports exactly the registry's tenant retains;
 *   5. a second erasure of T_P is refused SUBJECT_ALREADY_ERASED;
 *   6. T_H's erasure is refused 423 by the org_wide hold, nothing changed.
 *
 * Cleanup deletes fixture rows scoped to the fixture org ids and DSAR record
 * ids. audit_events is NOT deleted — append-only hash chain.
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
const HOUR_MS = 60 * 60 * 1000;
const HOLD_CASE = `TDRILL-${tag}-ORG`;
const DECOY_NOTE = `decoy-screening-${tag}`;

/* eslint-disable @typescript-eslint/no-explicit-any */
const ids = {
  orgA: 0, orgB: 0, orgH: 0,
  propA: 0, propB: 0, propH: 0,
  tA: "", tB: "", tP: "", tH: "",
  leaseA: "",
  leadA: 0,
};
const rec: Record<string, string> = {};
const lifecycleIds: string[] = [];

let app: express.Express;
let db: any;
let S: any;
let drizzle: any;
let registry: any;

async function one<T = any>(q: Promise<T[]>): Promise<T> {
  const rows = await q;
  if (!rows[0]) throw new Error("expected a row");
  return rows[0];
}

async function newRecord(key: string, requestType: string, requesterEmail: string): Promise<string> {
  const row = await one(
    db
      .insert(S.dsarRequestsLifecycle)
      .values({
        requestType,
        requesterEmail,
        requesterIdentityVerified: true,
        slaDeadlineAt: new Date(Date.now() + 24 * HOUR_MS),
        auditNotes: `tenant DSAR drill ${tag}`,
      })
      .returning(),
  );
  rec[key] = row.id;
  lifecycleIds.push(row.id);
  return row.id;
}

const tenantSubject = (organizationId: number, tenantId: string) => ({ kind: "tenant", organizationId, tenantId });
const exportCall = (dsarId: string, subject: unknown) =>
  request(app).post(`/api/founder/dsar/${dsarId}/generate-export`).send({ subject });
const eraseCall = (dsarId: string, subject: unknown) =>
  request(app).post(`/api/founder/dsar/${dsarId}/execute-erasure`).send({ subject, confirm: "ERASE" });
const tenantRow = (id: string) => one(db.select().from(S.tenants).where(drizzle.eq(S.tenants.id, id)));

async function auditRows(dsarId: string, action: string): Promise<Array<{ metadata: any }>> {
  const r = await db.execute(
    drizzle.sql`SELECT metadata FROM audit_events WHERE target_type = 'dsar' AND target_id = ${dsarId} AND action = ${action} ORDER BY seq`,
  );
  return r.rows;
}

function orgValues(body: unknown): unknown[] {
  const out: unknown[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "organizationId") out.push(x);
        walk(x);
      }
    }
  };
  walk(body);
  return out;
}

describe.runIf(realDbAvailable)("tenant-subject DSAR drill (real database, real routes)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    S = await import("@shared/schema");
    drizzle = await import("drizzle-orm");
    registry = await import("@shared/privacy/dsarDomains");
    const { registerPrivacyDsarRoutes } = await import("../../server/routes-privacy-dsar");

    const org = async (suffix: string) =>
      (await one(db.insert(S.organizations).values({ name: `${tag}-${suffix}`, slug: `${tag}-${suffix}`.toLowerCase(), ownerId: `${tag}-owner` } as any).returning())).id as number;
    ids.orgA = await org("A");
    ids.orgB = await org("B");
    ids.orgH = await org("H");

    const property = async (organizationId: number, apn: string) =>
      (await one(db.insert(S.properties).values({ organizationId, apn, county: "Travis", state: "TX", sizeAcres: "0.25" } as any).returning())).id as number;
    ids.propA = await property(ids.orgA, `TA-${tag}`);
    ids.propB = await property(ids.orgB, `TB-${tag}`);
    ids.propH = await property(ids.orgH, `TH-${tag}`);

    const tenant = async (organizationId: number, p: string, firstName: string, extra: Record<string, unknown> = {}) =>
      (await one(db.insert(S.tenants).values({
        organizationId, firstName, lastName: "Drill", email: em(p), phone: "555-0199",
        dateOfBirth: "1990-04-02", governmentIdLast4: "4321", notes: `notes ${tag}`, ...extra,
      } as any).returning())).id as string;
    ids.tA = await tenant(ids.orgA, "t", "Tara", { status: "active" });
    ids.tB = await tenant(ids.orgB, "t", "DecoyB");
    ids.tP = await tenant(ids.orgA, "p", "Pia", { screeningCreditScore: 701, screeningIncomeMonthlyCents: 500_000 });
    ids.tH = await tenant(ids.orgH, "h", "Hana");

    const screening = async (organizationId: number, tenantId: string, notes: string) =>
      db.insert(S.tenantScreenings).values({
        organizationId, tenantId, purposeOfUse: "tenant_screening", requestingUserId: `${tag}-operator`,
        attestationVersion: "drill-v1", outcome: "approved", creditScore: 700, notes,
      } as any);
    await screening(ids.orgA, ids.tA, `screening ${tag}`);
    await screening(ids.orgB, ids.tB, DECOY_NOTE);
    await screening(ids.orgA, ids.tP, `screening ${tag}`);

    // T_A's ledger — the records that make it a tenant of record.
    ids.leaseA = (await one(db.insert(S.rentalLeases).values({
      organizationId: ids.orgA, propertyId: ids.propA, status: "active", startDate: "2026-01-01",
      monthlyRentCents: 150_000, rentDueDayOfMonth: 1, state: "TX",
    } as any).returning())).id;
    await db.insert(S.leaseTenants).values({ organizationId: ids.orgA, leaseId: ids.leaseA, tenantId: ids.tA } as any);
    await db.insert(S.rentCharges).values({
      organizationId: ids.orgA, leaseId: ids.leaseA, chargedForMonth: "2026-02-01", dueDate: "2026-02-01",
      amountCents: 150_000, balanceCents: 0, paidCents: 150_000,
    } as any);
    await db.insert(S.rentPayments).values({
      organizationId: ids.orgA, leaseId: ids.leaseA, payorType: "tenant", payorTenantId: ids.tA,
      amountCents: 150_000, receivedAt: "2026-02-01",
    } as any);
    await db.insert(S.securityDeposits).values({
      organizationId: ids.orgA, leaseId: ids.leaseA, tenantId: ids.tA, heldCents: 150_000, receivedAt: "2026-01-01",
    } as any);
    await db.insert(S.moveInspections).values({
      organizationId: ids.orgA, propertyId: ids.propA, leaseId: ids.leaseA, tenantId: ids.tA,
      kind: "move_in", inspectionDate: "2026-01-01",
    } as any);

    await db.insert(S.legalHolds).values({ organizationId: ids.orgH, caseRef: HOLD_CASE, scope: "org_wide", notes: tag } as any);

    ids.leadA = (await one(db.insert(S.leads).values({ organizationId: ids.orgA, firstName: "Tara", lastName: "Borrower", email: em("t") } as any).returning())).id;
    await db.insert(S.notes).values({
      organizationId: ids.orgA, borrowerId: ids.leadA,
      originalPrincipal: "50000.00", currentBalance: "40000.00", interestRate: "9.5", termMonths: 120, monthlyPayment: "650.00",
      startDate: new Date("2024-01-01T00:00:00Z"), firstPaymentDate: new Date("2024-02-01T00:00:00Z"),
      // Not "active": an active note must carry an ATR determination (dsarDrill.realdb.test.ts).
      status: "paid_off",
    } as any);

    await newRecord("A_access", "access", em("t"));
    await newRecord("A_erase", "erasure", em("t"));
    await newRecord("P_erase", "erasure", em("p"));
    await newRecord("P_erase_again", "erasure", em("p"));
    await newRecord("H_erase", "erasure", em("h"));

    app = express();
    app.use(express.json());
    registerPrivacyDsarRoutes(app);
  });

  afterAll(async () => {
    if (!db) return;
    const orgIds = [ids.orgA, ids.orgB, ids.orgH].filter(Boolean);
    if (orgIds.length > 0) {
      for (const t of [S.notes, S.leads, S.moveInspections, S.securityDeposits, S.rentPayments, S.rentCharges, S.leaseTenants, S.rentalLeases, S.tenantScreenings, S.tenants, S.legalHolds, S.properties]) {
        await db.delete(t).where(drizzle.inArray(t.organizationId, orgIds));
      }
      await db.delete(S.organizations).where(drizzle.inArray(S.organizations.id, orgIds));
    }
    if (lifecycleIds.length > 0) {
      await db.delete(S.dsarRequestsLifecycle).where(drizzle.inArray(S.dsarRequestsLifecycle.id, lifecycleIds));
    }
  });

  it("1. candidates list the tenant in BOTH orgs as separate subjects, flag the lease, and carry no email", async () => {
    const res = await request(app).get(`/api/founder/dsar/${rec.A_access}/subject-candidates`);
    expect(res.status).toBe(200);
    const mine = (res.body.tenants as any[]).filter((t) => t.tenantId === ids.tA || t.tenantId === ids.tB);
    expect(mine).toEqual(
      expect.arrayContaining([
        { kind: "tenant", organizationId: ids.orgA, tenantId: ids.tA, hasLease: true, erased: false },
        { kind: "tenant", organizationId: ids.orgB, tenantId: ids.tB, hasLease: false, erased: false },
      ]),
    );
    expect(JSON.stringify(res.body.tenants)).not.toContain("@");
    expect((res.body.leads as any[]).find((l) => l.leadId === ids.leadA)).toEqual({
      kind: "lead", organizationId: ids.orgA, leadId: ids.leadA, isBorrower: true, erased: false,
    });
  });

  it("2. the tenant of record's export holds every tenant domain, Org A rows only, none of the decoy's", async () => {
    const res = await exportCall(rec.A_access, tenantSubject(ids.orgA, ids.tA));
    expect(res.status).toBe(200);
    const declared = (registry.DSAR_DOMAINS as any[])
      .filter((d) => d.decision === "export" && d.subjectKind === "tenant")
      .map((d) => d.domain)
      .sort();
    expect(Object.keys(res.body.domains).sort()).toEqual(declared);
    expect(res.body.subject).toEqual({ kind: "tenant", organizationId: ids.orgA, tenantId: ids.tA });
    expect(res.body.totalRecords).toMatchObject({
      tenant_profile: 1,
      tenant_screenings: 1,
      tenant_leases: 1,
      tenant_rent_ledger: 2, // one charge + one payment
      tenant_security_deposits: 1,
      tenant_move_inspections: 1,
    });
    expect(res.body.domains.tenant_profile[0]).toMatchObject({ id: ids.tA, firstName: "Tara" });
    const orgs = orgValues(res.body.domains);
    expect(orgs.length).toBeGreaterThan(0);
    expect(new Set(orgs)).toEqual(new Set([ids.orgA]));
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("DecoyB");
    expect(text).not.toContain(DECOY_NOTE);
  });

  it("2b. the decoy cannot be reached through Org A's id: a tenant is resolved in the selector's org only", async () => {
    // T_B carries the requester's email, so only the org predicate stands
    // between this call and Org B's data.
    const res = await exportCall(rec.A_access, tenantSubject(ids.orgA, ids.tB));
    expect(res.status).toBe(404); // SUBJECT_NOT_FOUND (404s carry no details — routes-privacy-dsar.ts)
    expect(res.body.domains).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(DECOY_NOTE);
  });

  it("3. the tenant of record's erasure is refused RETENTION_REQUIRED_LEASE_RECORDS; nothing changed; audited", async () => {
    const before = await tenantRow(ids.tA);
    const res = await eraseCall(rec.A_erase, tenantSubject(ids.orgA, ids.tA));
    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({
      reason: "RETENTION_REQUIRED_LEASE_RECORDS",
      leaseIds: [ids.leaseA],
      leases: 1,
      payments: 1,
      securityDeposits: 1,
      moveInspections: 1,
    });
    expect(await tenantRow(ids.tA)).toEqual(before);
    const audit = await auditRows(rec.A_erase, "dsar.erasure");
    expect(audit.map((a) => a.metadata.outcome)).toContain("RETENTION_REQUIRED_LEASE_RECORDS");
    expect(JSON.stringify(audit)).not.toContain(em("t"));
  });

  it("4. an applicant's erasure anonymizes the tenant row, keeps the screening, and reports the registry's retains", async () => {
    const res = await eraseCall(rec.P_erase, tenantSubject(ids.orgA, ids.tP));
    expect(res.status).toBe(200);
    expect(res.body.erased).toBe(true);
    expect(res.body.report).toMatchObject({ organizationId: ids.orgA, tenantId: ids.tP, tenantsAnonymized: 1 });

    const row = await tenantRow(ids.tP);
    expect(row).toMatchObject({
      firstName: "[Deleted]",
      lastName: "[Tenant]",
      email: `deleted-${ids.tP}@gdpr-deleted.invalid`,
      phone: null,
      dateOfBirth: null,
      governmentIdLast4: null,
      notes: null,
      screeningCreditScore: null,
      screeningIncomeMonthlyCents: null,
    });
    const screenings = await db.select().from(S.tenantScreenings).where(drizzle.eq(S.tenantScreenings.tenantId, ids.tP));
    expect(screenings.length).toBe(1);

    const retained = (registry.DSAR_DOMAINS as any[])
      .filter((d) => d.decision === "export" && d.subjectKind === "tenant" && d.erasure.action === "retain")
      .map((d) => d.domain)
      .sort();
    expect((res.body.retained as Array<{ domain: string }>).map((r) => r.domain).sort()).toEqual(retained);

    // The decoy and the tenant of record were not touched.
    expect((await tenantRow(ids.tA)).email).toBe(em("t"));
    expect((await tenantRow(ids.tB)).email).toBe(em("t"));
  });

  it("5. a second erasure of the same applicant is refused SUBJECT_ALREADY_ERASED", async () => {
    const res = await eraseCall(rec.P_erase_again, tenantSubject(ids.orgA, ids.tP));
    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({ reason: "SUBJECT_ALREADY_ERASED" });
  });

  it("6. an org_wide legal hold refuses a tenant's erasure (423) and nothing changes", async () => {
    const before = await tenantRow(ids.tH);
    const res = await eraseCall(rec.H_erase, tenantSubject(ids.orgH, ids.tH));
    expect(res.status).toBe(423);
    expect(res.body.details).toMatchObject({ caseRef: HOLD_CASE, resourceType: "tenant" });
    expect(await tenantRow(ids.tH)).toEqual(before);
  });
});
