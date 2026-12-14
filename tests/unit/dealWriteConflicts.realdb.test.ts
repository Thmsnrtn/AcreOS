/**
 * DEFECT-0276 (2), against a REAL database built from this repository: a deal
 * write that loses a race is refused, nothing is written, and the route
 * answers 409.
 *
 * The race is made deterministic with a row lock, not with timing. A second
 * transaction moves the deal to `cancelled` and holds the row uncommitted.
 * The write under test then reads the committed stage (`negotiating`), passes
 * the state machine against it, and its UPDATE waits on the lock (the test
 * waits until Postgres reports it waiting). The holder commits. Without the
 * compare-and-set the UPDATE now overwrites the cancellation: a cancelled deal
 * comes back as `offer_sent`. With it, the UPDATE matches nothing and the
 * repository throws `DealVersionConflictError`.
 *
 * The named-version lock (`expectedUpdatedAt`) is driven too: a row whose
 * `updated_at` came from the column default holds microseconds, while a
 * version reaches a caller through JSON with milliseconds, so it compares at
 * millisecond precision. An exact compare refused the current version of
 * every such row.
 *
 * SYNTHETIC data only; every run uses its own tagged orgs.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("dealWriteConflicts.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `dwc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let otherOrgId = 0;

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
async function routes(): Promise<Record<string, Handler>> {
  const out: Record<string, Handler> = {};
  const app: Record<string, unknown> = {};
  for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
    app[m] = (path: string, ...args: unknown[]) => {
      if (typeof path === "string") out[`${m.toUpperCase()} ${path}`] = args[args.length - 1] as Handler;
    };
  }
  (await import("../../server/routes-deals")).registerDealRoutes(app as never);
  return out;
}
function res() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: unknown) => ((r.body = b), r);
  r.send = (b: unknown) => ((r.body = b), r);
  return r;
}
const req = (id: number, body: Record<string, unknown>) => ({
  params: { id: String(id) },
  body,
  organization: { id: orgId, settings: {} },
  organizationId: orgId,
  user: { id: `${tag}-owner` },
  headers: {},
  ip: "127.0.0.1",
  socket: {},
});

async function newDeal(status = "negotiating", inOrg = orgId): Promise<number> {
  const { db } = await import("../../server/db");
  const { properties, deals } = await import("@shared/schema");
  const [p] = await db
    .insert(properties)
    .values({ organizationId: inOrg, apn: `${tag}-${Math.random().toString(36).slice(2, 8)}`, address: "1 Race Rd", county: "Llano", state: "TX", sizeAcres: "10" } as never)
    .returning();
  const [d] = await db.insert(deals).values({ organizationId: inOrg, propertyId: p.id, type: "acquisition", status } as never).returning();
  return d.id;
}

async function statusOf(dealId: number): Promise<string | null> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`SELECT status FROM deals WHERE id = ${dealId}`);
  return ((r as unknown as { rows: Array<{ status: string | null }> }).rows[0]?.status) ?? null;
}

/**
 * Hold `dealId` moved to `cancelled`, uncommitted, while `write` runs; release
 * once `write`'s UPDATE is waiting on the row lock. Returns write's outcome.
 */
