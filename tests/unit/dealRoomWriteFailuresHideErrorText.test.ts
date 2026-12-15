/**
 * Census slice 3 (tests/unit/caughtErrorText.baseline.json): eight deal-room
 * write sites answered a throw with its text as a 400 — seven handler catches
 * with `Errors.badRequest(res, error.message)`, and the file-URL check with
 * `Invalid file URL: ${urlError.message}`. Now every one of them goes through
 * answerWriteFailure: request-shaped database failures 400 with fixed copy,
 * every other fault 500 with no host text.
 *
 * Driven through the real router with the database faked. validateUrl is
 * replaced (no DNS from a unit test); SSRFBlockedError stays the real class, so
 * the deliberate 422 for a blocked URL is pinned as unchanged.
 * The 500 assertions run under NODE_ENV=production, because Errors.internal
 * deliberately echoes the message outside production for debugging.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = 'SENTINEL-thrown-text relation "deal_rooms" at db.internal:5432';

const DB = vi.hoisted(() => {
  const state: { selectFault: unknown; writeFault: unknown } = { selectFault: null, writeFault: null };
  const room = { id: 5, participants: [{ organizationId: 20, email: "seller@example.com", role: "seller" }] };
  const chain = (result: () => Promise<unknown>): any =>
    new Proxy(function () {} as unknown as object, {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => result().then(res, rej);
        return () => chain(result);
      },
    });
  const settle = (fault: unknown, value: unknown) => () => (fault ? Promise.reject(fault) : Promise.resolve(value));
  const db = {
    select: () => chain(() => settle(state.selectFault, [room])()),
    insert: () => chain(() => settle(state.writeFault, [{ id: 1 }])()),
    update: () => chain(() => settle(state.writeFault, [room])()),
  };
  return { state, db };
});
const URLCHECK = vi.hoisted(() => ({ validateUrl: vi.fn(async (u: string) => new URL(u)) }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: DB.db }));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: vi.fn(async () => ({ success: true })) },
}));
vi.mock("../../server/middleware/fileUploadSecurity", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/middleware/fileUploadSecurity")>();
  return { ...real, validateUrl: URLCHECK.validateUrl };
});

const { default: dealRoomsRouter } = await import("../../server/routes-deal-rooms");
const { SSRFBlockedError } = await import("../../server/middleware/fileUploadSecurity");

function app(opts: { user?: boolean } = {}) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, {
      organization: { id: 20, name: "Acme Land" },
      user: opts.user === false ? undefined : { id: "u1", email: "u1@example.com", firstName: "Uma", lastName: "One" },
    });
    next();
  });
  a.use("/api/deal-rooms", dealRoomsRouter);
  return a;
}

type Method = "post" | "patch" | "delete";
/** The seven handler catches the census counted, in file order (the eighth site is the URL check below). */
const ROUTES: Array<{ method: Method; path: string; body: Record<string, unknown>; entity: string }> = [
  { method: "post", path: "/api/deal-rooms/5/messages", body: { content: "hello" }, entity: "message" },
  { method: "post", path: "/api/deal-rooms/5/documents", body: { fileName: "a.pdf", fileUrl: "https://files.example.com/a.pdf" }, entity: "document" },
  { method: "post", path: "/api/deal-rooms/5/participants", body: { email: "buyer@example.com" }, entity: "participant" },
  { method: "patch", path: "/api/deal-rooms/5/participants/20", body: { role: "buyer" }, entity: "participant" },
  { method: "delete", path: "/api/deal-rooms/5/participants/20", body: {}, entity: "participant" },
  { method: "post", path: "/api/deal-rooms/5/nda", body: { partyName: "Pat" }, entity: "NDA draft" },
  { method: "post", path: "/api/deal-rooms/5/notifications", body: { message: "heads up" }, entity: "notification" },
];

function send(route: (typeof ROUTES)[number], a = app()) {
  return request(a)[route.method](route.path).send(route.body);
}

function bodyText(res: request.Response) {
  return JSON.stringify(res.body);
}

beforeEach(() => {
  DB.state.selectFault = null;
  DB.state.writeFault = null;
  URLCHECK.validateUrl.mockReset();
  URLCHECK.validateUrl.mockImplementation(async (u: string) => new URL(u));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("every converted deal-room catch answers a fault without the fault's text", () => {
  it("covers the seven handler catches (the URL check is the eighth site)", () => {
    expect(ROUTES).toHaveLength(7);
  });

  for (const route of ROUTES) {
    it(`${route.method.toUpperCase()} ${route.path}: a database fault is a 500 carrying no host text`, async () => {
      vi.stubEnv("NODE_ENV", "production");
      DB.state.selectFault = new Error(SENTINEL);
      const res = await send(route);
      expect(res.status).toBe(500);
      expect(bodyText(res)).not.toMatch(/SENTINEL|deal_rooms|db\.internal/);
    });

    it(`${route.method.toUpperCase()} ${route.path}: a malformed value is a 400 with fixed copy naming "${route.entity}"`, async () => {
      // How Drizzle wraps a driver error: the SQL in `message`, the SQLSTATE on `cause`.
      DB.state.selectFault = Object.assign(new Error(`Failed query: select "id" from "deal_rooms" ${SENTINEL}`), {
        cause: Object.assign(new Error('invalid input syntax for type integer: "NaN"'), { code: "22P02" }),
      });
      const res = await send(route);
      expect(res.status).toBe(400);
      expect(res.body.details).toEqual({ reason: "invalid_value" });
      expect(res.body.message).toBe(
        `The ${route.entity} could not be saved: one or more values are in the wrong format or out of range.`,
      );
      expect(bodyText(res)).not.toMatch(/SENTINEL|deal_rooms|Failed query|invalid input syntax/);
    });
  }

  it("a constraint violation on the write itself is a 400 with fixed copy", async () => {
    DB.state.writeFault = Object.assign(new Error(`Failed query: insert into "deal_room_messages" ${SENTINEL}`), {
      cause: Object.assign(new Error("violates foreign key constraint"), { code: "23503" }),
    });
    const res = await send(ROUTES[0]);
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ reason: "constraint_violation" });
    expect(bodyText(res)).not.toMatch(/SENTINEL|deal_room_messages|foreign key/);
  });

  it("a request with no user (a middleware wiring fault, as getUserId treats it) is a 500, not a 400 saying 'Not authenticated'", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const res = await send(ROUTES[0], app({ user: false }));
    expect(res.status).toBe(500);
    expect(bodyText(res)).not.toContain("Not authenticated");
  });
});

describe("the file-URL check (the eighth site)", () => {
  const documents = ROUTES[1];

  it("a fault inside the check is a 500 carrying no text — not 'Invalid file URL: <text>'", async () => {
    vi.stubEnv("NODE_ENV", "production");
    URLCHECK.validateUrl.mockRejectedValue(new Error(SENTINEL));
    const res = await send(documents);
    expect(res.status).toBe(500);
    expect(bodyText(res)).not.toMatch(/SENTINEL|Invalid file URL/);
  });

  it("a blocked URL still answers the deliberate 422 (unchanged by this slice)", async () => {
    URLCHECK.validateUrl.mockRejectedValue(new SSRFBlockedError("URL points to a private or internal address"));
    const res = await send(documents);
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      error: "ssrf_blocked",
      message: "URL points to a private or internal address",
      statusCode: 422,
    });
  });
});
