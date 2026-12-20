/**
 * The founder's Sentry check (`POST /api/founder/setup/validate/sentry`) says
 * only what this server can know.
 *
 * Before this existed, the launch checklist could only prove Sentry was wired
 * by waiting for a real production error. The check sends one tagged event and
 * reports one of four things. Each is driven here through the REAL setup
 * router, behind its REAL founder guard, into the REAL `server/utils/sentry.ts`.
 * Only `@sentry/node` is replaced, so the test can see what reached it.
 *   - no DSN: nothing is sent, and the founder is told so;
 *   - DSN set but Sentry never started here: nothing is sent, and the founder is told so;
 *   - sent: the event left the transport queue; the founder gets its id and is
 *     told to confirm arrival in Sentry, because only Sentry can show that;
 *   - unconfirmed: the queue did not drain in time; a warning, never "ok".
 *
 * The cases run in order on purpose: Sentry's "initialised" flag is
 * process-wide and only turns on, so the not-started cases come first.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";

const sentry = vi.hoisted(() => ({
  captured: [] as Array<{ message: string; ctx: unknown }>,
  flushResult: true,
  inits: 0,
}));

vi.mock("@sentry/node", () => ({
  init: () => {
    sentry.inits++;
  },
  captureMessage: (message: string, ctx: unknown) => {
    sentry.captured.push({ message, ctx });
    return `evt-${sentry.captured.length}`;
  },
  flush: async () => sentry.flushResult,
  captureException: () => "evt-x",
  withScope: (fn: (s: unknown) => void) => fn({ setExtras() {} }),
  setUser: () => {},
  expressErrorHandler: () => (_e: unknown, _q: unknown, _r: unknown, n: () => void) => n(),
}));

vi.mock("../../server/db", () => {
  const db = { select: () => ({ from: () => Promise.resolve([]) }) };
  const pool = { on() {}, query: async () => ({ rows: [] }), end: async () => {} };
  return { db, pool, replicaPool: pool, dbReplica: null, dbReadOnly: db, dbReplicaUnsafe: db };
});

let app: Express;
let founder = true;
const savedDsn = process.env.SENTRY_DSN;

beforeAll(async () => {
  delete process.env.SENTRY_DSN;
  const setupRouter = (await import("../../server/routes-setup")).default;
  app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { user?: { email: string } }).user = {
      email: founder ? String(process.env.FOUNDER_EMAIL) : "someone-else@acreos.test",
    };
    next();
  });
  app.use("/api/founder/setup", setupRouter);
}, 180_000);

beforeEach(() => {
  founder = true;
  sentry.captured.length = 0;
  sentry.flushResult = true;
});

afterAll(() => {
  if (savedDsn === undefined) delete process.env.SENTRY_DSN;
  else process.env.SENTRY_DSN = savedDsn;
});

const check = () => request(app).post("/api/founder/setup/validate/sentry").send({});

describe("the founder's Sentry check reports only what it can know", () => {
  it("a non-founder is refused and nothing reaches Sentry", async () => {
    process.env.SENTRY_DSN = "https://public@o0.ingest.sentry.io/0";
    founder = false;
    const res = await check();
    expect(res.status).toBe(404);
    expect(sentry.captured).toHaveLength(0);
    delete process.env.SENTRY_DSN;
  });

  it("with no DSN, nothing is sent and the founder is told so", async () => {
    const res = await check();
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("error");
    expect(res.body.message).toMatch(/SENTRY_DSN is not set/);
    expect(res.body.message).toMatch(/nothing was sent/);
    expect(sentry.captured).toHaveLength(0);
  });

  it("with a DSN but Sentry never started in this process, nothing is sent", async () => {
    process.env.SENTRY_DSN = "https://public@o0.ingest.sentry.io/0";
    const res = await check();
    expect(res.body.status).toBe("error");
    expect(res.body.message).toMatch(/did not start/);
    expect(sentry.captured).toHaveLength(0);
  });

  it("once started, one tagged event is sent and its id comes back with a confirm-in-Sentry instruction", async () => {
    const { initSentry, SENTRY_CHECK_TAG } = await import("../../server/utils/sentry");
    initSentry();
    expect(sentry.inits).toBe(1);

    const res = await check();
    expect(res.body.status).toBe("ok");
    expect(sentry.captured).toHaveLength(1);
    const ctx = sentry.captured[0].ctx as { level: string; tags: Record<string, string> };
    expect(ctx.level).toBe("info");
    expect(ctx.tags[SENTRY_CHECK_TAG]).toBe("1");
    expect(res.body.details.eventId).toBe("evt-1");
    expect(res.body.message).toContain("evt-1");
    expect(res.body.message).toMatch(/confirm it arrived/);
  });

  it("when the queue does not drain in time, it warns and never says ok", async () => {
    sentry.flushResult = false;
    const res = await check();
    expect(res.body.status).toBe("warn");
    expect(res.body.details.eventId).toBe("evt-1");
    expect(res.body.message).toMatch(/did not finish sending/);
    expect(sentry.captured).toHaveLength(1);
  });
});
