/**
 * Every surface reads the same budget, the days held start and stop, the Today
 * card covers every project, contractor totals are kept per year, and a bid can
 * be changed and removed (hunt 11, findings 2, 4, 5 and 7). Real routes and
 * database.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import rateLimit from "express-rate-limit";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rehabBudgetAndDays.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/utils/permissions", async (orig) => ({
  ...(await orig<typeof import("../../server/utils/permissions")>()),
  getUserPermissionContext: async () => ({ role: "owner" }),
}));

const ZONE = "Pacific/Honolulu";
const tag = `bd-${Math.random().toString(36).slice(2, 10)}`;
let org = 0;
let otherOrg = 0;
const orgs: number[] = [];
let app: express.Express;

async function q<T = Record<string, unknown>>(text: string, ...vals: unknown[]): Promise<T[]> {
  const { pool } = await import("../../server/db");
  return (await pool.query(text, vals)).rows as T[];
}
async function newOrg(): Promise<number> {
  const [{ id }] = await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id, timezone) VALUES ($1, $1, $1, $2) RETURNING id", `${tag}-${orgs.length}`, ZONE);
  orgs.push(id);
  return id;
}
/** One project per property, so each project gets its own. */
const newProperty = async () =>
  (await q<{ id: number }>("INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'X', 'MA', '1', 'owned') RETURNING id", org, `${tag}-${Math.random()}`))[0].id;

async function project(over: Record<string, unknown> = {}): Promise<string> {
  const row = { organization_id: org, property_id: await newProperty(), name: "P", status: "framing", ...over };
  const keys = Object.keys(row);
  return (await q<{ id: string }>(
    `INSERT INTO rehabs (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`, ...Object.values(row),
  ))[0].id;
}
/** A project that belongs to another account. */
const elsewhere = () => project({ organization_id: otherOrg });
const line = (rehab: string, category: string, budget: number, committed = 0, spent = 0, owner = org) =>
  q("INSERT INTO rehab_line_items (organization_id, rehab_id, sequence, category, scope, budget_cents, committed_cents, spent_cents) VALUES ($1, $2, 0, $3, $3, $4, $5, $6)", owner, rehab, category, budget, committed, spent);
const moved = (rehab: string, from: string | null, to: string, at: string) =>
  q("INSERT INTO rehab_status_transitions (organization_id, rehab_id, from_status, to_status, transitioned_at, recorded_by) VALUES ($1, $2, $3, $4, $5, 'u')", org, rehab, from, to, at);
const get = async (path: string) => (await request(app).get(path).expect(200)).body;
const startOf = async (id: string) => (await q<{ d: string | null }>("SELECT started_at::text AS d FROM rehabs WHERE id = $1", id))[0].d;

