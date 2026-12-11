/**
 * `POST /api/founder/setup/delete` removes a credential the config store
 * MANAGES — and nothing else.
 *
 * `deleteCredential` clears `process.env[key]` as well as the stored row, so
 * before this guard the founder route would unset ANY variable of the running
 * process by name (G-1 internal review, remote-property-injection class).
 * The managed set is: every key declared in CREDENTIAL_DEFINITIONS, plus any
 * key the store holds a row for (the wire step saves undeclared keys such as
 * STRIPE_CONNECT_WEBHOOK_SECRET, and the founder must still be able to remove
 * them).
 *
 * The test drives the REAL setup router behind its REAL founder guard, over an
 * in-memory `platform_config`, and asserts the effect that matters — whether
 * the process variable survived — not the shape of the source.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import express, { type Express, type Request, type Response, type NextFunction } from "express";
import request from "supertest";
import type { Table } from "drizzle-orm";

const store = vi.hoisted(() => ({
  rows: new Map<string, { key: string }>(),
  deletes: 0,
}));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const isConfig = (t: unknown) => getTableName(t as Table) === "platform_config";
  const db = {
    select() {
      return {
        from(table: unknown) {
          return Promise.resolve(isConfig(table) ? [...store.rows.values()] : []);
        },
      };
    },
    delete(table: unknown) {
      return {
        where() {
          if (isConfig(table)) store.deletes++;
          return Promise.resolve();
        },
      };
    },
  };
  const pool = { on() {}, query: async () => ({ rows: [] }), end: async () => {} };
  return { db, pool, replicaPool: pool, dbReplica: null, dbReadOnly: db, dbReplicaUnsafe: db };
});

/** A process variable no credential definition declares and the store never held. */
const UNMANAGED = "ACREOS_G1_UNMANAGED_CANARY";
/** Stored by the wire step, declared nowhere. */
const STORED_ONLY = "STRIPE_CONNECT_WEBHOOK_SECRET";

let app: Express;
let declaredKey: string;
let founder = true;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  const { CREDENTIAL_DEFINITIONS } = await import("../../server/services/configManager");
  // A declared key that is not the DB URL the test process itself may rely on.
  declaredKey = CREDENTIAL_DEFINITIONS.map((d) => d.key).find((k) => k !== "DATABASE_URL")!;
  expect(declaredKey).toBeTruthy();
  expect(CREDENTIAL_DEFINITIONS.some((d) => d.key === UNMANAGED)).toBe(false);
  expect(CREDENTIAL_DEFINITIONS.some((d) => d.key === STORED_ONLY)).toBe(false);

  for (const k of [UNMANAGED, STORED_ONLY, declaredKey]) savedEnv[k] = process.env[k];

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
  store.rows.clear();
  store.deletes = 0;
  process.env[UNMANAGED] = "still-here";
  process.env[STORED_ONLY] = "whsec_stored_only";
  process.env[declaredKey] = "declared-value";
  store.rows.set(STORED_ONLY, { key: STORED_ONLY });
  store.rows.set(declaredKey, { key: declaredKey });
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const del = (body: unknown) => request(app).post("/api/founder/setup/delete").send(body as object);

describe("founder credential delete is bounded to managed credentials", () => {
  it("refuses a process variable the store does not manage, and leaves it set", async () => {
    const res = await del({ key: UNMANAGED });
    expect(res.status).toBe(404);
    expect(process.env[UNMANAGED]).toBe("still-here");
    expect(store.deletes).toBe(0);
  });

  it.each(["__proto__", "constructor", "toString", "PATH", "NODE_ENV"])(
    "refuses the non-credential name %s without clearing anything",
    async (name) => {
      const before = process.env[name];
      const res = await del({ key: name });
      expect(res.status).toBe(404);
      expect(process.env[name]).toBe(before);
      expect(store.deletes).toBe(0);
    },
  );

  it("refuses a non-string key with 400", async () => {
    for (const key of [undefined, "", 7, ["PATH"], { a: 1 }]) {
      const res = await del({ key });
      expect(res.status).toBe(400);
    }
    expect(store.deletes).toBe(0);
  });

  it("deletes a declared credential: row removed and process variable cleared", async () => {
    const res = await del({ key: declaredKey });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: declaredKey });
    expect(store.deletes).toBe(1);
    expect(process.env[declaredKey]).toBeUndefined();
  });

  it("deletes a stored-but-undeclared credential (the wire step's Connect secret)", async () => {
    const res = await del({ key: STORED_ONLY });
    expect(res.status).toBe(200);
    expect(store.deletes).toBe(1);
    expect(process.env[STORED_ONLY]).toBeUndefined();
  });

  it("is invisible to a non-founder", async () => {
    founder = false;
    const res = await del({ key: declaredKey });
    expect(res.status).toBe(404);
    expect(process.env[declaredKey]).toBe("declared-value");
    expect(store.deletes).toBe(0);
  });
});
