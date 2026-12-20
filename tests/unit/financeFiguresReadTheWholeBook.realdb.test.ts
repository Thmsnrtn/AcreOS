/**
 * DEFECT-0171 — the Finance page's figures read the WHOLE book.
 *
 * The four Finance tiles and the three note-persona heroes (investor,
 * originator, servicer) summed `GET /api/notes` in the browser: the capped,
 * newest-first table read (5,000 rows). Past the cap every figure was short,
 * and the notes it dropped were the OLDEST, the ones most likely to be late.
 * `GET /api/notes/finance-figures` now runs the same arithmetic
 * (shared/notes/personaFinanceMetrics.ts) over every live note on the server.
 *
 * The seed is 5,003 open notes on a real database. The three OLDEST carry the
 * only large balances, the only late due dates, the only fees and the only
 * escrow: exactly the rows the capped list drops. Around them sit a paid-off
 * note (excluded from the open book, but written by the originator), a
 * soft-deleted note and another org's notes.
 *
 * Founder ruling 2026-12-20, item 6 — the tiles count the REAL book only. A
 * third org holds three real notes (one stored as "delinquent") and two
 * "Try with sample data" notes on a SAMPLE- parcel, past due, with fees and
 * escrow: the samples count in no tile and no hero, and the response reports
 * them as `sampleNotesExcluded`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("financeFiguresReadTheWholeBook.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Authentication and org resolution are not under test: the org arrives on a header.
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});

const tag = `ffb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
let orgA = 0;
let orgB = 0;
let orgC = 0;
let app: express.Express;

/** Beyond the list's 5,000-row cap. */
const ORDINARY = 5000;
const OLDEST = 3;

async function makeOrg(suffix: string): Promise<number> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    `INSERT INTO organizations (name, slug, owner_id, legal_entity_name, onboarding_completed)
     VALUES ($1, $2, $3, $1, true) RETURNING id`,
    [`${tag} ${suffix}`, `${tag}-${suffix}`, `${tag}-${suffix}-owner`],
  );
  const id = Number(r.rows[0].id);
  orgIds.push(id);
  return id;
}

/**
 * `count` notes for `orgId`, created `ageDays` ago, next payment `dueInDays`
 * away (negative = past due). Plain VALUES rows in chunks of 1,000, each row
 * sharing the first thirteen parameters and carrying its own millisecond
 * offset. Plain VALUES (not `FROM generate_series`) keeps the template one the
 * raw-SQL column gate can resolve and check against `notes`.
 */
async function seed(orgId: number, count: number, f: {
  ageDays: number; dueInDays: number; principal: number; balance: number; rate: number; term: number; payment: number;
  fee: number; escrow: boolean; escrowBalance: number; status?: string; deleted?: boolean;
  propertyId?: number | null;
}) {
  const { pool } = await import("../../server/db");
  const shared = [orgId, f.principal, f.balance, f.rate, f.term, f.payment, f.dueInDays, f.status ?? "active", f.fee,
    f.escrow, f.escrowBalance, f.ageDays, f.deleted ?? false, f.propertyId ?? null];
  const CHUNK = 1000;
  for (let start = 0; start < count; start += CHUNK) {
    const offsets = Array.from({ length: Math.min(CHUNK, count - start) }, (_, i) => start + i + 1);
    const rows = offsets.map((_, i) =>
      `($1, $2, $3, $4, $5, $6, now() - interval '400 days', now() - interval '370 days',
        now() + ($7::int * interval '1 day'), $8, $9, $10, $11,
        now() - ($12::int * interval '1 day') + ($${shared.length + i + 1}::int * interval '1 millisecond'),
        CASE WHEN $13 THEN now() ELSE NULL END, true, $14::int)`,
    ).join(",\n");
    await pool.query(
      `INSERT INTO notes (organization_id, original_principal, current_balance, interest_rate, term_months,
                          monthly_payment, start_date, first_payment_date, next_payment_date, status,
                          service_fee, tax_escrow_enabled, tax_escrow_balance, created_at, deleted_at,
                          atr_determination_completed, property_id)
       VALUES ${rows}`,
      [...shared, ...offsets],
    );
  }
}

