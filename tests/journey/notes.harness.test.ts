/**
 * The note_investor journey — rehearsed end to end through the journey-proof
 * harness (tests/journey), against a REAL database built from this
 * repository. The spec (tests/journey/specs/notes.ts) is the staging walk of
 * the note investor's loop: the onboarding wizard, the tape import, the
 * carried book, the desk, the acquisition pipeline, the delinquency ladder,
 * the workout NPV, the yield read, the exit paperwork, the Pax read and the
 * payoff quote.
 *
 * Every leg is rehearsable, so the walk must PASS outright — no manual legs,
 * no blocked legs. The org starts where a customer starts, in the wizard
 * (tests/journey/rehearsal-persona.ts returns the driver's org to the state
 * staging's setupOrg hands the walk).
 *
 * Pax: the rehearsal has no live model, so the Pax leg dispatches get_notes
 * through executeTool via the rehearsal hook (drivers/realdbRehearsalHooks.ts)
 * — the tool's real behaviour on a real database, without proving model
 * choice. Staging proves the chat path; the observation's `via` says which.
 *
 * NO SEND: email, SMS and the Lob letter call are spies that must never be
 * called. RESIDUE: after cleanup, no row of the walk org may remain in any
 * table — a cleanup list that misses a table the walk writes fails here, not
 * silently in the next run's database.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { runWalk, renderWalkRecord } from "./runner";
import { validateWalkSpec } from "./walk-spec";
import { RealDbDriver } from "./drivers/realdb";
import { walkResidue } from "./drivers/realdbResidue";
import { notesWalk } from "./specs/notes";

useRealDb("notes.harness.test.ts");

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
vi.mock("../../server/services/directMailService", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendLetter: vi.fn(async () => {
    sent.letters += 1;
    throw new Error("the rehearsal must never reach the Lob letter call");
  }),
}));

describe.runIf(realDbAvailable)("the notes journey — harness rehearsal on a real database", () => {
  vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("the spec is valid", () => {
    expect(validateWalkSpec(notesWalk)).toEqual([]);
  });

  it("walks every leg through the harness, passes, never sends, and leaves no residue", async () => {
    const driver = new RealDbDriver({ sentCount: () => sent.emails + sent.sms + sent.letters });
    const report = await runWalk(notesWalk, driver);

    const failed = report.steps.filter((s) => s.status === "fail");
    expect(failed.map((s) => `${s.id}: ${s.error}`)).toEqual([]);
    expect(report.steps.filter((s) => s.status === "pass").map((s) => s.id)).toEqual([
      "onboard",
      "templates-installed",
      "tape-preview",
      "tape-refuse-partial",
      "tape-commit",
      "carried-book",
      "desk-decision",
      "pipeline",
      "ladder-stages",
      "ladder-default-review",
      "workout-npv",
      "yield-read",
      "exit-assignment-paperwork",
      "pax-get-notes",
      "exit-payoff-quote",
    ]);
    expect(report.steps.filter((s) => s.status !== "pass").map((s) => s.id)).toEqual([]);
    expect(report.sentCount, "the journey sends nothing").toBe(0);
    expect(sent).toEqual({ emails: 0, sms: 0, letters: 0 });
    expect(report.passed).toBe(true);
    expect(report.verdict).toMatch(/^PASS/);

    // The Pax leg says which path ran.
    expect(String(report.steps.find((s) => s.id === "pax-get-notes")?.observed.via)).toMatch(/executeTool \(realdb rehearsal hook, no model\)/);

    // The onboard leg read the wizard's own writes back, not the driver's.
    const onboard = report.steps.find((s) => s.id === "onboard")?.observed ?? {};
    expect(onboard).toMatchObject({ needsOnboardingBefore: true, needsOnboardingAfter: false, persona: "note_investor", businessType: "note_investor" });

    expect(await walkResidue(report.orgId, report.tag)).toEqual([]);

    const record = renderWalkRecord(report);
    expect(record).toContain(report.runId);
  });
});
