/**
 * The last raw `sendError(…, err.message)` sites the widened census (#1561)
 * found in four route files, each answered by class (2026-12-21):
 *
 *   - routes-deal-underwriting.ts POST /analyze answered EVERY caught error
 *     400 with its text. Worse, the engine never threw on a malformed body:
 *     a string price or a zero hold period came back as NaN/Infinity figures
 *     (serialized null) under a 200. Now the body is validated (422 naming
 *     the field, the engine never runs) and a fault is a 500.
 *   - routes-founder-studio.ts PATCH /dial answered any non-validation error
 *     400 with its text (an unseeded key and a database fault alike), and
 *     POST /dial/reset did the same — and answered `{ ok: true }` when the
 *     scope held no override, a reset reported that never happened. Now an
 *     unseeded key is a 404, a fault is a 500, and reset says `changed`.
 *   - routes-founder-intelligence.ts (4 sites) and routes-finance.ts (1 site)
 *     matched a refusal by its `code` property and sent its `message`: any
 *     error carrying that code — whatever its text — was echoed. They now
 *     match the refusal CLASS and send the one authored constant.
 *
 * The routers run for real; only the services are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { stripComments } from "../helpers/stripComments";

const SENTINEL = "SENTINEL-census-raw-7";
const LEAK = new RegExp(`${SENTINEL}|Failed query`, "i");

const h = vi.hoisted(() => ({
  setSetting: vi.fn(),
  resetSetting: vi.fn(),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/auth/clerkAuth", () => ({
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireFounder: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/services/settings", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/settings")>();
  return {
    SettingsValidationError: real.SettingsValidationError,
    UnknownSettingKey: real.UnknownSettingKey,
    getSettingRow: vi.fn(),
    setSetting: h.setSetting,
    resetSetting: h.resetSetting,
  };
});

import underwritingRouter from "../../server/routes-deal-underwriting";
import { DealUnderwritingService } from "../../server/services/dealUnderwriting";
import { registerFounderStudioRoutes } from "../../server/routes-founder-studio";
import { SettingsValidationError, UnknownSettingKey } from "../../server/services/settings";
import { ATR_CURE_REFUSAL_MESSAGE, AtrDeterminationRequired } from "../../server/storage/noteRepo";

function fault(): Error {
  return Object.assign(new Error(`Failed query: select * from "platform_settings" ${SENTINEL}`), { cause: { code: "57P01" } });
}
function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { organization: unknown; user: unknown }).organization = { id: 42 };
    (req as unknown as { user: unknown }).user = { email: "founder@example.test" };
    next();
  });
  a.use("/api/deal-underwriting", underwritingRouter);
  registerFounderStudioRoutes(a);
  return a;
}
function expectNoLeak(res: request.Response) {
  expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  expect(res.text).not.toMatch(LEAK);
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.setSetting.mockReset();
  h.resetSetting.mockReset();
  vi.restoreAllMocks();
  // Errors.internal echoes the fault's text outside production; the leak
  // checks are about what a production caller sees.
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const GOOD = { purchasePrice: 40000, acreage: 10, state: "TX" };

describe("POST /api/deal-underwriting/analyze", () => {
  it("a well-formed body is analyzed: three scenarios, every figure finite", async () => {
    const res = await request(app()).post("/api/deal-underwriting/analyze").send(GOOD);
    expect(res.status).toBe(200);
    expect(res.body.results.map((r: { scenario: string }) => r.scenario)).toEqual(["base", "bull", "bear"]);
    for (const r of res.body.results) {
      for (const [k, v] of Object.entries(r)) if (typeof v === "number" || v === null) expect(v, k).not.toBeNull();
    }
  });

  it.each([
    ["a string price", { ...GOOD, purchasePrice: "forty thousand" }, "purchasePrice"],
    ["a zero price", { ...GOOD, purchasePrice: 0 }, "purchasePrice"],
    ["no acreage", { purchasePrice: 40000, state: "TX" }, "acreage"],
    ["a state that is not two letters", { ...GOOD, state: "Texas" }, "state"],
    ["a zero hold period", { ...GOOD, customScenarios: [{ holdMonths: 0 }] }, "customScenarios"],
    ["a scenario renaming itself", { ...GOOD, customScenarios: [{ name: "moon" }] }, "customScenarios"],
  ])("%s is a 422 naming the field, and the engine never runs", async (_label, body, field) => {
    const spy = vi.spyOn(DealUnderwritingService.prototype, "analyzeScenarios");
    const res = await request(app()).post("/api/deal-underwriting/analyze").send(body);
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.details)).toContain(field);
    expect(spy).not.toHaveBeenCalled();
  });

  it("a fault is a 500 that does not carry the fault's text", async () => {
    vi.spyOn(DealUnderwritingService.prototype, "analyzeScenarios").mockRejectedValue(fault());
    const res = await request(app()).post("/api/deal-underwriting/analyze").send(GOOD);
    expect(res.status).toBe(500);
    expectNoLeak(res);
  });
});

describe("PATCH /api/founder/studio/dial", () => {
  const body = { key: "autonomy.example", value: 3 };
  it("a value outside the registered range is a 422 with the range's words", async () => {
    h.setSetting.mockRejectedValue(new SettingsValidationError("value 3 is above max 2"));
    const res = await request(app()).patch("/api/founder/studio/dial").send(body);
    expect(res.status).toBe(422);
    expect(res.body.message).toBe("value 3 is above max 2");
  });
  it("an unseeded key is a 404 with fixed copy", async () => {
    h.setSetting.mockRejectedValue(new UnknownSettingKey(`autonomy.example ${SENTINEL}`));
    const res = await request(app()).patch("/api/founder/studio/dial").send(body);
    expect(res.status).toBe(404);
    expectNoLeak(res);
  });
  it("a fault is a 500, not a 400 in the driver's words", async () => {
    h.setSetting.mockRejectedValue(fault());
    const res = await request(app()).patch("/api/founder/studio/dial").send(body);
    expect(res.status).toBe(500);
    expectNoLeak(res);
  });
});

describe("POST /api/founder/studio/dial/reset", () => {
  const body = { key: "autonomy.example", scope: "org", scopeRef: "7" };
  it("a reset that cleared an override says it changed something", async () => {
    h.resetSetting.mockResolvedValue(true);
    const res = await request(app()).post("/api/founder/studio/dial/reset").send(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, changed: true });
  });
  it("a scope with no override to clear says nothing changed", async () => {
    h.resetSetting.mockResolvedValue(false);
    const res = await request(app()).post("/api/founder/studio/dial/reset").send(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, changed: false });
  });
  it("an unseeded key is a 404 with fixed copy", async () => {
    h.resetSetting.mockRejectedValue(new UnknownSettingKey(`autonomy.example ${SENTINEL}`));
    const res = await request(app()).post("/api/founder/studio/dial/reset").send(body);
    expect(res.status).toBe(404);
    expectNoLeak(res);
  });
  it("a fault is a 500", async () => {
    h.resetSetting.mockRejectedValue(fault());
    const res = await request(app()).post("/api/founder/studio/dial/reset").send(body);
    expect(res.status).toBe(500);
    expectNoLeak(res);
  });
});

// ── The two code-matched refusals, matched by class ─────────────────────────

const ROOT = path.resolve(__dirname, "../..");
/** Every `catch` clause in a file, comment-free, as text. */
function catchClauses(rel: string): string[] {
  const sf = ts.createSourceFile(rel, readFileSync(path.join(ROOT, rel), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  sf.forEachChild(function walk(n): void {
    if (ts.isCatchClause(n)) out.push(stripComments(n.block.getText()));
    ts.forEachChild(n, walk);
  });
  return out;
}

describe("refusals answered by class with their one authored message", () => {
  it("the ATR cure refusal is a class carrying the code callers match and the authored message", () => {
    const e = new AtrDeterminationRequired();
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe("ATR_DETERMINATION_REQUIRED");
    expect(e.message).toBe(ATR_CURE_REFUSAL_MESSAGE);
  });

  it("routes-finance maps it by class and sends the constant, never the caught text", () => {
    const src = stripComments(readFileSync(path.join(ROOT, "server/routes-finance.ts"), "utf8"));
    expect(src).toMatch(/if \(e instanceof AtrDeterminationRequired\) \{\s*sendError\(res, 422, e\.code, ATR_CURE_REFUSAL_MESSAGE,/);
    expect(src).not.toMatch(/code === "ATR_DETERMINATION_REQUIRED"/);
  });

  it("every founder-intelligence catch that answers CMO_REVIEW_REQUIRED does so by class with the constant (vacuity: four)", () => {
    const sites = catchClauses("server/routes-founder-intelligence.ts").filter((c) => c.includes('"CMO_REVIEW_REQUIRED"'));
    expect(sites.length).toBe(4);
    for (const c of sites) {
      expect(c).toMatch(/if \(err instanceof CmoReviewRequired\) return sendError\(res, 409, "CMO_REVIEW_REQUIRED", CMO_REVIEW_REQUIRED_MESSAGE\);/);
      expect(c).not.toMatch(/err\.code === "CMO_REVIEW_REQUIRED"/);
      expect(c).not.toMatch(/err\.message/);
    }
  });
});
