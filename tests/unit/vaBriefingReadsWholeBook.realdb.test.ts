/**
 * DEFECT-0171 — the VA daily briefing states the WHOLE book, not the newest
 * 5000 rows of each list.
 *
 * generateBriefing counted and summed getLeads / getProperties / getNotes,
 * each capped at 5000 rows newest first, and handed the result to the model
 * as the org's book. Past the cap every figure was the newest slice, and the
 * rows it dropped were the oldest — here, every overdue note. It also stored
 * `paymentsReceived: 0` and `campaignsActive: 0` as measurements.
 *
 * This seeds 5000 fresh rows of each in front of a handful of OLD ones,
 * proves each capped getter drops the old ones, and drives generateBriefing
 * itself with the model call stubbed, reading back the prompt it sent and the
 * metrics it stored. Every expected number is counted by hand from the seed.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

const H = vi.hoisted(() => ({ prompts: [] as string[] }));
vi.mock("../../server/services/aiSpendGuard", () => ({
  assertAiSpendAllowed: async () => undefined,
  meteredChatCompletion: async (_client: unknown, params: { messages: Array<{ role: string; content: string }> }) => {
    H.prompts.push(params.messages.find((m) => m.role === "user")?.content ?? "");
    return { choices: [{ message: { content: "# Briefing\nSummary line.\n## Today\nDo the thing." } }] };
  },
}));

useRealDb("vaBriefingReadsWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describeReal("the VA daily briefing reads the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  const t0 = Date.now();
  const oldNoteIds: number[] = [];
  const priorKey = process.env.AI_INTEGRATIONS_OPENAI_API_KEY;

  beforeAll(async () => {
    // The lazy client is constructed but never called: the model call is stubbed above.
    process.env.AI_INTEGRATIONS_OPENAI_API_KEY ??= "test-key-not-used";
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `VA book ${suffix}`, slug: `va-book-${suffix}`, ownerId: `va-book-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const old = new Date("2020-01-15T12:00:00Z");
    // OLD leads: two "new", one "closed", one "dead", one soft-deleted "new".
    const lead = (v: Record<string, unknown>) =>
      db.insert(schema.leads).values({ organizationId: orgId, firstName: "Old", lastName: "Lead", type: "seller", createdAt: old, ...v });
    for (const status of ["new", "new", "closed", "dead"]) await lead({ status });
    await lead({ status: "new", deletedAt: new Date() });

    // OLD properties: two owned, one listed, one under contract, one deleted.
    const prop = (status: string) =>
      db.insert(schema.properties).values({ organizationId: orgId, apn: `VB-${suffix}-${Math.random()}`, county: "Test", state: "TX", sizeAcres: "1", status, createdAt: old } as any);
    for (const status of ["owned", "owned", "listed", "under_contract", "deleted"]) await prop(status);

    // OLD serviced notes: two active and overdue ($100/mo), one active and
    // not yet due ($100/mo), one defaulted and overdue ($50/mo — not active).
    const noteBase = {
      organizationId: orgId,
      interestRate: "6.00",
      termMonths: 120,
      startDate: old,
      firstPaymentDate: new Date("2020-02-15T12:00:00Z"),
      atrExemptionCode: "legacy",
      originalPrincipal: "1200",
      currentBalance: "1000",
      createdAt: old,
    };
    const future = new Date(t0 + 20 * DAY);
    const overdue = new Date("2020-03-15T12:00:00Z");
    for (const [status, monthlyPayment, nextPaymentDate] of [
      ["active", "100", overdue],
      ["active", "100", overdue],
      ["active", "100", future],
      ["defaulted", "50", overdue],
    ] as const) {
      const [n] = await db.insert(schema.notes).values({ ...noteBase, status, monthlyPayment, nextPaymentDate } as any).returning();
      oldNoteIds.push(n.id);
    }

    // Payments: one completed an hour ago (counted), one completed two days
    // ago (outside the day), one pending an hour ago (not received).
    const pay = (status: string, paymentDate: Date) => ({
      organizationId: orgId,
      noteId: oldNoteIds[0],
      amount: "100.00",
      principalAmount: "100.00",
      interestAmount: "0.00",
      paymentDate,
      dueDate: paymentDate,
      status,
    });
    await db.insert(schema.payments).values([pay("completed", new Date(t0 - HOUR)), pay("completed", new Date(t0 - 2 * DAY)), pay("pending", new Date(t0 - HOUR))]);

    // Campaigns: one active, one draft.
    await db.insert(schema.campaigns).values([
      { organizationId: orgId, name: `VB active ${suffix}`, type: "direct_mail", status: "active" },
      { organizationId: orgId, name: `VB draft ${suffix}`, type: "direct_mail", status: "draft" },
    ]);

    // 5000 FRESH rows of each, created in the last hour, newer than all of
    // the above: "contacted" leads, prospect parcels, $1/mo active notes not
    // yet due.
    const at = (g: number) => new Date(t0 - HOUR + g);
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, type: "seller", status: "contacted", createdAt: at(g) })),
      );
      await db.insert(schema.properties).values(
        gs.map((g) => ({ organizationId: orgId, apn: `VB-${suffix}-F${g}`, county: "Test", state: "TX", sizeAcres: "1", status: "prospect", createdAt: at(g) })) as any,
      );
      await db.insert(schema.notes).values(
        gs.map((g) => ({ ...noteBase, status: "active", originalPrincipal: "10", currentBalance: "10", monthlyPayment: "1", nextPaymentDate: future, createdAt: at(g) })) as any,
      );
    }
  }, 240_000);

  afterAll(async () => {
    if (priorKey === undefined) delete process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.vaBriefings).where(eq(schema.vaBriefings.organizationId, orgId));
    await db.delete(schema.campaigns).where(eq(schema.campaigns.organizationId, orgId));
    await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.properties).where(eq(schema.properties.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 120_000);

  it("the capped getters really do drop the old rows (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    expect(leads.every((l: { firstName: string }) => l.firstName === "Fresh")).toBe(true);
    const props = await storage.getProperties(orgId);
    expect(props).toHaveLength(5000);
    expect(props.every((p: { status: string }) => p.status === "prospect")).toBe(true);
    const notes = await storage.getNotes(orgId);
    expect(notes).toHaveLength(5000);
    expect(notes.map((n: { id: number }) => n.id)).not.toContain(oldNoteIds[0]);
  }, 60_000);

  it("generateBriefing states every lead, parcel and note, and measures its stored metrics", async () => {
    const { vaAgentService } = await import("../../server/ai/vaService");
    H.prompts.length = 0;
    const briefing = await vaAgentService.generateBriefing(orgId);
    expect(H.prompts).toHaveLength(1);
    const prompt = H.prompts[0];

    // Leads: 5000 fresh "contacted" (all in the last day) + two "new", one
    // "closed", one "dead"; the soft-deleted one is not counted.
    expect(prompt).toContain("NEW LEADS (24h): 5000\n");
    expect(prompt).toContain("TOTAL ACTIVE LEADS: 5002\n");
    const byStatus = Object.fromEntries(
      [...prompt.matchAll(/^- (\w+): (\d+)$/gm)].map((m) => [m[1], Number(m[2])]),
    );
    expect(byStatus).toEqual({ contacted: 5000, new: 2, closed: 1, dead: 1 });

    // Parcels: two owned, one listed, one under contract; the deleted one is not counted.
    expect(prompt).toContain("ACTIVE DEALS: 1\n");
    expect(prompt).toContain("PROPERTIES OWNED: 2\n");
    expect(prompt).toContain("LISTED FOR SALE: 1\n");

    // Notes: 5000 fresh active at $1 + three old active at $100; the two
    // overdue ones are old, and the defaulted one is not active.
    expect(prompt).toContain("ACTIVE NOTES: 5003\n");
    expect(prompt).toContain("MONTHLY CASHFLOW: $5300.00\n");
    expect(prompt).toContain("OVERDUE PAYMENTS: 2\n");

    expect(briefing.metrics).toEqual({
      newLeads: 5000,
      activeDeals: 1,
      paymentsReceived: 1,
      overduePayments: 2,
      pendingActions: 0,
      campaignsActive: 1,
    });
  }, 60_000);

  it("another org's rows are not counted", async () => {
    const { vaBriefingFigures } = await import("../../server/storage/vaBriefingFigures");
    const b = await vaBriefingFigures(orgId + 1_000_000, new Date(t0));
    expect(b).toEqual({
      newLeads: 0,
      activeLeads: 0,
      leadsByStatus: {},
      activeDeals: 0,
      propertiesOwned: 0,
      propertiesListed: 0,
      activeNoteCount: 0,
      monthlyCashflow: 0,
      overduePayments: 0,
      paymentsReceived: 0,
      campaignsActive: 0,
    });
  }, 60_000);
});
