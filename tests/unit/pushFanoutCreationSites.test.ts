/**
 * Push revival (autonomy gap slice 7): the creation sites that fan out to the
 * phone, pinned by source because their bodies (a nightly cert scan, the
 * borrower ladder) need a full database to execute.
 *
 * Population is enumerated, not assumed: EVERY server file that calls
 * `pushOrgEvent` is found by walking `server/`, and must be one of the
 * declared creation sites. A new caller (or a caller that stops calling)
 * fails here rather than going unseen. Comments are stripped first, so a
 * comment describing a push cannot satisfy — or trip — any predicate.
 */

import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

const read = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

/** Creation sites that are allowed to fan out, with the org expression each must pass. */
const SITES: Record<string, { orgArg: RegExp; family?: string }> = {
  "server/services/paxNudges.ts": { orgArg: /pushOrgEvent\(\s*orgId\s*,/ },
  "server/jobs/redemptionPush.ts": {
    orgArg: /pushOrgEvent\(\s*row\.organizationId\s*,/,
    family: "redemption_alert",
  },
  "server/services/financeAgent.ts": {
    orgArg: /pushOrgEvent\(\s*note\.organizationId\s*,/,
    family: "ladder_ready",
  },
  // S-05 (P1-4b): a borrower portal message notifies the note's org.
  "server/services/borrowerMessageNotify.ts": {
    orgArg: /pushOrgEvent\(\s*notice\.orgId\s*,/,
    family: "borrower_message",
  },
  // B-2 (founder autopilot): a borrower chargeback — and its deadline
  // escalations — notify the note's org.
  "server/services/connectDisputes.ts": {
    orgArg: /pushOrgEvent\(\s*notice\.orgId\s*,/,
    family: "borrower_dispute",
  },
  // 2026-12-29: a tenant's dispute over a card rent payment notifies the lease's org.
  "server/services/rental/rentMoneyBack.ts": {
    orgArg: /pushOrgEvent\(\s*notice\.orgId\s*,/,
    family: "rent_dispute",
  },
  // B-7 (founder autopilot): a 7-day lender onboarding stall notifies
  // the stalled org (push + in-app; no email/SMS — a lender-facing
  // reminder sent that way is a customer send, not this notice).
  "server/services/connectOnboardingStalls.ts": {
    orgArg: /pushOrgEvent\(\s*notice\.orgId\s*,/,
    family: "onboarding_stall",
  },
};
const DEFINITION = "server/services/orgPushFanout.ts";

describe("push fan-out: population", () => {
  const callers = walk(path.join(ROOT, "server"))
    .map((f) => path.relative(ROOT, f).split(path.sep).join("/"))
    .filter((rel) => /\bpushOrgEvent\s*\(/.test(read(rel)) && rel !== DEFINITION);

  it("exactly the declared creation sites call pushOrgEvent", () => {
    expect(callers.sort()).toEqual(Object.keys(SITES).sort());
  });

  for (const [rel, spec] of Object.entries(SITES)) {
    it(`${rel}: every call passes the creation's own org, never a literal or another scope`, () => {
      const src = read(rel);
      const calls = src.match(/pushOrgEvent\(/g) ?? [];
      expect(calls.length, `${rel} has no pushOrgEvent call (vacuous)`).toBeGreaterThan(0);
      const scoped = src.match(new RegExp(spec.orgArg.source, "g")) ?? [];
      // Every call (the import/definition does not match `pushOrgEvent(`) is org-scoped.
      expect(scoped.length).toBe(calls.length);
      if (spec.family) expect(src).toContain(`family: "${spec.family}"`);
    });
  }

  it("the helper is org-scoped only: no person-global or founder-plane sender is reachable from it", () => {
    const src = read(DEFINITION);
    expect(src).toContain("sendPushToOrg(");
    expect(src).not.toMatch(/sendPushToPerson|sendPushToUser/);
  });

  it("the helper gates the fan-out on stored preferences (founder decision 2026-11-10: respect mute)", () => {
    const src = read(DEFINITION);
    // The mute gate is wired: the family's preference event id resolves the
    // per-user stored prefs before dispatch.
    expect(src).toContain("ORG_PUSH_FAMILY_EVENT_ID[event.family]");
    expect(src).toContain("getPushEligibility(");
    expect(src).toContain("ORG_PUSH_FAMILY_DEFAULT_ON");
    // Every family has a mapped preference event — a family without one
    // would fan out ungated.
    expect(src).toMatch(/pax_nudge: "pax\.needs_you"/);
    expect(src).toMatch(/redemption_alert: "deal\.closing_reminder"/);
    expect(src).toMatch(/ladder_ready: "finance\.payment_missed"/);
    expect(src).toMatch(/borrower_message: "finance\.borrower_message"/);
    expect(src).toMatch(/borrower_dispute: "finance\.borrower_dispute"/);
    expect(src).toMatch(/rent_dispute: "finance\.rent_dispute"/);
    expect(src).toMatch(/onboarding_stall: "finance\.onboarding_stall"/);
  });
});

describe("push fan-out: ordering at each creation point", () => {
  // 2026-12-24: the push moved out of the 03:15 UTC refresh into its own daytime
  // job, because quiet hours swallowed it. It still follows the committed alert:
  // it reads that row. The run is tested in redemptionAlertsSupersede.realdb.
  it("redemption: the 7-day push is sent from the alert row, not from the nightly refresh", () => {
    expect(read("server/jobs/redemptionClockRefresh.ts")).toContain(`type: "redemption_clock_threshold"`);
    const src = read("server/jobs/redemptionPush.ts");
    const readAt = src.indexOf(`eq(systemAlerts.type, "redemption_clock_threshold")`);
    expect(readAt).toBeGreaterThan(-1);
    expect(src.indexOf("pushOrgEvent(")).toBeGreaterThan(readAt);
    // Never on boot: nothing records a sent push, so a second run would buzz twice.
    const job = read("server/jobs/wallClockDailyJobs.ts");
    const from = job.indexOf("export function startRedemptionPushJob");
    expect(from).toBeGreaterThan(-1);
    expect(job.slice(from, job.indexOf("export function", from + 1))).not.toContain("setTimeout");
  });

  it("ladder: the push is inside ensureLadderRung, after the row + receipt, before the created return", () => {
    const src = read("server/services/financeAgent.ts");
    const start = src.indexOf("async ensureLadderRung(");
    const createAt = src.indexOf("storage.createPaymentReminder(reminder)", start);
    const effectAt = src.indexOf("borrower_reminder_prepared", start);
    const pushAt = src.indexOf("pushOrgEvent(", start);
    const returnAt = src.indexOf("return { created: true, stage: rung.stage", start);
    expect(start).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(start);
    expect(effectAt).toBeGreaterThan(createAt);
    expect(pushAt).toBeGreaterThan(effectAt);
    expect(returnAt).toBeGreaterThan(pushAt);
    // Counterparty PII stays off the lock screen: the body names the note, not the borrower.
    const body = src.slice(pushAt, returnAt);
    expect(body).not.toMatch(/borrower\??\.(name|firstName|lastName|email|phone)/);
  });

  it("ladder: manual (operator-tapped) reminder creation does not push — the operator is already looking", () => {
    const src = read("server/services/financeAgent.ts");
    const endOfLadderRung = src.indexOf("return { created: true, stage: rung.stage");
    expect(endOfLadderRung).toBeGreaterThan(-1);
    const after = src.slice(endOfLadderRung);
    expect(after).not.toContain("pushOrgEvent(");
  });

  it("nudges: both creation paths push through pushUrgentNudge, which gates on priority 1", () => {
    const src = read("server/services/paxNudges.ts");
    expect(src.match(/pushUrgentNudge\(orgId,/g)?.length).toBe(2);
    expect(src).toMatch(/priority \?\? 99\) > 1\) return/);
  });
});
