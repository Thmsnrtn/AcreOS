/**
 * Founder ruling 2026-12-15 (desk relay 7739980497, item 2): the marketplace
 * match notify door must not report notifications it does not send.
 *
 * `POST /api/matching/:id/notify` answered `{ notified: N }`, where N was the
 * number of matched buyers. The service behind it only logged "Would notify N
 * matched buyers". No email, push or in-app notice was sent. The door now
 * refuses with 501 NOT_IMPLEMENTED, the same shape as its siblings `/run` and
 * `DELETE /:id`, until a real notification path exists.
 *
 * This is the honesty fix only. The router stays mounted behind the
 * `feature_marketplace` ladder flag (marketplaceLadderIsClosed.test.ts).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({ calls: [] as string[] }));

// Every service method the router could reach is recorded. The refusal must
// answer without touching the service at all.
vi.mock("../../server/services/matchmaking", () => ({
  matchmaking: new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (typeof prop !== "string" || prop === "then") return undefined;
        return async (...args: unknown[]) => {
          h.calls.push(prop);
          return prop === "findBuyersForListing" ? [{ id: 1 }, { id: 2 }, { id: 3 }] : args.length;
        };
      },
    },
  ),
}));

import matchingRouter from "../../server/routes-matching";

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as express.Request & { organization: { id: number } }).organization = { id: 42 };
    next();
  });
  a.use("/api/matching", matchingRouter);
  return a;
}

beforeEach(() => {
  h.calls.length = 0;
});

describe("POST /api/matching/:id/notify refuses until it can send", () => {
  it("answers 501 NOT_IMPLEMENTED in the standard error shape", async () => {
    const res = await request(app()).post("/api/matching/7/notify").send({});
    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({
      error: "NOT_IMPLEMENTED",
      statusCode: 501,
      message: "Match notification endpoint not implemented",
    });
  });

  it("never claims a count of notifications", async () => {
    const res = await request(app()).post("/api/matching/7/notify").send({});
    expect(res.body).not.toHaveProperty("notified");
    expect(JSON.stringify(res.body)).not.toMatch(/notified/i);
  });

  it("does not reach the matchmaking service", async () => {
    await request(app()).post("/api/matching/7/notify").send({});
    expect(h.calls).toEqual([]);
  });

  it("refuses the same way whatever the id", async () => {
    for (const id of ["7", "abc", "0"]) {
      const res = await request(app()).post(`/api/matching/${id}/notify`).send({});
      expect(res.status, `id ${id}`).toBe(501);
      expect(res.body.error, `id ${id}`).toBe("NOT_IMPLEMENTED");
    }
  });

  it("has the same shape as its two refusing siblings", async () => {
    const a = app();
    const shapes = await Promise.all([
      request(a).post("/api/matching/run").send({}),
      request(a).delete("/api/matching/7"),
      request(a).post("/api/matching/7/notify").send({}),
    ]);
    for (const r of shapes) {
      expect(r.status).toBe(501);
      expect(Object.keys(r.body).sort()).toEqual(Object.keys(shapes[0].body).sort());
      expect(r.body.error).toBe("NOT_IMPLEMENTED");
    }
  });

  it("leaves the two working doors working", async () => {
    const a = app();
    const buyers = await request(a).get("/api/matching/7/buyers");
    expect(buyers.status).toBe(200);
    expect(buyers.body.matches).toHaveLength(3);
    const top = await request(a).get("/api/matching/top-matches");
    expect(top.status).toBe(200);
    expect(h.calls).toEqual(["findBuyersForListing", "getRecommendations"]);
  });
});

describe("the matchmaking service has no method that pretends to notify", () => {
  it("exposes no notify method a door could wire back", async () => {
    const actual = await vi.importActual<typeof import("../../server/services/matchmaking")>(
      "../../server/services/matchmaking",
    );
    const svc = actual.matchmaking as object;
    const names = new Set<string>();
    for (let o: object | null = svc; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const n of Object.getOwnPropertyNames(o)) names.add(n);
    }
    // Vacuity guard: the service was read, and its real methods are there.
    expect(names.has("findBuyersForListing")).toBe(true);
    expect(names.has("getRecommendations")).toBe(true);
    expect([...names].filter((n) => /notif/i.test(n))).toEqual([]);
  });
});
