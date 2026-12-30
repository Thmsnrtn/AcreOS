/**
 * A note or deal may only point at its own organization's rows, and the
 * reports that join through those pointers never show another organization's
 * borrower or property — against a REAL database. SYNTHETIC data.
 *
 * Tenancy audit TEN-2 / TEN-3 (#1099): notes.borrower_id / property_id /
 * originating_deal_id and deals.property_id are single-column foreign keys,
 * so the database accepts another org's id, and the create/update paths
 * copied it from the request unchecked. The annual interest report and 1099
 * then printed the other org's borrower (name, address, decrypted TIN); the
 * property-tax portfolio printed their address; search returned their
 * property address as this org's deal.
 *
 * Two halves, both pinned: the WRITE refuses (storage layer, every caller),
 * and the READ joins are same-org — so a pointer written before the check, or
 * by a future writer that skips it, still shows nothing foreign.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

useRealDb("ownedReferences.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/systemActivityLogger", () => ({ logActivity: vi.fn().mockResolvedValue(undefined) }));

const tag = `ten${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
// A word only B's property address and B's borrower carry.
const SECRET = `zq${tag}`;
const ids = { a: 0, b: 0, aLead: 0, aProp: 0, bLead: 0, bProp: 0, bDeal: 0, aDeal: 0, aNote: 0, leakNote: 0, leakDeal: 0 };

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}
const one = async (text: string) => Number((await q(text))[0].id);

function noteInput(organizationId: number, extra: Record<string, unknown>) {
  return {
    organizationId,
    originalPrincipal: "10000",
    currentBalance: "10000",
    interestRate: "8",
    termMonths: 60,
    monthlyPayment: "202.76",
    startDate: new Date("2026-01-01"),
    firstPaymentDate: new Date("2026-02-01"),
    nextPaymentDate: new Date("2026-02-01"),
    status: "pending",
    ...extra,
  } as never;
}

describe.runIf(realDbAvailable)("a note or deal points only at its own organization's rows (tenancy audit TEN-2 / TEN-3)", () => {
  beforeAll(async () => {
    ids.a = await one(`INSERT INTO organizations (name, slug, owner_id) VALUES ('${tag}-a', '${tag}-a', '${tag}-oa') RETURNING id`);
    ids.b = await one(`INSERT INTO organizations (name, slug, owner_id) VALUES ('${tag}-b', '${tag}-b', '${tag}-ob') RETURNING id`);
    const lead = (org: number, last: string) =>
      one(`INSERT INTO leads (organization_id, first_name, last_name, type, status, source, address) VALUES (${org}, 'Pat', '${last}', 'borrower', 'active', 'import', '1 ${last} Road') RETURNING id`);
    const prop = (org: number, addr: string) =>
      one(`INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address) VALUES (${org}, '${tag}-${org}', 'Test', 'TX', '1', 'owned', '${addr}') RETURNING id`);
    ids.aLead = await lead(ids.a, `Own${tag}`);
    ids.aProp = await prop(ids.a, `9 Own${tag} Lane`);
    ids.bLead = await lead(ids.b, SECRET);
    ids.bProp = await prop(ids.b, `7 ${SECRET} Street`);
    ids.bDeal = await one(`INSERT INTO deals (organization_id, property_id, type, status) VALUES (${ids.b}, ${ids.bProp}, 'acquisition', 'negotiating') RETURNING id`);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const org of [ids.a, ids.b].filter(Boolean)) {
      await q(`DELETE FROM payments WHERE organization_id = ${org}`).catch(() => undefined);
      await q(`DELETE FROM notes WHERE organization_id = ${org}`).catch(() => undefined);
      await q(`DELETE FROM deals WHERE organization_id = ${org}`).catch(() => undefined);
    }
    for (const org of [ids.a, ids.b].filter(Boolean)) {
      await q(`DELETE FROM properties WHERE organization_id = ${org}`).catch(() => undefined);
      await q(`DELETE FROM leads WHERE organization_id = ${org}`).catch(() => undefined);
      await q(`DELETE FROM activity_log WHERE organization_id = ${org}`).catch(() => undefined);
      await q(`DELETE FROM organizations WHERE id = ${org}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("createNote refuses another organization's lead, property or deal, and takes its own", async () => {
    const { storage } = await import("../../server/storage");
    const { ForeignReferenceError } = await import("../../server/storage/ownedReferences");
    for (const extra of [{ borrowerId: ids.bLead }, { propertyId: ids.bProp }, { originatingDealId: ids.bDeal }]) {
      await expect(storage.createNote(noteInput(ids.a, extra)), JSON.stringify(extra)).rejects.toBeInstanceOf(ForeignReferenceError);
    }
    expect(await q(`SELECT id FROM notes WHERE organization_id = ${ids.a}`)).toHaveLength(0);

    const note = await storage.createNote(noteInput(ids.a, { borrowerId: ids.aLead, propertyId: ids.aProp }));
    ids.aNote = note.id;
    expect(note).toMatchObject({ borrowerId: ids.aLead, propertyId: ids.aProp });
  });

  it("updateNote refuses re-pointing at another organization's rows, with or without the org argument", async () => {
    const { storage } = await import("../../server/storage");
    const { ForeignReferenceError } = await import("../../server/storage/ownedReferences");
    await expect(storage.updateNote(ids.aNote, { borrowerId: ids.bLead }, ids.a)).rejects.toBeInstanceOf(ForeignReferenceError);
    await expect(storage.updateNote(ids.aNote, { propertyId: ids.bProp })).rejects.toBeInstanceOf(ForeignReferenceError);
    const [row] = await q(`SELECT borrower_id, property_id FROM notes WHERE id = ${ids.aNote}`);
    expect(row).toEqual({ borrower_id: ids.aLead, property_id: ids.aProp });
    // Clearing a reference is not pointing at anyone.
    await expect(storage.updateNote(ids.aNote, { propertyId: null }, ids.a)).resolves.toMatchObject({ propertyId: null });
  });

  it("createDeal and updateDeal refuse another organization's property, and take their own", async () => {
    const { storage } = await import("../../server/storage");
    const { ForeignReferenceError } = await import("../../server/storage/ownedReferences");
    await expect(
      storage.createDeal({ organizationId: ids.a, propertyId: ids.bProp, type: "acquisition", status: "negotiating" } as never),
    ).rejects.toBeInstanceOf(ForeignReferenceError);
    const deal = await storage.createDeal({ organizationId: ids.a, propertyId: ids.aProp, type: "acquisition", status: "negotiating" } as never);
    ids.aDeal = deal.id;
    await expect(storage.updateDeal(ids.aDeal, { propertyId: ids.bProp } as never, undefined, ids.a)).rejects.toBeInstanceOf(ForeignReferenceError);
    const [row] = await q(`SELECT property_id FROM deals WHERE id = ${ids.aDeal}`);
    expect(row.property_id).toBe(ids.aProp);
  });

  describe("pointers written before the check (direct inserts) still show nothing foreign", () => {
    beforeAll(async () => {
      ids.leakNote = await one(
        `INSERT INTO notes (organization_id, borrower_id, property_id, original_principal, current_balance, interest_rate, term_months, monthly_payment,
           start_date, first_payment_date, next_payment_date, status, tax_escrow_enabled, monthly_tax_escrow, tax_escrow_balance)
         VALUES (${ids.a}, ${ids.bLead}, ${ids.bProp}, '10000', '9000', '8', 60, '202.76', '2026-01-01', '2026-02-01', '2026-03-01', 'pending', true, '50', '100')
         RETURNING id`,
      );
      await q(
        `INSERT INTO payments (organization_id, note_id, amount, principal_amount, interest_amount, fee_amount, late_fee_amount, payment_date, due_date, status, transaction_id)
         VALUES (${ids.a}, ${ids.leakNote}, '202.76', '136.09', '66.67', '0', '0', '2026-02-01', '2026-02-01', 'completed', '${tag}-pay')`,
      );
      ids.leakDeal = await one(`INSERT INTO deals (organization_id, property_id, type, status) VALUES (${ids.a}, ${ids.bProp}, 'acquisition', 'negotiating') RETURNING id`);
    }, 60_000);

    it("the annual interest report (the 1099's source) does not name the other organization's borrower", async () => {
      const { generateAnnualInterestReport } = await import("../../server/services/bookkeeping");
      const report = await generateAnnualInterestReport(ids.a, 2026);
      const text = JSON.stringify(report);
      expect(text).toContain(String(ids.leakNote)); // the note IS in A's report…
      expect(text).not.toContain(SECRET); // …without B's name or address
    });

    it("the property-tax portfolio does not show the other organization's address or borrower", async () => {
      const { getPortfolioTaxSummary } = await import("../../server/services/propertyTaxService");
      const text = JSON.stringify(await getPortfolioTaxSummary(ids.a, {}));
      expect(text).toContain(String(ids.leakNote));
      expect(text).not.toContain(SECRET);
    });

    it("search does not find or return the other organization's property address", async () => {
      const { fullTextSearch } = await import("../../server/services/fullTextSearch");
      const results = await fullTextSearch.search(ids.a, SECRET);
      expect(JSON.stringify(results)).not.toContain(SECRET);
      // Control: B searching its own address finds its deal, so the query is live.
      const own = await fullTextSearch.search(ids.b, SECRET);
      expect(JSON.stringify(own)).toContain(SECRET);
    });
  });
});

describe("every writer of these columns goes through the checked storage methods", () => {
  // The population: a direct insert of a note or deal outside the storage
  // methods would skip assertOwnedReferences. These are the known writers;
  // a new one fails here and must be checked (or routed through storage).
  const KNOWN_DIRECT_INSERTS = new Set([
    "server/storage/noteRepo.ts",
    "server/storage/dealRepo.ts",
    // The lot→note bridge: borrowerId is checked against the org in the same
    // handler and propertyId is the org's own child parcel.
    "server/routes-subdivisions.ts",
  ]);
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) out.push(p);
    }
    return out;
  }

  it("finds the known writers and no others", () => {
    const files = walk("server");
    expect(files.length).toBeGreaterThan(500);
    const writers = files.filter((f) => /\.insert\(\s*(notes|deals)\s*\)/.test(stripComments(readFileSync(f, "utf8"))));
    expect(writers.sort()).toEqual([...KNOWN_DIRECT_INSERTS].sort());
  });
});
