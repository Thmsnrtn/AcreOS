/**
 * Bar (f) N-G3 — an SCRA check records its RESULT; it is never read out of
 * free text.
 *
 * POST /api/loss-mit-cases/:id/actions with actionType "scra_checked" used to
 * set the case's scraActiveDuty from `/active.duty/i.test(notes)`. A note that
 * said "DMDC site down, could not verify" therefore stored false, and the
 * loss-mit card rendered a green "Cleared" — an SCRA clearance nobody made.
 * Now the operator records the result explicitly (`scraResult`), a check
 * without one is refused (422, nothing written), and the note text has no
 * effect on the case at all.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks for routes-notes's auth/infra imports ───────────────────────────

const state = {
  // Rows served per db.select() call, in call order.
  callRows: [] as unknown[][],
  // Rows served by db.update(...).returning().
  updateRows: [] as unknown[],
  // Rows served by db.insert(...).returning().
  insertRows: [] as unknown[],
  // Every database entry point touched (select / update / insert).
  touches: 0,
  // db.select() calls so far — indexes callRows.
  selectCount: 0,
  inserted: [] as unknown[],
  // Every db.update(...).set(values) payload, in call order.
  sets: [] as any[],
};

vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    db: {
      select: (_fields?: unknown) => ({
        from: (_table: unknown) => {
          state.touches += 1;
          const rows = () => Promise.resolve(state.callRows[state.selectCount++] ?? []);
          const chain: any = {
            where: () => chain,
            orderBy: () => chain,
            limit: () => rows(),
            offset: () => rows(),
            then: (onF: any, onR: any) => rows().then(onF, onR),
          };
          return chain;
        },
      }),
      update: (_table: unknown) => {
        state.touches += 1;
        return {
          set: (values: unknown) => (state.sets.push(values), {
            where: () => ({
              returning: () => Promise.resolve(state.updateRows),
              then: (onF: any, onR: any) => Promise.resolve(state.updateRows).then(onF, onR),
            }),
          }),
        };
      },
      insert: (_table: unknown) => {
        state.touches += 1;
        return {
          values: (values: unknown) => {
            state.inserted.push(values);
            return { returning: () => Promise.resolve(state.insertRows) };
          },
        };
      },
      delete: () => { throw new Error("delete must not run in these handlers"); },
    },
    withTransaction: () => { throw new Error("withTransaction must not run for a refused id"); },
  };
});

vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: "user_1", email: "operator@example.com" };
    next();
  },
}));

vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => {
    req.organization = { id: 7, name: "Test Org" };
    req.organizationId = 7;
    next();
  },
}));

vi.mock("../../server/middleware/roleGuard", () => ({
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { registerNoteRoutes } from "../../server/routes-notes";

// ── Route harness (same pattern as notesAcquiredSubResourceIdShape) ───────

type Handler = (req: any, res: any, next: (err?: unknown) => void) => unknown;

const routes = new Map<string, Handler[]>();
const appStub: any = {
  get: (path: string, ...handlers: Handler[]) => routes.set(`GET ${path}`, handlers),
  post: (path: string, ...handlers: Handler[]) => routes.set(`POST ${path}`, handlers),
  patch: (path: string, ...handlers: Handler[]) => routes.set(`PATCH ${path}`, handlers),
  delete: (path: string, ...handlers: Handler[]) => routes.set(`DELETE ${path}`, handlers),
};
registerNoteRoutes(appStub);

function mockRes() {
  let resolve!: (v: { status: number; body: any }) => void;
  const done = new Promise<{ status: number; body: any }>((r) => (resolve = r));
  const res: any = {
    statusCode: 200,
    getHeader: () => undefined,
    setHeader: () => undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: any) {
      resolve({ status: this.statusCode, body });
      return this;
    },
    send(body: any) {
      resolve({ status: this.statusCode, body });
      return this;
    },
  };
  return { res, done };
}

async function call(method: string, path: string, id: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const handlers = routes.get(`${method} ${path}`);
  expect(handlers, `${method} ${path} must be registered`).toBeDefined();
  const { res, done } = mockRes();
  const req: any = { headers: {}, params: { id }, query: {}, body };
  for (const handler of handlers!) await handler(req, res, (err?: unknown) => { if (err) throw err; });
  return done;
}

beforeEach(() => {
  state.callRows = [];
  state.updateRows = [];
  state.insertRows = [];
  state.touches = 0;
  state.selectCount = 0;
  state.inserted = [];
  state.sets = [];
});

const UUID = "123e4567-e89b-12d3-a456-426614174000";

const CASE_ROW = { id: UUID, organizationId: 7, noteId: "223e4567-e89b-12d3-a456-426614174000", status: "open" };
const ACTION_ROW = { id: "333e4567-e89b-12d3-a456-426614174000", caseId: UUID, actionType: "scra_checked" };


const PATH = "/api/loss-mit-cases/:id/actions";

describe("N-G3 — the SCRA result is recorded, never inferred", () => {
  it("an SCRA check without a result is refused and nothing is written", async () => {
    state.callRows = [[CASE_ROW]];
    const { status, body } = await call("POST", PATH, UUID, { actionType: "scra_checked", notes: "DMDC site down, could not verify" });
    expect(status).toBe(422);
    expect(body.details).toMatchObject({ field: "scraResult" });
    expect(state.inserted).toHaveLength(0);
    expect(state.sets).toHaveLength(0);
  });

  it("'not_active_duty' clears — whatever the note says", async () => {
    state.callRows = [[CASE_ROW]];
    state.insertRows = [ACTION_ROW];
    const { status } = await call("POST", PATH, UUID, {
      actionType: "scra_checked",
      scraResult: "not_active_duty",
      notes: "Borrower mentioned a cousin on active duty",
    });
    expect(status).toBe(201);
    expect(state.sets).toHaveLength(1);
    expect(state.sets[0]).toMatchObject({ scraActiveDuty: false });
    expect(state.sets[0].scraCheckedAt).toBeInstanceOf(Date);
  });

  it("'active_duty' protects — whatever the note says", async () => {
    state.callRows = [[CASE_ROW]];
    state.insertRows = [ACTION_ROW];
    const { status } = await call("POST", PATH, UUID, {
      actionType: "scra_checked",
      scraResult: "active_duty",
      notes: "Certificate on file.",
    });
    expect(status).toBe(201);
    expect(state.sets[0]).toMatchObject({ scraActiveDuty: true });
  });

  it("an unknown result value is a validation failure, not a clearance", async () => {
    state.callRows = [[CASE_ROW]];
    const { status } = await call("POST", PATH, UUID, { actionType: "scra_checked", scraResult: "cleared" });
    expect(status).toBe(422);
    expect(state.sets).toHaveLength(0);
  });

  it("other action types need no SCRA result and do not touch the case's SCRA fields", async () => {
    state.callRows = [[CASE_ROW]];
    state.insertRows = [ACTION_ROW];
    const { status } = await call("POST", PATH, UUID, { actionType: "outreach_call", notes: "active duty mentioned" });
    expect(status).toBe(201);
    expect(state.sets).toHaveLength(0);
  });
});
