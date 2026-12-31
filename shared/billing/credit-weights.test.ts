/**
 * Credit-weights invariants — Pillar 4 foundation.
 *
 * These tests pin the launch credit weights so that a careless edit can't
 * silently shift the unit economics of every metered action. The
 * /founder/studio/credits surface can still override per-action weights
 * via founder_settings at runtime — that override path is exercised in
 * the third test below using a mock of the settings module.
 */

import { describe, it, expect } from "vitest";
import {
  CREDIT_WEIGHTS,
  creditExamples,
  type CreditAction,
} from "./credit-weights";

// NOTE: the founder_settings override path of the async creditCost() helper
// is covered in tests/unit/creditCost.test.ts — the helper moved to
// server/services/creditCost.ts (Tier 1C boundary enforcement) so this
// shared module stays pure.

describe("CREDIT_WEIGHTS", () => {
  // Cent-cost weights from the approved plan. Lock these so a future edit
  // is a deliberate, reviewed change.
  const EXPECTED: Record<CreditAction, number> = {
    sms_outbound: 1,
    email_outbound: 0.02,
    postcard_eddm: 31,
    postcard_postgrid: 55,
    postcard_lob: 75,
    letter_presort: 32,
    letter_lob: 120,
    skip_trace: 30,
    ai_turn_avg: 1.5,
  };

  for (const action of Object.keys(EXPECTED) as CreditAction[]) {
    it(`${action} weight matches the plan (${EXPECTED[action]} cents)`, () => {
      expect(CREDIT_WEIGHTS[action]).toBe(EXPECTED[action]);
    });
  }
});

// 2026-12-31: the examples were texts, campaign emails, EDDM postcards and
// presort letters. The pool pays for only the first of those (mail is bought
// credits or the customer's own account, EDDM can't be sent, campaign email is
// the customer's own). The list is now things the pool is charged for.
describe("creditExamples(750): what the monthly pool really buys", () => {
  const examples = creditExamples(750);

  it("names only things the pool pays for, with how many it buys", () => {
    expect(examples.map((e) => [e.action, e.quantity])).toEqual([
      ["sms_outbound", 750],
      ["ai_turn_avg", 500],
      ["skip_trace", 25],
      ["parcel_lookup_paid", 75],
    ]);
  });

  it("never offers mail, which the pool cannot pay for", () => {
    for (const e of examples) expect(`${e.action} ${e.label}`).not.toMatch(/postcard|letter|eddm|marketing/i);
  });

  it("every example spends the whole pool on one thing", () => {
    for (const e of examples) {
      expect(e.creditsConsumed).toBe(750);
      expect(e.label).toBeTruthy();
    }
  });
});
