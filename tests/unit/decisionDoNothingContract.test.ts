/**
 * The "If you do nothing" contract — founder-trust audit 2026-07-28.
 *
 * Every needs-you card on /founder/decisions now carries one muted sentence
 * stating what ACTUALLY happens if the founder never answers. The no-
 * fabrication rule makes these sentences load-bearing: each one must state
 * true current behavior, verified against the code that owns the class.
 *
 * This suite pins:
 *   1. Every known class returns a non-empty sentence.
 *   2. The load-bearing truths per class:
 *        promotion      → the level STAYS; only the founder's tap widens it
 *                         (promotionRequest.applyPromotionAnswer is the only
 *                         widening path).
 *        witnessed send → NOTHING SENDS; drafts expire after 24h
 *                         (pendingHands.ts TTL_MS).
 *        hard-stops     → wait FOREVER (checkHardGuardrails blocks the class
 *                         before any model is consulted; >$500 spends are
 *                         founder-only at every tier in financialAuthorityGate).
 *        check-ins      → original shows as overdue; no score invented
 *                         (outcomeLedger: "honestly overdue, never backfilled").
 *        asks           → agents never act on an unanswered ask; timeout
 *                         closes to the safe side (founderCollab.ts).
 *   3. Executor-eligible classes are HONEST about the opt-in executor: the
 *      autonomousDecisionExecutor scans all pending items when the founder
 *      has enabled it, so those sentences must not claim "nothing proceeds
 *      without you" unconditionally.
 *   4. Server and client consume the SAME shared module (no duplicated map
 *      that could drift), via source-shape contracts in the same style as
 *      decisionsDoorPlainLanguage.test.ts.
 *   5. The hard-stop substring list stays in sync with the guardrail action
 *      lists in autonomousDecisionExecutor.ts — the code that actually
 *      enforces the "forever" claim.
 */

import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import {
  doNothingContract,
  DO_NOTHING_CONTRACTS,
  DEFAULT_DO_NOTHING,
  HARD_STOP_DO_NOTHING,
  isHardStopItemType,
} from "@shared/decisions/doNothing";

const ROOT = path.resolve(__dirname, "../..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf-8");

const KNOWN_TYPES = Object.keys(DO_NOTHING_CONTRACTS);

describe("doNothingContract — every known class has a sentence", () => {
  it("covers the full known-type roster", () => {
    // The classes verified in the 2026-07-28 audit. Adding a class here
    // requires verifying its real do-nothing behavior first.
    for (const t of [
      "shadow_promotion_request",
      "outcome_check_in",
      "letter_reply_confirm",
      "witnessed_send",
      "founder_ask",
      "support_escalation",
      "churn_risk_intervention",
      "dunning_recovery",
      "critical_alert",
      "feature_request_flagged",
    ]) {
      expect(KNOWN_TYPES).toContain(t);
    }
  });

  it("returns a non-empty sentence for every known type", () => {
    for (const t of KNOWN_TYPES) {
      const sentence = doNothingContract(t);
      expect(sentence.length).toBeGreaterThan(20);
      expect(sentence).toBe(DO_NOTHING_CONTRACTS[t]);
    }
  });

  it("unknown types get the conservative catch-all, never an empty string", () => {
    expect(doNothingContract("some_future_item_type")).toBe(DEFAULT_DO_NOTHING);
    expect(DEFAULT_DO_NOTHING).toContain("this waits");
  });
});

