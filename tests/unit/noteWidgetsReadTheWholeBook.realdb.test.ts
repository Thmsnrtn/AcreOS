/**
 * DEFECT-0171 — the Today note widgets read the WHOLE book.
 *
 * The note-investor, note-originator and note-servicer widgets summed
 * `GET /api/notes`, the capped newest-first table read (5,000 rows). On a book
 * past the cap every tile was short, and the notes it dropped were the OLDEST.
 * `GET /api/notes/book-summary` now computes the same figures over every live
 * note on the server.
 *
 * The seed is 5,003 active notes on a real database. The three OLDEST carry the
 * only large balances, the only late ladder status, the only fees and the only
 * escrow — exactly the rows the capped list drops. Around them sit the rows the
 * figures must NOT count: a paid-off note, a soft-deleted note and another
 * org's notes.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("noteWidgetsReadTheWholeBook.realdb.test.ts");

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

const tag = `nwb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
let orgA = 0;
let orgB = 0;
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
 * `count` notes for `orgId`, created `ageDays` ago, inserted as plain VALUES
 * rows in chunks of 1,000. Each row shares the first twelve parameters and
 * carries only its own millisecond offset, so the order by created_at is
 * strict. Plain VALUES (not `FROM generate_series`) keeps the template one
 * the raw-SQL column gate can resolve and check against `notes`.
 */
async function seed(orgId: number, count: number, f: {
  ageDays: number; principal: number; balance: number; rate: number; term: number; payment: number;
  fee: number; escrow: boolean; ladder: string; status?: string; deleted?: boolean;
}) {
  const { pool } = await import("../../server/db");
  const shared = [orgId, f.principal, f.balance, f.rate, f.term, f.payment, f.status ?? "active", f.fee, f.escrow,
    f.ladder, f.ageDays, f.deleted ?? false];
  const CHUNK = 1000;
  for (let start = 0; start < count; start += CHUNK) {
    const offsets = Array.from({ length: Math.min(CHUNK, count - start) }, (_, i) => start + i + 1);
    const rows = offsets.map((_, i) =>
      `($1, $2, $3, $4, $5, $6, now() - interval '400 days', now() - interval '370 days',
        now() + interval '10 days', $7, $8, $9, $10,
        now() - ($11::int * interval '1 day') + ($${shared.length + i + 1}::int * interval '1 millisecond'),
        CASE WHEN $12 THEN now() ELSE NULL END, true)`,
    ).join(",\n");
    await pool.query(
      `INSERT INTO notes (organization_id, original_principal, current_balance, interest_rate, term_months,
                          monthly_payment, start_date, first_payment_date, next_payment_date, status,
                          service_fee, tax_escrow_enabled, delinquency_status, created_at, deleted_at,
                          atr_determination_completed)
       VALUES ${rows}`,
      [...shared, ...offsets],
    );
  }
}

const get = (orgId: number) => request(app).get("/api/notes/book-summary").set("x-test-org-id", String(orgId));

beforeAll(async () => {
  if (!realDbAvailable) return;
  orgA = await makeOrg("a");
  orgB = await makeOrg("b");
  // The three OLDEST notes: the rows a newest-first 5,000-row list drops.
  await seed(orgA, OLDEST, { ageDays: 900, principal: 60000, balance: 50000, rate: 5, term: 360, payment: 500, fee: 25, escrow: true, ladder: "delinquent" });
  await seed(orgA, ORDINARY, { ageDays: 30, principal: 2000, balance: 1000, rate: 10, term: 120, payment: 10, fee: 0, escrow: false, ladder: "current" });
  // Not active, not live, not this org: none of these may count.
  await seed(orgA, 1, { ageDays: 10, principal: 9e6, balance: 9e6, rate: 20, term: 12, payment: 9e5, fee: 999, escrow: true, ladder: "delinquent", status: "paid_off" });
  await seed(orgA, 1, { ageDays: 10, principal: 9e6, balance: 9e6, rate: 20, term: 12, payment: 9e5, fee: 999, escrow: true, ladder: "delinquent", deleted: true });
  await seed(orgB, 2, { ageDays: 10, principal: 9e6, balance: 9e6, rate: 20, term: 12, payment: 9e5, fee: 999, escrow: true, ladder: "delinquent" });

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
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [id]);
  }
});

describe.runIf(realDbAvailable)("GET /api/notes/book-summary — the Today note widgets' figures over every live note", () => {
  it("counts all 5,003 active notes, including the three oldest that the capped list drops", async () => {
    const r = await get(orgA);
    expect(r.status).toBe(200);
    const b = r.body;
    expect(b.activeCount).toBe(ORDINARY + OLDEST);
    expect(b.outstanding).toBe(ORDINARY * 1000 + OLDEST * 50000); // 5,150,000 — the list stops at 5,000,000
    expect(b.monthlyIncome).toBe(ORDINARY * 10 + OLDEST * 500);
    expect(b.financed).toBe(ORDINARY * 2000 + OLDEST * 60000);
    expect(b.weightedRate).toBeCloseTo((ORDINARY * 1000 * 10 + OLDEST * 50000 * 5) / (ORDINARY * 1000 + OLDEST * 50000), 9);
    expect(b.averageRate).toBeCloseTo((ORDINARY * 10 + OLDEST * 5) / (ORDINARY + OLDEST), 9);
    expect(b.averageTermMonths).toBe(Math.round((ORDINARY * 120 + OLDEST * 360) / (ORDINARY + OLDEST)));
    // The late ladder status, the fees and the escrow live ONLY on the oldest three.
    expect(b.delinquentCount).toBe(OLDEST);
    expect(b.monthlyServiceFees).toBe(OLDEST * 25);
    expect(b.escrowCount).toBe(OLDEST);
  });

  it("the capped list this replaces really does stop short on this book (the seed reaches past the cap)", async () => {
    const { storage } = await import("../../server/storage");
    const listed = await storage.getNotes(orgA);
    expect(listed.length).toBe(5000);
    expect(listed.some((n) => Number(n.currentBalance) === 50000)).toBe(false);
  });

  it("another org sees only its own two notes", async () => {
    const r = await get(orgB);
    expect(r.status).toBe(200);
    expect(r.body.activeCount).toBe(2);
    expect(r.body.outstanding).toBe(2 * 9e6);
  });
});
