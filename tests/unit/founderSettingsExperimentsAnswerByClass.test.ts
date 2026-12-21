/**
 * Census slice 25 — the founder settings-write and experiment-create routes
 * answer a refusal in their own words and a fault as a 500.
 *
 * Measured on main 804abc17a before the change:
 *   - POST /settings/:key threw its own validation errors and caught EVERY
 *     throw as `Errors.badRequest(res, err.message)`: an unknown knob was a
 *     400, the canonical catalog's refusal came back in its own words, and a
 *     database fault (or the unseeded-key guard) came back as a 400 in the
 *     driver's words.
 *   - POST /experiments passed the raw body to createExperiment, so a body
 *     without `variants` was a 400 reading "Cannot read properties of
 *     undefined (reading 'reduce')", and any fault was a 400 in its own words.
 *   - createExperiment answered `row?.id ?? 0`: an insert that returned no row
 *     was reported as experiment 0 created.
 *
 * Auth and the services are faked; the router is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-f25c";
const LEAK = new RegExp(`${SENTINEL}|Failed query|Cannot read properties|is below min|\\[settings\\]`, "i");

const h = vi.hoisted(() => ({
  setFault: null as unknown,
  createFault: null as unknown,
  setCalls: [] as unknown[],
  createCalls: [] as unknown[],
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/founder", async (orig) => ({
  ...(await orig<object>()),
  isFounderIdentity: () => true,
}));
vi.mock("../../server/services/settings", async () => {
  class SettingsValidationError extends Error {
    constructor(m: string) {
      super(m);
      this.name = "SettingsValidationError";
    }
  }
  return {
    SettingsValidationError,
    setSetting: async (args: unknown) => {
      h.setCalls.push(args);
      if (h.setFault === "catalog") throw new SettingsValidationError(`value 9 is below min 30 ${SENTINEL}`);
      if (h.setFault) throw h.setFault;
      return {};
    },
  };
});
vi.mock("../../server/services/founderSettings", () => ({
  KNOBS: [
    { key: "HORIZON_DAYS", valueType: "number", defaultValue: "90", description: "", category: "general", min: 7, max: 3650 },
    { key: "FEATURE_ON", valueType: "boolean", defaultValue: "false", description: "", category: "general" },
  ],
}));
vi.mock("../../server/services/decisionExperiments", async () => {
  const rules = await import("../../server/services/decisionExperimentRules");
  return {
    variantWeightsSumTo100: rules.variantWeightsSumTo100,
    createExperiment: async (input: unknown) => {
      h.createCalls.push(input);
      if (h.createFault) throw h.createFault;
      return 41;
    },
  };
});

import router from "../../server/routes-founder-intelligence";

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { user: unknown }).user = { id: "founder", email: "f@example.com" };
  next();
});
app.use("/api/founder/intelligence", router);

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.setFault = null;
  h.createFault = null;
  h.setCalls = [];
  h.createCalls = [];
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const set = (key: string, value: unknown) =>
  request(app).post(`/api/founder/intelligence/settings/${key}`).send({ value });

describe("POST /settings/:key", () => {
  it("an unknown knob is a 404, and setSetting is never called", async () => {
    const res = await set(`NOPE_${SENTINEL}`, "1");
    expect(res.status).toBe(404);
    expect(res.body.details).toEqual({ code: "unknown_setting" });
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    expect(h.setCalls).toHaveLength(0);
  });

  it.each([
    ["abc", "not_a_number", "HORIZON_DAYS requires a numeric value"],
    ["3", "below_min", "HORIZON_DAYS minimum is 7"],
    ["9999", "above_max", "HORIZON_DAYS maximum is 3650"],
  ])("a knob refusal (%s) is a 400 in the route's own words", async (value, code, message) => {
    const res = await set("HORIZON_DAYS", value);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
    expect(res.body.details).toEqual({ code });
    expect(h.setCalls).toHaveLength(0);
  });

  it("a boolean knob refuses anything but true|false", async () => {
    const res = await set("FEATURE_ON", "yes");
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ code: "not_a_boolean" });
    expect(h.setCalls).toHaveLength(0);
  });

  it("the catalog's own refusal is a 400 in fixed copy, never its text", async () => {
    h.setFault = "catalog";
    const res = await set("HORIZON_DAYS", "9");
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ code: "outside_catalog_range" });
    expect(res.body.message).toMatch(/outside the range the settings catalog allows/);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it.each([
    ["a database fault", () => new Error(`Failed query: update "platform_settings" ${SENTINEL}`)],
    ["the unseeded-key guard", () => new Error(`[settings] unknown key 'HORIZON_DAYS' ${SENTINEL}`)],
  ])("%s is a 500, not a 400 in its own words", async (_n, fault) => {
    h.setFault = fault();
    const res = await set("HORIZON_DAYS", "90");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a valid value is written, typed", async () => {
    const res = await set("HORIZON_DAYS", "90");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(h.setCalls[0]).toMatchObject({ key: "HORIZON_DAYS", value: 90 });
  });
});

const VALID = {
  name: "Offer tone",
  description: "",
  category: "offers",
  itemType: "",
  variants: [
    { key: "warm", label: "Warm", weight: 50, config: {} },
    { key: "brief", label: "Brief", weight: 50, config: {} },
  ],
  successMetric: "outcome_score_positive",
};
const create = (body: unknown) => request(app).post("/api/founder/intelligence/experiments").send(body as object);

describe("POST /experiments", () => {
  it.each([
    ["no variants", { ...VALID, variants: undefined }],
    ["one variant", { ...VALID, variants: [VALID.variants[0]] }],
    ["weights that do not sum to 100", { ...VALID, variants: [{ ...VALID.variants[0], weight: 10 }, VALID.variants[1]] }],
    ["a blank name", { ...VALID, name: "  " }],
    ["a non-numeric weight", { ...VALID, variants: [{ ...VALID.variants[0], weight: "50" }, VALID.variants[1]] }],
  ])("%s is a 422 and the service is never called", async (_n, body) => {
    const res = await create(body);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    expect(h.createCalls).toHaveLength(0);
  });

  it("an even three-way split (33/33/34) is accepted", async () => {
    const res = await create({
      ...VALID,
      variants: [
        { key: "a", label: "A", weight: 33, config: {} },
        { key: "b", label: "B", weight: 33, config: {} },
        { key: "c", label: "C", weight: 34, config: {} },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 41 });
  });

  it("a fault is a 500, not a 400 in its own words", async () => {
    h.createFault = new Error(`Failed query: insert into "decision_experiments" ${SENTINEL}`);
    const res = await create(VALID);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a valid body reaches the service parsed", async () => {
    const res = await create(VALID);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 41 });
    expect(h.createCalls[0]).toEqual(VALID);
  });
});
