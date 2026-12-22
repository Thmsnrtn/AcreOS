/**
 * Census slice 39 — POST /api/seller-motivation/rescore-org answers the batch
 * rescorer's refusal by its CLASS, with fixed public copy, and any other throw
 * as a 500.
 *
 * Measured on main 537761d08 before the change:
 *   - the route recognised the refusal by searching the thrown text for
 *     "rescoreLeadsForOrg cannot score anything", so ANY error carrying that
 *     phrase — a fault included — was answered as a 501;
 *   - the 501 sent the thrown message itself: an engineer-facing paragraph
 *     naming internal functions (rescoreLeadsForOrg,
 *     computeSellerMotivationScore) and describing a past data defect, to a
 *     customer who pressed "re-score".
 *
 * Nothing pinned the 501 at all before this file. The router and the real
 * engine are used; only a fault mode wraps rescoreLeadsForOrg.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-sm39";
const LEAK = new RegExp(
  `${SENTINEL}|rescoreLeadsForOrg|computeSellerMotivationScore|Deal-Hunter|placeholder|Failed query`,
  "i",
);

const h = vi.hoisted(() => ({ fault: null as unknown }));

vi.mock("../../server/services/featureFlags", () => ({
  featureFlagService: { isEnabled: vi.fn(async () => true) },
  buildFlagContext: () => ({ isFounder: false, email: "operator@example.com" }),
}));
vi.mock("../../server/services/founder", () => ({ isFounderEmail: () => false }));
vi.mock("../../server/services/sellerMotivationEngine", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/sellerMotivationEngine")>();
  return {
    ...real,
    rescoreLeadsForOrg: (...a: Parameters<typeof real.rescoreLeadsForOrg>) =>
      h.fault ? Promise.reject(h.fault) : real.rescoreLeadsForOrg(...a),
  };
});

const engine = await import("../../server/services/sellerMotivationEngine");
const { default: epicServicesRouter } = await import("../../server/routes-epic-services");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, { organization: { id: 1 }, user: { id: "u1", email: "operator@example.com" } });
    next();
  });
  a.use("/api", epicServicesRouter);
  return a;
}
const rescore = () => request(app()).post("/api/seller-motivation/rescore-org").send({});

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("the producer throws the refusal as a class", () => {
  it("the real rescoreLeadsForOrg rejects with SellerMotivationRescoreUnavailableError", async () => {
    const vi_ = await vi.importActual<typeof import("../../server/services/sellerMotivationEngine")>(
      "../../server/services/sellerMotivationEngine",
    );
    await expect(vi_.rescoreLeadsForOrg(1)).rejects.toBeInstanceOf(vi_.SellerMotivationRescoreUnavailableError);
  });

  it("the public copy names no internal function and no past defect", () => {
    const copy = engine.SELLER_MOTIVATION_RESCORE_UNAVAILABLE_COPY;
    expect(copy.length).toBeGreaterThan(20);
    expect(copy).not.toMatch(LEAK);
    expect(copy).not.toMatch(/\b[a-z]+[A-Z][A-Za-z]*\b/); // no camelCase identifiers
  });
});

describe("the route answers the refusal by class, with fixed copy", () => {
  it("the real engine's refusal → 501 with the public copy, never the thrown paragraph", async () => {
    const res = await rescore();
    expect(res.status).toBe(501);
    expect(res.body.message).toBe(engine.SELLER_MOTIVATION_RESCORE_UNAVAILABLE_COPY);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a refusal-class instance with any message is still answered with the fixed copy", async () => {
    h.fault = new engine.SellerMotivationRescoreUnavailableError(`internal note ${SENTINEL}`);
    const res = await rescore();
    expect(res.status).toBe(501);
    expect(res.body.message).toBe(engine.SELLER_MOTIVATION_RESCORE_UNAVAILABLE_COPY);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("anything else is a 500 — the class decides, not the text", () => {
  it("a plain Error worded exactly like the refusal → 500, not 501", async () => {
    h.fault = new Error(`rescoreLeadsForOrg cannot score anything: Failed query ${SENTINEL}`);
    const res = await rescore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a driver fault → 500 without its text", async () => {
    h.fault = new Error(`Failed query: select from "leads" ${SENTINEL}`);
    const res = await rescore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a thrown non-Error → 500", async () => {
    h.fault = `string fault ${SENTINEL}`;
    const res = await rescore();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});
