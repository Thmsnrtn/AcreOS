/**
 * Importing loans that are already being paid, and rebuilding a schedule
 * without losing the payments on it — real database, real functions and routes.
 *
 * Before: the importer read no "next payment" column and createNote always set
 * nextPaymentDate to the FIRST payment date, so every seasoned loan read as
 * late since its first month with 0 payments made; the late fee and the notes
 * column were written under names the table does not have (`as any` hid it).
 * "Regenerate" put every paid installment back to pending, and the schedule PDF
 * printed a blank date on every line.
 */
import express from "express";
import request from "supertest";
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { classifyNote, summarizeNoteBook } from "../../shared/notes/noteBook";

useRealDb("seasonedNoteImport.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 } as { id: number }, user: { id: "sni-owner", email: "sni-owner@example.test" } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = h.user; next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: number }, _res: unknown, next: () => void) => {
    req.organization = h.org;
    req.organizationId = h.org.id;
    next();
  },
}));

const tag = `sni${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];

async function newOrg(suffix: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const [o] = await db.insert(organizations).values({ name: `${tag}-${suffix}`, slug: `${tag}-${suffix}`, ownerId: `${tag}-${suffix}` } as never).returning();
  orgIds.push(o.id);
  return o.id;
}
async function bookOf(orgId: number) {
  const { db } = await import("../../server/db");
  const { notes } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return db.select().from(notes).where(eq(notes.organizationId, orgId));
}
async function importRows(orgId: number, header: string, ...rows: string[]) {
  const { importNotesFromCSV, parseCSV } = await import("../../server/services/importExport");
  return importNotesFromCSV(parseCSV([header, ...rows].join("\n")), orgId);
}
async function financeApp() {
  const { registerFinanceRoutes } = await import("../../server/routes-finance");
  const app = express();
  app.use(express.json());
  registerFinanceRoutes(app);
  return app;
}

/** The first of the month `k` months from this one. */
const now = new Date();
const first = (k: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + k, 1)).toISOString().slice(0, 10);
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const paidCount = (n: { amortizationSchedule: Array<{ status: string }> | null }) => (n.amortizationSchedule ?? []).filter((r) => r.status === "paid").length;

const HEAD = "Borrower First Name,Borrower Last Name,Original Principal,Current Balance,Interest Rate,Term (Months),Monthly Payment,Late Fee,Service Fee,Notes,Status,Start Date,First Payment Date";
const TERMS = "20000,18000,9,120,253.35";
const START = first(-25);
const FIRST = first(-24);

describe.runIf(realDbAvailable)("importing a loan that is already being paid", () => {
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const id of orgIds) {
      for (const text of [
        "DELETE FROM audit_log WHERE organization_id = $1",
        "DELETE FROM notes WHERE organization_id = $1",
        "DELETE FROM leads WHERE organization_id = $1",
        "DELETE FROM activity_log WHERE organization_id = $1",
        "DELETE FROM organizations WHERE id = $1",
      ]) {
        await pool.query(text, [id]).catch(() => undefined);
      }
    }
    await pool.end();
  });

  it("a paid-up loan lands current: next payment as stated, earlier installments paid, fee and notes kept", async () => {
    const orgId = await newOrg("current");
    const r = await importRows(orgId, `${HEAD},Next Payment Date`, `Ann,Synth,${TERMS},$25,15,Pays by check,Active,${START},${FIRST},${first(1)}`);
    expect(r.errors.map((e) => e.error)).toEqual([]);
    const [note] = await bookOf(orgId);
    expect(day(note.nextPaymentDate)).toBe(first(1));
    expect(day(note.firstPaymentDate)).toBe(FIRST);
    expect(classifyNote(note, now).standing).toBe("performing");
    expect(note.amortizationSchedule).toHaveLength(120);
    expect(paidCount(note)).toBe(25);
    // Exactly the rows due before the next payment, not some other 25.
    for (const row of note.amortizationSchedule!) expect(row.status, row.dueDate).toBe(day(row.dueDate)! < first(1) ? "paid" : "pending");
    expect(Number(note.lateFee)).toBe(25);
    expect(Number(note.serviceFee)).toBe(15);
    expect(note.notes).toBe("Pays by check");
    expect(Number(note.currentBalance)).toBe(18000);
  });

  it("Paid Through answers the same question, whichever way the servicer writes it", async () => {
    const orgId = await newOrg("through");
    const endOfThisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    const r = await importRows(orgId, `${HEAD},Paid Through`,
      `Due,Date,${TERMS},25,0,,Active,${START},${FIRST},${first(0)}`,
      `Month,End,${TERMS},25,0,,Active,${START},${FIRST},${endOfThisMonth}`);
    expect(r.errors.map((e) => e.error)).toEqual([]);
    const book = await bookOf(orgId);
    expect(book.map((n) => day(n.nextPaymentDate))).toEqual([first(1), first(1)]);
    expect(book.map(paidCount)).toEqual([25, 25]);
  });

  it("a past first payment with no next payment is refused, says what to add, and writes nothing", async () => {
    const orgId = await newOrg("refused");
    const r = await importRows(orgId, HEAD, `Ann,Synth,${TERMS},25,0,,Active,${START},${FIRST}`);
    expect(r).toMatchObject({ successCount: 0, errorCount: 1 });
    expect(r.errors[0].error).toMatch(/add a Next Payment Date column .* or a Paid Through Date column/);
    expect(r.errors[0].error).toContain(FIRST);
    expect(await bookOf(orgId)).toHaveLength(0);
    const { pool } = await import("../../server/db");
    expect((await pool.query("SELECT 1 FROM leads WHERE organization_id = $1", [orgId])).rowCount).toBe(0);
  });

  it("a loan whose first payment is still ahead needs no next payment date", async () => {
    const orgId = await newOrg("new");
    const r = await importRows(orgId, HEAD, `Ann,Synth,${TERMS},,,,Active,${first(0)},${first(1)}`);
    expect(r.errors.map((e) => e.error)).toEqual([]);
    const [note] = await bookOf(orgId);
    expect(day(note.nextPaymentDate)).toBe(first(1));
    expect(paidCount(note)).toBe(0);
    expect(Number(note.lateFee)).toBe(0);
  });

  it("one borrower column is enough: only 'Last, First' is split, no first name is made up", async () => {
    const orgId = await newOrg("onename");
    for (const [head, cell] of [["Borrower", '"Synth, Ann"'], ["Borrower Name", "Bo Synth"], ["borrower_name", "Synth Family Trust"]]) {
      const r = await importRows(orgId, `${head},${HEAD.split(",").slice(2).join(",")}`, `${cell},${TERMS},,,,Active,${first(0)},${first(1)}`);
      expect(r.errors.map((e) => e.error), head).toEqual([]);
    }
    const { pool } = await import("../../server/db");
    const { rows } = await pool.query("SELECT first_name, last_name FROM leads WHERE organization_id = $1 ORDER BY id", [orgId]);
    expect(rows).toEqual([
      { first_name: "Ann", last_name: "Synth" },
      { first_name: "", last_name: "Bo Synth" },
      { first_name: "", last_name: "Synth Family Trust" },
    ]);
    expect(await bookOf(orgId)).toHaveLength(3);
  });

  it("refuses contradictions and cells it cannot read instead of guessing", async () => {
    const orgId = await newOrg("contradict");
    const h2 = `${HEAD},Next Payment Date,Paid Through Date`;
    const row = (fee: string, status: string, next: string, through: string, balance = "18000") =>
      `Ann,Synth,20000,${balance},9,120,253.35,${fee},0,,${status},${START},${FIRST},${next},${through}`;
    const r = await importRows(orgId, h2,
      row("5%", "Active", first(1), ""),
      row("25", "Active", first(-30), ""),
      row("25", "Active", first(-2), first(0)),
      row("25", "Late", first(1), ""),
      row("25", "Active", "soon", ""),
      row("25", "Active", "", first(200)),
      row("25", "Active", first(1), "", ""));
    expect(r.successCount).toBe(0);
    expect(r.errors.map((e) => e.error)).toEqual([
      expect.stringMatching(/^Late Fee "5%" is not a dollar amount/),
      expect.stringMatching(/is before First Payment Date/),
      expect.stringMatching(/is before Paid Through Date/),
      expect.stringMatching(/^Status says "Late" but the next payment is not past due/),
      expect.stringMatching(/^Next Payment Date "soon" is not a date/),
      expect.stringMatching(/is after this note's last payment/),
      expect.stringMatching(/^Current Balance is required for a loan with payments already made/),
    ]);
    expect(await bookOf(orgId)).toHaveLength(0);
  });

  it("a 'Late' loan stays in the open book and reads late from its due date", async () => {
    const orgId = await newOrg("late");
    const r = await importRows(orgId, `${HEAD},Next Payment Date`,
      `Lee,Late,${TERMS},25,0,,Late,${START},${FIRST},${first(-2)}`,
      `Dee,Linq,${TERMS},25,0,,Delinquent,${START},${FIRST},${first(-2)}`,
      `Pat,Paid,20000,0,9,120,253.35,25,0,,Paid off,${START},${FIRST},`);
    expect(r.errors.map((e) => e.error)).toEqual([]);
    const book = await bookOf(orgId);
    expect(book.map((n) => n.status).sort()).toEqual(["active", "active", "paid_off"]);
    const s = summarizeNoteBook(book, now);
    expect(s).toMatchObject({ openCount: 2, lateCount: 2, openBalance: 36000, lateBalance: 36000, excludedCount: 1 });
    // A paid-off loan has nothing next due; it is not given its first payment date.
    expect(book.find((n) => n.status === "paid_off")!.nextPaymentDate).toBeNull();
  });

  it("our own export re-imports with the same standing, once the borrower's name is added", async () => {
    const a = await newOrg("rt-a");
    const b = await newOrg("rt-b");
    await importRows(a, `${HEAD},Next Payment Date`, `Ann,Synth,${TERMS},25,15,Pays by check,Active,${START},${FIRST},${first(1)}`);
    const { exportNotesToCSV, importNotesFromCSV, parseCSV } = await import("../../server/services/importExport");
    const rows = parseCSV(await exportNotesToCSV(a)).map((r) => ({ ...r, "Borrower Last Name": "Synth" }));
    const r = await importNotesFromCSV(rows, b);
    expect(r.errors.map((e) => e.error)).toEqual([]);
    const facts = async (org: number) => (await bookOf(org)).map((n) => ({
      next: day(n.nextPaymentDate), first: day(n.firstPaymentDate), maturity: day(n.maturityDate), paid: paidCount(n),
      balance: Number(n.currentBalance), lateFee: Number(n.lateFee), serviceFee: Number(n.serviceFee), notes: n.notes, status: n.status,
    }));
    expect(await facts(b)).toEqual(await facts(a));
  });

  it("POST /api/notes keeps a next payment date the caller states", async () => {
    const orgId = await newOrg("api");
    h.org = { id: orgId };
    const base = { originalPrincipal: "20000", interestRate: "9", termMonths: 120, startDate: `${START}T00:00:00.000Z`, firstPaymentDate: `${FIRST}T00:00:00.000Z` };
    const app = await financeApp();
    const stated = await request(app).post("/api/notes").send({ ...base, nextPaymentDate: `${first(1)}T00:00:00.000Z` });
    expect(stated.status).toBe(201);
    expect(day(stated.body.nextPaymentDate)).toBe(first(1));
    expect(paidCount(stated.body)).toBe(25);
    const unstated = await request(app).post("/api/notes").send(base);
    expect(day(unstated.body.nextPaymentDate)).toBe(FIRST);
    expect(paidCount(unstated.body)).toBe(0);
  });

  it("Regenerate keeps the installments already paid, and the PDF prints each due date", async () => {
    const orgId = await newOrg("regen");
    h.org = { id: orgId };
    await importRows(orgId, `${HEAD},Next Payment Date`, `Ann,Synth,${TERMS},25,0,,Active,${START},${FIRST},${first(1)}`);
    const [before] = await bookOf(orgId);
    expect(paidCount(before)).toBe(25);
    const app = await financeApp();
    const res = await request(app).post(`/api/notes/${before.id}/schedule/generate`);
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ totalPayments: 120, paidPayments: 25 });
    const [after] = await bookOf(orgId);
    expect(after.amortizationSchedule).toEqual(before.amortizationSchedule);

    // A server west of UTC used to print the day before.
    const tz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      expect(new Date("2026-02-01T00:00:00Z").getDate()).toBe(31); // the zone really is in effect
      const pdf = await request(app).get(`/api/notes/${before.id}/schedule/pdf`).buffer(true).parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("end", () => cb(null, Buffer.concat(chunks)));
      });
      expect(pdf.status).toBe(200);
      const { PDFParse } = await import("pdf-parse");
      const parser = new PDFParse({ data: new Uint8Array(pdf.body as Buffer) });
      const text = (await parser.getText()).text;
      await parser.destroy();
      const us = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return `${m}/${d}/${y}`; };
      const printed: string[] = text.match(/\d{1,2}\/\d{1,2}\/\d{4}/g) ?? [];
      expect(printed).toEqual(after.amortizationSchedule!.map((row) => us(day(row.dueDate)!)));
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});
