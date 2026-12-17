/**
 * DEFECT-0171 — a note's payment ledger is read WHOLE.
 *
 * storage.getPayments(orgId, noteId) returns at most 2000 rows, newest first.
 * It stops silently, so a note past 2000 postings lost its OLDEST ones. The
 * borrower's and servicer's note views, the dated statement, the payoff quote
 * and `/api/payments?noteId=` all read through it. A statement for an early
 * period came back empty, with nothing to say why.
 *
 * readNotePayments reads one note's whole ledger in id pages. It keeps the
 * same order (payment date newest first, then id) and refuses past the export
 * ceiling rather than truncating. This seeds 2100 postings on one note, two of
 * them on the same day. It shows the capped read drops the oldest, and reads
 * the whole ledger back. Rows of another note, and a row stamped with another
 * org on this note, are not part of it.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("notePaymentsReadWhole");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const POSTINGS = 2100;
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2010, 0, 1, 12);
const dayN = (n: number) => new Date(T0 + n * DAY);

describeReal("a note's payment ledger is read whole (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrgId = 0;
  let noteA = 0;
  let noteB = 0;
  const twin: number[] = [];

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const org = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Ledger ${tag} ${suffix}`, slug: `ledger-${tag}-${suffix}`, ownerId: `ledger-${tag}-owner-${suffix}` })
          .returning()
      )[0].id as number;
    orgId = await org("book");
    otherOrgId = await org("other");

    const note = async () =>
      (
        await db
          .insert(schema.notes)
          .values({
            organizationId: orgId,
            originalPrincipal: "100000",
            currentBalance: "90000",
            interestRate: "6.00",
            termMonths: 360,
            monthlyPayment: "600",
            startDate: dayN(-30),
            firstPaymentDate: dayN(0),
            status: "active",
            atrExemptionCode: "legacy",
          } as any)
          .returning()
      )[0].id as number;
    noteA = await note();
    noteB = await note();

    const posting = (noteId: number, n: number, org = orgId) => ({
      organizationId: org,
      noteId,
      amount: "600",
      principalAmount: "150",
      interestAmount: "450",
      paymentDate: dayN(n),
      dueDate: dayN(n),
      status: "completed",
    });
    // Day 0 … 2098 on note A, and a second posting on day 2099's twin: two
    // rows on the newest day, so the id tiebreak is visible.
    for (let start = 0; start < POSTINGS - 1; start += 1000) {
      const ns = Array.from({ length: Math.min(1000, POSTINGS - 1 - start) }, (_, k) => start + k);
      await db.insert(schema.payments).values(ns.map((n) => posting(noteA, n)));
    }
    for (let k = 0; k < 2; k++) {
      const [row] = await db.insert(schema.payments).values(posting(noteA, POSTINGS - 1)).returning();
      twin.push(row.id);
    }
    // Not note A's ledger: another note's posting, and a row on note A
    // stamped with another org.
    await db.insert(schema.payments).values(posting(noteB, 5000));
    await db.insert(schema.payments).values(posting(noteA, 6000, otherOrgId));
  }, 180_000);

  afterAll(async () => {
    if (!db) return;
    const { inArray, eq } = drizzle;
    const orgs = [orgId, otherOrgId].filter(Boolean);
    await db.delete(schema.payments).where(inArray(schema.payments.organizationId, orgs));
    await db.delete(schema.notes).where(inArray(schema.notes.organizationId, orgs));
    for (const o of orgs) await db.delete(schema.organizations).where(eq(schema.organizations.id, o));
  }, 120_000);

  it("the capped per-note read really drops the oldest postings (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const capped = await storage.getPayments(orgId, noteA);
    expect(capped.length).toBe(2000);
    expect(capped.some((p: { paymentDate: Date }) => p.paymentDate.getTime() === dayN(0).getTime())).toBe(false);
  }, 60_000);

  it("readNotePayments returns the whole ledger of this note, in this org, newest first", async () => {
    const { readNotePayments } = await import("../../server/storage/wholeBookReads");
    const rows = await readNotePayments(orgId, noteA);
    expect(rows.length).toBe(POSTINGS + 1);
    expect(rows.every((p) => p.noteId === noteA && p.organizationId === orgId)).toBe(true);

    // Newest first: the two postings on the newest day, higher id first ...
    expect(rows.slice(0, 2).map((p) => p.id)).toEqual([twin[1], twin[0]]);
    // ... and the oldest posting last, the one the capped read lost.
    expect(rows[rows.length - 1].paymentDate.getTime()).toBe(dayN(0).getTime());
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1].paymentDate.getTime()).toBeGreaterThanOrEqual(rows[i].paymentDate.getTime());
    }
  }, 60_000);

  it("a dated slice of an early period is there to read", async () => {
    const { readNotePayments } = await import("../../server/storage/wholeBookReads");
    const rows = await readNotePayments(orgId, noteA);
    const firstMonth = rows.filter((p) => p.paymentDate.getTime() < dayN(30).getTime());
    expect(firstMonth.length).toBe(30);
  }, 60_000);
});
