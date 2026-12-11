/**
 * DEFECT-0171 — the weekly digest email counts the WHOLE book, not the
 * newest 5000 rows.
 *
 * generateWeeklyDigest summed storage.getLeads / getNotes / getPayments, each
 * capped at 5000 rows newest first, and mailed the result as the org's week.
 * Past the cap the oldest rows were never counted — and the oldest leads are
 * the cold ones, the oldest notes the delinquent ones.
 *
 * This seeds 5000 fresh rows of each in front of a handful of OLDER ones the
 * digest must count, proves the capped getters really drop them, and reads
 * every figure back through generateWeeklyDigest itself. Every expected
 * number is counted by hand from the seed below.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("weeklyDigestReadsWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;
const DAY = 24 * 60 * 60 * 1000;

describeReal("the weekly digest reads the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  const t0 = Date.now();

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Digest book ${suffix}`, slug: `digest-book-${suffix}`, ownerId: `digest-book-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const old = new Date("2020-01-15T12:00:00Z");
    const lead = (v: Record<string, unknown>) =>
      db.insert(schema.leads).values({ organizationId: orgId, firstName: "Old", lastName: "Lead", status: "new", ...v }).returning();

    // OLD leads, long before the fresh 5000: three cold, one with no stage
    // and one with an empty stage (both "new"), one soft-deleted cold.
    const [borrower] = await lead({ createdAt: old, status: "closed" });
    // The three cold ones were re-scored this week.
    for (let i = 0; i < 3; i++) await lead({ createdAt: old, nurturingStage: "cold", lastScoreAt: new Date(t0 - 1 * DAY) });
    await lead({ createdAt: old, nurturingStage: "" });
    await lead({ createdAt: old, nurturingStage: "cold", lastScoreAt: new Date(t0 - 1 * DAY), deletedAt: new Date() });
    // This WEEK, but older than every fresh lead: two from mail, one with no
    // source ("unknown"), one soft-deleted from mail (not counted).
    for (let i = 0; i < 2; i++) await lead({ createdAt: new Date(t0 - 3 * DAY), nurturingStage: "hot", source: "mail" });
    await lead({ createdAt: new Date(t0 - 2 * DAY), nurturingStage: "hot" });
    await lead({ createdAt: new Date(t0 - 2 * DAY), nurturingStage: "hot", source: "mail", deletedAt: new Date() });

    const noteBase = {
      organizationId: orgId,
      borrowerId: borrower.id,
      originalPrincipal: "1000.00",
      interestRate: "6.00",
      termMonths: 120,
      monthlyPayment: "100.00",
      startDate: old,
      firstPaymentDate: new Date("2020-02-15T12:00:00Z"),
      atrExemptionCode: "legacy",
      status: "active",
    };
    // OLD delinquent notes: $1,000.00 + $250.50 + $40.25 at risk.
    const oldNoteIds: number[] = [];
    for (const [balance, days] of [["1000.00", 3], ["250.50", 45], ["40.25", 1]] as const) {
      const [n] = await db
        .insert(schema.notes)
        .values({ ...noteBase, currentBalance: balance, daysDelinquent: days, createdAt: old } as any)
        .returning();
      oldNoteIds.push(n.id);
    }

    // 5000 FRESH rows of each, newer than everything above.
    const at = (g: number) => new Date(t0 - 60 * 60 * 1000 + g);
    const fresh: number[] = [];
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, status: "new", nurturingStage: "warm", source: "web", createdAt: at(g) })),
      );
      const ns = await db
        .insert(schema.notes)
        .values(gs.map((g) => ({ ...noteBase, currentBalance: "500.00", daysDelinquent: 0, createdAt: at(g) })) as any)
        .returning({ id: schema.notes.id });
      fresh.push(...ns.map((n: { id: number }) => n.id));
    }
    // Payments: 5000 today ($1.00 each), three earlier this week on an old
    // note ($100.00 each, older than every fresh one), one a month ago (out).
    const pay = (noteId: number, amount: string, paymentDate: Date) => ({
      organizationId: orgId,
      noteId,
      amount,
      principalAmount: amount,
      interestAmount: "0.00",
      paymentDate,
      dueDate: paymentDate,
      status: "completed",
    });
    for (let start = 0; start < FRESH; start += 1000) {
      await db.insert(schema.payments).values(fresh.slice(start, start + 1000).map((id, k) => pay(id, "1.00", at(start + k + 1))));
    }
    for (let i = 0; i < 3; i++) await db.insert(schema.payments).values(pay(oldNoteIds[0], "100.00", new Date(t0 - (3 + i) * DAY)));
    await db.insert(schema.payments).values(pay(oldNoteIds[0], "999.00", new Date(t0 - 30 * DAY)));
  }, 180_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 120_000);

  it("the capped getters really do drop the older rows (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    expect(leads.every((l: { source: string | null }) => l.source === "web")).toBe(true);
    const notes = await storage.getNotes(orgId);
    expect(notes).toHaveLength(5000);
    expect(notes.every((n: { daysDelinquent: number | null }) => (n.daysDelinquent ?? 0) === 0)).toBe(true);
    const payments = await storage.getPayments(orgId);
    expect(payments).toHaveLength(5000);
    expect(payments.every((p: { amount: string }) => p.amount === "1.00")).toBe(true);
  }, 60_000);

  it("the digest counts every live lead, note and payment", async () => {
    const { digestService } = await import("../../server/services/digest");
    const d = await digestService.generateWeeklyDigest(orgId);

    // New this week: 5000 fresh + 2 mail + 1 unknown (the deleted one is not).
    expect(d.leads.new).toBe(5003);
    // Segments over every live lead: 5000 warm, 3 cold, 3 hot, and "new" for
    // the closed borrower (no stage) and the empty-stage lead.
    expect(d.leads.bySegment).toEqual({ warm: 5000, cold: 3, hot: 3, new: 2 });
    // Scored this week: the three old cold leads (not the deleted one).
    expect(d.agents.leadsProcessed).toBe(3);
    // Sources among the new leads, most first.
    expect(d.leads.topSources).toEqual([
      { source: "web", count: 5000 },
      { source: "mail", count: 2 },
      { source: "unknown", count: 1 },
    ]);

    // The three old delinquent notes: 1000.00 + 250.50 + 40.25.
    expect(d.finance.delinquentNotes).toBe(3);
    expect(d.finance.atRiskAmount).toBeCloseTo(1290.75, 2);
    // Payments this week: 5000 × $1.00 + 3 × $100.00; the month-old one is out.
    expect(d.finance.paymentsReceived).toBe(5003);
    expect(d.finance.totalCollected).toBeCloseTo(5300, 2);
  }, 60_000);

  it("a tie between sources goes to the one with the newer lead", async () => {
    const { weeklyDigestFigures } = await import("../../server/storage/weeklyDigestFigures");
    // Two "referral" leads after the mail pair, and newer than both: now
    // mail and referral tie on 2, and referral's newest lead is the newer.
    const rows = [0, 1].map(() => ({ organizationId: orgId, firstName: "Ref", lastName: "Lead", status: "new", source: "referral", createdAt: new Date(t0 - 1 * DAY) }));
    await db.insert(schema.leads).values(rows);
    const f = await weeklyDigestFigures(orgId, new Date(t0 - 7 * DAY));
    expect(f.topSources.map((s) => s.source)).toEqual(["web", "referral", "mail", "unknown"]);
  }, 60_000);

  it("another org's rows are not counted", async () => {
    const { weeklyDigestFigures } = await import("../../server/storage/weeklyDigestFigures");
    const f = await weeklyDigestFigures(orgId + 1_000_000, new Date(t0 - 7 * DAY));
    expect(f).toEqual({
      newLeads: 0,
      leadsScored: 0,
      bySegment: {},
      topSources: [],
      delinquentNotes: 0,
      atRiskAmount: 0,
      paymentsReceived: 0,
      totalCollected: 0,
    });
  }, 60_000);
});
