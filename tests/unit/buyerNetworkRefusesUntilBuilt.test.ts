/**
 * Founder ruling 2026-12-20 (#1043 7888612269, item 7): the frozen
 * buyer-network satellite is CURED IN PLACE before any unfreeze is considered.
 * Its routes must stop returning fake success: an honest refusal, or a real
 * save. Deletion was not chosen.
 *
 * Every handler in server/routes-buyer-network.ts was a stub. `POST /buyers`
 * and `POST /alerts` answered 201 `{ success: true }` with an id made from the
 * clock and saved nothing; the reads answered empty lists and zero analytics a
 * caller could not tell from a real, empty network. No store backs any of
 * them, so each one now refuses 501 NOT_IMPLEMENTED.
 *
 * POPULATION: the routes are read from the real router's own stack, not from a
 * list in this file, so a stub route added later is in the population the
 * moment it is registered, and fails here until it refuses too. A floor pins
 * that the stack walk still finds the eight routes the ruling covered.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import buyerNetworkRouter from "../../server/routes-buyer-network";
import { stripComments } from "../helpers/stripComments";

type Layer = { route?: { path: string; methods: Record<string, boolean> } };

function registeredRoutes(): Array<{ method: string; path: string }> {
  const stack = (buyerNetworkRouter as unknown as { stack: Layer[] }).stack;
  const out: Array<{ method: string; path: string }> = [];
  for (const layer of stack) {
    if (!layer.route) continue;
    for (const [m, on] of Object.entries(layer.route.methods)) if (on) out.push({ method: m, path: layer.route.path });
  }
  return out;
}

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, { organization: { id: 42 }, organizationId: 42 });
    next();
  });
  a.use("/api/buyer-network", buyerNetworkRouter);
  return a;
}

const fill = (p: string) =>
  p.replace(":state", "TX").replace(":id", "7").replace(":propertyId", "11");

// A body that the old stubs accepted and "saved".
const FULL_BODY = {
  name: "Cash Buyer LLC",
  email: "buyer@example.test",
  phone: "555-0100",
  targetStates: ["TX"],
  minBudget: 10000,
  maxBudget: 90000,
  buyerId: 7,
  criteria: { state: "TX", maxPrice: 90000 },
  notificationChannels: ["email"],
};

async function call(method: string, p: string) {
  const url = `/api/buyer-network${fill(p)}`;
  const r = request(app());
  if (method === "get") return r.get(url);
  if (method === "post") return r.post(url).send(FULL_BODY);
  if (method === "put") return r.put(url).send(FULL_BODY);
  if (method === "patch") return r.patch(url).send(FULL_BODY);
  if (method === "delete") return r.delete(url);
  throw new Error(`unhandled method ${method} — extend call()`);
}

describe("the frozen buyer network refuses until it is built (ruling item 7)", () => {
  const routes = registeredRoutes();

  it("the stack walk finds every route the ruling covered (vacuity floor)", () => {
    expect(routes.length).toBeGreaterThanOrEqual(8);
    const keys = routes.map((r) => `${r.method.toUpperCase()} ${r.path}`);
    for (const k of [
      "POST /buyer-network/buyers",
      "POST /buyer-network/alerts",
      "GET /buyer-network/buyers",
      "GET /buyer-network/buyers/:id",
      "GET /buyer-network/demand/:state",
      "GET /buyer-network/matches/:propertyId",
      "GET /buyer-network/analytics",
      "GET /buyer-network/heatmap",
    ]) {
      expect(keys, k).toContain(k);
    }
  });

  it("every registered route answers 501 NOT_IMPLEMENTED in the standard error shape", async () => {
    for (const { method, path: p } of routes) {
      const res = await call(method, p);
      const label = `${method.toUpperCase()} ${p}`;
      expect(res.status, label).toBe(501);
      expect(res.body.error, label).toBe("NOT_IMPLEMENTED");
      expect(res.body.statusCode, label).toBe(501);
      expect(res.body.message, label).toMatch(/is not built: There is no buyer-network store yet/);
    }
  });

  it("no route claims success, an id, or a record — the old fake-save shape is gone", async () => {
    for (const { method, path: p } of routes) {
      const res = await call(method, p);
      const label = `${method.toUpperCase()} ${p}`;
      for (const k of ["success", "id", "buyer", "alert", "buyers", "matches", "analytics", "heatmap", "features", "total"]) {
        expect(res.body, `${label} carries ${k}`).not.toHaveProperty(k);
      }
    }
  });

  it("a complete, valid buyer profile is still refused, not saved (201 was the lie)", async () => {
    // The router's paths repeat the mount's prefix, so the served path is
    // /api/buyer-network/buyer-network/buyers (flagged in the PR, not changed
    // here: the surface is frozen).
    const res = await request(app()).post("/api/buyer-network/buyer-network/buyers").send(FULL_BODY);
    expect(res.status).toBe(501);
    expect(JSON.stringify(res.body)).not.toContain("Cash Buyer LLC");
  });

  it("the source writes no raw status, no clock-made id, and no success flag", () => {
    const code = stripComments(
      readFileSync(path.resolve(__dirname, "../../server/routes-buyer-network.ts"), "utf8"),
    );
    expect(code).not.toMatch(/\bsuccess\s*:/);
    expect(code).not.toMatch(/\bclock\b|Date\.now|Math\.random/);
    expect(code).not.toMatch(/\bres\.(status|json|send)\s*\(/);
    expect(code).toMatch(/Errors\.notImplemented\(/);
  });
});
