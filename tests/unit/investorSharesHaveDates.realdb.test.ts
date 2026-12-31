/**
 * An investor's year-end statement counts only the payments dated inside their
 * share (hunt 5, finding 2). It used to multiply the note's whole year by
 * today's percentage: half a note bought on November 1 was reported as half of
 * twelve months, and an investor who left got no statement at all.
 *
 * The real routes and the real database: the dates and the 100% limit are
 * decided in SQL and under a row lock.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("investorSharesHaveDates.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0, timezone: "Pacific/Honolulu" }, role: "owner" }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "u" }; next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = h.org; req.organizationId = h.org.id; next(); },
}));
vi.mock("../../server/middleware/roleGuard", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  requireRole: (roles: string[]) => (_req: any, res: any, next: any) =>
    roles.includes(h.role) ? next() : res.status(403).json({ message: "no" }),
}));

const tag = `ishd-${Date.now()}`;
const orgs: number[] = [];
let app: express.Express;
let n = 0;

async function mods() {
  const { db } = await import("../../server/db");
  const schema = await import("@shared/schema");
  const batch = await import("../../server/services/investorStatementBatch");
  return { db, ...schema, ...batch };
}
async function newOrg() {
  const { db, organizations } = await mods();
  const [org] = await db.insert(organizations).values({ name: tag, slug: `${tag}-${++n}`, ownerId: tag } as never).returning();
  orgs.push(org.id);
  h.org.id = org.id;
  return org.id;
}
async function newNote(orgId: number, noteNumber = `N-${++n}`) {
  const { db, acquiredNotes } = await mods();
  const [note] = await db.insert(acquiredNotes).values({
    organizationId: orgId, noteNumber, payerName: "SYNTHETIC Payer", originalPrincipalCents: 10_000_000, currentBalanceCents: 9_000_000,
    interestRateBps: 800, termMonths: 360, paymentAmountCents: 100_000, paymentDueDay: 1, originationDate: "2025-01-01", maturityDate: "2055-01-01",
    acquisitionDate: "2025-06-01", acquisitionPriceCents: 8_000_000, status: "performing",
  } as never).returning();
  return note.id;
}
async function pay(orgId: number, noteId: string, paymentDate: string, interestCents: number, returns?: string) {
  const { db, notePayments } = await mods();
  const [row] = await db.insert(notePayments).values({
    organizationId: orgId, noteId, paymentDate, interestCents,
    ...(returns && { paymentType: "nsf_reversal", originalPaymentId: returns }),
  } as never).returning();
  return row.id;
}
async function monthly(orgId: number, noteId: string, cents: number) {
  for (let m = 1; m <= 12; m++) await pay(orgId, noteId, `2026-${String(m).padStart(2, "0")}-01`, cents);
}
/** A row put in directly, as rows were before shares were dated. */
async function share(orgId: number, noteId: string, investorName: string, percentageBps: number, effectiveFrom: string | null = null, effectiveTo: string | null = null, extra: object = {}) {
  const { db, noteOwnershipSplits } = await mods();
  const [row] = await db.insert(noteOwnershipSplits).values({ organizationId: orgId, noteId, investorName, percentageBps, effectiveFrom, effectiveTo, ...extra } as never).returning();
  return row.id;
}
const post = (noteId: string, body: object) => request(app).post(`/api/notes/${noteId}/splits`).send(body);
const patch = (id: string, body: object) => request(app).patch(`/api/note-splits/${id}`).send(body);
async function totals(orgId: number, year = 2026) {
  const { aggregateInvestorIncomeForYear } = await mods();
  return Object.fromEntries((await aggregateInvestorIncomeForYear(orgId, year)).map((s) => [s.investorName, s.totalInterestCents]));
}