describe("doNothingContract — load-bearing truths per class", () => {
  it("promotion: the level stays; only the founder's tap widens authority", () => {
    const s = doNothingContract("shadow_promotion_request");
    expect(s).toContain("stays");
    expect(s).toContain("Only your tap");
  });

  it("witnessed send: nothing sends, and the 24h expiry matches pendingHands TTL", () => {
    const s = doNothingContract("witnessed_send");
    expect(s).toContain("nothing sends");
    expect(s).toContain("24 hours");
    // Pin the claim to the enforcing constant: TTL_MS = 24h in pendingHands.ts.
    const pendingHandsSrc = read("server/services/autopilot/pendingHands.ts");
    expect(pendingHandsSrc).toContain("const TTL_MS = 24 * 60 * 60 * 1000");
  });

  it("hard-stop classes wait forever — pricing, legal signing, >$500 spend, data deletion", () => {
    for (const t of [
      "pricing_changes",
      "pricing_change",
      "legal_signing",
      "spend_over_500_usd",
      "customer_data_deletion",
    ]) {
      expect(doNothingContract(t)).toBe(HARD_STOP_DO_NOTHING);
    }
    expect(HARD_STOP_DO_NOTHING).toContain("forever");
    expect(HARD_STOP_DO_NOTHING).toContain("never proceed without you");
  });

  it("outcome check-in: original shows as overdue; nothing else happens; no invented score", () => {
    const s = doNothingContract("outcome_check_in");
    expect(s).toContain("overdue");
    expect(s).toContain("nothing else happens");
    expect(s).toContain("no score is ever invented");
  });

  it("letter reply: nothing is applied until the founder confirms", () => {
    const s = doNothingContract("letter_reply_confirm");
    expect(s).toContain("nothing is applied");
  });

  it("asks: the hours match the ladder's REAL constants, and non-yes/no asks are honest about staying open", () => {
    // CORRECTED 2026-08-31 (E-1 recon): this case used to pin the sentence to
    // FOUNDER_ASK_DEFAULT_TIMEOUT_HOURS — the schema's timeout_at default,
    // which NOTHING enforces (expireOverdueAsks has zero production callers).
    // The real closer is the escalation ladder, which drains only
    // yes/no-format asks on its urgency schedule. Pin the sentence to the
    // enforcing constants so a ladder change breaks this test, not the
    // founder's trust.
    const s = doNothingContract("founder_ask");
    expect(s).toContain("never acts on an unanswered question");
    const ladderSrc = read("server/services/autopilot/escalationLadder.ts");
    const m = ladderSrc.match(
      /AUTO_RESOLVE_HOURS[^=]*=\s*\{\s*urgent:\s*(\d+),\s*normal:\s*(\d+),\s*low:\s*(\d+)\s*\}/,
    );
    expect(m, "ladder constants not found — repin this test").toBeTruthy();
    const [, urgent, normal, low] = m!;
    expect(s).toContain(`${urgent} hours`);
    expect(s).toContain(`${normal} hours`);
    expect(s).toContain(`${low} hours`);
    expect(s).toContain("stays open until you answer or supersede");
    // The old false claim must not come back: no unconditional
    // "after the timeout" promise tied to the unenforced schema default.
    expect(s).not.toContain("unless the ask set its own");
  });

  it("executor-eligible classes are honest about the opt-in autonomous executor", () => {
    // runAutonomousDecisionExecutor scans ALL pending items when the founder
    // has set AUTONOMOUS_EXECUTOR_ENABLED=true, so these sentences must not
    // claim unconditional inaction — they must name the caveat plainly.
    for (const t of [
      "support_escalation",
      "churn_risk_intervention",
      "dunning_recovery",
      "critical_alert",
      "feature_request_flagged",
    ]) {
      const s = doNothingContract(t);
      expect(s).toContain("autonomous executor");
      expect(s).toContain("Auto-handled");
      expect(s).not.toMatch(/never proceed without you/i);
    }
    // The catch-all inherits the same honesty (unknown types escalate to the
    // executor's model path when the executor is enabled).
    expect(DEFAULT_DO_NOTHING).toContain("autonomous executor");
    expect(DEFAULT_DO_NOTHING).toContain("Auto-handled");
    // ...and the executor really is opt-in (default off), which the caveat
    // wording relies on ("it stays off until you opt in").
    const executorSrc = read("server/services/autonomousDecisionExecutor.ts");
    expect(executorSrc).toContain('ENABLED: process.env.AUTONOMOUS_EXECUTOR_ENABLED === "true"');
  });
});

describe("doNothingContract — hard-stop matching stays in sync with the enforcing guardrails", () => {
  it("every action substring in checkHardGuardrails' class lists maps to the hard-stop sentence", () => {
    const src = read("server/services/autonomousDecisionExecutor.ts");
    const lists = [
      "BILLING_SUBSCRIPTION_ACTIONS",
      "DATA_DELETION_ACTIONS",
      "LEGAL_SIGNING_ACTIONS",
    ];
    for (const listName of lists) {
      const m = src.match(new RegExp(`const ${listName} = \\[([\\s\\S]*?)\\];`));
      expect(m, `${listName} array literal found in executor source`).toBeTruthy();
      const entries = [...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(
          isHardStopItemType(entry),
          `guardrail action "${entry}" must map to the hard-stop sentence`,
        ).toBe(true);
        expect(doNothingContract(entry)).toBe(HARD_STOP_DO_NOTHING);
      }
    }
  });
});

describe("doNothingContract — server and client consume the same shared module", () => {
  const serverSrc = read("server/services/decisionsInbox.ts");
  const pageSrc = read("client/src/pages/founder-decisions.tsx");

  it("decisionsInbox.ts exports doNothingContract from the shared module", () => {
    expect(serverSrc).toContain(
      'export { doNothingContract, DO_NOTHING_CONTRACTS } from "@shared/decisions/doNothing"',
    );
  });

  it("founder-decisions.tsx imports the same shared module — no duplicated map", () => {
    expect(pageSrc).toContain('from "@shared/decisions/doNothing"');
    // The page renders the mapping, never hardcodes a copy of a sentence.
    expect(pageSrc).not.toContain("If you never answer");
  });

  it("the page renders the sentence on needs-you cards, the witnessed-send queue, and open asks", () => {
    // 2026-12-18 (decisions with defaults): the needs-you sentence now also
    // receives the card's class-default state, computed by the shared
    // defaultApplyStateForCard — so a class the founder switched to "apply
    // after N days" says so, and every other card keeps its sentence.
    expect(pageSrc).toContain("doNothingContract(row.itemType, defaultApply)");
    expect(pageSrc).toContain("defaultApplyStateForCard(");
    expect(pageSrc).toContain('from "@shared/decisions/defaultApply"');
    expect(pageSrc).toContain('doNothingContract("witnessed_send")');
    expect(pageSrc).toContain('doNothingContract("founder_ask")');
    // Muted rendering — the contract is ambient truth, not a headline.
    expect(pageSrc).toMatch(
      /text-micro text-muted-foreground[^>]*"\s*data-testid=\{`decision-do-nothing-\$\{row\.id\}`\}/,
    );
  });
});
