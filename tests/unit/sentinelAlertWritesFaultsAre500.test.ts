/**
 * Census slice 17 — the portfolio-sentinel alert writes answer a fault as a
 * 500, never by its text.
 *
 * Measured on main 28b853b3f before the change: PATCH
 * /api/portfolio-sentinel/alerts/:id/ack, /resolve and /dismiss answered EVERY
 * throw as 400 with `err.message`. The service refuses by returning null (a
 * 404 in the route), never by throwing, and the ids are checked first, so the
 * only thing that reached those catches was a fault: a database fault came
 * back as the caller's 400 in the driver's words. /resolve also passed a
 * non-string `resolution` (an object, a number) to a text column.
 *
 * Auth, the org middleware and the service are faked; the router is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-3c9a";
const LEAK = new RegExp(`${SENTINEL}|Failed query|update\\s+"|\\$\\d|invalid input syntax`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  alert: { id: 4 } as unknown,
  calls: [] as unknown[][],
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "11111111-2222-3333-4444-555555555555" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 7 };
    req.organizationId = 7;
    n();
  },
}));
// 2026-12-21: the writes also ask who is limited to their assigned leads. This caller is not.
vi.mock("../../server/utils/assignedLeadScope", () => ({ leadViewerForRequest: async () => ({ of: "the caller" }) }));
// 2026-12-22: /ack records the person's id on the team (whoDidItIsAPerson.realdb.test.ts).
vi.mock("../../server/services/teamMemberId", () => ({ teamMemberIdOf: async () => 31 }));
vi.mock("../../server/services/portfolioSentinel", () => {
  const write = (name: string) => async (...args: unknown[]) => {
    h.calls.push([name, ...args]);
    if (h.fault) throw h.fault;
    return h.alert;
  };
  return {
    portfolioSentinelService: {
      acknowledgeAlert: write("ack"),
      resolveAlert: write("resolve"),
      dismissAlert: write("dismiss"),
    },
  };
});

function dbFault(): Error {
  return Object.assign(
    new Error(`Failed query: update "portfolio_alerts" set "status" = $1 ${SENTINEL}`),
    { cause: { code: "22P02" } },
  );
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.alert = { id: 4 };
  h.calls = [];
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json());
  const { default: router } = await import("../../server/routes-portfolio-sentinel");
  a.use("/api/portfolio-sentinel", router);
  return a;
}

const WRITES: Array<[string, Record<string, unknown>]> = [
  ["ack", {}],
  ["resolve", { resolution: "sold the parcel" }],
  ["dismiss", {}],
];

describe.each(WRITES)("PATCH /api/portfolio-sentinel/alerts/:id/%s", (action, body) => {
  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await request(await app()).patch(`/api/portfolio-sentinel/alerts/4/${action}`).send(body);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("an alert outside this org is still a 404", async () => {
    h.alert = null;
    const res = await request(await app()).patch(`/api/portfolio-sentinel/alerts/4/${action}`).send(body);
    expect(res.status).toBe(404);
  });

  it("the happy path returns the alert", async () => {
    const res = await request(await app()).patch(`/api/portfolio-sentinel/alerts/4/${action}`).send(body);
    expect(res.status).toBe(200);
    expect(res.body.alert).toEqual({ id: 4 });
    expect(h.calls[0]?.[1]).toBe(7);
  });
});

it("/ack passes on the person's id on the team, never a number read off their account id", async () => {
  await request(await app()).patch("/api/portfolio-sentinel/alerts/4/ack");
  // 2026-12-23: with who is asking last, so a limited member is held to their own leads.
  expect(h.calls).toEqual([["ack", 7, 4, 31, { of: "the caller" }]]);
});

describe("PATCH /api/portfolio-sentinel/alerts/:id/resolve", () => {
  it.each([[{ text: "x" }], [42], [""], ["   "], [undefined]])(
    "resolution %j is the caller's 400 and nothing is written",
    async (resolution) => {
      const res = await request(await app())
        .patch("/api/portfolio-sentinel/alerts/4/resolve")
        .send({ resolution });
      expect(res.status).toBe(400);
      expect(h.calls).toHaveLength(0);
    },
  );
});
