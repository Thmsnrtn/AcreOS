/**
 * POST /api/subdivision/setback-envelope over HTTP (the real router and the
 * real computation; only sign-in, org resolution and the database are stubbed).
 *
 *   - it sits behind sign-in and org resolution, in that order, and a request
 *     that fails either never reaches the geometry;
 *   - a malformed or oversized body is a 422 naming the field, not a 500;
 *   - a good body returns the envelope and each lot's verdict;
 *   - a boundary that crosses itself is answered, not crashed;
 *   - it reads no stored row: the database is never touched;
 *   - one user cannot call it without bound.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  signedIn: true,
  hasOrg: true,
  user: { id: "u-setback-1" },
  order: [] as string[],
  dbTouched: vi.fn(),
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/utils/redis", () => ({ getRedisClient: () => null }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, res: any, next: any) => {
    h.order.push("isAuthenticated");
    if (!h.signedIn) return res.status(401).json({ error: "UNAUTHORIZED", message: "Sign in", statusCode: 401 });
    req.user = h.user;
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, res: any, next: any) => {
    h.order.push("getOrCreateOrg");
    if (!h.hasOrg) return res.status(403).json({ error: "FORBIDDEN", message: "No organization", statusCode: 403 });
    req.organization = { id: 77 };
    req.organizationId = 77;
    next();
  },
}));
// Any database access at all fails the test that caused it.
vi.mock("../../server/db", () => ({
  db: new Proxy({}, { get: (_t, prop) => { h.dbTouched(String(prop)); throw new Error(`db.${String(prop)} reached from the setback route`); } }),
}));
vi.mock("../../server/services/subdivisionEvents", () => ({ emitPlanStatusChange: vi.fn() }));
vi.mock("../../server/services/tax/landExit", () => ({ refuseRedeemableDeedSpend: vi.fn() }));

import { registerSubdivisionPlanRoutes, SETBACK_ENVELOPE_PER_MINUTE } from "../../server/routes-subdivision-plans";
import { clearRateLimitStore } from "../../server/middleware/rateLimit";
import { SETBACK_ENVELOPE_PATH, SETBACK_LIMITS } from "../../shared/subdivision/setbackEnvelope";
import { BOW_TIE, CONVEX, rect } from "../helpers/setbackFixtures";

const app = () => {
  const a = express();
  a.use(express.json({ limit: "1mb" }));
  registerSubdivisionPlanRoutes(a);
  return a;
};
const post = (body: unknown) => request(app()).post(SETBACK_ENVELOPE_PATH).send(body as object);
const GOOD = {
  setbackFeet: 25,
  boundary: CONVEX,
  lots: [
    { id: "in", coordinates: rect(-97.7425, 30.2678, -97.7418, 30.2685) },
    { id: "out", coordinates: rect(-97.745, 30.2678, -97.7445, 30.2685) },
  ],
};

beforeEach(() => {
  h.signedIn = true;
  h.hasOrg = true;
  h.user = { id: `u-setback-${Math.random().toString(36).slice(2)}` };
  h.order.length = 0;
  h.dbTouched.mockReset();
  clearRateLimitStore();
});

describe("POST /api/subdivision/setback-envelope", () => {
  it("is the path the client calls", () => {
    expect(SETBACK_ENVELOPE_PATH).toBe("/api/subdivision/setback-envelope");
  });

  it("returns the envelope and each lot's verdict for a good body, reading no stored row", async () => {
    const res = await post(GOOD);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.setbackFeet).toBe(25);
    expect(res.body.envelope.geometry.type).toBe("Polygon");
    expect(res.body.envelope.geometry.coordinates[0]).toHaveLength(5);
    expect(res.body.lots).toEqual([{ id: "in", verdict: "within" }, { id: "out", verdict: "outside" }]);
    expect(res.body.counts).toEqual({ within: 1, outside: 1, unchecked: 0 });
    expect(h.dbTouched).not.toHaveBeenCalled();
    expect(h.order).toEqual(["isAuthenticated", "getOrCreateOrg"]);
  });

  it("a signed-out request is refused before org resolution and before any geometry", async () => {
    h.signedIn = false;
    const res = await post(GOOD);
    expect(res.status).toBe(401);
    expect(res.body.envelope).toBeUndefined();
    expect(h.order).toEqual(["isAuthenticated"]);
  });

  it("a request with no organization is refused", async () => {
    h.hasOrg = false;
    const res = await post(GOOD);
    expect(res.status).toBe(403);
    expect(res.body.envelope).toBeUndefined();
  });

  it("a malformed body is a 422 in the standard error shape", async () => {
    for (const body of [
      {},
      { ...GOOD, setbackFeet: 0 },
      { ...GOOD, setbackFeet: SETBACK_LIMITS.maxSetbackFeet + 1 },
      { ...GOOD, boundary: "not geometry" },
      { ...GOOD, boundary: [[[-97, 30], [-96, 30], [-97, 30]]] },
      { ...GOOD, lots: [{ coordinates: GOOD.lots[0].coordinates }] },
    ]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(422);
      expect(res.body.statusCode).toBe(422);
      expect(typeof res.body.message).toBe("string");
      expect(res.body.envelope).toBeUndefined();
    }
  });

  it("a body over a size limit is a 422, not a computation", async () => {
    const lots = Array.from({ length: SETBACK_LIMITS.maxLots + 1 }, (_, i) => ({ id: `l${i}`, coordinates: GOOD.lots[0].coordinates }));
    const res = await post({ ...GOOD, lots });
    expect(res.status).toBe(422);
  });

  it("a boundary that crosses itself is answered as not computed — no envelope, no passing lot, no 500", async () => {
    const res = await post({ ...GOOD, boundary: BOW_TIE });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("boundary_invalid");
    expect(res.body.envelope).toBeNull();
    expect(res.body.counts).toEqual({ within: 0, outside: 0, unchecked: 2 });
  });

  it("one user is capped per minute; another user is not affected", async () => {
    const a = app();
    h.user = { id: "u-setback-heavy" };
    const small = { setbackFeet: 25, boundary: CONVEX, lots: [] };
    for (let i = 0; i < SETBACK_ENVELOPE_PER_MINUTE; i++) {
      const ok = await request(a).post(SETBACK_ENVELOPE_PATH).send(small);
      expect(ok.status, `request ${i + 1}`).toBe(200);
    }
    const over = await request(a).post(SETBACK_ENVELOPE_PATH).send(small);
    expect(over.status).toBe(429);
    expect(over.body.envelope).toBeUndefined();

    h.user = { id: "u-setback-other" };
    expect((await request(a).post(SETBACK_ENVELOPE_PATH).send(small)).status).toBe(200);
  });
});