describe.runIf(realDbAvailable)("an investor's share has dates", () => {
  beforeAll(async () => {
    const { registerNoteRoutes } = await import("../../server/routes-notes");
    app = express();
    app.use(express.json());
    registerNoteRoutes(app);
  });
  afterAll(async () => {
    const { db } = await mods();
    await deleteOrgRows(db as never, orgs);
  });

  it("half a note from November 1 is two months of interest, not twelve", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    await monthly(org, note, 100_000);
    expect((await post(note, { investorName: "Late", percentageBps: 5000, effectiveFrom: "2026-11-01" })).status).toBe(201);
    const { generateInvestorStatementBatch } = await mods();
    const batch = await generateInvestorStatementBatch(org, "Org", 2026);
    expect(batch.reconciliation).toMatchObject({ ok: true, variances: [], checkedNotes: 1 });
    expect(batch.pdfs).toHaveLength(1);
    expect(batch.statements).toEqual([expect.objectContaining({
      investorName: "Late",
      totalInterestCents: 100_000,
      perNote: [expect.objectContaining({ noteYearInterestCents: 1_200_000, datedInterestCents: 200_000, effectiveFrom: "2026-11-01", effectiveTo: null })],
    })]);
  });

  it("ending a share keeps its months, its last day included, and frees the percentage from the next day", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    await monthly(org, note, 100_000);
    const { body } = await post(note, { investorName: "Left", percentageBps: 10_000, effectiveFrom: "2026-01-01" });
    // October 1 is both their last day and a payment day.
    expect((await patch(body.split.id, { effectiveTo: "2026-10-01" })).status).toBe(200);
    const sameDay = await post(note, { investorName: "Next", percentageBps: 10_000, effectiveFrom: "2026-10-01" });
    expect(sameDay.status).toBe(400);
    expect(sameDay.body.message).toBe("That would put the shares on this note at 200% on Oct 1, 2026. Only 0% is free for all of those dates.");
    expect((await post(note, { investorName: "Next", percentageBps: 10_000, effectiveFrom: "2026-10-02" })).status).toBe(201);
    expect(await totals(org)).toEqual({ Left: 1_000_000, Next: 200_000 });
    // It can't be put back while somebody else has it.
    expect((await patch(body.split.id, { effectiveTo: null })).status).toBe(400);
  });

  it("the 100% limit looks at every day of the new share, not only its first", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    await share(org, note, "Later", 7000, "2026-06-01");
    const refused = await post(note, { investorName: "X", percentageBps: 4000, effectiveFrom: "2026-01-01" });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toContain("110% on Jun 1, 2026. Only 30% is free");
    expect((await post(note, { investorName: "X", percentageBps: 4000, effectiveFrom: "2026-01-01", effectiveTo: "2026-05-31" })).status).toBe(201);
    // Two shares that never run together don't add up.
    expect((await post(note, { investorName: "Y", percentageBps: 3000, effectiveFrom: "2026-01-01" })).status).toBe(201);
  });

  it("two shares added at once can't both take the last of the note", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    // Holding the note's row lines the requests up at the same point, so this
    // doesn't hang on timing: checked before the lock, every one would pass.
    const together = async <T>(requests: () => Promise<T>[]) => {
      const { db, acquiredNotes } = await mods();
      const { eq } = await import("drizzle-orm");
      return (await db.transaction(async (tx) => {
        await tx.select().from(acquiredNotes).where(eq(acquiredNotes.id, note)).for("update");
        let early = 0;
        const answers = Promise.all(requests().map((r) => r.finally(() => { early++; })));
        await new Promise((r) => setTimeout(r, 1500));
        expect(early, "answered without waiting for the note").toBe(0);
        return { answers };
      })).answers;
    };
    const answers = await together(() =>
      Array.from({ length: 4 }, (_, i) => post(note, { investorName: `R${i}`, percentageBps: 6000, effectiveFrom: "2026-01-01" }).then((r) => r.status)),
    );
    expect(answers.sort()).toEqual([201, 400, 400, 400]);
    // Nor can two ended shares both be put back.
    const a = await share(org, note, "A", 4000, "2025-01-01", "2025-06-30");
    const b = await share(org, note, "B", 4000, "2025-07-01", "2025-12-31");
    const back = await together(() => [a, b].map((id) => patch(id, { effectiveTo: null }).then((r) => r.status)));
    expect(back.sort()).toEqual([200, 400]);
  });

  it("refuses a share that ends before it starts, a day that doesn't exist, and no first day", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    const add = (dates: object) => post(note, { investorName: "X", percentageBps: 100, ...dates });
    const backwards = await add({ effectiveFrom: "2026-05-02", effectiveTo: "2026-05-01" });
    expect([backwards.status, backwards.body.message]).toEqual([400, "A share can't end before it starts. Check the two dates."]);
    expect((await add({ effectiveFrom: "2026-02-30" })).status).toBe(422);
    expect((await add({})).status).toBe(422);
    const { body } = await add({ effectiveFrom: "2026-05-01", effectiveTo: "2026-05-01" });
    expect((await patch(body.split.id, { effectiveTo: "2026-04-30" })).status).toBe(400);
    expect((await patch(body.split.id, { effectiveFrom: "2026-05-02" })).status).toBe(400);
    expect((await patch(body.split.id, { effectiveFrom: null })).status).toBe(422);
  });

  it("a share with no start date counts from the first payment, says so, and can be given one", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    await monthly(org, note, 100_000);
    const id = await share(org, note, "Undated", 5000);
    const { aggregateInvestorIncomeForYear, renderInvestorStatementPdf } = await mods();
    const [before] = await aggregateInvestorIncomeForYear(org, 2026);
    expect(before.totalInterestCents).toBe(600_000);
    expect(before.perNote[0].effectiveFrom).toBeNull();
    const text = (s: typeof before) => Buffer.from(renderInvestorStatementPdf(2026, "Org", s).pdfBase64, "base64").toString("latin1");
    const says = "No start date is recorded for this share, so it counts from the first payment.";
    expect(text(before)).toContain(says);
    expect((await patch(id, { effectiveFrom: "2026-12-01" })).status).toBe(200);
    const [after] = await aggregateInvestorIncomeForYear(org, 2026);
    expect(after.totalInterestCents).toBe(50_000);
    expect(text(after)).not.toContain(says);
    expect(text(after)).toContain("From Dec 1, 2026");
  });

  it("a changed percentage is two lines on one statement, and nobody gets the other's interest", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    await monthly(org, note, 100_000);
    const mail = (investorEmail: string) => ({ investorEmail });
    await share(org, note, "Ada", 2000, "2026-01-01", "2026-06-30", mail("ada@example.test"));
    await share(org, note, "Ada R.", 5000, "2026-07-01", null, mail("ada@example.test"));
    await share(org, note, "Bo", 3000, "2026-01-01", null, mail("bo@example.test"));
    await share(org, note, "Us", 2000, null, null, { role: "org" });
    const { generateInvestorStatementBatch } = await mods();
    const batch = await generateInvestorStatementBatch(org, "Org", 2026);
    expect(batch.reconciliation?.ok).toBe(true);
    expect(batch.statements.map((s) => [s.investorEmail, s.totalInterestCents, s.perNote.map((l) => l.investorShareCents)])).toEqual([
      ["ada@example.test", 420_000, [120_000, 300_000]],
      ["bo@example.test", 360_000, [360_000]],
    ]);
    // Two shares alike in every column are two shares.
    const twin = await newNote(org);
    await pay(org, twin, "2026-03-01", 1000);
    await share(org, twin, "Twin", 1000, "2026-01-01");
    await share(org, twin, "Twin", 1000, "2026-01-01");
    expect((await totals(org)).Twin).toBe(200);
  });

  it("the shares of a payment never add to more than it, and equal shares get equal cents", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    await pay(org, note, "2026-03-01", 101);
    await share(org, note, "A", 5000, "2026-01-01");
    await share(org, note, "B", 5000, "2026-01-01");
    expect(await totals(org)).toEqual({ A: 50, B: 50 });
    // Worked out once on the share's interest, not a cent dropped each month.
    const year = await newNote(org);
    await monthly(org, year, 101);
    await share(org, year, "C", 5000, "2026-01-01");
    expect((await totals(org)).C).toBe(606);
    const many = await newNote(org);
    await pay(org, many, "2026-03-01", 999);
    for (let i = 0; i < 9; i++) await share(org, many, `M${i}`, 1111, "2026-01-01");
    const { generateInvestorStatementBatch } = await mods();
    expect((await generateInvestorStatementBatch(org, "Org", 2026)).reconciliation?.ok).toBe(true);
  });

  it("a returned payment is taken back from whoever was given it, in the year it was returned", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    await share(org, note, "Old", 5000, "2025-01-01", "2025-12-31");
    await share(org, note, "New", 5000, "2026-01-01");
    const bounced = await pay(org, note, "2025-12-20", 70_001);
    await pay(org, note, "2026-01-05", -70_001, bounced);
    await pay(org, note, "2026-02-01", 40_000);
    // And one that bounced inside the year cancels out.
    const spring = await pay(org, note, "2026-03-01", 50_000);
    await pay(org, note, "2026-03-09", -50_000, spring);
    expect(await totals(org, 2025)).toEqual({ Old: 35_000 });
    expect(await totals(org, 2026)).toEqual({ New: 20_000, Old: -35_000 });
    const { generateInvestorStatementBatch } = await mods();
    const batch = await generateInvestorStatementBatch(org, "Org", 2026);
    expect(batch.reconciliation?.ok).toBe(true);
    expect(batch.statements[0].perNote[0].noteYearInterestCents).toBe(-30_001);
  });

  it("the check fails a whole-year figure, a swapped one and a missing investor, and shares over 100%", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    await monthly(org, note, 100_000);
    await share(org, note, "A", 5000, "2026-01-01", "2026-06-30");
    await share(org, note, "B", 5000, "2026-07-01");
    const { aggregateInvestorIncomeForYear, reconcileInvestorStatements } = await mods();
    const good = await aggregateInvestorIncomeForYear(org, 2026);
    const check = async (change: (s: typeof good) => void) => {
      const copy = structuredClone(good);
      change(copy);
      const r = await reconcileInvestorStatements(org, 2026, copy);
      return [r.ok, r.variances.map((v) => v.investorName).sort()];
    };
    const at = (s: typeof good, name: string) => s.find((x) => x.investorName === name)!.perNote[0];
    expect(await check(() => {})).toEqual([true, []]);
    expect(await check((s) => { at(s, "A").investorShareCents = 600_000; })).toEqual([false, ["A"]]);
    expect(await check((s) => { at(s, "A").investorShareCents -= 1; })).toEqual([false, ["A"]]);
    // The note's total is right; the two investors' are not.
    expect(await check((s) => { at(s, "A").investorShareCents += 100; at(s, "B").investorShareCents -= 100; })).toEqual([false, ["A", "B"]]);
    expect(await check((s) => { s.pop(); })).toEqual([false, [good[1].investorName]]);
    // Rows no route would write now.
    await share(org, note, "C", 6000, "2026-12-01");
    const over = await reconcileInvestorStatements(org, 2026, await aggregateInvestorIncomeForYear(org, 2026));
    expect(over.ok).toBe(false);
    expect(over.variances).toEqual([expect.objectContaining({ investorName: null, varianceCents: 10_000, reason: "The shares add to 110.00% of the payment on Dec 1, 2026" })]);
  });

  it("the card's totals are today's, on the organization's day", async () => {
    const org = await newOrg();
    const note = await newNote(org);
    const { clock } = await import("../../server/utils/clock");
    // 05:00 UTC on the 2nd is still the 1st in Honolulu.
    const now = vi.spyOn(clock, "now").mockReturnValue(new Date("2026-07-02T05:00:00Z"));
    await share(org, note, "Ends today", 2000, "2026-01-01", "2026-07-01");
    await share(org, note, "Over", 4000, "2026-01-01", "2026-06-30");
    await share(org, note, "Later", 3000, "2026-07-02");
    const { body } = await request(app).get(`/api/notes/${note}/splits`);
    now.mockRestore();
    expect(body).toMatchObject({ today: "2026-07-01", totalBps: 2000, unallocatedBps: 8000 });
    expect(body.splits).toHaveLength(3);
  });

  it("another organization's note and share can't be reached, nor by a member", async () => {
    const theirs = await newOrg();
    const note = await newNote(theirs);
    await pay(theirs, note, "2026-03-01", 1000);
    const id = await share(theirs, note, "Theirs", 5000, "2026-01-01");
    const mine = await newOrg();
    expect((await post(note, { investorName: "X", percentageBps: 100, effectiveFrom: "2026-01-01" })).status).toBe(404);
    expect((await patch(id, { effectiveTo: "2026-02-01" })).status).toBe(404);
    expect((await request(app).delete(`/api/note-splits/${id}`)).status).toBe(404);
    expect((await patch("not-an-id", { effectiveTo: "2026-02-01" })).status).toBe(404);
    expect(await totals(mine)).toEqual({});
    h.org.id = theirs;
    h.role = "member";
    expect((await patch(id, { effectiveTo: "2026-02-01" })).status).toBe(403);
    expect((await post(note, { investorName: "X", percentageBps: 100, effectiveFrom: "2026-01-01" })).status).toBe(403);
    h.role = "owner";
    expect(await totals(theirs)).toEqual({ Theirs: 500 });
    // One entered by mistake can still go.
    expect((await request(app).delete(`/api/note-splits/${id}`)).status).toBe(200);
    expect(await totals(theirs)).toEqual({});
  });
});