async function raceAgainstCancellation<T>(dealId: number | number[], write: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  const { db, pool } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const ids = Array.isArray(dealId) ? dealId : [dealId];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const holder = db.transaction(async (tx) => {
    await tx.execute(sql`UPDATE deals SET status = 'cancelled' WHERE id = ${ids[0]}`);
    locked();
    await gate;
  });
  await isLocked;
  const outcome = write().then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
  // Wait until Postgres reports an UPDATE of deals blocked on a lock.
  const end = Date.now() + 20_000;
  for (;;) {
    // pg_stat_activity is a catalog view, not an application table, so this
    // is a plain driver query: rawSqlColumnsExist can only check sql`` templates
    // against tables declared in shared/schema, and has no columns to check here.
    const r = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'update "deals"%'`,
    );
    const n = r.rows[0]?.n ?? 0;
    if (n > 0) break;
    if (Date.now() > end) {
      release();
      await holder;
      throw new Error("the write under test never reached its UPDATE while the row was held");
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  release();
  await holder;
  return outcome;
}

describe.runIf(realDbAvailable)("a deal write that loses a race is refused, and answered 409 (DEFECT-0276 (2))", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-owner` } as never).returning();
    const [other] = await db.insert(organizations).values({ name: `${tag}x`, slug: `${tag}x`, ownerId: `${tag}-x` } as never).returning();
    orgId = org.id;
    otherOrgId = other.id;
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const id of [orgId, otherOrgId].filter(Boolean)) {
      // Children first, each by the key it really has. No .catch: a cleanup
      // that fails must fail the run, not leave rows behind unseen.
      await db.execute(sql`DELETE FROM deal_checklists WHERE deal_id IN (SELECT id FROM deals WHERE organization_id = ${id})`);
      await db.execute(sql`DELETE FROM deals WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`);
      // audit_log rows are hash-chained and cannot be deleted (the
      // audit_log_chain_block trigger), so an org that wrote one stays as an empty shell.
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id} AND NOT EXISTS (SELECT 1 FROM audit_log WHERE organization_id = ${id})`);
    }
  });

  it("repository: a stage move validated against a stage that changed before the write is refused, and the cancellation stands", async () => {
    const { storage } = await import("../../server/storage");
    const { DealVersionConflictError } = await import("../../server/storage/dealRepo");
    const id = await newDeal();
    const got = await raceAgainstCancellation(id, () => storage.updateDeal(id, { status: "offer_sent" }, undefined, orgId));
    expect(got.ok).toBe(false);
    expect((got as { error: unknown }).error).toBeInstanceOf(DealVersionConflictError);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("repository control: the same move with no competing write is made", async () => {
    const { storage } = await import("../../server/storage");
    const id = await newDeal();
    const d = await storage.updateDeal(id, { status: "offer_sent" }, undefined, orgId);
    expect(d.status).toBe("offer_sent");
  });

  it("repository: a field patch that changes no stage is not pinned to the stage", async () => {
    const { storage } = await import("../../server/storage");
    const id = await newDeal();
    const got = await raceAgainstCancellation(id, () => storage.updateDeal(id, { notes: `${tag} note` }, undefined, orgId));
    expect(got.ok).toBe(true);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("repository: a bulk stage move is all or nothing — one deal moved first, no deal is written", async () => {
    const { storage } = await import("../../server/storage");
    const { DealVersionConflictError } = await import("../../server/storage/dealRepo");
    const raced = await newDeal();
    const untouched = await newDeal();
    const got = await raceAgainstCancellation([raced, untouched], () => storage.bulkUpdateDeals(orgId, [untouched, raced], { status: "offer_sent" }));
    expect(got.ok).toBe(false);
    expect((got as { error: unknown }).error).toBeInstanceOf(DealVersionConflictError);
    expect(await statusOf(raced)).toBe("cancelled");
    expect(await statusOf(untouched)).toBe("negotiating");
  });

  it("repository control: the bulk move with no competing write moves every deal", async () => {
    const { storage } = await import("../../server/storage");
    const a = await newDeal();
    const b = await newDeal();
    await storage.bulkUpdateDeals(orgId, [a, b], { status: "offer_sent" });
    expect([await statusOf(a), await statusOf(b)]).toEqual(["offer_sent", "offer_sent"]);
  });

  it("repository: bulk ids none of which are this org's write nothing anywhere", async () => {
    const { storage } = await import("../../server/storage");
    const foreign = await newDeal("negotiating", otherOrgId);
    const mine = await newDeal();
    expect(await storage.bulkUpdateDeals(orgId, [foreign], { status: "offer_sent" })).toBe(0);
    expect([await statusOf(foreign), await statusOf(mine)]).toEqual(["negotiating", "negotiating"]);
  });

  it("named version: the version a caller read (through JSON) is accepted on a row stamped by the column default", async () => {
    const { storage } = await import("../../server/storage");
    const id = await newDeal();
    const read = await storage.getDeal(orgId, id);
    const viaJson = new Date(JSON.parse(JSON.stringify(read)).updatedAt);
    const d = await storage.updateDeal(id, { notes: `${tag} v1` }, viaJson, orgId);
    expect(d.notes).toBe(`${tag} v1`);
  });

  it("named version: a version that has moved on is refused and nothing is written", async () => {
    const { storage } = await import("../../server/storage");
    const { DealVersionConflictError } = await import("../../server/storage/dealRepo");
    const id = await newDeal();
    const read = await storage.getDeal(orgId, id);
    const old = new Date(JSON.parse(JSON.stringify(read)).updatedAt);
    await new Promise((r) => setTimeout(r, 5));
    await storage.updateDeal(id, { notes: `${tag} theirs` }, undefined, orgId);
    await expect(storage.updateDeal(id, { notes: `${tag} mine` }, old, orgId)).rejects.toBeInstanceOf(DealVersionConflictError);
    expect((await storage.getDeal(orgId, id))?.notes).toBe(`${tag} theirs`);
  });

  it("named version: another org's deal is not a conflict — it is not there", async () => {
    const { storage } = await import("../../server/storage");
    const foreign = await newDeal("negotiating", otherOrgId);
    const out = await storage.updateDeal(foreign, { notes: "x" }, new Date(), orgId);
    expect(out).toBeUndefined();
  });

  it("route: the mobile swipe that loses the race answers 409 with the reload sentence (it answered 500)", async () => {
    const r = await routes();
    const id = await newDeal();
    const out = res();
    const got = await raceAgainstCancellation(id, () => r["POST /api/deals/:id/advance-stage"](req(id, {}), out));
    expect(got.ok).toBe(true);
    expect(out.statusCode).toBe(409);
    expect(out.body?.error).toBe("CONFLICT");
    expect(String(out.body?.message)).toMatch(/Reload it/);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("route: the edit form that loses the race answers 409 (it answered 400)", async () => {
    const r = await routes();
    const id = await newDeal();
    const out = res();
    const got = await raceAgainstCancellation(id, () => r["PUT /api/deals/:id"](req(id, { status: "offer_sent" }), out));
    expect(got.ok).toBe(true);
    expect(out.statusCode).toBe(409);
    expect(out.body?.error).toBe("CONFLICT");
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("route: the board drag that loses the race answers 409 (it answered 400 with the raw text)", async () => {
    const r = await routes();
    const id = await newDeal();
    const out = res();
    const got = await raceAgainstCancellation(id, () => r["PATCH /api/deals/:id/stage"](req(id, { stage: "offer_sent", force: true }), out));
    expect(got.ok).toBe(true);
    expect(out.statusCode).toBe(409);
    expect(out.body?.error).toBe("CONFLICT");
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("route: the bulk edit that loses the race answers 409 and writes no deal (it answered 500)", async () => {
    const r = await routes();
    const raced = await newDeal();
    const untouched = await newDeal();
    const out = res();
    const got = await raceAgainstCancellation([raced, untouched], () =>
      r["POST /api/deals/bulk-update"](req(0, { ids: [untouched, raced], updates: { status: "offer_sent" } }), out),
    );
    expect(got.ok).toBe(true);
    expect(out.statusCode).toBe(409);
    expect(out.body?.error).toBe("CONFLICT");
    expect([await statusOf(raced), await statusOf(untouched)]).toEqual(["cancelled", "negotiating"]);
  });

  it("route control: the swipe with no competing write answers 200 and moves the deal", async () => {
    const r = await routes();
    const id = await newDeal();
    const out = res();
    await r["POST /api/deals/:id/advance-stage"](req(id, {}), out);
    expect(out.statusCode).toBe(200);
    expect(await statusOf(id)).toBe("offer_sent");
  });
});
