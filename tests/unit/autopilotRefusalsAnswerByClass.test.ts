/**
 * Census slice 9 (tests/unit/caughtErrorText.baseline.json): four founder
 * routes in server/routes-autopilot.ts sent a caught error's own text back as
 * the response.
 *
 * - release promote / rollback recognised a refusal by
 *   `err.message.startsWith("refused:")` and echoed the message;
 * - standing-order create recognised one by matching
 *   `/exceeds|non-empty|unknown kind/` against the message and echoed it;
 * - witness-grant issue answered EVERY failure with
 *   `Errors.badRequest(res, err.message)` — a database fault included, as a
 *   400 in the driver's words.
 *
 * Now each service throws a typed refusal carrying a closed `code`
 * (ReleaseRefusedError, StandingOrderRefusedError, WitnessGrantRefusedError);
 * the route answers it BY CLASS with the fixed copy for that code, and
 * anything else is a logged 500. A plain Error whose text LOOKS like a refusal
 * ("refused: …", "… exceeds …") is a 500 — the message is never consulted.
 *
 * The refusals are thrown by the REAL throwers: the pointer core
 * (promote/rollback), createStandingOrder and issueWitnessGrant, with only the
 * database (and the release store's own reads) faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type RequestHandler } from "express";
import request from "supertest";
import { createHash } from "node:crypto";

const SENTINEL = 'SENTINEL-thrown-text relation "witness_grants" at db.internal:5432';
const LEAK = /SENTINEL|witness_grants|db\.internal|refused:|issueWitnessGrant:|createStandingOrder:|sha256:[0-9a-f]{8}[^"]*was current/;

const DB = vi.hoisted(() => {
  const state: { writeFault: unknown; inserted: unknown[] } = { writeFault: null, inserted: [] };
  const chain = (result: () => Promise<unknown>): any =>
    new Proxy(function () {} as unknown as object, {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => result().then(res, rej);
        return (...args: unknown[]) => {
          if (prop === "values") state.inserted.push(args[0]);
          return chain(result);
        };
      },
    });
  const write = () =>
    state.writeFault ? Promise.reject(state.writeFault) : Promise.resolve([{ id: 1, kind: "standing_order", body: "x" }]);
  return { state, db: { insert: () => chain(write), select: () => chain(() => Promise.resolve([])) } };
});

// The release store's reads are faked; the decision is the REAL pointer core's.
const RS = vi.hoisted(() => ({ history: [] as unknown[], catalog: new Set<string>(), fault: null as unknown }));

const pass: RequestHandler = (_req, _res, next) => next();

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: DB.db }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: ((req, _res, next) => {
    (req as unknown as { user: { id: string } }).user = { id: "founder-1" };
    next();
  }) as RequestHandler,
  requireFounder: pass,
}));
vi.mock("../../server/services/landData/releases/releaseStore", async () => {
  const core = await import("../../server/services/landData/releases/releasePointer");
  return {
    movePointer: async (
      req: { kind: "promote"; releaseId: string } | { kind: "rollback"; toReleaseId?: string },
      move: { at: Date; actor: string; reason: string },
    ) => {
      if (RS.fault) throw RS.fault;
      const h = RS.history as never;
      const { entry } =
        req.kind === "promote" ? core.promote(h, req.releaseId, move, RS.catalog) : core.rollback(h, move, req.toReleaseId);
      return entry;
    },
  };
});

const { registerAutopilotRoutes } = await import("../../server/routes-autopilot");
const { promote } = await import("../../server/services/landData/releases/releasePointer");
const { RELEASE_REFUSAL_COPY } = await import("../../server/services/landData/releases/releaseRefusal");
const { STANDING_ORDER_REFUSAL_COPY, STANDING_ORDER_MAX_LEN } = await import(
  "../../server/services/autopilot/standingOrderRefusal"
);
const { WITNESS_GRANT_REFUSAL_COPY } = await import("../../server/services/autopilot/witnessGrantRefusal");

function app() {
  const a = express();
  a.use(express.json());
  registerAutopilotRoutes(a);
  return a;
}

const rid = (label: string) => `sha256:${createHash("sha256").update(`SYNTHETIC release ${label}`).digest("hex")}`;
const A = rid("A");
const B = rid("B");
const NEVER_STORED = rid("never-stored");
const REASON = { reason: "synthetic test move for the census slice" };

/** A promoted, then B: B is current. */
function historyAB() {
  const catalog = new Set([A, B]);
  const mv = (iso: string) => ({ at: new Date(iso), actor: "synthetic-operator", reason: "synthetic history" });
  let h = promote([], A, mv("2026-10-01T12:00:00Z"), catalog).history;
  h = promote(h, B, mv("2026-10-10T12:00:00Z"), catalog).history;
  return { history: [...h], catalog };
}

