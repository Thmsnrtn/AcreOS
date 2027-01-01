/**
 * A note's interest rate leaves the export as it is stored (2027-01-01).
 *
 * It went through the money formatter, so a 9.875% loan left as 9.88 and came
 * back, here or in another system, at a different rate. Exports from a real
 * database and imports the same file into a second organization.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { stripComments } from "../helpers/stripComments";

useRealDb("exportedRatesAreExact.realdb.test.ts");

const tag = `rate-${randomUUID().slice(0, 8)}`;
const RATES = ["9.875", "7.125", "10", "6.5", "0", "8.33333"];

describe.runIf(realDbAvailable)("a note's rate survives the export", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  const orgs: number[] = [];

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    for (const side of ["from", "to"]) {
      const [org] = await db.insert(s.organizations).values({ name: `${tag}-${side}`, slug: `${tag}-${side}`, ownerId: `${tag}-${side}` } as never).returning();
      orgs.push(org.id);
    }
    // A first payment still ahead: the importer asks nothing more about where the loan stands.
    const ahead = (days: number) => new Date(Date.now() + days * 86_400_000);
    await db.insert(s.notes).values(RATES.map((interestRate) => ({
      organizationId: orgs[0], originalPrincipal: "20000.5", currentBalance: "20000.5", interestRate, termMonths: 120, monthlyPayment: "253.35",
      startDate: ahead(-10), firstPaymentDate: ahead(40), nextPaymentDate: ahead(40), status: "active", atrExemptionCode: "legacy",
    })) as never);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    if (orgs.length) {
      await deleteOrgRows(db, orgs);
      await db.delete(organizations).where(inArray(organizations.id, orgs)).catch(() => undefined);
    }
    await pool.end();
  });

  it("exactly as stored, and the same again after importing the file", async () => {
    const { exportNotesToCSV, importNotesFromCSV, parseCSV } = await import("../../server/services/importExport");
    const { readAllNotes } = await import("../../server/storage/wholeBookReads");
    const exported = parseCSV(await exportNotesToCSV(orgs[0]));
    expect(exported.map((r) => r["Interest Rate"]).sort()).toEqual([...RATES].sort());
    expect(exported[0]["Original Principal"]).toBe("20000.50"); // money keeps its cents

    // The export names no borrower (that is lead data), so a re-import adds one.
    const result = await importNotesFromCSV(exported.map((r, i) => ({ ...r, "Borrower First Name": `B${i}`, "Borrower Last Name": "Synth" })), orgs[1]);
    expect(result.errors.map((e) => e.error)).toEqual([]);
    const landed = await readAllNotes(orgs[1]);
    expect(landed.map((n) => Number(n.interestRate)).sort()).toEqual(RATES.map(Number).sort());
  });
});

describe("the money formatter is for money", () => {
  it("formats only dollar amounts: no rate, percentage, count or size goes through it", () => {
    const src = stripComments(readFileSync(resolve(__dirname, "../../server/services/importExport.ts"), "utf8"));
    const fields = [...src.matchAll(/formatCurrency\(\s*(?!value:)([^)]*)\)/g)].map((m) => m[1].trim());
    expect(fields.length).toBeGreaterThanOrEqual(15);
    expect(fields.filter((f) => !/^\w+\.\w*(Amount|Value|Price|Costs|Principal|Balance|Payment|Fee)$/i.test(f))).toEqual([]);
  });
});
