/**
 * Census slice 24 — the founder-ask answer and supersede routes answer a
 * failure by its class, in fixed copy, and never echo a thrown message.
 *
 * Measured on main 28b853b3f before the change: both routes caught EVERY
 * throw from the service and answered `Errors.badRequest(res, err.message)`.
 * A missing ask, a stale card and a lost race all read as a 400, and a
 * database fault came back as a 400 in the driver's words. So did an
 * approval that WAS recorded but whose move could not be queued: the founder
 * was told their answer failed, and a retry then met "no longer open".
 *
 * Auth, the database and the service are faked; the router and the refusal
 * classes are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import {
  APPROVED_ASK_NOT_QUEUED_COPY,
  ApprovedAskNotQueuedError,
  FOUNDER_ASK_REFUSAL_COPY,
  FounderAskRefusal,
  type FounderAskRefusalCode,
} from "../../server/services/solene/founderAskRefusal";

const SENTINEL = "SENTINEL-a24c";
const LEAK = new RegExp(`${SENTINEL}|Failed query|answerFounderAsk:|supersedeAsk:|status=|id=`, "i");

const h = vi.hoisted(() => ({ fault: null as unknown, answerCalls: 0, supersedeCalls: 0 }));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u1" };
    n();
  },
  requireFounder: (_r: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/solene/founderCollab", () => ({
  answerFounderAsk: async () => {
    h.answerCalls++;
    if (h.fault) throw h.fault;
  },
  supersedeAsk: async () => {
    h.supersedeCalls++;
    if (h.fault) throw h.fault;
  },
  getAsk: async (id: number) => ({ id, status: "answered" }),
  listOpenAsks: async () => [],
}));

function app() {
  return import("../../server/routes-founder-collab").then(({ registerFounderCollabRoutes }) => {
    const a = express();
    a.use(express.json());
    registerFounderCollabRoutes(a);
    return a;
  });
}

const ROUTES = [
  { name: "answer", path: "/api/founder/asks/7/answer", body: { answerText: "yes" } },
  { name: "supersede", path: "/api/founder/asks/7/supersede", body: { reason: "moved on" } },
] as const;

const EXPECTED: Array<[FounderAskRefusalCode, number]> = [
  ["not_found", 404],
  ["not_open", 409],
  ["stale_version", 409],
  ["version_required", 400],
  ["invalid_answer", 400],
  ["reason_required", 400],
  ["lost_race", 409],
];

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.answerCalls = 0;
  h.supersedeCalls = 0;
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("refusals are answered by class, in fixed copy", () => {
  for (const r of ROUTES) {
    for (const [code, status] of EXPECTED) {
      it(`${r.name}: ${code} → ${status}, no service text`, async () => {
        h.fault = new FounderAskRefusal(code, `answerFounderAsk: ask 7 is status=answered id=7 ${SENTINEL}`);
        const res = await request(await app()).post(r.path).send(r.body);
        expect(res.status).toBe(status);
        expect(res.body.details).toEqual({ code });
        if (status !== 404) expect(res.body.message).toBe(FOUNDER_ASK_REFUSAL_COPY[code]);
        expect(JSON.stringify(res.body)).not.toMatch(LEAK);
      });
    }

    it(`${r.name}: a fault is a 500, never a 400 in the driver's words`, async () => {
      h.fault = new Error(`Failed query: update "solene_founder_asks" ${SENTINEL}`);
      const res = await request(await app()).post(r.path).send(r.body);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r.name}: success is unchanged`, async () => {
      const res = await request(await app()).post(r.path).send(r.body);
      expect(res.status).toBe(200);
      expect(res.body.ask).toEqual({ id: 7, status: "answered" });
    });
  }
});

describe("an approval recorded but not queued says both halves", () => {
  it("answers 500 APPROVED_ACTION_NOT_QUEUED with answerRecorded: true", async () => {
    h.fault = new ApprovedAskNotQueuedError(7, `answerFounderAsk: approval recorded … (${SENTINEL})`);
    const res = await request(await app()).post("/api/founder/asks/7/answer").send({ answerText: "yes" });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("APPROVED_ACTION_NOT_QUEUED");
    expect(res.body.message).toBe(APPROVED_ASK_NOT_QUEUED_COPY);
    expect(res.body.details).toEqual({ code: "recorded_not_queued", askId: 7, answerRecorded: true });
    expect(JSON.stringify(res.body)).not.toMatch(new RegExp(SENTINEL));
  });
});

describe("the route file classifies by class, not by text", () => {
  it("has no thrown-message echo", async () => {
    const { readFileSync } = await import("node:fs");
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync("server/routes-founder-collab.ts", "utf8"));
    expect(src).toMatch(/instanceof FounderAskRefusal/);
    expect(src).toMatch(/instanceof ApprovedAskNotQueuedError/);
    // No response helper is handed a caught error's text (a logger may be).
    expect(src).not.toMatch(/(Errors\.\w+|sendError)\([^;]*\b(err|error|message)\b(?!:)[^;]*\.message/);
    expect(src).not.toMatch(/Errors\.badRequest\(res, message\)/);
    expect(src).not.toMatch(/const message = err instanceof Error \? err\.message/);
  });
});
