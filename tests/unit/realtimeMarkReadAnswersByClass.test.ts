/**
 * Census slice 38 — POST /api/realtime/alerts/mark-read answers an input
 * refusal with fixed copy and a fault with a 500, never with thrown text.
 *
 * Measured on main 537761d08 before the change:
 *   - the route's catch answered EVERY throw as a 400 carrying `err.message`,
 *     so a server fault (a missing org on the request, a broken alert queue)
 *     reached the caller as a "bad request" whose reason was the internal
 *     error's own sentence, and was never logged;
 *   - an `alertIds` array holding non-strings was accepted and handed to the
 *     service, which compares ids by identity — the request "succeeded" and
 *     marked nothing.
 *
 * The router is real; the alert service and the router's other heavy
 * dependencies are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-rt38";
const LEAK = new RegExp(`${SENTINEL}|Cannot read properties`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  markCalls: [] as unknown[][],
  noOrg: false,
  logged: [] as unknown[][],
}));

vi.mock("../../server/utils/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: (...args: unknown[]) => {
      h.logged.push(args);
    },
  },
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/realtimeAlerts", () => ({
  realtimeAlertsService: {
    markRead: (...args: unknown[]) => {
      h.markCalls.push(args);
      if (h.fault) throw h.fault;
    },
  },
}));
vi.mock("../../server/services/certification", () => ({ certificationService: {} }));
vi.mock("../../server/websocket", () => ({ wsServer: {} }));
vi.mock("../../server/utils/openaiClient", () => ({
  requireOpenAIClient: () => ({}),
  getOpenAIClient: () => ({}),
}));
vi.mock("../../server/services/aiSpendGuard", () => ({ meteredChatCompletion: async () => ({}) }));
vi.mock("../../server/services/paxTurnFunding", () => ({
  paxTurnFunding: async () => ({}),
  reservePaxTurn: async () => ({}),
  settlePaxTurn: async () => undefined,
}));

async function app() {
  const { default: router } = await import("../../server/routes-realtime");
  const a = express();
  a.use(express.json());
  a.use((req: express.Request, _res, next) => {
    if (!h.noOrg) Object.assign(req, { organization: { id: 7 }, organizationId: 7 });
    next();
  });
  a.use("/realtime", router);
  return a;
}
const markRead = async (body: unknown) =>
  request(await app()).post("/realtime/alerts/mark-read").send(body as object);

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.markCalls = [];
  h.noOrg = false;
  h.logged = [];
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("mark-read: the happy path is unchanged", () => {
  it("marks the given string ids for the caller's org", async () => {
    const res = await markRead({ alertIds: ["a1", "a2"] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(h.markCalls).toEqual([[7, ["a1", "a2"]]]);
  });

  it("an empty list is accepted", async () => {
    const res = await markRead({ alertIds: [] });
    expect(res.status).toBe(200);
    expect(h.markCalls).toEqual([[7, []]]);
  });
});

describe("mark-read: input refusals are fixed copy, decided before the service runs", () => {
  it("a missing alertIds is a 400 with the array copy", async () => {
    const res = await markRead({});
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("alertIds must be an array");
    expect(h.markCalls).toEqual([]);
  });

  for (const bad of [[1, 2], ["a1", null], ["a1", { id: "a2" }], [true]]) {
    it(`an array holding a non-string (${JSON.stringify(bad)}) is a 400, and nothing is marked`, async () => {
      const res = await markRead({ alertIds: bad });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe("alertIds must be an array of alert id strings");
      expect(h.markCalls).toEqual([]);
    });
  }
});

describe("mark-read: a fault is a logged 500, never a 400 carrying its text", () => {
  it("a service throw answers 500 without the thrown text, and is logged", async () => {
    h.fault = new Error(`alert queue corrupted ${SENTINEL}`);
    const res = await markRead({ alertIds: ["a1"] });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    expect(h.logged.length).toBeGreaterThan(0);
  });

  it("a request with no organization is a 500, not a 400 echoing the TypeError", async () => {
    h.noOrg = true;
    const res = await markRead({ alertIds: ["a1"] });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    expect(h.markCalls).toEqual([]);
  });

  it("a thrown non-Error is a 500 too, not the old 'Bad request' fallback", async () => {
    h.fault = `string fault ${SENTINEL}`;
    const res = await markRead({ alertIds: ["a1"] });
    expect(res.status).toBe(500);
    expect(res.body.message).not.toBe("Bad request");
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});
