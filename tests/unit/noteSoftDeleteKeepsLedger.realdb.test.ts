/**
 * Founder ruling 2026-12-15 (#1043 7731655717): deleting a note never takes
 * its payment ledger with it.
 *
 * Before: DELETE /api/notes/:id hard-deleted the note row, and
 * payments.note_id was ON DELETE CASCADE (migration 0024), so every payment
 * recorded against the note — money actually received, the interest a 1098
 * reports — went with it.
 *
 * Now: storage.deleteNote is a SOFT delete (deleted_at / deleted_by), the
 * book reads filter through liveNote(), and migration 0330 makes the foreign
 * key ON DELETE RESTRICT so the database itself refuses a hard delete that
 * would erase payments.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a
 * schema from the repo's migrations (so the constraint read below is the
 * constraint the migrations produce).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("noteSoftDeleteKeepsLedger");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2024, 0, 1, 12);
const dayN = (n: number) => new Date(T0 + n * DAY);

describeReal("a deleted note keeps its payment ledger (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrgId = 0;

  const org = async (tag: string) =>
    (
      await db
        .insert(schema.organizations)
        .values({ name: `SoftDel ${tag} ${suffix}`, slug: `softdel-${tag}-${suffix}`, ownerId: `softdel-${tag}-owner-${suffix}` })
        .returning()
    )[0].id as number;

  const note = async (organizationId = orgId) =>
    (
      await db
        .insert(schema.notes)
        .values({
          organizationId,
          originalPrincipal: "50000",
          currentBalance: "48000",
          interestRate: "8.00",
          termMonths: 120,
          monthlyPayment: "606.64",
          startDate: dayN(-30),
          firstPaymentDate: dayN(0),
          status: "active",
          atrExemptionCode: "legacy",
        } as any)
        .returning()
    )[0].id as number;

  const pay = async (noteId: number, n: number, organizationId = orgId) =>
    (
      await db
        .insert(schema.payments)
        .values({
          organizationId,
          noteId,
          amount: "606.64",
          principalAmount: "286.64",
          interestAmount: "320.00",
          paymentDate: dayN(n * 30),
          dueDate: dayN(n * 30),
          status: "completed",
        })
        .returning()
    )[0].id as number;

  const paymentIdsOf = async (noteId: number) => {
    const { eq } = drizzle;
    const rows = await db.select({ id: schema.payments.id }).from(schema.payments).where(eq(schema.payments.noteId, noteId));
    return rows.map((r: { id: number }) => r.id).sort((a: number, b: number) => a - b);
  };

  const rawNote = async (noteId: number) => {
    const { eq } = drizzle;
    const [row] = await db.select().from(schema.notes).where(eq(schema.notes.id, noteId));
    return row as { id: number; deletedAt: Date | null; deletedBy: string | null } | undefined;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    orgId = await org("book");
    otherOrgId = await org("other");
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    const { inArray, eq } = drizzle;
    const orgs = [orgId, otherOrgId].filter(Boolean);
    await db.delete(schema.payments).where(inArray(schema.payments.organizationId, orgs));
    await db.delete(schema.notes).where(inArray(schema.notes.organizationId, orgs));
    for (const o of orgs) await db.delete(schema.organizations).where(eq(schema.organizations.id, o));
  }, 60_000);

  it("the payments → notes foreign key is ON DELETE RESTRICT (migration 0330)", async () => {
    const { sql } = drizzle;
    const res = await db.execute(sql`
      SELECT c.confdeltype
        FROM pg_constraint c
       WHERE c.contype = 'f'
         AND c.conrelid = 'payments'::regclass
         AND c.confrelid = 'notes'::regclass`);
    const rows = (res.rows ?? res) as Array<{ confdeltype: string }>;
    // Every FK from payments to notes, whatever it is named: one, and RESTRICT.
    expect(rows.length).toBe(1);
    expect(rows[0].confdeltype).toBe("r");
  });

  it("deleteNote is a soft delete: the row stays, stamped, and every payment survives", async () => {
    const { storage } = await import("../../server/storage");
    const noteId = await note();
    const before = [await pay(noteId, 0), await pay(noteId, 1), await pay(noteId, 2)].sort((a, b) => a - b);

    expect(await storage.deleteNote(noteId, orgId, `user-${suffix}`)).toBe(true);

    const row = await rawNote(noteId);
    expect(row).toBeDefined();
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect(row!.deletedBy).toBe(`user-${suffix}`);
    expect(await paymentIdsOf(noteId)).toEqual(before);
  });

  it("a deleted note leaves the book: getNote, getNotes and the note count no longer read it", async () => {
    const { storage } = await import("../../server/storage");
    const kept = await note();
    const gone = await note();
    const countBefore = await storage.getNoteCount(orgId);

    expect(await storage.deleteNote(gone, orgId, null)).toBe(true);

    expect(await storage.getNote(orgId, gone)).toBeUndefined();
    expect(await storage.getNote(orgId, kept)).toBeDefined();
    const listed = (await storage.getNotes(orgId)).map((n: { id: number }) => n.id);
    expect(listed).toContain(kept);
    expect(listed).not.toContain(gone);
    expect(await storage.getNoteCount(orgId)).toBe(countBefore - 1);
  });

  it("deleting twice, or from another org, matches nothing and changes nothing", async () => {
    const { storage } = await import("../../server/storage");
    const noteId = await note();

    expect(await storage.deleteNote(noteId, otherOrgId, `intruder-${suffix}`)).toBe(false);
    expect((await rawNote(noteId))!.deletedAt).toBeNull();

    expect(await storage.deleteNote(noteId, orgId, `first-${suffix}`)).toBe(true);
    const stamped = await rawNote(noteId);
    expect(await storage.deleteNote(noteId, orgId, `second-${suffix}`)).toBe(false);
    const after = await rawNote(noteId);
    expect(after!.deletedBy).toBe(`first-${suffix}`);
    expect(after!.deletedAt!.getTime()).toBe(stamped!.deletedAt!.getTime());
  });

  it("the database refuses a hard delete that would erase payments (23503), and the ledger is intact", async () => {
    const { eq } = drizzle;
    const noteId = await note();
    const before = [await pay(noteId, 0), await pay(noteId, 1)].sort((a, b) => a - b);

    let code: string | undefined;
    try {
      await db.delete(schema.notes).where(eq(schema.notes.id, noteId));
    } catch (error) {
      const e = error as { code?: string; cause?: { code?: string } };
      code = e.code ?? e.cause?.code;
    }
    expect(code).toBe("23503");
    expect(await rawNote(noteId)).toBeDefined();
    expect(await paymentIdsOf(noteId)).toEqual(before);
  });

  it("the sample purge removes a payment-free sample note, and is refused for one with payments", async () => {
    const { storage } = await import("../../server/storage");
    const clean = await note();
    await storage.purgeSampleNote(clean, orgId);
    expect(await rawNote(clean)).toBeUndefined();

    const paid = await note();
    const ledger = [await pay(paid, 0)];
    await expect(storage.purgeSampleNote(paid, orgId)).rejects.toThrow();
    expect(await rawNote(paid)).toBeDefined();
    expect(await paymentIdsOf(paid)).toEqual(ledger);

    // Another org's id is never purged.
    const foreign = await note(otherOrgId);
    await storage.purgeSampleNote(foreign, orgId);
    expect(await rawNote(foreign)).toBeDefined();
  });
});
