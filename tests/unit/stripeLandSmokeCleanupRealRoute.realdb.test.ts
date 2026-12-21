/**
 * The Land smoke's per-run cleanup, run against the product's OWN note routes
 * on a real database: the shape its confirm reads is the shape the product
 * stores and serves.
 *
 * WHY THIS EXISTS. The first cleanup confirmed a note by a borrower name that
 * setup sent. POST /api/notes parses its body through insertNoteSchema, which
 * has no such field, and the notes table has no name column, so no read-back
 * could ever carry it. Its unit test mocked a GET response that carried the
 * name, which is a shape the product cannot produce, so the test was green
 * while the cleanup failed on every staging run and the smoke org
 * re-accumulated one note per run (desk 7818441335, run 50140302713).
 *
 * So this test fakes no response. It POSTs the exact body setup sends
 * (`fixtureNoteCreateBody()`, which setup imports), then hands `cleanupFixture`
 * a request function that drives the real routes, and asserts:
 *   1. the confirm passes on the real read-back and the note is soft-deleted
 *      (deleted_at set, row kept, no longer served);
 *   2. a re-run finds it already gone (404), which is not a failure;
 *   3. a real note with other terms, in the same org, is refused and kept;
 *   4. a fixture note's payment rows survive the cleanup (#1448: the delete
 *      is soft, and payments.note_id is ON DELETE RESTRICT).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("stripeLandSmokeCleanupRealRoute.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Authentication, org resolution and the role check are not under test: the
// org arrives on a header, and the operator holds every permission.
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "land-smoke-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")), subscriptionTier: "scale" }; next(); } };
});
vi.mock("../../server/utils/permissions", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/utils/permissions")>();
  return { ...original, requirePermission: () => (_req: any, _res: any, next: any) => next() };
});
vi.mock("../../server/middleware/usageLimitGate", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/usageLimitGate")>();
  return { ...original, usageLimitGate: () => (_req: any, _res: any, next: any) => next() };
});
vi.mock("../../server/services/usageLimits", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/services/usageLimits")>();
  return { ...original, checkUsageLimit: async () => ({ allowed: true }) };
});

// @ts-expect-error — plain ESM script module with no type declarations
import { cleanupFixture, fixtureNoteCreateBody } from "../../scripts/lib/stripe-land-smoke-cleanup.mjs";

const tag = `lsc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let app: express.Express;
const quiet = () => undefined;

/** cleanupFixture's request contract, driven through the real routes. */
async function viaRoutes(path: string, init: { method: string; body?: string }) {
  const r = request(app);
  const call = init.method === "DELETE" ? r.delete(path) : r.get(path);
  const res = await call.set("x-test-org-id", String(orgId));
  return { status: res.status, text: res.text };
}

async function q(text: TemplateStringsArray, ...vals: unknown[]) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql(text, ...vals));
  return (r as unknown as { rows: Array<Record<string, any>> }).rows;
}

async function createViaRoute(body: Record<string, unknown>): Promise<number> {
  const res = await request(app).post("/api/notes").set("x-test-org-id", String(orgId)).send(body);
  expect(res.status, res.text).toBe(201);
  expect(Number.isInteger(res.body.id)).toBe(true);
  return res.body.id as number;
}

describe.runIf(realDbAvailable)("Land smoke cleanup, against the product's own note routes (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [o] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = o.id;
    const { registerFinanceRoutes } = await import("../../server/routes-finance");
    app = express();
    app.use(express.json());
    registerFinanceRoutes(app);
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      await q`DELETE FROM payments WHERE organization_id = ${orgId}`;
      // payments.note_id is ON DELETE RESTRICT; the payments are gone first.
      await q`DELETE FROM notes WHERE organization_id = ${orgId}`;
    }
    await pool.end();
  });

  it("setup's own body creates a note whose read-back passes the confirm; cleanup soft-deletes it; a re-run finds it gone", async () => {
    const noteId = await createViaRoute(fixtureNoteCreateBody());

    const readBack = await viaRoutes(`/api/notes/${noteId}`, { method: "GET" });
    expect(readBack.status).toBe(200);
    expect(JSON.parse(readBack.text), "the read-back really has no borrower name to confirm by").not.toHaveProperty("borrowerName");

    const out = await cleanupFixture({ noteId }, viaRoutes, quiet);
    expect(out.steps.map((s: { outcome: string }) => s.outcome), JSON.stringify(out.steps)).toEqual(["done", "done"]);
    expect(out.complete).toBe(true);

    const [row] = await q`SELECT id, deleted_at FROM notes WHERE id = ${noteId}`;
    expect(row, "soft delete: the row is kept").toBeTruthy();
    expect(row.deleted_at, "soft delete: deleted_at is stamped").not.toBeNull();
    expect((await viaRoutes(`/api/notes/${noteId}`, { method: "GET" })).status).toBe(404);

    const again = await cleanupFixture({ noteId }, viaRoutes, quiet);
    expect(again.complete).toBe(true);
    expect(again.steps.map((s: { outcome: string }) => s.outcome)).toEqual(["already_gone"]);
  });

  it("a real note with other terms in the same org is refused, reported, and kept live", async () => {
    const realId = await createViaRoute({ originalPrincipal: "250000", interestRate: "7.25", termMonths: 360, status: "performing" });
    const out = await cleanupFixture({ noteId: realId }, viaRoutes, quiet);
    expect(out.complete).toBe(false);
    expect(out.steps).toHaveLength(1);
    expect(out.steps[0]).toMatchObject({ step: "confirm fixture note", outcome: "failed" });
    expect(out.steps[0].detail).toContain("not deleted");
    const [row] = await q`SELECT deleted_at FROM notes WHERE id = ${realId}`;
    expect(row.deleted_at).toBeNull();
    expect((await viaRoutes(`/api/notes/${realId}`, { method: "GET" })).status).toBe(200);
  });

  it("a fixture note's payment rows survive its cleanup", async () => {
    const noteId = await createViaRoute(fixtureNoteCreateBody());
    const [p] = await q`
      INSERT INTO payments (organization_id, note_id, amount, principal_amount, interest_amount, payment_date, due_date, status)
      VALUES (${orgId}, ${noteId}, '687.10', '266.72', '420.38', now(), now(), 'completed') RETURNING id`;
    const out = await cleanupFixture({ noteId }, viaRoutes, quiet);
    expect(out.complete, JSON.stringify(out.steps)).toBe(true);
    const kept = await q`SELECT id, note_id FROM payments WHERE id = ${p.id}`;
    expect(kept).toEqual([{ id: p.id, note_id: noteId }]);
  });
});