beforeEach(() => {
  DB.state.writeFault = null;
  DB.state.inserted = [];
  RS.history = [];
  RS.catalog = new Set();
  RS.fault = null;
  vi.stubEnv("NODE_ENV", "production");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function expectNoLeak(body: unknown) {
  expect(JSON.stringify(body)).not.toMatch(LEAK);
}

describe("POST /api/founder/autopilot/releases/:releaseId/promote", () => {
  const url = (id: string) => `/api/founder/autopilot/releases/${encodeURIComponent(id)}/promote`;

  it("answers a release the store never saw 400 with the fixed copy and the release id", async () => {
    Object.assign(RS, historyAB());
    const res = await request(app()).post(url(NEVER_STORED)).send(REASON);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(RELEASE_REFUSAL_COPY.unknown_release);
    expect(res.body.details).toEqual({ reason: "unknown_release", releaseId: NEVER_STORED });
    expectNoLeak(res.body);
  });

  it("answers a release that was current before 400 promoted_before", async () => {
    Object.assign(RS, historyAB());
    const res = await request(app()).post(url(A)).send(REASON);
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("promoted_before");
    expect(res.body.message).toBe(RELEASE_REFUSAL_COPY.promoted_before);
    expectNoLeak(res.body);
  });

  it("answers a non-id 400 not_a_release_id", async () => {
    const res = await request(app()).post(url("v2026.10.4")).send(REASON);
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("not_a_release_id");
    expectNoLeak(res.body);
  });

  it("answers a store fault 500 without its text", async () => {
    RS.fault = new Error(SENTINEL);
    const res = await request(app()).post(url(A)).send(REASON);
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("a plain Error that merely STARTS with 'refused:' is a 500 — the message is never matched", async () => {
    RS.fault = new Error(`refused: ${SENTINEL}`);
    const res = await request(app()).post(url(A)).send(REASON);
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });
});

describe("POST /api/founder/autopilot/releases/rollback", () => {
  const url = "/api/founder/autopilot/releases/rollback";

  it("answers an empty history 400 nothing_promoted", async () => {
    const res = await request(app()).post(url).send(REASON);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(RELEASE_REFUSAL_COPY.nothing_promoted);
    expect(res.body.details).toEqual({ reason: "nothing_promoted" });
    expectNoLeak(res.body);
  });

  it("answers a rollback to the current release 400 already_current", async () => {
    Object.assign(RS, historyAB());
    const res = await request(app()).post(url).send({ ...REASON, toReleaseId: B });
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ reason: "already_current", releaseId: B });
    expectNoLeak(res.body);
  });

  it("rolls back to the earlier release", async () => {
    Object.assign(RS, historyAB());
    const res = await request(app()).post(url).send(REASON);
    expect(res.status).toBe(200);
    expect(res.body.releaseId).toBe(A);
    expect(res.body.action).toBe("rollback");
  });

  it("a plain Error that merely STARTS with 'refused:' is a 500", async () => {
    RS.fault = new Error(`refused: ${SENTINEL}`);
    const res = await request(app()).post(url).send(REASON);
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });
});

describe("POST /api/founder/autopilot/standing-orders", () => {
  const url = "/api/founder/autopilot/standing-orders";

  it("answers an over-long body 400 too_long, from the real createStandingOrder, nothing inserted", async () => {
    const res = await request(app())
      .post(url)
      .send({ kind: "standing_order", body: "x".repeat(STANDING_ORDER_MAX_LEN + 1) });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(STANDING_ORDER_REFUSAL_COPY.too_long);
    expect(res.body.details).toEqual({ reason: "too_long" });
    expect(DB.state.inserted).toHaveLength(0);
    expectNoLeak(res.body);
  });

  it("creates a well-formed order", async () => {
    const res = await request(app()).post(url).send({ kind: "intent", body: "reach $1k MRR sustainably" });
    expect(res.status).toBe(200);
    expect(DB.state.inserted).toHaveLength(1);
  });

  it("answers an insert fault 500 without its text", async () => {
    DB.state.writeFault = new Error(SENTINEL);
    const res = await request(app()).post(url).send({ kind: "intent", body: "reach $1k MRR" });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("a plain Error whose text says 'exceeds' is a 500 — the old regex is not consulted", async () => {
    DB.state.writeFault = new Error(`value exceeds column width ${SENTINEL}`);
    const res = await request(app()).post(url).send({ kind: "intent", body: "reach $1k MRR" });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });
});

describe("POST /api/founder/autopilot/witness-grants", () => {
  const url = "/api/founder/autopilot/witness-grants";
  const grant = {
    domains: ["support"],
    hands: ["reply_support_ticket"],
    sourceRoles: ["support"],
    maxCostUsd: 5,
    maxActions: 10,
    expiresInDays: 7,
  };

  it("answers a hand that is never grant-released 400 with the hand named, from the real issueWitnessGrant", async () => {
    const res = await request(app()).post(url).send({ ...grant, hands: ["transfer_money"] });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(WITNESS_GRANT_REFUSAL_COPY.undelegable_hands);
    expect(res.body.details).toEqual({ reason: "undelegable_hands", values: ["transfer_money"] });
    expect(DB.state.inserted).toHaveLength(0);
    expectNoLeak(res.body);
  });

  it("answers an ungrantable source role 400 unknown_source_roles", async () => {
    const res = await request(app()).post(url).send({ ...grant, sourceRoles: ["janitor"] });
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ reason: "unknown_source_roles", values: ["janitor"] });
    expectNoLeak(res.body);
  });

  it("answers an insert fault 500 without its text (it was a 400 in the driver's words)", async () => {
    DB.state.writeFault = new Error(SENTINEL);
    const res = await request(app()).post(url).send(grant);
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("issues a well-formed grant", async () => {
    const res = await request(app()).post(url).send(grant);
    expect(res.status).toBe(200);
    expect(DB.state.inserted).toHaveLength(1);
  });
});
