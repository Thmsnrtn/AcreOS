/**
 * Pax records a short-term-rental stay (ledger item short_term_rental(c), the
 * record change), against a REAL database built from this repository.
 *
 * Until now Pax could read an STR property's stays, occupancy and underwriting
 * call (get_str_stays, get_str_performance, get_str_underwriting_decision) but
 * could not record a stay: only the Bookings tab
 * (POST /api/properties/:propertyId/reservations) and the operator's own CSV
 * import wrote the reservations ledger. record_str_stay makes the same write
 * under the same rules, minus the guest's name. Every claim is read back from
 * the real table and the real reads:
 *
 *   1. through executeTool, the stay lands for THIS org as booked, its nights
 *      derived from the dates, an amount not given left null (never 0), a
 *      "What Pax did" receipt written, and get_str_stays reads it back;
 *   2. no guest PII is stored: a guest_name or notes argument is ignored;
 *   3. no double count: a stay already recorded on the Bookings tab WITH a
 *      guest name (same dates and channel) refuses the nameless Pax record; a
 *      cancelled one does not block, and another channel is another stay;
 *   4. tenant isolation and unit placement: another org's property, another
 *      org's unit, or a unit on another of this org's properties is refused;
 *      the right unit on the right property is accepted;
 *   5. refuse-not-fabricate: an impossible day, a check-out not after the
 *      check-in, an unknown channel or status, and a fractional or negative
 *      amount are each refused and write nothing;
 *   6. the tool is offered to the model without a guest-name field, its enums
 *      are the ledger's own, and it is classified as a record write with its
 *      own receipt.
 *
 * Every run uses its own synthetic orgs (tagged, random) — no real customer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxRecordStrStay.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `rss-${Math.random().toString(36).slice(2, 10)}`;
let orgA = 0;
let orgB = 0;
let propA = 0;
let propA2 = 0;
let propB = 0;
let unitA2 = "";
let unitB = "";

const NOTHING = "Nothing was recorded on the Bookings ledger";

async function seedProperty(organizationId: number, label: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
    VALUES (${organizationId}, ${`${tag}-${label}`}, 'Barnstable', 'MA', '0.2', 'prospect', ${`${label} Shore Rd`}) RETURNING id`);
  return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
}

async function seedUnit(organizationId: number, propertyId: number, label: string): Promise<string> {
  const { db } = await import("../../server/db");
  const { rentalUnits } = await import("@shared/schema");
  const [u] = await db.insert(rentalUnits).values({ organizationId, propertyId, label, marketRentCents: 150_000 } as never).returning();
  return u.id;
}

async function stayRows(organizationId: number) {
  const { db } = await import("../../server/db");
  const { reservations } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return db.select().from(reservations).where(eq(reservations.organizationId, organizationId));
}

async function paxReceipts(organizationId: number) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    SELECT metadata FROM activity_log
    WHERE organization_id = ${organizationId} AND agent_type = 'pax'`);
  return (r as unknown as { rows: Array<{ metadata: Record<string, unknown> }> }).rows;
}

const run = async (organizationId: number, args: Record<string, unknown>) => {
  const { executeTool } = await import("../../server/ai/tools");
  // The caller is the org's owner, who holds financial_write — the scope the
  // tool's intent declares, so the permission gate is exercised, not skipped.
  const ownerId = organizationId === orgA ? `${tag}-oa` : `${tag}-ob`;
  return executeTool("record_str_stay", args, { id: organizationId, ownerId, isFounder: false } as never, {
    userId: ownerId,
    origin: "chat",
  } as never);
};

describe.runIf(realDbAvailable)("Pax records a short-term-rental stay — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [a] = await db.insert(organizations).values({ name: `${tag}-a`, slug: `${tag}-a`, ownerId: `${tag}-oa` } as never).returning();
    const [b] = await db.insert(organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-ob` } as never).returning();
    orgA = a.id;
    orgB = b.id;
    propA = await seedProperty(orgA, "a1");
    propA2 = await seedProperty(orgA, "a2");
    propB = await seedProperty(orgB, "b1");
    unitA2 = await seedUnit(orgA, propA2, "2A");
    unitB = await seedUnit(orgB, propB, "9B");
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgA) {
      // The receipts this test caused hold an FK to the org without a cascade.
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id IN (${orgA}, ${orgB})`);
      await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`);
    }
    await pool.end();
  });

  it("1. records the stay for this org, leaves a receipt, and get_str_stays reads it back", async () => {
    const r = await run(orgA, {
      property_id: propA,
      check_in: "2026-03-06",
      check_out: "2026-03-09",
      channel: "airbnb",
      gross_booking_cents: 64_000,
      payout_cents: 55_000,
    });
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect((r.data as any)?.pendingApproval).toBeUndefined();

    const rows = await stayRows(orgA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      propertyId: propA,
      unitId: null,
      channel: "airbnb",
      checkIn: "2026-03-06",
      checkOut: "2026-03-09",
      nights: 3,
      status: "booked",
      grossBookingCents: 64_000,
      payoutCents: 55_000,
      // Not given, so not recorded — never a fabricated 0.
      cleaningFeeCents: null,
      channelFeeCents: null,
      taxesCents: null,
    });

    const receipts = (await paxReceipts(orgA)).filter((x) => x.metadata?.tool === "record_str_stay");
    expect(receipts).toHaveLength(1);

    const { paxGetStrStays } = await import("../../server/ai/strTools");
    const read = await paxGetStrStays(orgA, { property_id: propA });
    expect(read.ok, JSON.stringify(read)).toBe(true);
    const stays = (read.ok ? (read.data.stays as any[]) : []);
    expect(stays).toHaveLength(1);
    expect(stays[0]).toMatchObject({ stayId: rows[0].id, nights: 3, grossBookingCents: 64_000, cleaningFeeCents: null });
  });

  it("2. no guest PII is stored: a guest name or notes argument is ignored", async () => {
    const r = await run(orgA, {
      property_id: propA,
      check_in: "2026-04-10",
      check_out: "2026-04-12",
      channel: "direct",
      guest_name: "Jane Roe",
      notes: "Jane's phone is in the thread",
    });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const row = (await stayRows(orgA)).find((x) => x.checkIn === "2026-04-10");
    expect(row?.guestName).toBeNull();
    expect(row?.notes).toBeNull();
    expect(JSON.stringify(r)).not.toContain("Jane");
    const receipts = (await paxReceipts(orgA)).filter((x) => x.metadata?.tool === "record_str_stay");
    expect(JSON.stringify(receipts)).not.toContain("Jane");
  });

  it("3. no double count: a stay already on the Bookings tab with a guest name refuses the nameless record", async () => {
    const { db } = await import("../../server/db");
    const { reservations } = await import("@shared/schema");
    // As the Bookings form records it: a guest name, no unit.
    await db.insert(reservations).values({
      organizationId: orgA, propertyId: propA, guestName: "A. Guest", channel: "vrbo",
      checkIn: "2026-05-01", checkOut: "2026-05-04", nights: 3, status: "booked",
    } as never);
    await db.insert(reservations).values({
      organizationId: orgA, propertyId: propA, guestName: "B. Guest", channel: "vrbo",
      checkIn: "2026-06-01", checkOut: "2026-06-03", nights: 2, status: "cancelled",
    } as never);
    const before = (await stayRows(orgA)).length;

    const dup = await run(orgA, { property_id: propA, check_in: "2026-05-01", check_out: "2026-05-04", channel: "vrbo" });
    expect(dup.success).toBe(false);
    expect(dup.requiredScope, "refused by the tool, not the permission gate").toBeUndefined();
    expect(dup.refusal?.what, JSON.stringify(dup)).toBe(NOTHING);
    expect((await stayRows(orgA)).length).toBe(before);

    // A cancelled stay does not block re-recording; another channel is another stay.
    const reRecorded = await run(orgA, { property_id: propA, check_in: "2026-06-01", check_out: "2026-06-03", channel: "vrbo" });
    expect(reRecorded.success, JSON.stringify(reRecorded)).toBe(true);
    const otherChannel = await run(orgA, { property_id: propA, check_in: "2026-05-01", check_out: "2026-05-04", channel: "booking" });
    expect(otherChannel.success, JSON.stringify(otherChannel)).toBe(true);
    expect((await stayRows(orgA)).length).toBe(before + 2);
  });

  it("4. tenant isolation and unit placement: every cross write is refused and writes nothing", async () => {
    const before = (await stayRows(orgA)).length;
    const beforeB = (await stayRows(orgB)).length;
    const base = { check_in: "2026-07-01", check_out: "2026-07-03" };

    const cross = await run(orgA, { property_id: propB, ...base });
    expect(cross.success).toBe(false);
    expect(cross.requiredScope, "refused by the tool, not the permission gate").toBeUndefined();
    expect(cross.refusal?.what).toBe("No property with that number is in this account");

    const crossUnit = await run(orgA, { property_id: propA, unit_id: unitB, ...base });
    expect(crossUnit.success).toBe(false);
    expect(crossUnit.refusal?.what).toBe(NOTHING);

    const wrongBuilding = await run(orgA, { property_id: propA, unit_id: unitA2, ...base });
    expect(wrongBuilding.success).toBe(false);
    expect(wrongBuilding.refusal?.what).toBe(NOTHING);

    expect((await stayRows(orgA)).length).toBe(before);
    expect((await stayRows(orgB)).length).toBe(beforeB);

    const ok = await run(orgA, { property_id: propA2, unit_id: unitA2, ...base });
    expect(ok.success, JSON.stringify(ok)).toBe(true);
    expect((await stayRows(orgA)).find((x) => x.unitId === unitA2)?.propertyId).toBe(propA2);
  });

  it("5. refuse, don't fabricate: bad dates, channel, status or amount writes nothing", async () => {
    const before = (await stayRows(orgA)).length;
    for (const bad of [
      // Feb 30 would roll over to Mar 2 if parsed loosely; with Mar 5 it would be a 3-night stay.
      { check_in: "2026-02-30", check_out: "2026-03-05" },
      { check_in: "2026-08-05", check_out: "2026-08-05" },
      { check_in: "2026-08-05", check_out: "2026-08-02" },
      { check_in: "2026-08-05" },
      { check_in: "2026-08-05", check_out: "2026-08-07", channel: "expedia_sync" },
      { check_in: "2026-08-05", check_out: "2026-08-07", status: "no_show" },
      { check_in: "2026-08-05", check_out: "2026-08-07", gross_booking_cents: 10.5 },
      { check_in: "2026-08-05", check_out: "2026-08-07", cleaning_fee_cents: -1 },
    ]) {
      const r = await run(orgA, { property_id: propA, ...bad });
      expect(r.success, JSON.stringify(bad)).toBe(false);
      expect(r.requiredScope, "refused by the tool, not the permission gate").toBeUndefined();
      expect(r.refusal?.what, JSON.stringify(r)).toBe(NOTHING);
    }
    expect((await stayRows(orgA)).length).toBe(before);
  });

  it("6. the tool is offered without a guest-name field, on the ledger's enums, as a record write with its own receipt", async () => {
    const { toolDefinitions } = await import("../../server/ai/tools");
    const def = (toolDefinitions as Record<string, any>).record_str_stay;
    expect(def?.parameters.required).toEqual(["property_id", "check_in", "check_out"]);
    expect(Object.keys(def.parameters.properties)).not.toContain("guest_name");
    expect(Object.keys(def.parameters.properties)).not.toContain("notes");
    const { RESERVATION_CHANNELS, RESERVATION_STATUSES } = await import("@shared/constants/rental");
    expect(def.parameters.properties.channel.enum).toEqual([...RESERVATION_CHANNELS]);
    expect(def.parameters.properties.status.enum).toEqual([...RESERVATION_STATUSES]);
    const { CAPABILITY_ROWS } = await import("@shared/pax-capabilities");
    expect(CAPABILITY_ROWS.record_str_stay).toMatchObject({ group: "changes_records", receipt: "own", scope: "financial_write", family: "str" });
  });
});
