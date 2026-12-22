/**
 * Census slice 41 — a legal hold that refuses an erasure is answered by its
 * CLASS, with fixed copy, at every site that answers it with
 * `Errors.legalHoldActive`.
 *
 * Measured on main 537761d08 before the change, at two sites (the terminal
 * error handler and admin org erasure, POST /api/admin/organizations/:id/delete):
 *   - the refusal was recognised by `err?.name === "LegalHoldViolationError"`,
 *     so ANY error that set that name was answered 423 "legal hold";
 *   - the 423 sent `err.message`: "Legal hold <caseRef> (<id>) prevents
 *     deletion of <type>:<id> for org <organizationId>." — an internal sentence.
 *
 * The terminal handler is pinned in terminalErrorHandlerContract.test.ts; this
 * file pins the erasure route (real handler, captured from
 * registerAdminRoutes) and the population: every `Errors.legalHoldActive(`
 * call in server/ is listed, and none may pass a `.message`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "./../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import {
  LegalHoldViolationError,
  legalHoldRefusalCopy,
} from "../../server/services/legalHoldError";

// The population test walks every server file. On the suite's 30s default it can
// time out under coverage, and a sweep that times out stops reporting.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const SENTINEL = "SENTINEL-lh41";

const h = vi.hoisted(() => ({
  fault: null as unknown,
  target: { id: 5, name: "Acme Land", isFounder: false } as Record<string, unknown> | null,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    limit: async () => (h.target ? [h.target] : []),
  };
  return { db: chain };
});
vi.mock("../../server/services/orgDeletion", () => ({
  deleteOrganization: async () => {
    if (h.fault) throw h.fault;
    return { orgRowDeleted: true, residualTables: [], residualReasons: {} };
  },
}));

const { registerAdminRoutes } = await import("../../server/routes-admin");

type Handler = (req: unknown, res: unknown) => Promise<unknown> | unknown;
const handlers = new Map<string, Handler>();
const recorder: Record<string, unknown> = {};
for (const m of ["get", "post", "put", "patch", "delete", "use", "all"]) {
  recorder[m] = (p: unknown, ...args: unknown[]) => {
    if (typeof p === "string" && args.length) handlers.set(`${m.toUpperCase()} ${p}`, args[args.length - 1] as Handler);
    return recorder;
  };
}
registerAdminRoutes(recorder as never);
const ROUTE = "POST /api/admin/organizations/:id/delete";

async function erase(): Promise<{ status: number; body: Record<string, unknown> }> {
  const handler = handlers.get(ROUTE);
  if (!handler) throw new Error(`${ROUTE} was not registered`);
  const out = { status: 200, body: {} as Record<string, unknown> };
  const res = {
    status(c: number) {
      out.status = c;
      return res;
    },
    json(b: Record<string, unknown>) {
      out.body = b;
      return res;
    },
    setHeader: () => res,
    headersSent: false,
  };
  await handler(
    { params: { id: "5" }, body: { confirmName: "Acme Land" }, headers: {}, user: { id: "founder" }, get: () => undefined },
    res,
  );
  return out;
}

const orgHold = () =>
  new LegalHoldViolationError(5, "organization", 5, { id: 11, caseRef: `CASE-${SENTINEL}`, scope: "org_wide" } as never);

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.target = { id: 5, name: "Acme Land", isFounder: false };
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("admin org erasure answers a legal hold by class", () => {
  it("vacuity: an erasure with no hold succeeds through the same handler", async () => {
    const res = await erase();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("a real hold → 423 with the fixed organization copy and the panel's fields, never the message", async () => {
    const err = orgHold();
    h.fault = err;
    const res = await erase();
    expect(res.status).toBe(423);
    expect(res.body.message).toBe(legalHoldRefusalCopy(err));
    expect(res.body.message).toBe(
      "This organization is under an active legal hold, so it can't be erased. Nothing was deleted.",
    );
    expect(res.body.details).toMatchObject({ holdId: 11, scope: "org_wide", resourceType: "organization", resourceId: 5 });
    expect(JSON.stringify(res.body)).not.toContain("for org 5");
    expect(JSON.stringify(res.body)).not.toContain("prevents deletion");
  });

  it("an error that only borrows the NAME is a 500, not a 423", async () => {
    h.fault = Object.assign(new Error(`Legal hold lookalike ${SENTINEL}`), {
      name: "LegalHoldViolationError",
      hold: { id: 11, caseRef: "CASE-X", scope: "org_wide" },
    });
    const res = await erase();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${SENTINEL}|CASE-X`));
  });

  it("any other fault → 500 without its text", async () => {
    h.fault = new Error(`Failed query: delete from "leads" ${SENTINEL}`);
    const res = await erase();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
  });
});

describe("the copy", () => {
  it("names no id, case ref or internal sentence, for either resource kind", () => {
    const rec = new LegalHoldViolationError(9, "lead", 77, { id: 3, caseRef: "CASE-Q", scope: "lead" } as never);
    for (const e of [orgHold(), rec]) {
      const copy = legalHoldRefusalCopy(e);
      expect(copy).not.toMatch(/CASE-|\d|prevents deletion|for org/);
    }
    expect(legalHoldRefusalCopy(rec)).toBe(
      "This record is under an active legal hold, so it can't be deleted. Nothing was changed.",
    );
  });
});

describe("population: every legalHoldActive answer in server/ (law 3)", () => {
  const ROOT = path.resolve(__dirname, "../..");
  function walk(dir: string, out: string[] = []): string[] {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules") continue;
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p, out);
      else if (/\.ts$/.test(ent.name) && !/\.test\.ts$/.test(ent.name)) out.push(p);
    }
    return out;
  }
  const sites = walk(path.join(ROOT, "server"))
    .map((f) => ({ f: path.relative(ROOT, f), src: stripComments(fs.readFileSync(f, "utf8")) }))
    .filter((x) => x.src.includes("Errors.legalHoldActive("));

  // The enumeration. A new answer site must be added here, deliberately.
  const KNOWN = [
    "server/middleware/terminalErrorHandler.ts",
    "server/routes-admin.ts",
    "server/routes-privacy-dsar.ts",
    // Census train B (2026-12-20): slice 36 (#1405) added the lead-merge
    // refusal, recognised by class and answered in fixed copy.
    "server/routes.ts",
    // Founder ruling 14 (2026-12-21): DELETE /api/tenants/:id erases through
    // the DSAR erasure path and answers its hold refusal by class, fixed copy.
    "server/routes-rentals.ts",
  ];

  it("the listed population is exactly the set of files that answer a hold", () => {
    expect(sites.map((s) => s.f).sort()).toEqual([...KNOWN].sort());
  });

  it("no site recognises a hold by NAME", () => {
    for (const s of sites) {
      expect(s.src, s.f).not.toMatch(/\.name\s*===?\s*["']LegalHoldViolationError["']/);
    }
  });

  it("only the DSAR route (instanceof-guarded, census-typed) still passes the hold's message", () => {
    const passing = sites
      .filter((s) => /Errors\.legalHoldActive\(\s*res\s*,\s*[A-Za-z_$][\w$]*\??\.message\b/.test(s.src))
      .map((s) => s.f);
    expect(passing).toEqual(["server/routes-privacy-dsar.ts"]);
  });
});
