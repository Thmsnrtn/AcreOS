/**
 * DEFECT-0265 (4) residue: two "Pay" clicks racing each other.
 *
 * Each card checkout route names its new session in the note's one-slot
 * `pendingCheckoutSessionId` and expires the session the slot named before,
 * because autopay can no longer see an older session once the slot moves on.
 * The route used to take "the session the slot named before" from the note it
 * had read EARLIER. Two clicks both read the same old session, so the earlier
 * of the two new sessions was never expired: it stayed payable for up to a
 * day, with no note naming it, as a second card payment for one installment.
 *
 * `swapCardCheckoutSlot` writes the slot and returns what it replaced in one
 * statement, with the note row locked. This drives it against a REAL Postgres
 * with a fixed interleaving. Click A's swap runs inside a transaction that
 * stays open, click B's swap starts and is seen still waiting on the row lock
 * well after an unblocked swap would have finished, and then A commits. B must
 * report A's session as the one it replaced.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("checkoutSlotSwap");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("swapCardCheckoutSlot: the write reports the session it actually replaced (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let swap: typeof import("../../server/services/borrower/cardCheckoutGuard").swapCardCheckoutSlot;
  let orgId = 0;
  let otherOrgId = 0;
  let noteId = 0;

  const slotOf = async (id: number): Promise<string | null> => {
    const { eq } = drizzle;
    const [row] = await db
      .select({ slot: schema.notes.pendingCheckoutSessionId })
      .from(schema.notes)
      .where(eq(schema.notes.id, id));
    return row?.slot ?? null;
  };

  const setSlot = async (value: string | null) => {
    const { eq } = drizzle;
    await db.update(schema.notes).set({ pendingCheckoutSessionId: value }).where(eq(schema.notes.id, noteId));
  };

  /**
   * How long click B is given to finish before it is judged to be waiting.
   * Unblocked, a swap on a local database finishes in milliseconds; a B that
   * has not settled after this long is waiting on A's row lock. (No query of
   * pg_stat_activity: a raw template over a system view is a template the
   * raw-SQL column gate cannot read.)
   */
  const WAIT_MS = 1500;

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ swapCardCheckoutSlot: swap } = await import("../../server/services/borrower/cardCheckoutGuard"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Slot ${suffix}`, slug: `slot-${suffix}`, ownerId: `slot-owner-${suffix}` })
      .returning();
    orgId = org.id;
    const [other] = await db
      .insert(schema.organizations)
      .values({ name: `Slot other ${suffix}`, slug: `slot-other-${suffix}`, ownerId: `slot-other-owner-${suffix}` })
      .returning();
    otherOrgId = other.id;
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" })
      .returning();
    const [note] = await db
      .insert(schema.notes)
      .values({
        organizationId: orgId,
        borrowerId: lead.id,
        originalPrincipal: "120000.00",
        currentBalance: "120000.00",
        interestRate: "6.00",
        termMonths: 360,
        monthlyPayment: "800.00",
        startDate: new Date("2026-02-01T12:00:00Z"),
        firstPaymentDate: new Date("2026-03-01T00:00:00Z"),
        nextPaymentDate: new Date("2026-03-01T00:00:00Z"),
        status: "active",
        atrExemptionCode: "legacy",
      } as any)
      .returning();
    noteId = note.id;
  }, 60_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq, inArray } = drizzle;
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgId, otherOrgId]));
  });

  it("returns the session it replaced and leaves the new one in the slot", async () => {
    await setSlot("cs_before");
    expect(await swap(noteId, orgId, "cs_after")).toBe("cs_before");
    expect(await slotOf(noteId)).toBe("cs_after");
    await setSlot(null);
    expect(await swap(noteId, orgId, "cs_first")).toBeNull();
    expect(await slotOf(noteId)).toBe("cs_first");
  });

  it("two racing clicks: the second waits for the first, then reports the FIRST's session as replaced", async () => {
    await setSlot("cs_orig");
    let releaseA!: () => void;
    const aMayCommit = new Promise<void>((r) => { releaseA = r; });
    let aReplaced: string | null | undefined;

    const clickA = db.transaction(async (tx: any) => {
      aReplaced = await swap(noteId, orgId, "cs_a", tx);
      await aMayCommit; // hold the row lock until click B is seen waiting
    });
    // Start B only after A has taken the lock, so the order is fixed.
    while (aReplaced === undefined) await new Promise((r) => setTimeout(r, 10));
    let bSettled = false;
    const clickB = swap(noteId, orgId, "cs_b").finally(() => {
      bSettled = true;
    });
    await new Promise((r) => setTimeout(r, WAIT_MS));
    // B is waiting on A's lock. Without it, B would have read cs_orig (A not
    // yet committed) and finished by now.
    const bWaited = !bSettled;
    releaseA();
    await clickA;
    const bReplaced = await clickB;

    expect(bWaited).toBe(true);
    expect(aReplaced).toBe("cs_orig");
    // The defect: B also reported cs_orig, so nobody expired cs_a.
    expect(bReplaced).toBe("cs_a");
    expect(await slotOf(noteId)).toBe("cs_b");
  }, 30_000);

  it("is scoped to the org: another org's id writes nothing and reports nothing", async () => {
    await setSlot("cs_mine");
    expect(await swap(noteId, otherOrgId, "cs_intruder")).toBeNull();
    expect(await slotOf(noteId)).toBe("cs_mine");
  });

  it("a note that does not exist reports nothing", async () => {
    expect(await swap(2_000_000_000, orgId, "cs_nowhere")).toBeNull();
  });
});
