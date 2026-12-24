/**
 * Census slice 4 (tests/unit/caughtErrorText.baseline.json): seven catches in
 * server/routes-misc.ts answered a throw with its own text as a 400 —
 * `Errors.badRequest(res, error.message ?? "Failed to …")` — so a database
 * driver's message, an AI client's message, or a send-path fault became the
 * response body and a server fault was reported as the caller's mistake.
 *
 * Now:
 * - the three writes (alert acknowledge / dismiss, the lead-signal write
 *   behind analyze-message) and the SMS-credential save go through
 *   answerWriteFailure: request-shaped database failures 400 with fixed copy,
 *   anything else 500 with no host text;
 * - the suggested-response read answers a missing lead 404 (a typed
 *   LeadNotFoundError, not a message match) and anything else 500;
 * - the two SMS sends answer a fault 500 — their bodies are validated and every
 *   refusal answers before the catch, so what reaches it is a server fault;
 * - a lead id segment that is not an integer is 404, never a driver error.
 *
 * Driven through the real registerMiscRoutes with the database and services
 * faked. The alert and suggested-response handlers run the REAL
 * leadQualification functions against the faked database, so the 404 is the
 * service's own thrown class. 500 assertions run under NODE_ENV=production,
 * because Errors.internal deliberately echoes the message outside production.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type RequestHandler } from "express";
import request from "supertest";

const SENTINEL = 'SENTINEL-thrown-text relation "escalation_alerts" at db.internal:5432';
const LEAK = /SENTINEL|escalation_alerts|db\.internal|Failed query|invalid input syntax/;

const DB = vi.hoisted(() => {
  const state: { selectFault: unknown; writeFault: unknown; selectRows: unknown[] } = {
    selectFault: null,
    writeFault: null,
    selectRows: [],
  };
  const chain = (result: () => Promise<unknown>): any =>
    new Proxy(function () {} as unknown as object, {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => result().then(res, rej);
        return () => chain(result);
      },
    });
  const settle = (fault: unknown, value: () => unknown) => () => (fault ? Promise.reject(fault) : Promise.resolve(value()));
  const db = {
    select: () => chain(() => settle(state.selectFault, () => state.selectRows)()),
    insert: () => chain(() => settle(state.writeFault, () => [{ id: 1 }])()),
    update: () => chain(() => settle(state.writeFault, () => [])()),
  };
  return { state, db };
});

const SVC = vi.hoisted(() => ({
  analyzeFault: null as unknown,
  sms: {
    checkTwilioConfiguration: vi.fn(async () => ({ configured: false })),
    saveTwilioCredentials: vi.fn(async () => ({ success: true })),
    sendOrgSMS: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
    sendSMSToLead: vi.fn(async () => ({ success: true })),
    isSmsGateRefusal: vi.fn(() => false),
    handleIncomingSMS: vi.fn(),
  },
  storage: {
    getLead: vi.fn(async () => ({ id: 7, phone: "5555550100" })),
    latestInboundSmsFrom: vi.fn(async () => null),
  },
  pool: {
    poolDebit: vi.fn(async () => ({ allowed: true, debitedCents: 0, remaining: 100, poolMonthly: 100 })),
    refundPoolDebit: vi.fn(async () => undefined),
    poolRefusalDetails: vi.fn(() => ({})),
  },
}));

const pass: RequestHandler = (_req, _res, next) => next();

// 2026-12-21: these routes also ask whether the caller is limited to their assigned leads. This one is not.
vi.mock("../../server/utils/assignedLeadScope", () => ({ leadViewerForRequest: async () => ({}), assignedLeadScopeForRequest: async () => undefined }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: DB.db }));
vi.mock("../../server/storage", () => ({ storage: SVC.storage, db: DB.db }));
vi.mock("../../server/auth", () => ({ isAuthenticated: pass }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: pass }));
vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: pass }));
vi.mock("../../server/middleware/featureGate", () => ({ requireLadderFlag: () => pass }));
vi.mock("../../server/utils/permissions", () => ({ requireAdminOrAbove: () => pass, requirePermission: () => pass }));
vi.mock("../../server/routes-ai-operations", () => ({ registerAIOperationsRoutes: () => undefined }));
vi.mock("../../server/services/smsService", () => SVC.sms);
vi.mock("../../server/services/creditPool", () => SVC.pool);
vi.mock("../../server/services/tcpaCompliance", () => ({
  canSendViaChannel: () => ({ allowed: true }),
  isWithinQuietHoursForLead: () => ({ blocked: false }),
}));
vi.mock("../../server/services/leadQualification", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/leadQualification")>();
  return {
    ...real,
    // The AI call is not what is under test; its failure is.
    analyzeMessageForSignals: vi.fn(async () => {
      if (SVC.analyzeFault) throw SVC.analyzeFault;
      return [];
    }),
  };
});

const { registerMiscRoutes } = await import("../../server/routes-misc");
const { LeadNotFoundError } = await import("../../server/services/leadQualification");

async function makeApp() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, { organization: { id: 20, name: "Acme Land" }, user: { id: "u1" }, isFounder: false });
    next();
  });
  await registerMiscRoutes(a);
  return a;
}
let app: express.Express;

type Route = { method: "get" | "post"; path: string; body?: Record<string, unknown>; answer: "write" | "internal" };
const writeFault = (e: unknown) => {
  DB.state.writeFault = e;
};

/** The seven catches the census counted, in file order. */
const ROUTES: Array<Route & { entity?: string; inject: (e: unknown) => void }> = [
  { method: "post", path: "/api/alerts/3/acknowledge", body: {}, answer: "write", entity: "alert", inject: writeFault },
  { method: "post", path: "/api/alerts/3/dismiss", body: {}, answer: "write", entity: "alert", inject: writeFault },
  { method: "post", path: "/api/leads/7/analyze-message", body: { message: "hi" }, answer: "write", entity: "lead signal", inject: (e) => { SVC.analyzeFault = e; } },
  { method: "get", path: "/api/leads/7/suggested-response", answer: "internal", inject: (e) => { DB.state.selectFault = e; } },
  { method: "post", path: "/api/sms/config", body: { accountSid: "AC1", authToken: "t", fromPhoneNumber: "+15555550100" }, answer: "write", entity: "SMS configuration", inject: (e) => SVC.sms.saveTwilioCredentials.mockRejectedValueOnce(e) },
  { method: "post", path: "/api/sms/send", body: { to: "5555550100", message: "hi" }, answer: "internal", inject: (e) => SVC.sms.sendOrgSMS.mockRejectedValueOnce(e) },
  { method: "post", path: "/api/leads/7/sms", body: { message: "hi" }, answer: "internal", inject: (e) => SVC.sms.sendSMSToLead.mockRejectedValueOnce(e) },
];

