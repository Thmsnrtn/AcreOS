/**
 * The tax_lien_deed journey — rehearsed end to end through the journey-proof
 * harness (tests/journey), against a REAL database built from this
 * repository. The spec (tests/journey/specs/tax.ts) encodes the 2026-11-24
 * staging walk (docs/evidence/2026-11-24/tax-journey-walk.md): the wizard,
 * the county import, triage and max bid, the desk, the two bid gates, the
 * certificate and its redemption clock, the two honesty cases (WY: no
 * encoded rule; GA Fulton: a recorded procedure that contradicts the
 * encoded rule), the notice refusals, the simulated notice send and the
 * Pax read.
 *
 * Every leg is rehearsable, so the walk must PASS outright. The org starts
 * in the wizard, and per-org simulationMode is set where staging's runner
 * sets it — after setupOrg, before any step (tests/journey/rehearsal-persona.ts).
 *
 * ZERO REAL MAIL: the Lob client itself is the spy — every provider call
 * on it counts and throws — and the real sendLetter runs. So the send leg
 * passing proves the per-org simulation interception stopped the letter
 * BEFORE any provider call, not that a stub swallowed it. Email and SMS are
 * spies too.
 *
 * Pax: the rehearsal has no live model, so the Pax leg dispatches
 * get_tax_certificates through executeTool via the rehearsal hook — the
 * tool's real behaviour on a real database, without proving model choice.
 *
 * RESIDUE: after cleanup, no row of the walk org may remain in any table.
 * Two of the tables this walk writes (tax_county_watches,
 * tax_procedure_objects) carry no foreign key to organizations: a cleanup
 * list that missed them would leave rows behind without failing anything
 * else.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { runWalk, renderWalkRecord } from "./runner";
import { validateWalkSpec } from "./walk-spec";
import { RealDbDriver } from "./drivers/realdb";
import { walkResidue } from "./drivers/realdbResidue";
import { taxWalk } from "./specs/tax";

useRealDb("tax.harness.test.ts");

const sent = vi.hoisted(() => ({ emails: 0, sms: 0, letters: 0 }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));
// The real role guard, except the route-level requireRole gate: the wizard's
// org-level writes go through mayChangeOrganizationType against the walk
// user's real owner seat.
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/services/emailService", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendEmail: vi.fn(async () => {
    sent.emails += 1;
    return { success: true };
  }),
}));
vi.mock("../../server/services/smsService", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendOrgSMS: vi.fn(async () => {
    sent.sms += 1;
    return { success: true };
  }),
  sendSMSToLead: vi.fn(async () => {
    sent.sms += 1;
    return { success: true };
  }),
}));
vi.mock("lob", () => {
  const refuse = async () => {
    sent.letters += 1;
    throw new Error("the rehearsal must never reach a Lob provider call");
  };
  return {
    default: vi.fn(function () {
      return { letters: { create: refuse }, postcards: { create: refuse }, addresses: { create: refuse }, usVerifications: { verify: refuse } };
    }),
  };
});

describe.runIf(realDbAvailable)("the tax journey — harness rehearsal on a real database", () => {
  vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("the spec is valid", () => {
    expect(validateWalkSpec(taxWalk)).toEqual([]);
  });

  it("walks every leg through the harness, passes, mails nothing, and leaves no residue", async () => {
    // audit_log is hash-chained and refuses DELETE, so a walk org that wrote
    // audit rows could never be cleaned up (the land harness's precedent).
    // The write is stubbed and its calls are kept, so the rehearsal still
    // proves the org rename and the sender identity ATTEMPTED their entries.
    const { storage } = await import("../../server/storage");
    const audit = vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue(undefined as never);

    const driver = new RealDbDriver({ sentCount: () => sent.emails + sent.sms + sent.letters });
    const report = await runWalk(taxWalk, driver);

    const failed = report.steps.filter((s) => s.status === "fail");
    expect(failed.map((s) => `${s.id}: ${s.error}`)).toEqual([]);
    expect(report.steps.filter((s) => s.status === "pass").map((s) => s.id)).toEqual([
      "activate",
      "case-a-import",
      "case-a-triage-maxbid",
      "case-a-desk-decision",
      "case-a-certificate-gates",
      "case-a-clock",
      "case-b-wy-no-rule",
      "case-c-ga-mismatch",
      "notice-draft-refusals",
      "notice-simulated-send",
      "pax-tax-certificates",
    ]);
    expect(report.steps.filter((s) => s.status !== "pass").map((s) => s.id)).toEqual([]);
    expect(report.sentCount, "the journey sends nothing").toBe(0);
    expect(sent).toEqual({ emails: 0, sms: 0, letters: 0 });
    expect(report.passed).toBe(true);
    expect(report.verdict).toMatch(/^PASS/);

    // The send leg is a simulation and says so: a sim_… id, never a Lob ltr_… id.
    const send = report.steps.find((s) => s.id === "notice-simulated-send")?.observed ?? {};
    expect(send.simulated).toBe(true);
    expect(String(send.providerId)).toMatch(/^sim_/);
    expect(send.testMode).toBe(true);

    // The Pax leg says which path ran.
    expect(String(report.steps.find((s) => s.id === "pax-tax-certificates")?.observed.via)).toMatch(/executeTool \(realdb rehearsal hook, no model\)/);

    // The regulated writes attempted their audit entries.
    expect(audit.mock.calls.map((c) => `${(c[0] as any).action} ${(c[0] as any).entityType}`)).toEqual([
      "update organization",
      "create mail_identity",
    ]);

    expect(await walkResidue(report.orgId, report.tag)).toEqual([]);

    const record = renderWalkRecord(report);
    expect(record).toContain(report.runId);
    expect(record).toContain("Simulation mode does not prove Lob accepting a real `letters.create`");
  });
});
