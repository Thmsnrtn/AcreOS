/**
 * Importing a lender's own notes file twice doubled the book: only our export's
 * ID told a loan already here. Real importer, real background job, real database.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("notesImportTwice.realdb.test.ts");

const tag = `ntwice-${randomUUID().slice(0, 8)}`;
const day = (ahead: number) => new Date(Date.now() + ahead * 86_400_000).toISOString().slice(0, 10);
const HEAD = "Borrower Name,Email,Original Principal,Interest Rate,Term (Months),Monthly Payment,Start Date,First Payment Date";
const START = day(-10);
const FIRST = day(40);
const row = (name: string, amount: string | number, { email = "", rate = "9", start = START, first = FIRST } = {}) =>
  [name, email, amount, rate, 120, "253.35", start, first].map((c) => (String(c).includes(",") ? `"${c}"` : c)).join(",");
const csv = (...rows: string[]) => [HEAD, ...rows].join("\n");

describe.runIf(realDbAvailable)("the same notes file imported twice", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  const orgs: number[] = [];
  let svc: typeof import("../../server/services/importExport");
  let jobs: typeof import("../../server/services/migrationJobs");
  let db: typeof import("../../server/db")["db"];
  let s: typeof import("@shared/schema");

  const newOrg = async () => {
    const name = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name, slug: name, ownerId: name, subscriptionTier: "scale" } as never).returning();
    orgs.push(org.id);
    return org.id;
  };
  const load = async (org: number, file: string) => {
    const r = await svc.importNotesFromCSV(svc.parseCSV(file), org);
    return { added: r.successCount, here: r.duplicatesSkipped, refused: r.errors.map((e) => e.error) };
  };
  const inBook = async (org: number) => {
    const { eq } = await import("drizzle-orm");
    return (await db.select({ id: s.notes.id }).from(s.notes).where(eq(s.notes.organizationId, org))).length;
  };

  beforeAll(async () => {
    svc = await import("../../server/services/importExport");
    jobs = await import("../../server/services/migrationJobs");
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
  });
  afterAll(async () => {
    const { inArray } = await import("drizzle-orm");
    const { pool } = await import("../../server/db");
    if (orgs.length) {
      await deleteOrgRows(db, orgs);
      await db.delete(s.organizations).where(inArray(s.organizations.id, orgs)).catch(() => undefined);
    }
    await pool.end();
  });

  it("adds each loan once, also when it was paid down, its rate changed or the name is written another way", async () => {
    const org = await newOrg();
    expect(await load(org, csv(row("Dana Ruiz", 20000), row("Lee Park", "$31,500.50")))).toEqual({ added: 2, here: 0, refused: [] });
    const { eq } = await import("drizzle-orm");
    await db.update(s.notes).set({ currentBalance: "100", interestRate: "7" }).where(eq(s.notes.organizationId, org));
    expect(await load(org, csv(row("RUIZ, Dana", 20000), row("Lee  Park", 31500.5)))).toEqual({ added: 0, here: 2, refused: [] });
  });

  it("counts a loan already here before asking an old row for what a loan being paid needs", async () => {
    const org = await newOrg();
    const old = { start: day(-60), first: day(-30) };
    const [seasoned] = svc.parseCSV(csv(row("Dana Ruiz", 20000, old)));
    await svc.importNotesFromCSV([{ ...seasoned, "Next Payment Date": day(5), "Current Balance": "19900" }], org);
    expect(await load(org, csv(row("Dana Ruiz", 20000, old)))).toEqual({ added: 0, here: 1, refused: [] });
  });

  it("knows the borrower by email, and never by a blank one", async () => {
    const org = await newOrg();
    await load(org, csv(row("Dana Ruiz", 20000, { email: "dana@example.test" })));
    expect(await load(org, csv(row("D. Ruiz-Hale", 20000, { email: "Dana@Example.test" })))).toMatchObject({ added: 0, here: 1 });
    await load(org, csv(row("Kim Oh", 9000)));
    expect(await load(org, csv(row("Ana Diaz", 9000)))).toMatchObject({ added: 1, here: 0 });
  });

  it("another borrower, amount or start date is another loan", async () => {
    const org = await newOrg();
    await load(org, csv(row("Dana Ruiz", 20000)));
    expect(await load(org, csv(row("Dan Ruiz", 20000), row("Dana Ruiz", 20000.01), row("Dana Ruiz", 20000, { start: day(-11) })))).toMatchObject({ added: 3, here: 0 });
  });

  it("two loans on the same terms: one here answers for one row", async () => {
    const org = await newOrg();
    await load(org, csv(row("Dana Ruiz", 20000)));
    expect(await load(org, csv(row("Dana Ruiz", 20000), row("Dana Ruiz", 20000)))).toMatchObject({ added: 1, here: 1 });
    expect(await load(org, csv(row("Dana Ruiz", 20000), row("Dana Ruiz", 20000)))).toMatchObject({ added: 0, here: 2 });
  });

  it("another account's loans are never taken for this one's", async () => {
    const [mine, theirs] = [await newOrg(), await newOrg()];
    await load(theirs, csv(row("Dana Ruiz", 20000)));
    expect(await load(mine, csv(row("Dana Ruiz", 20000)))).toMatchObject({ added: 1, here: 0 });
  });

  it("a number from another system does not hide the loan it matches by its terms", async () => {
    const org = await newOrg();
    await load(org, csv(row("Dana Ruiz", 20000), row("Lee Park", 15000)));
    const { eq } = await import("drizzle-orm");
    const ids = await db.select({ id: s.notes.id, amount: s.notes.originalPrincipal }).from(s.notes).where(eq(s.notes.organizationId, org));
    const danas = ids.find((n) => Number(n.amount) === 20000)!.id;
    const [lee, dana] = svc.parseCSV(csv(row("Lee Park", 15000), row("Dana Ruiz", 20000)));
    const r = await svc.importNotesFromCSV([{ ...lee, ID: String(danas) }, { ...dana, ID: "999999999" }], org);
    expect({ added: r.successCount, here: r.duplicatesSkipped }).toEqual({ added: 0, here: 2 });
  });

  it("a big file in the background: a pair split across its pieces is added whole, and nothing the second time", async () => {
    const org = await newOrg();
    const n = jobs.IMPORT_CHUNK_SIZE + 1;
    const file = csv(...Array.from({ length: n }, (_, i) => (i === 0 || i === n - 1 ? row("Dana Ruiz", 20000, { email: "dana@example.test" }) : row(`Dana Ruiz`, 1000 + i, { email: "dana@example.test" }))));
    const run = async () => {
      const [job] = await db.insert(s.importJobs).values({ organizationId: org, userId: tag, kind: "notes", status: "running", totalRows: n, payloadBytes: Buffer.from(file), heartbeatAt: new Date() } as never).returning();
      await jobs.runImportJob(job);
      return (await jobs.getImportJob(org, job.id))!;
    };
    expect(await run()).toMatchObject({ status: "completed", successCount: n, duplicatesSkipped: 0, errorCount: 0 });
    const again = await run();
    expect(again).toMatchObject({ status: "completed", successCount: 0, duplicatesSkipped: n, errorCount: 0 });
    expect((again.result as { skipReasons: Array<{ count: number }> }).skipReasons).toMatchObject([{ count: n }]);
    expect(await inBook(org)).toBe(n);
  }, 300_000);
});