describe.runIf(realDbAvailable)("rehab budget, days held, contractor years and bids", () => {
  beforeAll(async () => {
    const { registerRehabRoutes } = await import("../../server/routes-rehabs");
    const { registerFlipAnalyzerRoutes } = await import("../../server/routes-flip-analyzer");
    const { registerContractorRoutes } = await import("../../server/routes-contractors");
    const { registerBidEstimateRoutes } = await import("../../server/routes-bid-estimates");
    otherOrg = await newOrg();
    app = express();
    app.use(express.json());
    app.use(rateLimit({ windowMs: 60_000, limit: 10_000 }));
    app.use((req, _res, next) => {
      Object.assign(req, { organization: { id: org, timezone: ZONE }, organizationId: org, user: { id: `${tag}-u` } });
      next();
    });
    registerRehabRoutes(app);
    registerFlipAnalyzerRoutes(app);
    registerContractorRoutes(app);
    registerBidEstimateRoutes(app);
  });

  beforeEach(async () => {
    // 05:00 UTC on January 1 is still December 31 in Honolulu.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T05:00:00Z") });
    org = await newOrg();
  });
  afterEach(() => { vi.useRealTimers(); });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    // audit_log is hash-chained and stays, so the account the contractor was added to stays as an empty shell.
    await pool.query("DELETE FROM contractor_payments WHERE organization_id = ANY($1)", [orgs]);
    await pool.query("DELETE FROM contractors WHERE organization_id = ANY($1)", [orgs]);
    await pool.query("DELETE FROM organizations o WHERE id = ANY($1) AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.organization_id = o.id)", [orgs]);
    await pool.end();
  }, 120_000);

  it("the list, the flip analyzer and the Today card all use the priced lines, or else the typed total", async () => {
    const property = await newProperty();
    const priced = await project({ property_id: property, budget_total_cents: 4_500_000 });
    await line(priced, "kitchen", 3_500_000, 0, 1_500_000);
    await line(priced, "roof", 2_500_000);
    const lines = { cents: 6_000_000, source: "lines" };
    expect((await get("/api/rehabs")).rehabs[0].budget).toEqual(lines);
    expect((await get(`/api/flip-analyzer/subject/${property}`)).rehabEstimate).toMatchObject({ cents: 6_000_000, source: "rehab_lines", rehabId: priced });
    expect((await get("/api/flipper/dashboard")).activeRehabs[0]).toMatchObject({ budgetCents: 6_000_000, budgetSource: "lines" });

    // No line is priced: the typed total.
    await q("UPDATE rehab_line_items SET budget_cents = 0 WHERE rehab_id = $1", priced);
    expect((await get("/api/rehabs")).rehabs[0].budget).toEqual({ cents: 4_500_000, source: "typed" });
    expect((await get(`/api/flip-analyzer/subject/${property}`)).rehabEstimate).toMatchObject({ cents: 4_500_000, source: "rehab_budget" });

    // Nothing typed either: no budget, and it can be cleared and set from the page.
    await request(app).patch(`/api/rehabs/${priced}`).send({ budgetTotalCents: null }).expect(200);
    expect((await get("/api/rehabs")).rehabs[0].budget).toEqual({ cents: null, source: null });
    expect((await get("/api/flipper/dashboard")).activeRehabs[0]).toMatchObject({ budgetCents: null, budgetSource: null, spentPct: null });
    await request(app).patch(`/api/rehabs/${priced}`).send({ budgetTotalCents: 5_000_000 }).expect(200);
    expect((await get("/api/rehabs")).rehabs[0].budget).toEqual({ cents: 5_000_000, source: "typed" });
  });

  it("another account's lines never reach this account's budget", async () => {
    const mine = await project({ budget_total_cents: 100 });
    await line(mine, "kitchen", 9_999, 0, 0, otherOrg);
    expect((await get("/api/rehabs")).rehabs[0].budget).toEqual({ cents: 100, source: "typed" });
  });

  it("leaving planning starts the count on the account's own day, once", async () => {
    const id = await project({ status: "planning" });
    await request(app).patch(`/api/rehabs/${id}`).send({ name: "Renamed" }).expect(200);
    expect(await startOf(id)).toBeNull();
    await request(app).patch(`/api/rehabs/${id}`).send({ status: "demo" }).expect(200);
    expect(await startOf(id)).toBe("2026-12-31");

    // A date already there is kept, and a correction is too.
    const dated = await project({ status: "planning", started_at: "2026-10-01" });
    await request(app).patch(`/api/rehabs/${dated}`).send({ status: "demo" }).expect(200);
    expect(await startOf(dated)).toBe("2026-10-01");
    await request(app).patch(`/api/rehabs/${dated}`).send({ startedAt: "2026-10-05" }).expect(200);
    await request(app).patch(`/api/rehabs/${dated}`).send({ status: "framing" }).expect(200);
    expect(await startOf(dated)).toBe("2026-10-05");

    // Straight from planning to closed: when it started isn't known, so nothing is filled in.
    const straight = await project({ status: "planning" });
    await request(app).patch(`/api/rehabs/${straight}`).send({ status: "closed" }).expect(200);
    expect(await startOf(straight)).toBeNull();
  });

  it("a project put on hold from planning starts when it comes off hold, not before", async () => {
    const id = await project({ status: "planning" });
    await request(app).patch(`/api/rehabs/${id}`).send({ status: "on_hold" }).expect(200);
    expect(await startOf(id)).toBeNull();
    vi.setSystemTime(new Date("2027-01-10T20:00:00Z"));
    await request(app).patch(`/api/rehabs/${id}`).send({ status: "demo" }).expect(200);
    expect(await startOf(id)).toBe("2027-01-10");

    // Work had begun before the hold, or nobody recorded the moves: today isn't its start.
    const worked = await project({ status: "on_hold" });
    await moved(worked, "planning", "on_hold", "2026-05-01T00:00:00Z");
    await moved(worked, "on_hold", "demo", "2026-05-09T00:00:00Z");
    await moved(worked, "demo", "on_hold", "2026-06-01T00:00:00Z");
    const unrecorded = await project({ status: "on_hold" });
    for (const other of [worked, unrecorded]) {
      await request(app).patch(`/api/rehabs/${other}`).send({ status: "framing" }).expect(200);
      expect(await startOf(other)).toBeNull();
    }
  });

  it("the workflow for a status change carries the priced lines' budget, not the typed total", async () => {
    const events = await import("../../server/services/rehabEvents");
    const sent = vi.spyOn(events, "emitRehabStatusChange").mockImplementation(() => {});
    const id = await project({ status: "demo", budget_total_cents: 4_500_000 });
    await line(id, "kitchen", 3_500_000);
    await request(app).patch(`/api/rehabs/${id}`).send({ status: "framing" }).expect(200);
    expect(sent.mock.calls).toEqual([["demo", expect.objectContaining({ id, budgetTotalCents: 3_500_000 }), "2026-12-31"]]);
    sent.mockRestore();
  });

  it("the count stops at the recorded closing, or at the move to closed, or says the end isn't known", async () => {
    const held = { status: "closed", started_at: "2026-03-01", holding_cost_monthly_cents: 300_000 };
    const sold = await project({ ...held, realized_closing_date: "2026-03-31", realized_recorded_at: "2026-04-02T00:00:00Z" });
    await moved(sold, "listed", "closed", "2026-04-02T20:00:00Z");
    expect((await get(`/api/rehabs/${sold}`)).totals).toMatchObject({ daysOnSite: 30, accruedHoldingCents: 300_000, holdingEndedOn: "2026-03-31", holdingNotCounted: null });

    // 05:00 UTC on April 11 is April 10 in Honolulu.
    const closed = await project(held);
    await moved(closed, "listed", "closed", "2026-04-11T05:00:00Z");
    expect((await get(`/api/rehabs/${closed}`)).totals).toMatchObject({ daysOnSite: 40, accruedHoldingCents: 400_000, holdingEndedOn: "2026-04-10" });

    const unknown = await project(held);
    expect((await get(`/api/rehabs/${unknown}`)).totals).toMatchObject({ daysOnSite: null, accruedHoldingCents: null, holdingNotCounted: "no_end" });

    const going = await project({ ...held, status: "framing", started_at: "2026-12-01" });
    expect((await get(`/api/rehabs/${going}`)).totals).toMatchObject({ daysOnSite: 30, accruedHoldingCents: 300_000, holdingEndedOn: null });
  });

  it("a start date after the recorded closing is refused, and nothing is saved", async () => {
    const sold = await project({ status: "closed", started_at: "2026-03-01", realized_closing_date: "2026-03-31", realized_recorded_at: "2026-04-02T00:00:00Z" });
    const r = await request(app).patch(`/api/rehabs/${sold}`).send({ startedAt: "2026-04-01" });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("The start date can't be after the day the sale closed");
    expect(await startOf(sold)).toBe("2026-03-01");
    await request(app).patch(`/api/rehabs/${sold}`).send({ startedAt: "2026-03-31" }).expect(200);
  });

  it("the Today card counts and adds every active project and lists the latest few", async () => {
    for (let i = 0; i < 8; i++) await project({ name: `P${i}`, arv_cents: 25_000_000, budget_total_cents: 1_000_000, spent_total_cents: 250_000 });
    // It has no budget to be measured against, so its spending isn't measured against the others'.
    await project({ name: "no figures", spent_total_cents: 900_000 });
    await project({ name: "done", status: "closed", arv_cents: 99_000_000 });
    const card = await get("/api/flipper/dashboard");
    expect(card.activeRehabs).toHaveLength(5);
    expect(card.totals).toMatchObject({
      projectCount: 9, totalArvCents: 200_000_000, noArvCount: 1, totalBudgetCents: 8_000_000, totalSpentCents: 2_000_000, noBudgetCount: 1, spentPct: 25,
    });
  });

  it("with no active project the card still has the contractor and draw counts", async () => {
    expect((await get("/api/flipper/dashboard")).hasData).toBe(false);
    const done = await project({ status: "closed" });
    await q("INSERT INTO construction_draws (organization_id, rehab_id, sequence, label, pct_of_loan, amount_cents, status, inspection_at) VALUES ($1, $2, 1, 'D', 0.25, 100, 'requested', '2026-01-01')", org, done);
    const card = await get("/api/flipper/dashboard");
    expect(card).toMatchObject({ hasData: true, stalledDraws: 1, activeRehabs: [], totals: { projectCount: 0, spentPct: null } });
  });

  it("a contractor's recorded totals are kept for each year", async () => {
    const id = (await request(app).post("/api/contractors").send({ name: "Roofer" }).expect(201)).body.contractor.id;
    const pay = (amountCents: number, paidAt: string, method: string) =>
      request(app).post(`/api/contractors/${id}/payments`).send({ amountCents, paidAt, method }).expect(201);
    await pay(700_000, "2025-05-01", "check");
    await pay(50_000, "2025-06-01", "card");
    await pay(20_000, "2026-02-01", "check");
    const body = await get("/api/contractors");
    expect(body.year).toBe(2026);
    expect(body.contractors[0]).toMatchObject({ paidByYear: { 2025: 750_000, 2026: 20_000 }, ytdPaidCents: 20_000, ytdCountedCents: 20_000, lifetimePaidCents: 770_000 });
  });

  describe("bids", () => {
    let rehab = "";
    const bidOf = async (totalCents: number, over: Record<string, unknown> = {}, owner = org) => {
      const contractor = (await q<{ id: string }>("INSERT INTO contractors (organization_id, name) VALUES ($1, 'GC') RETURNING id", owner))[0].id;
      const row = { organization_id: owner, rehab_id: rehab, contractor_id: contractor, total_cents: totalCents, category_breakdown: JSON.stringify({ kitchen: totalCents }), ...over };
      const keys = Object.keys(row);
      const id = (await q<{ id: string }>(
        `INSERT INTO bid_estimates (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`, ...Object.values(row),
      ))[0].id;
      return { id, contractor };
    };
    const left = async () => (await q<{ id: string }>("SELECT id FROM bid_estimates WHERE rehab_id = $1", rehab)).map((r) => r.id);
    beforeEach(async () => { rehab = await project(); });

    it("a bid can be changed, but not to another account's contractor", async () => {
      const bid = await bidOf(100_000);
      await request(app).patch(`/api/bids/${bid.id}`).send({ contractorId: bid.contractor, totalCents: 120_000, categoryBreakdown: { kitchen: 120_000 } }).expect(200);
      expect((await get(`/api/rehabs/${rehab}/bids`)).bids[0]).toMatchObject({ totalCents: 120_000, categoryBreakdown: { kitchen: 120_000 } });
      const theirs = (await q<{ id: string }>("INSERT INTO contractors (organization_id, name) VALUES ($1, 'Theirs') RETURNING id", otherOrg))[0].id;
      await request(app).patch(`/api/bids/${bid.id}`).send({ contractorId: theirs }).expect(404);
      await request(app).post(`/api/rehabs/${rehab}/bids`).send({ contractorId: theirs, totalCents: 1 }).expect(404);
      await request(app).post(`/api/rehabs/${await elsewhere()}/bids`).send({ contractorId: bid.contractor, totalCents: 1 }).expect(404);
      await request(app).post(`/api/rehabs/${rehab}/bids`).send({ contractorId: bid.contractor, totalCents: 1 }).expect(201);
    });

    it("a bid nobody accepted is removed, and another account's isn't", async () => {
      const bid = await bidOf(100_000);
      const theirs = await bidOf(100_000, {}, otherOrg);
      await request(app).delete(`/api/bids/${bid.id}`).expect(200);
      await request(app).delete(`/api/bids/${theirs.id}`).expect(404);
      expect(await left()).toEqual([theirs.id]);
    });

    it("an accepted bid's amount can't be changed from under the line it is committed on", async () => {
      const bid = await bidOf(100_000, { is_accepted: true });
      await line(rehab, "kitchen", 80_000, 100_000);
      for (const categoryBreakdown of [{ kitchen: 100_100 }, { roof: 100_000 }]) {
        const r = await request(app).patch(`/api/bids/${bid.id}`).send({ totalCents: 100_100, categoryBreakdown });
        expect(r.status).toBe(409);
        expect(r.body.message).toContain("kitchen $1,000.00");
        expect(r.body.message).toContain("then correct the bid");
      }
      const now = async () => (await q("SELECT total_cents::int AS total, category_breakdown AS split, notes FROM bid_estimates WHERE id = $1", bid.id))[0];
      expect(await now()).toEqual({ total: 100_000, split: { kitchen: 100_000 }, notes: null });
      // Everything else about it can change, and a category no line was committed from.
      await request(app).patch(`/api/bids/${bid.id}`).send({ notes: "Call first", totalCents: 105_000, categoryBreakdown: { kitchen: 100_000, roof: 5_000 } }).expect(200);
      expect(await now()).toEqual({ total: 105_000, split: { kitchen: 100_000, roof: 5_000 }, notes: "Call first" });
      // The line first, then the bid.
      await q("UPDATE rehab_line_items SET committed_cents = 120000 WHERE rehab_id = $1", rehab);
      await request(app).patch(`/api/bids/${bid.id}`).send({ totalCents: 120_000, categoryBreakdown: { kitchen: 120_000 } }).expect(200);
      await request(app).delete(`/api/bids/${bid.id}`).expect(409);
    });

    it("a bid nobody accepted changes freely, whatever the lines say", async () => {
      const bid = await bidOf(100_000);
      await line(rehab, "kitchen", 80_000, 100_000);
      await request(app).patch(`/api/bids/${bid.id}`).send({ categoryBreakdown: { kitchen: 90_000 } }).expect(200);
    });

    /** Hold the project's row, send both, and let go once both are waiting on it. */
    async function atOnce(first: () => request.Test, second: () => request.Test) {
      const { pool } = await import("../../server/db");
      const holder = await pool.connect();
      try {
        const [{ pid }] = (await holder.query("SELECT pg_backend_pid() AS pid")).rows;
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM rehabs WHERE id = $1 FOR UPDATE", [rehab]);
        const waiting = async (n: number) => {
          for (let i = 0; i < 400; i++) {
            const [{ c }] = await q<{ c: number }>("SELECT count(*)::int AS c FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) OR pid IN (SELECT a.pid FROM pg_stat_activity a JOIN pg_stat_activity b ON b.pid = ANY(pg_blocking_pids(a.pid)) WHERE $1 = ANY(pg_blocking_pids(b.pid)))", pid);
            if (c >= n) return;
            await new Promise((r) => setTimeout(r, 25));
          }
          throw new Error(`only some of the ${n} requests came to wait for the project`);
        };
        const one = first().then((r) => r);
        await waiting(1);
        const two = second().then((r) => r);
        await waiting(2);
        await holder.query("COMMIT");
        return (await Promise.all([one, two])).map((r) => r.status);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
      }
    }
    const committed = async () => (await q<{ c: number }>("SELECT committed_cents::int AS c FROM rehab_line_items WHERE rehab_id = $1", rehab))[0].c;
    const apply = (id: string) => () => request(app).post(`/api/bids/${id}/apply-to-lines`).send({ categories: ["kitchen"] });
    const remove = (id: string) => () => request(app).delete(`/api/bids/${id}`);
    const accept = (id: string) => () => request(app).post(`/api/bids/${id}/accept`).send({});
    const edit = (id: string) => () => request(app).patch(`/api/bids/${id}`).send({ categoryBreakdown: { kitchen: 70_000 } });

    it("applying and removing a bid at the same moment never leaves an amount with no bid behind it", async () => {
      const bid = await bidOf(100_000, { is_accepted: true });
      await line(rehab, "kitchen", 80_000);
      expect(await atOnce(apply(bid.id), remove(bid.id))).toEqual([200, 409]);
      expect([await committed(), await left()]).toEqual([100_000, [bid.id]]);
      await q("UPDATE rehab_line_items SET committed_cents = 0 WHERE rehab_id = $1", rehab);
      expect(await atOnce(remove(bid.id), apply(bid.id))).toEqual([200, 404]);
      expect([await committed(), await left()]).toEqual([0, []]);
    });

    it("applying and changing a bid at the same moment commits the amount the bid ends up with", async () => {
      const bid = await bidOf(100_000, { is_accepted: true });
      await line(rehab, "kitchen", 80_000);
      expect(await atOnce(edit(bid.id), apply(bid.id))).toEqual([200, 200]);
      expect(await committed()).toBe(70_000);
    });

    it("accepting and removing a bid at the same moment never leaves the others rejected with nothing accepted", async () => {
      const state = () => q("SELECT id, is_accepted AS yes, rejected_at IS NOT NULL AS no FROM bid_estimates WHERE rehab_id = $1", rehab);
      const other = await bidOf(90_000);
      for (const order of [0, 1]) {
        const bid = await bidOf(100_000);
        const both = [accept(bid.id), remove(bid.id)];
        expect(await atOnce(both[order], both[1 - order])).toEqual(order === 0 ? [200, 200] : [200, 404]);
        expect(await state()).toEqual([{ id: other.id, yes: false, no: false }]);
      }
    });

    it("accepting a second bid says which lines still hold the first one's amounts, until it is applied", async () => {
      const held = async () => (await get(`/api/rehabs/${rehab}/bids`)).committedFromOtherBids;
      const first = await bidOf(150_000, { category_breakdown: JSON.stringify({ kitchen: 100_000, flooring: 50_000 }) });
      await q("UPDATE contractors SET name = 'First GC' WHERE id = $1", first.contractor);
      const second = await bidOf(90_000);
      await line(rehab, "kitchen", 80_000, 100_000);
      await line(rehab, "flooring", 40_000, 50_000);
      await line(rehab, "roof", 40_000, 45_000); // typed by hand: no bid says this
      expect(await held(), "nothing is accepted yet").toEqual([]);
      await accept(first.id)().expect(200);
      expect(await held(), "the lines are the accepted bid's own").toEqual([]);

      await accept(second.id)().expect(200);
      const sorted = (await held()).sort((a: { category: string }, b: { category: string }) => a.category.localeCompare(b.category));
      expect(sorted).toEqual([
        { lineId: expect.any(String), category: "flooring", committedCents: 50_000, acceptedCents: null, contractorName: "First GC" },
        { lineId: expect.any(String), category: "kitchen", committedCents: 100_000, acceptedCents: 90_000, contractorName: "First GC" },
      ]);
      await request(app).post(`/api/bids/${second.id}/apply-to-lines`).send({ categories: ["kitchen"], replaceCommitted: true }).expect(200);
      expect((await held()).map((l: { category: string }) => l.category)).toEqual(["flooring"]);
    });

    it("an accepted bid stays while its amounts are committed on the lines, then goes and the others open up again", async () => {
      const accepted = await bidOf(100_000, { is_accepted: true });
      const other = await bidOf(90_000, { rejected_at: "2026-12-01T00:00:00Z" });
      await line(rehab, "kitchen", 80_000, 100_000);
      const r = await request(app).delete(`/api/bids/${accepted.id}`);
      expect(r.status).toBe(409);
      expect(r.body.message).toContain("kitchen $1,000.00");
      expect(r.body.message).toContain("Change those committed amounts first");
      expect(await left()).toHaveLength(2);

      await q("UPDATE rehab_line_items SET committed_cents = 0 WHERE rehab_id = $1", rehab);
      await request(app).delete(`/api/bids/${accepted.id}`).expect(200);
      expect(await q("SELECT id, rejected_at FROM bid_estimates WHERE rehab_id = $1", rehab)).toEqual([{ id: other.id, rejected_at: null }]);
    });
  });
});
