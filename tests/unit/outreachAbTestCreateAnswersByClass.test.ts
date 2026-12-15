/**
 * Census slice 32 — `POST /api/outreach-ab-tests` answers by class.
 *
 * Before: the route checked four fields for truthiness, two variants, and a
 * weight sum built with `s + (v.weight ?? 0)` (string weights concatenated);
 * and its catch answered every throw — the engine's cross-org id-collision
 * refusal and any database fault alike — as a 400 in the thrower's own words.
 *
 * Now: a body that fails the schema is 400 `invalid_fields` naming the field;
 * the collision is a 409 by class (`AbTestIdTakenError`), in fixed copy that
 * never names the other org; any other throw is a logged 500 that quotes
 * nothing.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const SENTINEL = "ab_test_fault_sentinel_32";
const h = vi.hoisted(() => ({ calls: [] as unknown[] }));

vi.mock("../../server/services/abTestEngine", async (orig) => {
  const real = await orig<typeof import("../../server/services/abTestEngine")>();
  return {
    ...real,
    createTest: async (test: { id: string; orgId: number }) => {
      h.calls.push(test);
      if (test.id === "taken") throw new real.AbTestIdTakenError(test.id);
      if (test.id === "fault") throw new Error(`relation "outreach_ab_tests" violates ${SENTINEL}`);
      if (test.id === "string-fault") throw `boom ${SENTINEL}`;
      return { ...test, status: "active", startedAt: new Date(0) };
    },
  };
});

let app: express.Express;
const prevEnv = process.env.NODE_ENV;

beforeAll(async () => {
  process.env.NODE_ENV = "production";
  const router = (await import("../../server/routes-ab-tests")).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { organization: { id: number } }).organization = { id: 7 };
    next();
  });
  app.use("/api/outreach-ab-tests", router);
});
afterAll(() => {
  process.env.NODE_ENV = prevEnv;
});

const VARIANTS = [
  { id: "a", name: "Control", description: "plain", weight: 50 },
  { id: "b", name: "Challenger", weight: 50 },
];
const GOOD = { id: "subject-line-1", name: "Subject line", variants: VARIANTS, metric: "response_rate" };
const post = (body: unknown) => request(app).post("/api/outreach-ab-tests").send(body as object);

function expectFieldRefusal(res: request.Response, field: string) {
  expect(res.status).toBe(400);
  expect(res.body.details?.reason).toBe("invalid_fields");
  const paths = (res.body.details?.issues ?? []).map((i: { path: string }) => i.path);
  expect(paths.some((p: string) => p === field || p.startsWith(`${field}.`))).toBe(true);
}

describe("POST /api/outreach-ab-tests", () => {
  it("a well-formed test is created for the caller's org", async () => {
    h.calls.length = 0;
    const res = await post(GOOD);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: "subject-line-1", orgId: 7, metric: "response_rate" });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ orgId: 7, variants: [{ id: "a" }, { id: "b" }] });
  });

  it("a body orgId is ignored: the test is the caller's", async () => {
    h.calls.length = 0;
    const res = await post({ ...GOOD, orgId: 99 });
    expect(res.status).toBe(201);
    expect(h.calls[0]).toMatchObject({ orgId: 7 });
  });

  it.each([
    ["string weights", { variants: [{ ...VARIANTS[0], weight: "50" }, { ...VARIANTS[1], weight: "50" }] }, "variants"],
    ["weights that do not sum to 100", { variants: [{ ...VARIANTS[0], weight: 30 }, VARIANTS[1]] }, "variants"],
    ["two variants sharing an id", { variants: [VARIANTS[0], { ...VARIANTS[1], id: "a" }] }, "variants"],
    ["one variant", { variants: [{ ...VARIANTS[0], weight: 100 }] }, "variants"],
    ["a variant with no name", { variants: [VARIANTS[0], { id: "b", weight: 50 }] }, "variants"],
    ["an unknown metric", { metric: "vibes" }, "metric"],
    ["a numeric id", { id: 12 }, "id"],
    ["a blank name", { name: "   " }, "name"],
  ] as const)("%s is a 400 naming the field, and nothing is created", async (_label, patch, field) => {
    h.calls.length = 0;
    const res = await post({ ...GOOD, ...patch });
    expectFieldRefusal(res, field);
    expect(h.calls).toHaveLength(0);
  });

  it("an id another org owns is a 409 by class, in fixed copy", async () => {
    const res = await post({ ...GOOD, id: "taken" });
    expect(res.status).toBe(409);
    expect(res.body.details).toEqual({ code: "ab_test_id_taken" });
    expect(res.body.message).toBe("That test id is already in use. Choose a different id for this test.");
  });

  it.each(["fault", "string-fault"])("a %s in the engine is a 500 that never quotes it", async (id) => {
    const res = await post({ ...GOOD, id });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
    expect(JSON.stringify(res.body)).not.toContain("outreach_ab_tests");
  });
});

describe("AbTestEngine.createTest refuses a foreign id by class", () => {
  it("throws AbTestIdTakenError, the same class the refusals module exports, and writes nothing", async () => {
    const { AbTestEngine, AbTestIdTakenError: Reexported } = await vi.importActual<
      typeof import("../../server/services/abTestEngine")
    >("../../server/services/abTestEngine");
    const { AbTestIdTakenError } = await import("../../server/services/abTestRefusals");
    expect(Reexported).toBe(AbTestIdTakenError);

    const upsertTest = vi.fn();
    const storage = {
      findTestOwnerAnyOrg: vi.fn(async () => ({ orgId: 3 })),
      upsertTest,
    } as unknown as ConstructorParameters<typeof AbTestEngine>[0];
    const err = await new AbTestEngine(storage)
      .createTest({ id: "t", name: "x", orgId: 9, variants: [], metric: "open_rate" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AbTestIdTakenError);
    expect((err as InstanceType<typeof AbTestIdTakenError>).testId).toBe("t");
    expect(String((err as Error).message)).not.toMatch(/\b3\b/);
    expect(upsertTest).not.toHaveBeenCalled();
  });
});
