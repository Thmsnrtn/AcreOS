/**
 * Two people, or two tabs, writing the same next thing at the same moment: the
 * database refuses the second, and what each place says or does about it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("databaseRefusalsAreRecognised.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (_q: unknown, _s: unknown, next: () => void) => next(),
  requireFounder: (_q: unknown, _s: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: unknown, _s: unknown, next: () => void) => next() }));

const tag = `dup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** Runs `second` while `first` holds the row it also wants, then lets `first` in. */
async function raced<T>(first: (tx: any) => Promise<unknown>, second: () => Promise<T>): Promise<T> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  let after!: Promise<T>;
  await db.transaction(async (tx) => {
    await first(tx);
    after = Promise.resolve().then(second);
    after.catch(() => undefined);
    // Wait until the second write is stopped by this one, not for a fixed time.
    const pid = Number(((await tx.execute(sql`SELECT pg_backend_pid() AS pid`)).rows[0] as { pid: number }).pid);
    for (let i = 0; i < 200; i++) {
      const r = await db.execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`);
      if (Number((r.rows[0] as { n: number }).n) > 0) return;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error("the second write never met the first");
  });
  return after;
}

describe.runIf(realDbAvailable)("a write the database refuses as already taken — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let orgId = 0;
  let app: express.Express;

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` }).returning({ id: organizations.id });
    orgId = org.id;
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: orgId };
      req.organizationId = orgId;
      req.user = { id: `${tag}-o` };
      next();
    });
    app.use("/api/wholesale", (await import("../../server/routes-wholesale-buy-box")).default);
    (await import("../../server/routes-founder-letters")).registerFounderLetterRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { communityLetters } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    await db.delete(communityLetters).where(eq(communityLetters.slug, tag));
    if (orgId) await deleteOrgRows(db, [orgId]).catch(() => undefined);
    await pool.end();
  });

  it("a buy box saved from two tabs at once asks the second to reload", async () => {
    const { wholesaleBuyBoxes } = await import("@shared/schema");
    const criteria = { states: ["TX"], maxPurchasePriceCents: 20_000_000, staleAfterDays: 30 };
    const res = await raced(
      (tx) => tx.insert(wholesaleBuyBoxes).values({ organizationId: orgId, version: 1, criteria, createdBy: `${tag}-o` }),
      async () => request(app).post("/api/wholesale/buy-box").send({ criteria }),
    );
    expect(res.status).toBe(409);
    expect(res.body.message).toBe("Your buy box was saved from another tab at the same moment. Reload and save again.");
  });

  it("a letter whose address is taken says so", async () => {
    const letter = { slug: tag, subject: "Spring", htmlBody: "<p>Hello from the land desk.</p>" };
    expect((await request(app).post("/api/founder/letters").send(letter)).status).toBe(200);
    const again = await request(app).post("/api/founder/letters").send(letter);
    expect([again.status, again.body.message]).toEqual([400, "Slug already in use"]);
  });

  it("a parcel release promoted while another was takes the next place instead of failing", async () => {
    const { datasetReleasePointer } = await import("@shared/schema");
    const store = await import("../../server/services/landData/releases/releaseStore");
    const manifest = (suffix: string) => {
      const m = JSON.parse(readFileSync(path.join(__dirname, "../fixtures/releases/base.synthetic.json"), "utf8")).manifest;
      for (const c of m.counties) c.county = `${c.county} ${tag.replaceAll("-", " ")} ${suffix}`;
      return m;
    };
    const a = await store.storeRelease(manifest("a"), "test");
    const b = await store.storeRelease(manifest("b"), "test");
    const before = await store.loadPointerHistory();
    const at = new Date(Math.max(Date.now(), ...before.map((e) => Date.parse(e.at))) + 1000);
    const { DATASET } = await import("../../server/services/landData/releases/releaseManifest");
    // What the first mover writes, worked out the way the store does it.
    const { promote } = await import("../../server/services/landData/releases/releasePointer");
    const first = promote(before, a.releaseId, { at, actor: "test", reason: "first" }, new Set([a.releaseId, b.releaseId])).entry;
    const entry = await raced(
      (tx) => tx.insert(datasetReleasePointer).values({ ...first, dataset: DATASET, at: new Date(first.at) }),
      () => store.movePointer({ kind: "promote", releaseId: b.releaseId }, { at: new Date(at.getTime() + 1000), actor: "test", reason: "second" }),
    );
    expect(entry).toMatchObject({ seq: first.seq + 1, releaseId: b.releaseId, previousReleaseId: a.releaseId });
  });
});
