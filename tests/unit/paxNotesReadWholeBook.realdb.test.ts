/**
 * DEFECT-0171 — Pax's notes book reads the WHOLE book, and finds each
 * borrower's contact on the borrower's own lead, on both dispatch switches.
 *
 * `get_notes` (chat) and `get_notes_book` (support) took the serviced notes
 * from the capped list (the newest 5000) and resolved each borrower against
 * the capped LEAD list. A borrower is usually one of the org's oldest leads,
 * so past 5000 newer leads every such note answered "no borrower contact"
 * although the linked lead held a name, an email and a phone.
 *
 * Seeds an OLD borrower lead and an OLD note on it behind 5000 fresh leads
 * and 5000 fresh notes, and drives both real tool cases.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxNotesReadWholeBook");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;

describeReal("Pax's notes book reads the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let org: any;
  let otherOrgId = 0;
  const id: Record<string, number> = {};

  const noteValues = (orgId: number, borrowerId: number | null, createdAt: Date, extra: Record<string, unknown> = {}) => ({
    organizationId: orgId,
    borrowerId,
    originalPrincipal: "24000",
    currentBalance: "24000",
    interestRate: "9.5",
    termMonths: 24,
    monthlyPayment: "1102.50",
    startDate: new Date("2020-01-10T00:00:00Z"),
    firstPaymentDate: new Date("2020-02-10T00:00:00Z"),
    atrExemptionCode: "legacy",
    status: "active",
    createdAt,
    ...extra,
  });

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Pax notes ${tag} ${suffix}`, slug: `pax-notes-${tag}-${suffix}`, ownerId: `pax-notes-${tag}-${suffix}` })
          .returning()
      )[0];
    org = await newOrg("a");
    otherOrgId = (await newOrg("b")).id;

    const old = new Date(Date.UTC(2020, 0, 2));
    const lead = async (key: string, orgId: number, extra: Record<string, unknown> = {}) => {
      const [l] = await db
        .insert(schema.leads)
        .values({ organizationId: orgId, firstName: "Old", lastName: key, email: `${key}-${suffix}@example.test`, phone: "555-0100", type: "seller", status: "new", createdAt: old, ...extra })
        .returning();
      id[key] = l.id;
    };
    await lead("borrower", org.id);
    await lead("deletedBorrower", org.id, { deletedAt: new Date() });
    await lead("foreignBorrower", otherOrgId);

    const note = async (key: string, borrowerId: number) => {
      const [n] = await db.insert(schema.notes).values(noteValues(org.id, borrowerId, old) as never).returning();
      id[key] = n.id;
    };
    await note("noteOnBorrower", id.borrower);
    await note("noteOnDeleted", id.deletedBorrower);
    await note("noteOnForeign", id.foreignBorrower);

    // 5000 FRESH leads and 5000 FRESH notes (no borrower), newer than all of the above.
    const t0 = Date.now() - 60 * 60 * 1000;
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: org.id, firstName: "Fresh", lastName: `Lead${g}`, type: "seller", status: "new", createdAt: new Date(t0 + g) })),
      );
      await db.insert(schema.notes).values(gs.map((g) => noteValues(org.id, null, new Date(t0 + g)) as never));
    }
  }, 300_000);

  afterAll(async () => {
    if (!db || !org) return;
    const { inArray } = drizzle;
    const orgs = [org.id, otherOrgId];
    await db.delete(schema.notes).where(inArray(schema.notes.organizationId, orgs));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 120_000);

  it("the capped lists really do drop the old borrower and the old notes (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(org.id);
    expect(leads).toHaveLength(5000);
    expect(leads.some((l: { id: number }) => l.id === id.borrower)).toBe(false);
    const notes = await storage.getNotes(org.id);
    expect(notes).toHaveLength(5000);
    expect(notes.some((n: { id: number }) => n.id === id.noteOnBorrower)).toBe(false);
  }, 60_000);

  it("borrowerLeadsById reads every chunk: a borrower past the first 1000 ids still resolves", async () => {
    // Both switches resolve borrowers through this reader, which asks for at
    // most 1000 ids per query. With only three borrowers on the notes above,
    // a reader that stopped after the first chunk would pass every other test
    // here, so ask for 2500 live leads with the old borrower LAST.
    const { and, eq } = drizzle;
    const fresh = (await db
      .select({ id: schema.leads.id })
      .from(schema.leads)
      .where(and(eq(schema.leads.organizationId, org.id), eq(schema.leads.firstName, "Fresh")))
      .limit(2500)) as Array<{ id: number }>;
    expect(fresh).toHaveLength(2500);
    const ids = [...fresh.map((r) => r.id), id.borrower];
    const { borrowerLeadsById } = await import("../../server/storage/paxNotesBook");
    const got = await borrowerLeadsById(org.id, ids);
    expect(got.size).toBe(2501);
    expect(got.get(id.borrower)?.email).toBe(`borrower-${suffix}@example.test`);
  }, 60_000);

  const SWITCHES = [
    { name: "chat", run: async (args: Record<string, unknown>) => (await import("../../server/ai/tools")).executeTool("get_notes", args, org, { origin: "chat" } as never) },
    { name: "support", run: async (args: Record<string, unknown>) => (await import("../../server/ai/supportAgent")).executeSupportTool("get_notes_book", args, org) },
  ];

  for (const sw of SWITCHES) {
    describe(`${sw.name} switch`, () => {
      it("lists the whole serviced book, newest first, and counts all of it", async () => {
        const r: any = await sw.run({});
        expect(r.success).toBe(true);
        const serviced = r.data.serviced as Array<{ id: number }>;
        expect(serviced).toHaveLength(FRESH + 3);
        // The three old notes are the oldest; the newest fresh note is first.
        expect(serviced.slice(-3).map((n) => n.id).sort((a, b) => a - b)).toEqual([id.noteOnBorrower, id.noteOnDeleted, id.noteOnForeign].sort((a, b) => a - b));
        expect(r.data.coverage).toContain(`(notes this account originated and services: ${FRESH + 3})`);
      }, 120_000);

      it("finds the old borrower's contact on the borrower's own lead; a deleted or foreign lead is no contact", async () => {
        const r: any = await sw.run({});
        const byId = new Map((r.data.serviced as Array<{ id: number; borrowerContact: unknown }>).map((n) => [n.id, n.borrowerContact]));
        expect(byId.get(id.noteOnBorrower)).toEqual({
          leadId: id.borrower,
          name: "Old borrower",
          email: `borrower-${suffix}@example.test`,
          phone: "555-0100",
          source: "linked_lead",
        });
        const none = { leadId: null, name: null, email: null, phone: null, source: "none" };
        expect(byId.get(id.noteOnDeleted)).toEqual(none);
        expect(byId.get(id.noteOnForeign)).toEqual(none);
      }, 120_000);
    });
  }
});
