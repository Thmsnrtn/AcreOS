/**
 * Pax records a permit gate's status (ledger items subdivider(c) and
 * developer(c), the record change "gate status"), against a REAL database
 * built from this repository.
 *
 * Until now Pax could read a parent parcel's permit gates, decision desk and
 * lot pricing (get_permit_gates, get_subdivision_decision, get_lot_pricing)
 * but could not record where a gate stands: only the permit tracker
 * (PATCH /api/permit-gates/:gateId) wrote it. record_permit_gate_status makes
 * the same write under the same rules, minus the county contact details.
 * Every claim is read back from the real table and the real read:
 *
 *   1. through executeTool, the gate's status, dates, fee and reference land
 *      for THIS org, a "What Pax did" receipt is written, and get_permit_gates
 *      reads it back;
 *   2. no contact details or notes are taken: those arguments are ignored and
 *      the operator's own values on the row are left as they were; a field
 *      not given is left as it is;
 *   3. the approval milestone fires exactly as the route fires it: once, on a
 *      genuine transition into "approved", with the parcel's address and the
 *      next gate; never again on a repeat, never for another status; and
 *      marking a gate approved invents no completed date;
 *   4. the gate is the one the read names: a gate key on two checklists is
 *      refused until the checklist id is given, and a checklist on another
 *      parcel is not reachable;
 *   5. tenant isolation: another org's parcel, or another org's checklist id,
 *      is refused and nothing is written;
 *   6. the tax hold the route runs: a parcel a redeemable position still holds
 *      is refused, the gate left exactly as it was;
 *   7. refuse-not-fabricate: an unknown status or gate key, an impossible day,
 *      a negative or fractional fee, an overlong reference and a malformed
 *      checklist id are each refused and write nothing;
 *   8. the tool is offered without contact or notes fields, on the gate's own
 *      status list, as a record write with its own receipt.
 *
 * Every run uses its own synthetic orgs (tagged, random) — no real customer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxRecordPermitGateStatus.realdb.test.ts");

const E = vi.hoisted(() => ({ approved: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// The milestone emit is observed, not run: the workflow engine behind it is
// out of scope here (subdivisionEvents.test.ts proves the emit itself).
vi.mock("../../server/services/subdivisionEvents", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  emitPermitGateApproved: E.approved,
}));

const tag = `rpg-${Math.random().toString(36).slice(2, 10)}`;
let orgA = 0;
let orgB = 0;
let parcelA = 0;
let parcelTwin = 0;
let parcelHeld = 0;
let parcelB = 0;
let checklistA = "";
let checklistTwin1 = "";
let checklistTwin2 = "";
let checklistHeld = "";
let checklistB = "";

const NOTHING = "Nothing was recorded on the permit gate";

async function seedParcel(organizationId: number, label: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
    VALUES (${organizationId}, ${`${tag}-${label}`}, 'Burnet', 'TX', '40', 'owned', ${`${label} County Road 220`}) RETURNING id`);
  return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
}

async function seedChecklist(organizationId: number, parentParcelId: number): Promise<string> {
  const { db } = await import("../../server/db");
  const { permitChecklists, permitGates } = await import("@shared/schema");
  const [c] = await db
    .insert(permitChecklists)
    .values({ organizationId, parentParcelId, countyState: "TX", countyName: "Burnet", title: "SYNTHETIC entitlement" } as never)
    .returning();
  await db.insert(permitGates).values([
    { organizationId, checklistId: c.id, sequence: 1, gateKey: "pre_application_meeting", label: "Pre-application meeting", status: "approved", completedAt: "2026-01-05" },
    {
      organizationId, checklistId: c.id, sequence: 2, gateKey: "preliminary_plat", label: "Preliminary plat", status: "not_started",
      contactName: "SYNTHETIC planner", contactEmail: "planner@example.invalid", contactPhone: "555-0100", notes: "SYNTHETIC operator note",
    },
    { organizationId, checklistId: c.id, sequence: 3, gateKey: "final_plat", label: "Final plat", status: "not_started", contactName: "SYNTHETIC surveyor" },
  ] as never);
  return c.id;
}

async function gateRow(checklistId: string, gateKey: string) {
  const { db } = await import("../../server/db");
  const { permitGates } = await import("@shared/schema");
  const { and, eq } = await import("drizzle-orm");
  const [g] = await db.select().from(permitGates).where(and(eq(permitGates.checklistId, checklistId), eq(permitGates.gateKey, gateKey)));
  return g;
}

async function gatesOf(organizationId: number) {
  const { db } = await import("../../server/db");
  const { permitGates } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return db.select().from(permitGates).where(eq(permitGates.organizationId, organizationId));
}

async function paxReceipts(organizationId: number) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    SELECT action, description, changes, metadata FROM activity_log
    WHERE organization_id = ${organizationId} AND agent_type = 'pax'`);
  return (r as unknown as { rows: Array<{ action: string; description: string; changes: any; metadata: Record<string, any> }> }).rows.filter(
    (x) => x.metadata?.tool === "record_permit_gate_status",
  );
}

const run = async (organizationId: number, args: Record<string, unknown>) => {
  const { executeTool } = await import("../../server/ai/tools");
  // The caller is the org's owner, who holds deal_write — the scope the
  // tool's intent declares, so the permission gate is exercised, not skipped.
  const ownerId = organizationId === orgA ? `${tag}-oa` : `${tag}-ob`;
  return executeTool("record_permit_gate_status", args, { id: organizationId, ownerId, isFounder: false } as never, {
    userId: ownerId,
    origin: "chat",
  } as never);
};

describe.runIf(realDbAvailable)("Pax records a permit gate's status — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, taxCertificates } = await import("@shared/schema");
    const [a] = await db.insert(organizations).values({ name: `${tag}-a`, slug: `${tag}-a`, ownerId: `${tag}-oa` } as never).returning();
    const [b] = await db.insert(organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-ob` } as never).returning();
    orgA = a.id;
    orgB = b.id;
    parcelA = await seedParcel(orgA, "a1");
    parcelTwin = await seedParcel(orgA, "a2");
    parcelHeld = await seedParcel(orgA, "a3");
    parcelB = await seedParcel(orgB, "b1");
    checklistA = await seedChecklist(orgA, parcelA);
    checklistTwin1 = await seedChecklist(orgA, parcelTwin);
    checklistTwin2 = await seedChecklist(orgA, parcelTwin);
    checklistHeld = await seedChecklist(orgA, parcelHeld);
    checklistB = await seedChecklist(orgB, parcelB);
    // A redeemable position (deadline far ahead) holds parcel a3.
    await db.insert(taxCertificates).values({
      organizationId: orgA, state: "TX", county: "Burnet", apn: `${tag}-a3`, saleType: "redeemable_deed", saleDate: "2024-06-01",
      purchaseAmountCents: 100_000, redemptionDeadline: "2099-06-01", deadlineSource: "operator_entered", status: "active", propertyId: parcelHeld,
    } as never);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgA) {
      for (const org of [orgA, orgB]) {
        await db.execute(sql`DELETE FROM permit_gates WHERE organization_id = ${org}`).catch(() => undefined);
        await db.execute(sql`DELETE FROM permit_checklists WHERE organization_id = ${org}`).catch(() => undefined);
        await db.execute(sql`DELETE FROM tax_certificates WHERE organization_id = ${org}`).catch(() => undefined);
        // The receipts this test caused hold an FK to the org without a cascade.
        await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${org}`).catch(() => undefined);
        await db.execute(sql`DELETE FROM activity_events WHERE organization_id = ${org}`).catch(() => undefined);
        await db.execute(sql`DELETE FROM properties WHERE organization_id = ${org}`).catch(() => undefined);
      }
      await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`);
    }
    await pool.end();
  });

  it("1. records the gate for this org, leaves a receipt, and get_permit_gates reads it back", async () => {
    E.approved.mockClear();
    const r = await run(orgA, {
      parcel_id: parcelA,
      gate_key: "preliminary_plat",
      status: "submitted",
      submitted_on: "2026-02-03",
      expected_return_on: "2026-03-17",
      fee_cents: 45_000,
      reference_number: "SYNTH-PP-0042",
    });
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect((r.data as any)?.pendingApproval).toBeUndefined();

    const g = await gateRow(checklistA, "preliminary_plat");
    expect(g).toMatchObject({
      organizationId: orgA,
      status: "submitted",
      submittedAt: "2026-02-03",
      expectedReturnAt: "2026-03-17",
      completedAt: null,
      feeCents: 45_000,
      referenceNumber: "SYNTH-PP-0042",
    });

    const receipts = await paxReceipts(orgA);
    expect(receipts).toHaveLength(1);
    expect(receipts[0].action).toBe("permit_gate_recorded");
    expect(receipts[0].description).toContain("Preliminary plat");
    expect(JSON.stringify(receipts[0].changes)).toContain("not_started");
    expect(JSON.stringify(receipts[0].changes)).toContain("submitted");

    const { paxGetPermitGates } = await import("../../server/ai/subdivisionTools");
    const read = await paxGetPermitGates(orgA, parcelA);
    expect(read.ok, JSON.stringify(read)).toBe(true);
    const gates = read.ok ? ((read.data.checklists as any[])[0].gates as any[]) : [];
    expect(gates.find((x) => x.gateKey === "preliminary_plat")).toMatchObject({
      status: "submitted", submittedAt: "2026-02-03", expectedReturnAt: "2026-03-17", feeCents: 45_000, referenceNumber: "SYNTH-PP-0042",
    });
    // A status other than approved fires no milestone.
    expect(E.approved).not.toHaveBeenCalled();
  });

  it("2. no contact details or notes are taken, and a field not given is left as it is", async () => {
    const r = await run(orgA, {
      parcel_id: parcelA,
      gate_key: "preliminary_plat",
      status: "in_review",
      contact_name: "Jane Roe",
      contact_email: "jane@example.invalid",
      contact_phone: "555-0199",
      notes: "Jane said it is fine",
    });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const g = await gateRow(checklistA, "preliminary_plat");
    expect(g).toMatchObject({
      status: "in_review",
      // The operator's own values, untouched.
      contactName: "SYNTHETIC planner",
      contactEmail: "planner@example.invalid",
      contactPhone: "555-0100",
      notes: "SYNTHETIC operator note",
      // Not given this time, so left exactly as recorded before.
      submittedAt: "2026-02-03",
      expectedReturnAt: "2026-03-17",
      feeCents: 45_000,
      referenceNumber: "SYNTH-PP-0042",
    });
    expect(JSON.stringify(r)).not.toContain("Jane");
    expect(JSON.stringify(r)).not.toContain("SYNTHETIC planner");
    expect(JSON.stringify(await paxReceipts(orgA))).not.toContain("Jane");
  });

  it("3. the approval milestone fires once, on a genuine transition, with the next gate, and no date is invented", async () => {
    E.approved.mockClear();
    const r = await run(orgA, { parcel_id: parcelA, gate_key: "preliminary_plat", status: "approved" });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const g = await gateRow(checklistA, "preliminary_plat");
    expect(g.status).toBe("approved");
    expect(g.completedAt).toBeNull();

    expect(E.approved).toHaveBeenCalledTimes(1);
    const [beforeStatus, row, ctx] = E.approved.mock.calls[0];
    expect(beforeStatus).toBe("in_review");
    expect(row).toMatchObject({ id: g.id, organizationId: orgA, status: "approved", label: "Preliminary plat" });
    expect(ctx).toEqual({
      propertyAddress: "a1 County Road 220",
      parentParcelId: parcelA,
      nextStage: "Final plat",
      nextVendor: "SYNTHETIC surveyor",
      nextStageDays: null,
    });

    // A repeat of the same status is not a transition.
    E.approved.mockClear();
    const again = await run(orgA, { parcel_id: parcelA, gate_key: "preliminary_plat", status: "approved", completed_on: "2026-04-01" });
    expect(again.success, JSON.stringify(again)).toBe(true);
    expect(E.approved).not.toHaveBeenCalled();
    expect((await gateRow(checklistA, "preliminary_plat")).completedAt).toBe("2026-04-01");
  });

  it("4. a gate key on two checklists needs the checklist id; a checklist on another parcel is not reachable", async () => {
    const before = await gatesOf(orgA);
    const ambiguous = await run(orgA, { parcel_id: parcelTwin, gate_key: "final_plat", status: "submitted" });
    expect(ambiguous.success).toBe(false);
    expect(JSON.stringify(ambiguous)).toContain("more than one checklist");
    expect(await gatesOf(orgA)).toEqual(before);

    const named = await run(orgA, { parcel_id: parcelTwin, gate_key: "final_plat", status: "submitted", checklist_id: checklistTwin2 });
    expect(named.success, JSON.stringify(named)).toBe(true);
    expect((await gateRow(checklistTwin2, "final_plat")).status).toBe("submitted");
    expect((await gateRow(checklistTwin1, "final_plat")).status).toBe("not_started");

    // parcel a1's own checklist, named against the twin parcel: not this parcel's gate.
    const crossed = await run(orgA, { parcel_id: parcelTwin, gate_key: "final_plat", status: "rejected", checklist_id: checklistA });
    expect(crossed.success).toBe(false);
    expect(JSON.stringify(crossed)).toContain(NOTHING);
    expect((await gateRow(checklistA, "final_plat")).status).toBe("not_started");
  });

  it("5. tenant isolation: another org's parcel or checklist is refused and nothing is written", async () => {
    const beforeB = await gatesOf(orgB);
    const foreignParcel = await run(orgA, { parcel_id: parcelB, gate_key: "preliminary_plat", status: "approved" });
    expect(foreignParcel.success).toBe(false);
    expect(JSON.stringify(foreignParcel)).toContain("No parcel with that id is in this account");

    const foreignChecklist = await run(orgA, { parcel_id: parcelA, gate_key: "final_plat", status: "approved", checklist_id: checklistB });
    expect(foreignChecklist.success).toBe(false);
    expect(JSON.stringify(foreignChecklist)).toContain(NOTHING);

    expect(await gatesOf(orgB)).toEqual(beforeB);
    expect(await paxReceipts(orgB)).toHaveLength(0);
  });

  it("6. a parcel a redeemable tax position still holds is refused, the gate left as it was", async () => {
    const before = await gateRow(checklistHeld, "preliminary_plat");
    const r = await run(orgA, { parcel_id: parcelHeld, gate_key: "preliminary_plat", status: "submitted", fee_cents: 1_000 });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toContain(NOTHING);
    expect(JSON.stringify(r)).toMatch(/waits until this parcel is marketable in Eighty Chains/);
    expect(await gateRow(checklistHeld, "preliminary_plat")).toEqual(before);
  });

  it("7. bad inputs are refused and write nothing", async () => {
    const before = await gatesOf(orgA);
    const receiptsBefore = (await paxReceipts(orgA)).length;
    const base = { parcel_id: parcelA, gate_key: "final_plat", status: "submitted" };
    for (const [args, words] of [
      [{ ...base, status: "filed_with_county" }, "status is one of"],
      [{ ...base, gate_key: "rezoning_hearing" }, "No gate with that key"],
      [{ ...base, gate_key: "" }, "named by its gate key"],
      [{ ...base, submitted_on: "2026-02-30" }, "real date"],
      [{ ...base, completed_on: "03/05/2026" }, "real date"],
      [{ ...base, fee_cents: -100 }, "whole number of cents"],
      [{ ...base, fee_cents: 125.5 }, "whole number of cents"],
      [{ ...base, reference_number: "R".repeat(121) }, "at most 120 characters"],
      [{ ...base, checklist_id: "not-a-checklist" }, "not a checklist id"],
      [{ ...base, parcel_id: "CR 220" }, "not a parcel id"],
    ] as Array<[Record<string, unknown>, string]>) {
      const r = await run(orgA, args);
      expect(r.success, JSON.stringify(args)).toBe(false);
      expect(JSON.stringify(r), JSON.stringify(args)).toContain(words);
    }
    expect(await gatesOf(orgA)).toEqual(before);
    expect((await paxReceipts(orgA)).length).toBe(receiptsBefore);
  });

  it("8. the tool is offered without contact or notes fields, on the gate's statuses, as a record write with its own receipt", async () => {
    const { toolDefinitions } = await import("../../server/ai/tools");
    const def = (toolDefinitions as Record<string, any>).record_permit_gate_status;
    expect(def?.parameters.required).toEqual(["parcel_id", "gate_key", "status"]);
    for (const field of ["contact_name", "contact_email", "contact_phone", "notes", "gate_id"]) {
      expect(Object.keys(def.parameters.properties)).not.toContain(field);
    }
    const { PERMIT_GATE_STATUSES } = await import("@shared/schema");
    expect(def.parameters.properties.status.enum).toEqual([...PERMIT_GATE_STATUSES]);
    const { CAPABILITY_ROWS } = await import("@shared/pax-capabilities");
    expect(CAPABILITY_ROWS.record_permit_gate_status).toMatchObject({ group: "changes_records", receipt: "own", scope: "deal_write", family: "subdivision" });
    const { INTENT_META } = await import("../../server/services/appIntents/intentScopes");
    expect((INTENT_META as Record<string, any>).record_permit_gate_status).toEqual({ door: "map", scope: "deal_write" });
  });
});