/** A parcel for `orgId`; an APN starting "SAMPLE-" is the sample book's marker. */
async function parcel(orgId: number, apn: string): Promise<number> {
  const { pool } = await import("../../server/db");
  const r = await pool.query(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES ($1, $2, 'Test', 'AZ', 1) RETURNING id`,
    [orgId, apn],
  );
  return Number(r.rows[0].id);
}

const get = (orgId: number) => request(app).get("/api/notes/finance-figures").set("x-test-org-id", String(orgId));

beforeAll(async () => {
  if (!realDbAvailable) return;
  orgA = await makeOrg("a");
  orgB = await makeOrg("b");
  orgC = await makeOrg("c");
  // The three OLDEST notes, 20 days past due: the rows a newest-first 5,000-row list drops.
  await seed(orgA, OLDEST, { ageDays: 900, dueInDays: -20, principal: 60000, balance: 50000, rate: 5, term: 360, payment: 500, fee: 25, escrow: true, escrowBalance: 1200 });
  await seed(orgA, ORDINARY, { ageDays: 30, dueInDays: 10, principal: 2000, balance: 1000, rate: 10, term: 120, payment: 10, fee: 0, escrow: false, escrowBalance: 0 });
  // A paid-off note: in the population (named as excluded, and written by the originator), never open.
  await seed(orgA, 1, { ageDays: 10, dueInDays: 10, principal: 7000, balance: 0, rate: 8, term: 60, payment: 0, fee: 0, escrow: false, escrowBalance: 0, status: "paid_off" });
  // Not live, not this org: neither may count anywhere.
  await seed(orgA, 1, { ageDays: 10, dueInDays: 10, principal: 9e6, balance: 9e6, rate: 20, term: 12, payment: 9e5, fee: 999, escrow: true, escrowBalance: 9e6, deleted: true });
  await seed(orgB, 2, { ageDays: 10, dueInDays: 10, principal: 9e6, balance: 9e6, rate: 20, term: 12, payment: 9e5, fee: 999, escrow: true, escrowBalance: 9e6 });

  // Org C: three real notes (one stored "delinquent") and two sample notes.
  const realParcel = await parcel(orgC, `${tag}-REAL-1`);
  const sampleParcel = await parcel(orgC, `SAMPLE-${tag}-1`);
  await seed(orgC, 1, { ageDays: 20, dueInDays: 10, principal: 1500, balance: 1000, rate: 6, term: 60, payment: 20, fee: 0, escrow: false, escrowBalance: 0, propertyId: realParcel });
  await seed(orgC, 1, { ageDays: 20, dueInDays: 10, principal: 2500, balance: 2000, rate: 6, term: 60, payment: 40, fee: 0, escrow: false, escrowBalance: 0, status: "delinquent" });
  await seed(orgC, 1, { ageDays: 20, dueInDays: 10, principal: 4500, balance: 4000, rate: 6, term: 60, payment: 80, fee: 0, escrow: false, escrowBalance: 0 });
  await seed(orgC, 2, { ageDays: 20, dueInDays: -20, principal: 9000, balance: 8000, rate: 12, term: 24, payment: 400, fee: 50, escrow: true, escrowBalance: 700, propertyId: sampleParcel });

  const { registerFinanceRoutes } = await import("../../server/routes-finance");
  app = express();
  app.use(express.json());
  registerFinanceRoutes(app);
}, 120_000);

afterAll(async () => {
  if (!realDbAvailable) return;
  const { pool } = await import("../../server/db");
  for (const id of orgIds) {
    await pool.query(`DELETE FROM notes WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM properties WHERE organization_id = $1`, [id]);
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [id]);
  }
});

const OPEN_BALANCE = ORDINARY * 1000 + OLDEST * 50000; // 5,150,000 — the capped list stops at 5,000,000

describe.runIf(realDbAvailable)("GET /api/notes/finance-figures — the Finance page's figures over every live note", () => {
  it("the four tiles count all 5,003 open notes, including the three oldest the capped list drops", async () => {
    const r = await get(orgA);
    expect(r.status).toBe(200);
    const { book, totalPrincipal } = r.body;
    expect(book.openCount).toBe(ORDINARY + OLDEST);
    expect(book.performingCount).toBe(ORDINARY);
    expect(book.lateCount).toBe(OLDEST);
    expect(book.unknownCount).toBe(0);
    expect(book.excludedCount).toBe(1);
    expect(book.excludedByStatus).toEqual({ paid_off: 1 });
    expect(book.openBalance).toBe(OPEN_BALANCE);
    expect(book.lateBalance).toBe(OLDEST * 50000);
    // Performing notes only: the late oldest three are left out of monthly income.
    expect(book.performingMonthly).toBe(ORDINARY * 10);
    expect(totalPrincipal).toBe(ORDINARY * 2000 + OLDEST * 60000);
    expect(r.body.sampleNotesExcluded).toBe(0);
  });

  it("the investor hero reads the same whole book", async () => {
    const { investor } = (await get(orgA)).body;
    expect(investor.principalOutstanding).toBe(OPEN_BALANCE);
    expect(investor.activeCount).toBe(ORDINARY + OLDEST);
    expect(investor.delinquentCount).toBe(OLDEST);
    expect(investor.lateBalance).toBe(OLDEST * 50000);
    expect(investor.excludedText).toBe("1 paid off");
    expect(investor.bookYield).toBeCloseTo((ORDINARY * 1000 * 10 + OLDEST * 50000 * 5) / OPEN_BALANCE, 9);
    expect(investor.forecastMonthlyInflow).toBe(ORDINARY * 10);
    expect(investor.irr).toBeNull();
  });

  it("the originator hero counts every note written, the oldest included", async () => {
    const { originator } = (await get(orgA)).body;
    const deployed = ORDINARY * 2000 + OLDEST * 60000 + 7000;
    expect(originator.notesOriginated).toBe(ORDINARY + OLDEST + 1);
    expect(originator.capitalDeployed).toBe(deployed);
    expect(originator.wtdAvgRate).toBeCloseTo((ORDINARY * 2000 * 10 + OLDEST * 60000 * 5 + 7000 * 8) / deployed, 9);
    expect(originator.wtdAvgTermMonths).toBeCloseTo((ORDINARY * 2000 * 120 + OLDEST * 60000 * 360 + 7000 * 60) / deployed, 9);
    // The volume strip is the trailing twelve months: the 900-day-old notes sit outside it.
    const strip = originator.volumeByMonth.reduce((s: number, m: { amount: number }) => s + m.amount, 0);
    expect(originator.volumeByMonth).toHaveLength(12);
    expect(strip).toBe(ORDINARY * 2000 + 7000);
    expect(originator.hasOriginationDates).toBe(true);
  });

  it("the servicer hero's fees and escrow live only on the oldest three, and are counted", async () => {
    const { servicer } = (await get(orgA)).body;
    expect(servicer.servicedBookCount).toBe(ORDINARY + OLDEST);
    expect(servicer.servicedUpb).toBe(OPEN_BALANCE);
    expect(servicer.monthlyFeeIncome).toBe(OLDEST * 25);
    expect(servicer.hasFeeSchedule).toBe(true);
    expect(servicer.escrowAccounts).toBe(OLDEST);
    expect(servicer.escrowUnderManagement).toBe(OLDEST * 1200);
  });

  it("the capped list this replaces really does stop short on this book (the seed reaches past the cap)", async () => {
    const { storage } = await import("../../server/storage");
    const listed = await storage.getNotes(orgA);
    expect(listed.length).toBe(5000);
    expect(listed.some((n) => Number(n.currentBalance) === 50000)).toBe(false);
  });

  it("sample notes count in no tile and no hero, and are reported as left out (ruling 2026-12-20 #6)", async () => {
    const r = await get(orgC);
    expect(r.status).toBe(200);
    const { book, totalPrincipal, investor, originator, servicer, sampleNotesExcluded } = r.body;
    expect(sampleNotesExcluded).toBe(2);
    // Tiles: the three real notes; the stored-"delinquent" one is open and late.
    expect(book.openCount).toBe(3);
    expect(book.lateCount).toBe(1);
    expect(book.performingCount).toBe(2);
    expect(book.openBalance).toBe(1000 + 2000 + 4000);
    expect(book.lateBalance).toBe(2000);
    expect(book.performingMonthly).toBe(20 + 80);
    expect(totalPrincipal).toBe(1500 + 2500 + 4500);
    // Heroes read the same real book.
    expect(investor.principalOutstanding).toBe(7000);
    expect(investor.delinquentCount).toBe(1);
    expect(originator.notesOriginated).toBe(3);
    expect(originator.capitalDeployed).toBe(1500 + 2500 + 4500);
    expect(servicer.monthlyFeeIncome).toBe(0);
    expect(servicer.escrowAccounts).toBe(0);
    expect(servicer.escrowUnderManagement).toBe(0);
  });

  it("another org sees only its own two notes", async () => {
    const r = await get(orgB);
    expect(r.status).toBe(200);
    expect(r.body.book.openCount).toBe(2);
    expect(r.body.book.openBalance).toBe(2 * 9e6);
    expect(r.body.originator.notesOriginated).toBe(2);
  });
});
