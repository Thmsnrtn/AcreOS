/**
 * Property analysis chat: an empty model reply is not a delivered Pax turn.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * `POST /api/properties/:id/analyze` replaced an empty model reply with the
 * canned line "I couldn't generate a response. Please try again." and then
 * settled the Pax turn as DELIVERED. On the credit lane that charged the
 * customer for the apology. (The command palette, /api/realtime/ask, had the
 * same shape; it is pinned in paxTurnsIncludedAreFree.test.ts.)
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 * No answer text → the turn is settled undelivered and the route answers 503.
 * The real route runs here; the model and the turn ledger are stubbed so the
 * test can read exactly how the turn was settled.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  content: "The parcel is 10 acres." as string | null,
  settles: [] as Array<{ delivered: boolean; reason?: string }>,
}));

async function app() {
  vi.resetModules();
  vi.doMock("../../server/auth", () => ({
    isAuthenticated: (req: any, _s: unknown, n: () => void) => {
      req.user = { id: "u1" };
      n();
    },
  }));
  vi.doMock("../../server/middleware/getOrCreateOrg", () => ({
    getOrCreateOrg: (req: any, _s: unknown, n: () => void) => {
      req.organization = { id: 7, subscriptionTier: "pro" };
      n();
    },
  }));
  vi.doMock("../../server/services/paxTurnContext", async () => {
    const actual = await vi.importActual<Record<string, unknown>>("../../server/services/paxTurnContext");
    return { ...actual, paxTurnScope: () => (_q: unknown, _s: unknown, n: () => void) => n() };
  });
  vi.doMock("../../server/storage", () => ({
    storage: {
      getProperty: async () => ({ id: 3, organizationId: 7, apn: "APN-3", county: "Luna", state: "NM", status: "owned" }),
    },
    db: {},
  }));
  vi.doMock("../../server/services/usageLimits", async () => {
    const actual = await vi.importActual<Record<string, unknown>>("../../server/services/usageLimits");
    return { ...actual, checkUsageLimit: async () => ({ allowed: true, current: 0, limit: null, resourceType: "ai_requests", tier: "pro" }) };
  });
  vi.doMock("../../server/services/paxTurnFunding", async () => {
    const actual = await vi.importActual<Record<string, unknown>>("../../server/services/paxTurnFunding");
    return {
      ...actual,
      paxTurnFunding: async () => ({ lane: "credits" }),
      reservePaxTurn: async () => ({ ok: true, charge: { organizationId: 7, lane: "credits", cents: 2, fundedBy: "balance" } }),
      settlePaxTurn: async (_charge: unknown, outcome: { delivered: boolean; reason?: string }) => {
        h.settles.push({ delivered: outcome.delivered, reason: outcome.reason });
      },
    };
  });
  vi.doMock("../../server/services/core-agents", () => {
    class Agent {
      getAvailableSkills() {
        return [];
      }
    }
    return { ResearchIntelligenceAgent: Agent, DealsAcquisitionAgent: Agent, skillRegistry: {} };
  });
  vi.doMock("../../server/services/aiRouter", () => ({
    TaskComplexity: { MODERATE: "moderate" },
    routeAITask: async () => ({ content: h.content }),
  }));
  const { registerDealRoutes } = await import("../../server/routes-deals");
  const a = express();
  a.use(express.json());
  registerDealRoutes(a);
  return a;
}

const analyze = async () => request(await app()).post("/api/properties/3/analyze").send({ message: "is this a good buy?" });

describe("POST /api/properties/:id/analyze settles an empty reply as undelivered", () => {
  beforeEach(() => {
    h.settles = [];
    h.content = "The parcel is 10 acres.";
  });

  it("a real answer is delivered and returned", async () => {
    const res = await analyze();
    expect(res.status).toBe(200);
    expect(res.body.response).toBe("The parcel is 10 acres.");
    expect(h.settles).toEqual([{ delivered: true, reason: undefined }]);
  });

  for (const [why, content] of [
    ["null content", null],
    ["empty string", ""],
    ["whitespace only", "  \n "],
  ] as const) {
    it(`no answer (${why}) is settled undelivered, answers 503, and returns no canned text`, async () => {
      h.content = content;
      const res = await analyze();
      expect(res.status).toBe(503);
      expect(res.body.error).toBe("SERVICE_UNAVAILABLE");
      expect(res.body.response).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toMatch(/couldn't generate a response/);
      expect(h.settles).toEqual([{ delivered: false, reason: "empty model reply" }]);
    });
  }
});
