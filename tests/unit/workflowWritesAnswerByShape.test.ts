/**
 * Census slice 12 — the workflow writes answer a failure by its shape, never
 * by its text.
 *
 * Measured on main 9171558d6 before the change: POST /api/workflows,
 * PUT /api/workflows/:id and POST /api/workflow-templates/:templateId/install
 * answered EVERY throw as 400 with `error.message`. That covered a ZodError,
 * whose message is the serialized issue list, and a database fault, whose
 * message is the driver's text with the SQL. A fault in the store was
 * reported as the caller's mistake.
 *
 * They now go through answerWriteFailure:
 *   - ZodError → 400 invalid_fields, with the issues;
 *   - SQLSTATE 22xxx / 23xxx → a coded 400 with fixed copy;
 *   - anything else → a logged 500 (generic copy under NODE_ENV=production).
 *
 * Only storage, auth, the org middleware and the workflow engine are faked.
 * The routes, insertWorkflowSchema and answerWriteFailure are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-9b2e";
const LEAK = new RegExp(`${SENTINEL}|Failed query|insert into|update\\s+"|\\$\\d`, "i");

const h = vi.hoisted(() => ({ fault: null as unknown, writes: 0 }));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u1" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 7, subscriptionTier: "pro" };
    n();
  },
}));
vi.mock("../../server/services/workflow-engine", () => ({
  workflowEngine: {},
  LAND_INVESTING_WORKFLOW_TEMPLATES: [
    {
      id: "quiet-template",
      name: "Tag new leads",
      description: "Adds a tag; sends nothing.",
      trigger: { event: "lead.created" },
      actions: [],
    },
  ],
}));
vi.mock("../../server/services/mentionService", () => ({ processMentions: vi.fn() }));
vi.mock("../../server/storage", () => {
  const write = async (row: unknown) => {
    h.writes++;
    if (h.fault) throw h.fault;
    return { id: 41, ...(row as object) };
  };
  return {
    db: {},
    storage: {
      createWorkflow: write,
      updateWorkflow: (_id: number, updates: unknown) => write(updates),
      getWorkflow: async (_org: number, id: number) => ({
        id,
        organizationId: 7,
        name: "Existing",
        trigger: { event: "lead.created" },
        actions: [],
        isActive: true,
      }),
      createAuditLogEntry: async () => undefined,
    },
  };
});

/** A driver error shaped like drizzle's: SQL in the message, the pg error as cause. */
function driverError(code: string): Error {
  return Object.assign(
    new Error(`Failed query: insert into "workflows" ("organization_id", "name") values ($1, $2) ${SENTINEL}`),
    { cause: { code } },
  );
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.writes = 0;
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json());
  const { registerCommunicationRoutes } = await import("../../server/routes-communications");
  registerCommunicationRoutes(a);
  return a;
}

const GOOD = { name: "Tag new leads", trigger: { event: "lead.created" }, actions: [] };

type Call = [string, (a: express.Express) => request.Test];
const CALLS: Call[] = [
  ["POST /api/workflows", (a) => request(a).post("/api/workflows").send(GOOD)],
  ["PUT /api/workflows/:id", (a) => request(a).put("/api/workflows/41").send({ name: "Renamed" })],
  ["POST /api/workflow-templates/:id/install", (a) => request(a).post("/api/workflow-templates/quiet-template/install").send({})],
];

describe.each(CALLS)("%s", (_label, call) => {
  it("a database fault with no SQLSTATE class it owns is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = driverError("57P01");
    const res = await call(await app());
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a constraint violation (23xxx) is a coded 400 with fixed copy, not the driver's text", async () => {
    h.fault = driverError("23503");
    const res = await call(await app());
    expect(res.status).toBe(400);
    expect(res.body.details).toMatchObject({ reason: "constraint_violation" });
    expect(res.body.message).toMatch(/^The workflow could not be saved/);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a value out of range (22xxx) is a coded 400 with fixed copy", async () => {
    h.fault = driverError("22P02");
    const res = await call(await app());
    expect(res.status).toBe(400);
    expect(res.body.details).toMatchObject({ reason: "invalid_value" });
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("the happy path still writes", async () => {
    const res = await call(await app());
    expect([200, 201]).toContain(res.status);
    expect(h.writes).toBe(1);
  });
});

describe("POST /api/workflows — a body the schema refuses", () => {
  it("is 400 invalid_fields with the issues, and nothing is written", async () => {
    const res = await request(await app()).post("/api/workflows").send({ trigger: { event: "lead.created" }, actions: [] });
    expect(res.status).toBe(400);
    expect(res.body.details.reason).toBe("invalid_fields");
    expect(res.body.details.issues.map((i: { path: string }) => i.path)).toContain("name");
    // The serialized ZodError (a JSON array of issues) is no longer the message.
    expect(res.body.message).toBe("Some of the workflow fields are missing or invalid.");
    expect(h.writes).toBe(0);
  });
});
