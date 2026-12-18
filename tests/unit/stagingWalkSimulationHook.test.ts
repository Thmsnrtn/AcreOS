/**
 * S4 nightly self-test cures (desk 7845363391, run 50325369052 on main
 * 2bf79edd8).
 *
 * CURE 1 — the tax walk's notice leg refused to send because the fresh walk
 * org on staging never had per-org simulationMode: the realdb rehearsal sets
 * it with SQL, the staging driver had nothing. The cure is a staging walk
 * hook (POST /api/test/staging-walk/simulation-mode) behind the SAME
 * predicate as the FD1 staging walk-org exception. These cases pin:
 *
 *   - the hook applies only for a fresh staging walk org, and every walk
 *     condition is individually load-bearing (production, unset app, another
 *     app, no token, wrong token, a real Clerk signup, a cookie for another
 *     persona, a non-owner, an onboarded org — each writes NOTHING);
 *   - it is the FD1 predicate, not a copy (one function, two callers);
 *   - it only ever turns simulation ON (literal true; the route reads no body);
 *   - the route is mounted, and a refusal is a 404;
 *   - the walk calls it on staging when, and only when, the spec asks;
 *   - the zero-real-mail gate in the tax spec is untouched: the send leg still
 *     re-reads settings.simulationMode and refuses before the send call.
 *
 * CURE 2 — the buy-and-hold fixture step asserted the org lists exactly ONE
 * workflow, but provisioning installs the vertical's declared templates
 * (BH-2). It now reconciles the list against the org's provenance manifest;
 * the pure check is exercised below against a fake walk context.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const spies = vi.hoisted(() => ({
  warn: vi.fn(),
  auditLog: vi.fn(async (_input: unknown) => undefined),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: spies.warn, error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/utils/auditLog", () => ({ auditLog: spies.auditLog }));
vi.mock("../../server/db", () => ({ db: {} }));

import { enableStagingWalkSimulationMode } from "../../server/services/stagingWalkSimulation";
import type { AdoptionOrg, AdoptionRequest } from "../../server/services/businessTypeMaturityGuard";
import { personaCookieValue, personaTestUserId } from "../../server/auth/testAuth";
import { rehearseAsFreshPersona } from "../journey/rehearsal-persona";
import { buyAndHoldWalk } from "../journey/specs/buy-and-hold";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

const TOKEN = "unit-test-staging-walk-sim-token-not-a-secret";
const SLUG = "walk_tax_20261218_abc123";
const ROUTE = "/api/test/staging-walk/simulation-mode";
/** The audit action the hook writes (a permanent, grep-able name). */
const STAGING_WALK_SIMULATION_ACTION = "org.staging_walk_simulation_mode";

function walkRequest(overrides: Partial<AdoptionRequest> = {}): AdoptionRequest {
  return {
    headers: { "x-e2e-auth-token": TOKEN, cookie: `__session=${personaCookieValue(SLUG)}; csrf_token=abc` },
    user: { id: "walk-user-uuid", clerkUserId: personaTestUserId(SLUG) },
    ...overrides,
  };
}
function walkOrg(overrides: Partial<AdoptionOrg> = {}): AdoptionOrg {
  return { id: 91, ownerId: "walk-user-uuid", onboardingCompleted: false, ...overrides };
}