function send(route: Route) {
  const r = request(app)[route.method](route.path);
  return route.body ? r.send(route.body) : r;
}
const bodyText = (res: request.Response) => JSON.stringify(res.body);
/** How Drizzle wraps a driver error: the SQL in `message`, the SQLSTATE on `cause`. */
const driverError = (code: string) =>
  Object.assign(new Error(`Failed query: update "escalation_alerts" ${SENTINEL}`), {
    cause: Object.assign(new Error('invalid input syntax for type integer: "NaN"'), { code }),
  });

beforeEach(async () => {
  DB.state.selectFault = null;
  DB.state.writeFault = null;
  DB.state.selectRows = [{ id: 7, organizationId: 20, firstName: "Lee" }];
  SVC.analyzeFault = null;
  app ??= await makeApp();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("every converted routes-misc catch answers a fault without the fault's text", () => {
  it("covers the seven catches the census counted", () => {
    expect(ROUTES).toHaveLength(7);
  });

  for (const route of ROUTES) {
    it(`${route.method.toUpperCase()} ${route.path}: a server fault is a 500 carrying no host text`, async () => {
      vi.stubEnv("NODE_ENV", "production");
      route.inject(new Error(SENTINEL));
      const res = await send(route);
      expect(res.status).toBe(500);
      expect(bodyText(res)).not.toMatch(LEAK);
    });

    if (route.answer === "write") {
      it(`${route.method.toUpperCase()} ${route.path}: a malformed value is a 400 with fixed copy naming "${route.entity}"`, async () => {
        route.inject(driverError("22P02"));
        const res = await send(route);
        expect(res.status).toBe(400);
        expect(res.body.details).toEqual({ reason: "invalid_value" });
        expect(res.body.message).toBe(
          `The ${route.entity} could not be saved: one or more values are in the wrong format or out of range.`,
        );
        expect(bodyText(res)).not.toMatch(LEAK);
      });

      it(`${route.method.toUpperCase()} ${route.path}: a constraint violation is a 400 with fixed copy`, async () => {
        route.inject(driverError("23503"));
        const res = await send(route);
        expect(res.status).toBe(400);
        expect(res.body.details).toEqual({ reason: "constraint_violation" });
        expect(bodyText(res)).not.toMatch(LEAK);
      });
    } else {
      it(`${route.method.toUpperCase()} ${route.path}: even a driver data error is a 500 here (a read or a send, never 'could not be saved')`, async () => {
        vi.stubEnv("NODE_ENV", "production");
        route.inject(driverError("22P02"));
        const res = await send(route);
        expect(res.status).toBe(500);
        expect(bodyText(res)).not.toMatch(LEAK);
        expect(bodyText(res)).not.toMatch(/could not be saved/);
      });
    }
  }
});

describe("a lead that isn't there is a 404, not a thrown message", () => {
  it("suggested-response for a lead outside the org: the real service throws LeadNotFoundError, answered 404", async () => {
    DB.state.selectRows = [];
    const res = await request(app).get("/api/leads/7/suggested-response");
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/^We couldn't find that Lead/);
  });

  it("the service throws the typed class (the route does not match on message text)", async () => {
    DB.state.selectRows = [];
    const { generateSuggestedResponse } = await import("../../server/services/leadQualification");
    await expect(generateSuggestedResponse(20, 7)).rejects.toBeInstanceOf(LeadNotFoundError);
  });

  it("a plain Error that merely says 'Lead not found' is NOT a 404 — it is a server fault", async () => {
    vi.stubEnv("NODE_ENV", "production");
    DB.state.selectFault = new Error("Lead not found");
    const res = await request(app).get("/api/leads/7/suggested-response");
    expect(res.status).toBe(500);
  });

  for (const path of ["/api/leads/abc/suggested-response", "/api/leads/abc/sms"]) {
    it(`${path}: a non-integer id is a 404 and the database is never asked`, async () => {
      DB.state.selectFault = driverError("22P02");
      SVC.storage.getLead.mockClear();
      const res = path.endsWith("/sms")
        ? await request(app).post(path).send({ message: "hi" })
        : await request(app).get(path);
      expect(res.status).toBe(404);
      expect(SVC.storage.getLead).not.toHaveBeenCalled();
      expect(bodyText(res)).not.toMatch(LEAK);
    });
  }
});

describe("the refusals before the catches are unchanged", () => {
  it("an SMS send whose body fails the schema is still a 422 with field issues", async () => {
    const res = await request(app).post("/api/sms/send").send({ to: "1", message: "" });
    expect(res.status).toBe(422);
  });

  it("a send the service refuses is still answered from the result, and the pool draw refunded", async () => {
    SVC.pool.poolDebit.mockResolvedValueOnce({ allowed: true, debitedCents: 5, remaining: 95, poolMonthly: 100 });
    SVC.sms.sendOrgSMS.mockResolvedValueOnce({ success: false, error: "Twilio not configured" });
    SVC.pool.refundPoolDebit.mockClear();
    const res = await request(app).post("/api/sms/send").send({ to: "5555550100", message: "hi" });
    expect(res.status).toBe(400);
    expect(SVC.pool.refundPoolDebit).toHaveBeenCalledTimes(1);
  });
});
