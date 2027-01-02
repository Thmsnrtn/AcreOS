/**
 * NFSTMT-DEF-1 — the cure end-to-end against a REAL database: an acquired
 * note created through the product's own tape-commit path, with the
 * operator's scope declarations made at commit, receives a periodic
 * statement from the real generator — with every figure exact.
 *
 * This is seat 4's statement exercise (note-f-statement-exercise-2026-12.md)
 * re-run through the cured path. There, the identical fixture committed
 * self-serviced was skipped PREDICATE_OUT_OF_SCOPE at Gate 1 because
 * is_consumer_purpose / collateral_is_dwelling had no production writer
 * (Leg A); the generator produced the statement only after the two facts
 * were set by direct DB write (Leg B). Here NOTHING is set by hand after
 * the commit: the declarations the operator makes at import are the writer.
 *
 * Hand-check (the exercise's §3 fixture, November 2026 cycle):
 *   balance $100,000.00 · rate 6.00% (600 bps) · payment $719.46
 *   upcoming interest = round(10,000,000 × 600 / 120,000) = $500.00
 *   upcoming principal = $719.46 − $500.00 = $219.46
 *   payoff = $100,500.00 · due date 2026-12-15 (paid-through 2026-11-15,
 *   due day 15) · delivery deadline = due − 21 days = 2026-11-24.
 *
 * The negative leg commits the same tape with consumer-purpose declared NO
 * and expects the ledgered Gate-1 skip and zero statements.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("noteScopeStatement.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `nfstmt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const HEADERS = "Loan #,Borrower,Orig Balance,UPB,Note Rate,Term,P&I,Due Day,Note Date,Maturity,Purchase Date,Purchase Price,Loan Status,Remaining Term,Balloon,Balloon Date,Paid Thru,APN,State,County,Property Address,Original Note,Mortgage/DOT,Assignments,Allonges,Pay History,Collateral Exceptions";
const ROW = "NFSTMT-20261201-001,NFSTMT Borrower One,\"$120,000.00\",\"$100,000.00\",6%,360,719.46,15,2020-06-15,2050-06-15,2026-11-02,\"$92,000.00\",Performing,283,,,2026-11-15,,,,,present,present,present,,,";
const tapeCsv = `${HEADERS}\n${ROW}\n`;
const orgIds: number[] = [];

async function newOrg(suffix: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const [o] = await db.insert(organizations).values({ name: `${tag}-${suffix}`, slug: `${tag}-${suffix}`, ownerId: `${tag}-${suffix}` } as never).returning();
  orgIds.push(o.id);
  return o.id;
}

async function commitFixture(orgId: number, scope: { isConsumerPurpose: boolean; collateralIsDwelling: boolean }): Promise<string> {
  const { readNoteTape, suggestNoteTapeMapping, validateNoteTape } = await import("../../server/services/notes/noteTapeImport");
  const { commitNoteTape } = await import("../../server/services/notes/noteTapeCommit");
  const { sheet, sha256 } = readNoteTape(tapeCsv);
  const validation = validateNoteTape({ sheet, mapping: suggestNoteTapeMapping(sheet.headers).mapping });
  expect(validation.summary).toMatchObject({ validCount: 1, rejectedCount: 0 });
  const r = await commitNoteTape({
    organizationId: orgId,
    actorUserId: `${tag}-u`,
    fileName: "nfstmt-tape.csv",
    fileSha256: sha256,
    asOf: null,
    validation,
    excludeRows: [],
    servicingArrangement: "self_serviced",
    scope,
  });
  expect(r.status).toBe("committed");
  if (r.status !== "committed") throw new Error("commit refused");
  expect(r.created).toBe(1);
  return r.notes[0].noteId;
}

describe.runIf(realDbAvailable)("NFSTMT-DEF-1 — product-created note reaches the statement generator (real database)", () => {
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const id of orgIds) {
      await db.execute(sql`DELETE FROM periodic_statements WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM periodic_statement_skips WHERE org_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM note_ownership_of_record WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM acquired_notes WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("both declarations YES at commit → the generator emits the statement, figures exact", async () => {
    const { db } = await import("../../server/db");
    const { acquiredNotes, noteOwnershipOfRecord, periodicStatements } = await import("@shared/schema");
    const { eq, and } = await import("drizzle-orm");
    const orgId = await newOrg("yes");
    const noteId = await commitFixture(orgId, { isConsumerPurpose: true, collateralIsDwelling: true });

    // The commit itself is the writer — read the book row back.
    const [note] = await db.select().from(acquiredNotes).where(eq(acquiredNotes.id, noteId));
    expect(note).toMatchObject({ isConsumerPurpose: true, collateralIsDwelling: true, servicingArrangement: "self_serviced", status: "performing" });

    // Ownership of record through the product's own table (Gate 4).
    await db.insert(noteOwnershipOfRecord).values({ organizationId: orgId, noteId, ownerOrgId: orgId, ownerType: "org", basisPercentage: "100.00" } as never);

    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements/index");
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.UTC(2026, 10, 30, 12) - Date.now());
    const result = await generateStatementsForCycle(orgId, new Date(Date.UTC(2026, 10, 30, 12, 0, 0))).finally(() => setSimulatedClockOffset(0));
    expect(result.loansEvaluated).toBe(1);
    expect(result.statementsGenerated).toBe(1);
    expect(result.statementsSkipped).toBe(0);

    const rows = await db.select().from(periodicStatements).where(and(eq(periodicStatements.organizationId, orgId), eq(periodicStatements.loanId, noteId)));
    expect(rows).toHaveLength(1);
    const s = rows[0];
    expect(s.loanType).toBe("acquired_note");
    expect(s.cycleStart).toBe("2026-11-01");
    expect(s.cycleEnd).toBe("2026-11-30");
    expect(s.dueDate).toBe("2026-12-15");
    expect(s.deliveryDeadline).toBe("2026-11-24");
    expect(s.amountDueCents).toBe(71946);
    expect(s.paymentApplicationExplanation).toEqual({ principalCents: 21946, interestCents: 50000, escrowCents: 0, feesCents: 0 });
    expect(s.principalBalanceCents).toBe(10000000);
    expect(s.interestRateBps).toBe(600);
    // The payoff quote for November 30 (2027-01-02): 15 days of interest since
    // the paid-through date. It was the balance plus a whole month's interest.
    expect(s.payoffCents).toBe(10_024_658);
  });

  it("consumer-purpose declared NO at commit → ledgered Gate-1 skip, no statement", async () => {
    const { db } = await import("../../server/db");
    const { noteOwnershipOfRecord, periodicStatements, periodicStatementSkips } = await import("@shared/schema");
    const { eq, and } = await import("drizzle-orm");
    const orgId = await newOrg("no");
    const noteId = await commitFixture(orgId, { isConsumerPurpose: false, collateralIsDwelling: true });
    await db.insert(noteOwnershipOfRecord).values({ organizationId: orgId, noteId, ownerOrgId: orgId, ownerType: "org", basisPercentage: "100.00" } as never);

    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements/index");
    const result = await generateStatementsForCycle(orgId, new Date(Date.UTC(2026, 10, 30, 12, 0, 0)));
    expect(result.statementsGenerated).toBe(0);
    expect(result.statementsSkipped).toBe(1);
    expect(result.skips[0]).toMatchObject({ loanId: noteId, code: "PREDICATE_OUT_OF_SCOPE", citation: "12 C.F.R. §1026.3(a)" });

    const stmts = await db.select().from(periodicStatements).where(and(eq(periodicStatements.organizationId, orgId), eq(periodicStatements.loanId, noteId)));
    expect(stmts).toHaveLength(0);
    const skips = await db.select().from(periodicStatementSkips).where(and(eq(periodicStatementSkips.organizationId, orgId), eq(periodicStatementSkips.noteId, noteId)));
    expect(skips).toHaveLength(1);
  });
});