const saved = { token: process.env.E2E_TEST_AUTH_TOKEN, app: process.env.FLY_APP_NAME, flag: process.env.E2E_TEST_AUTH };
beforeEach(() => {
  delete process.env.E2E_TEST_AUTH;
  process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
  process.env.FLY_APP_NAME = "acreos-staging";
  spies.warn.mockClear();
  spies.auditLog.mockClear();
});
afterEach(() => {
  for (const [k, v] of [["E2E_TEST_AUTH_TOKEN", saved.token], ["FLY_APP_NAME", saved.app], ["E2E_TEST_AUTH", saved.flag]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function attempt(req: AdoptionRequest, org: AdoptionOrg) {
  const merge = vi.fn(async (id: number) => ({ id, simulationMode: true }));
  const result = await enableStagingWalkSimulationMode(req, org, `POST ${ROUTE}`, { mergeSimulationModeOn: merge });
  return { result, merge };
}

describe("CURE 1 — the staging walk simulation hook", () => {
  it("a fresh staging walk org gets simulationMode, and the exercise leaves a trace", async () => {
    const { result, merge } = await attempt(walkRequest(), walkOrg());
    expect(result).toEqual({ applied: true, organizationId: 91, simulationMode: true });
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledWith(91);
    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.auditLog).toHaveBeenCalledTimes(1);
    expect(spies.auditLog.mock.calls[0][0]).toMatchObject({
      action: STAGING_WALK_SIMULATION_ACTION,
      target: { type: "organization", id: 91 },
    });
  });

  const refusals: Array<[string, () => void, AdoptionRequest, AdoptionOrg]> = [
    ["production (FLY_APP_NAME=acreos)", () => { process.env.FLY_APP_NAME = "acreos"; }, walkRequest(), walkOrg()],
    ["FLY_APP_NAME unset (fail closed)", () => { delete process.env.FLY_APP_NAME; }, walkRequest(), walkOrg()],
    ["another Fly app", () => { process.env.FLY_APP_NAME = "acreos-staging-pgv"; }, walkRequest(), walkOrg()],
    ["no staging token on the request", () => {}, walkRequest({ headers: { cookie: `__session=${personaCookieValue(SLUG)}` } }), walkOrg()],
    ["a wrong staging token", () => {}, walkRequest({ headers: { "x-e2e-auth-token": "wrong-token-not-a-secret-0123456789", cookie: `__session=${personaCookieValue(SLUG)}` } }), walkOrg()],
    ["a real Clerk signup", () => {}, walkRequest({ user: { id: "walk-user-uuid", clerkUserId: "user_2abcRealClerkId" } }), walkOrg()],
    ["a cookie that resolves to another persona", () => {}, walkRequest({ headers: { "x-e2e-auth-token": TOKEN, cookie: `__session=${personaCookieValue("someone_else")}` } }), walkOrg()],
    ["a persona that does not own the org", () => {}, walkRequest(), walkOrg({ ownerId: "another-user-uuid" })],
    ["an org that has completed onboarding", () => {}, walkRequest(), walkOrg({ onboardingCompleted: true })],
  ];

  it.each(refusals)("refuses and writes nothing: %s", async (_label, arrange, req, org) => {
    arrange();
    const { result, merge } = await attempt(req, org);
    expect(result).toEqual({ applied: false });
    expect(merge).not.toHaveBeenCalled();
    expect(spies.auditLog).not.toHaveBeenCalled();
  });

  it("is the FD1 walk-org predicate itself — one function, two callers, no copy", () => {
    const guard = read("server/services/businessTypeMaturityGuard.ts");
    const hook = read("server/services/stagingWalkSimulation.ts");
    expect(guard).toMatch(/export function isStagingWalkOrg\(/);
    expect(guard).toMatch(/if \(!isStagingWalkOrg\(req, org\)\) return verdict;/);
    expect(hook).toMatch(/import \{ isStagingWalkOrg,[^}]*\} from "\.\/businessTypeMaturityGuard";/);
    expect(hook).toMatch(/if \(!isStagingWalkOrg\(req, org\)\) return \{ applied: false \};/);
    // No second door: the hook never reads the token, the cookie or the app name itself.
    expect(hook).not.toMatch(/x-e2e-auth-token|E2E_TEST_AUTH_TOKEN|resolveTestUserId|isStagingApp|isProductionApp/);
  });

  it("only ever turns simulation ON — the merged value is the literal true", () => {
    const hook = read("server/services/stagingWalkSimulation.ts");
    const merges = hook.match(/\|\| '\{"simulationMode": (\w+)\}'::jsonb/g) ?? [];
    expect(merges).toEqual([`|| '{"simulationMode": true}'::jsonb`]);
    expect(hook).not.toMatch(/simulationMode"?\s*:\s*false/);
  });

  it("the route is mounted, reads no body, and a refusal is a 404", () => {
    const routes = read("server/routes-organization.ts");
    const start = routes.indexOf(`api.post("${ROUTE}", isAuthenticated, getOrCreateOrg, async (req, res) => {`);
    expect(start, "the hook route must be mounted in routes-organization.ts").toBeGreaterThan(-1);
    const end = routes.indexOf("\n  });", start);
    const handler = routes.slice(start, end);
    expect(handler).toMatch(/await enableStagingWalkSimulationMode\(authed, org, "POST \/api\/test\/staging-walk\/simulation-mode"\)/);
    expect(handler).toMatch(/if \(!result\.applied\) return Errors\.notFound\(res, "Route"\);/);
    expect(handler).not.toMatch(/req\.body|authed\.body/);
    expect(routes.split(`"${ROUTE}", isAuthenticated`).length - 1, "exactly one mount").toBe(1);
  });
});

/** A fake walk context: records api calls, throws on a failed check. */
function fakeCtx(driver: "staging" | "realdb", reply: (method: string, p: string) => { status: number; body: any }) {
  const calls: Array<{ method: string; path: string }> = [];
  const ctx: any = {
    driver,
    orgId: 91,
    tag: "walk-tax-unit",
    api: vi.fn(async (method: string, p: string) => {
      calls.push({ method, path: p });
      return reply(method, p);
    }),
    sql: vi.fn(async () => {
      throw new Error("no SQL on staging");
    }),
    check: (cond: unknown, msg: string) => {
      if (!cond) throw new Error(msg);
    },
  };
  return { ctx, calls };
}

describe("CURE 1 — the walk calls the hook on staging", () => {
  it("staging + simulationMode: one POST to the hook, and its answer is checked", async () => {
    const { ctx, calls } = fakeCtx("staging", () => ({ status: 200, body: { organizationId: 91, simulationMode: true } }));
    await rehearseAsFreshPersona(ctx, "tax_lien_deed", { simulationMode: true });
    expect(calls).toEqual([{ method: "POST", path: ROUTE }]);
    expect(ctx.sql).not.toHaveBeenCalled();
  });

  it("staging without simulationMode: the hook is not called", async () => {
    const { ctx, calls } = fakeCtx("staging", () => ({ status: 200, body: {} }));
    await rehearseAsFreshPersona(ctx, "note_investor");
    expect(calls).toEqual([]);
  });

  it.each([
    ["a 404 (the hook refused)", { status: 404, body: { error: "not_found" } }],
    ["a 200 that does not say simulationMode true", { status: 200, body: { organizationId: 91, simulationMode: false } }],
    ["a 200 for another org", { status: 200, body: { organizationId: 92, simulationMode: true } }],
  ])("the walk fails on %s", async (_label, answer) => {
    const { ctx } = fakeCtx("staging", () => answer);
    await expect(rehearseAsFreshPersona(ctx, "tax_lien_deed", { simulationMode: true })).rejects.toThrow(/staging walk hook must turn simulationMode on/);
  });

  it("the zero-real-mail gate is untouched: the send leg re-reads the flag and refuses BEFORE the send call", () => {
    const tax = read("tests/journey/specs/tax.ts");
    const step = tax.indexOf('id: "notice-simulated-send"');
    expect(step).toBeGreaterThan(-1);
    const gate = tax.indexOf("body(org).settings?.simulationMode === true", step);
    const send = tax.indexOf("/redemption-notice`, { delivery: \"certified_mail\" }", step);
    expect(gate, "the gate must still read settings.simulationMode === true").toBeGreaterThan(step);
    expect(send, "the send call must still exist").toBeGreaterThan(step);
    expect(gate).toBeLessThan(send);
    expect(tax).toMatch(/rehearseAsFreshPersona\(ctx, "tax_lien_deed", \{ simulationMode: true \}\)/);
  });
});

describe("CURE 2 — buy-and-hold lists the fixture plus exactly the provisioned set", () => {
  const step = buyAndHoldWalk.steps.find((s) => s.id === "rent-received-workflow")!;
  const FIXTURE = {
    id: 126,
    isActive: true,
    trigger: { event: "rent.received" },
    actions: [{ type: "send_notification", config: {} }],
  };
  const MANIFEST = [
    { templateId: "tpl_landlord_lease_renewal_countdown", workflowId: 121, name: "Renewal", installedBy: "u" },
    { templateId: "tpl_landlord_maintenance_request_triage", workflowId: 122, name: "Maintenance", installedBy: "u" },
    { templateId: "tpl_landlord_rent_received_receipt", workflowId: 123, name: "Receipt", installedBy: "u" },
    { templateId: "tpl_lease_expiring", workflowId: 124, name: "Expiring", installedBy: "u" },
  ];
  const provisionedRows = MANIFEST.map((e) => ({ id: e.workflowId, name: e.name }));

  function run(listed: any[], manifest: any[] | undefined) {
    const { ctx } = fakeCtx("staging", (method, p) => {
      if (method === "POST" && p === "/api/workflows") return { status: 201, body: FIXTURE };
      if (method === "GET" && p === "/api/workflows") return { status: 200, body: listed };
      if (method === "GET" && p === "/api/organization") {
        return { status: 200, body: { id: 91, onboardingData: manifest === undefined ? {} : { provisionedWorkflowTemplates: manifest } } };
      }
      throw new Error(`unexpected ${method} ${p}`);
    });
    ctx.store = vi.fn();
    return step.run(ctx);
  }

  it("the first nightly run's shape passes: 4 provisioned + the fixture (observed [125..121] class)", async () => {
    await expect(run([FIXTURE, ...provisionedRows].reverse(), MANIFEST)).resolves.toBeTruthy();
  });

  it("an org with no provisioned templates still needs exactly the fixture (the rehearsal's shape)", async () => {
    await expect(run([FIXTURE], undefined)).resolves.toBeTruthy();
  });

  it.each([
    ["a workflow the manifest does not name", () => [FIXTURE, ...provisionedRows, { id: 130, name: "Stray" }], MANIFEST],
    ["a manifest entry missing from the list", () => [FIXTURE, ...provisionedRows.slice(1)], MANIFEST],
    ["the fixture missing", () => provisionedRows, MANIFEST],
    ["a provisioned row under another name", () => [FIXTURE, { id: 121, name: "Renamed" }, ...provisionedRows.slice(1)], MANIFEST],
    ["a manifest that names the fixture", () => [FIXTURE, ...provisionedRows], [...MANIFEST, { templateId: "x", workflowId: 126, name: "x", installedBy: null }]],
    ["a manifest entry with no workflow id", () => [FIXTURE, ...provisionedRows], [...MANIFEST, { templateId: "x", name: "x" }]],
  ])("fails on %s", async (_label, listed, manifest) => {
    await expect(run(listed(), manifest as any[])).rejects.toThrow();
  });
});
