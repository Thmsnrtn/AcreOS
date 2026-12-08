/**
 * The land_flipper journey — rehearsed end to end through the journey-proof
 * harness (tests/journey), against a REAL database built from this
 * repository. The spec (tests/journey/specs/land.ts) encodes the 2026-11-26
 * staging walk (docs/evidence/2026-11-26/land-journey-walk.md).
 *
 * The walk is PARTIAL by design, not green: four legs are operator acts the
 * rehearsal must not and cannot perform — the Lob TEST mailing on the org's
 * own key, the borrower-session calls (the WalkContext carries no borrower
 * cookie/header), and the hosted-checkout payment on the org's own Stripe
 * account. Every rehearsable leg must pass and the walk must send nothing.
 *
 * Pax: the realdb rehearsal has no live model, so both Pax legs dispatch the
 * land tools through executeTool via the rehearsal hook
 * (drivers/realdbRehearsalHooks.ts) — the tools' real behaviour on a real
 * database, without proving model choice. Staging proves the chat path.
 *
 * NO SEND: email, SMS and the Lob letter call are spies that must never be
 * called. A Lob call reached here would mean the mail lane let a letter
 * through with no sender identity.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { runWalk, renderWalkRecord } from "./runner";
import { validateWalkSpec } from "./walk-spec";
import { RealDbDriver } from "./drivers/realdb";
import { landWalk } from "./specs/land";

useRealDb("land.harness.test.ts");

const sent = vi.hoisted(() => ({ emails: 0, sms: 0, letters: 0 }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/services/emailService", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendEmail: vi.fn(async () => {
    sent.emails += 1;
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

/** The rehearsal's own operator input for the one manual step that collects: an explicit "not collected", never an invented reference. */
const NOT_COLLECTED = "not-collected: realdb rehearsal (no payment is made)";

describe.runIf(realDbAvailable)("the land journey — harness rehearsal on a real database", () => {
  vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("the spec is valid", () => {
    expect(validateWalkSpec(landWalk)).toEqual([]);
  });

  it("walks every rehearsable leg through the harness, and never sends", async () => {
    // audit_log is hash-chained and refuses DELETE, so a walk org that wrote
    // audit rows could never be cleaned up (the precedent:
    // serverOwnedTimestampsStayServerOwned.realdb.test.ts). The write is
    // stubbed and its calls are kept, so the rehearsal still proves the
    // land-status verification ATTEMPTED its regulated audit entry.
    const { storage } = await import("../../server/storage");
    const audit = vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue(undefined as never);

    const driver = new RealDbDriver({
      sentCount: () => sent.emails + sent.sms + sent.letters,
      manualInputs: { l9PaymentReference: NOT_COLLECTED },
    });
    const report = await runWalk(landWalk, driver);

    const failed = report.steps.filter((s) => s.status === "fail");
    expect(failed.map((s) => `${s.id}: ${s.error}`)).toEqual([]);
    expect(report.steps.filter((s) => s.status === "pass").map((s) => s.id)).toEqual([
      "activate",
      "target-county",
      "fixtures",
      "parcel-unknown",
      "parcel-coords",
      "offer-batch",
      "blind-offer-guard",
      "land-status-verify",
      "blind-offer-commit",
      "offer-mail-refusal",
      "deal-to-close",
      "listing-create",
      "listing-publish-manual",
      "pax-mark-listed",
      "listing-syndicate",
      "listing-channel-counts",
      "listing-unpublish",
      "l9-disposition-close",
      "l9-close-and-carry",
      "l9-originate",
      "l9-recarry-idempotent",
      "l9-payoff",
      "l9-borrower-portal",
      "l9-payment-link-refused",
      "pax-land-reads",
    ]);
    expect(report.steps.filter((s) => s.status === "manual").map((s) => s.id)).toEqual([
      "offer-mail-success",
      "l9-borrower-session",
      "l9-checkout-payment",
    ]);
    expect(report.steps.filter((s) => s.status === "blocked").map((s) => s.id)).toEqual([]);
    expect(report.sentCount, "the journey sends nothing").toBe(0);
    expect(sent).toEqual({ emails: 0, sms: 0, letters: 0 });
    expect(report.passed).toBe(false);
    expect(report.verdict).toBe(
      "PARTIAL — manual steps not run by this runner (offer-mail-success, l9-borrower-session, l9-checkout-payment)",
    );

    // The one collected value is the explicit "not collected" marker, never a reference.
    const checkout = report.steps.find((s) => s.id === "l9-checkout-payment");
    expect(checkout?.observed.collected).toEqual({ l9PaymentReference: NOT_COLLECTED });

    // Both Pax legs say which path ran.
    for (const id of ["pax-mark-listed", "pax-land-reads"]) {
      expect(String(report.steps.find((s) => s.id === id)?.observed.via)).toMatch(/executeTool \(realdb rehearsal hook, no model\)/);
    }

    // The fee-simple verification writes its chain-of-custody entry.
    const landStatusAudit = audit.mock.calls.map((c) => c[0] as any).filter((e) => e?.entityType === "property" && e?.changes?.fields?.includes("landStatus"));
    expect(landStatusAudit).toHaveLength(1);
    expect(landStatusAudit[0].changes.after.landStatus).toBe("fee");

    const record = renderWalkRecord(report);
    expect(record).toContain(report.runId);
    expect(record).toContain("PARTIAL — manual steps not run by this runner");
  });
});
