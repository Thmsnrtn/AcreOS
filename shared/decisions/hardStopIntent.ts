/**
 * The hard-stop INTENT classifier, moved verbatim from
 * server/services/autonomousDecisionExecutor.ts (unit 118) on 2026-12-18 so
 * that pure code shared with the browser can apply the same classification the
 * executor enforces. The executor's checkHardGuardrails imports it from here;
 * so does the decision-default eligibility rule (shared/decisions/defaultApply.ts).
 *
 * Why tokens and not a deny-list of strings: an enforcement audit bypassed the
 * substring lists with `execute_agreement`, `countersign`, `gdpr_erasure`,
 * `discount_apply`, `set_price` and others. A category blocks on a single-token
 * trigger or on a noun+verb pair in either order. DIRECTION OF ERROR: a false
 * block routes an action to the founder (mild friction); a false pass would act
 * on a hard stop. Collisions err closed. The full rationale stays beside
 * checkHardGuardrails in the executor.
 *
 * Pure, dependency-free.
 */

export function intentTokens(...parts: Array<string | null | undefined>): Set<string> {
  const out = new Set<string>();
  for (const p of parts) {
    if (!p) continue;
    for (const t of String(p)
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)) {
      if (t) out.add(t);
    }
  }
  return out;
}

export interface HardStopIntent {
  name: string;
  /** Any single token blocks on its own. */
  singles: string[];
  /** One noun AND one verb, in any order, block together. */
  nouns: string[];
  verbs: string[];
  reason: string;
}

const HARD_STOP_INTENTS: HardStopIntent[] = [
  {
    name: "billing/pricing",
    singles: ["pricing", "reprice", "repricing", "discount", "discounts", "promo", "promos", "coupon", "coupons", "chargeback", "refund", "refunds", "waive", "waiver"],
    nouns: ["price", "prices", "tier", "tiers", "plan", "plans", "subscription", "subscriptions", "billing", "invoice", "invoices", "allowance", "allowances", "quota", "quotas", "seat", "seats", "trial", "trials", "fee", "fees", "credit", "credits", "rate", "rates", "account"],
    verbs: ["change", "modify", "update", "set", "adjust", "apply", "create", "grant", "upgrade", "downgrade", "cancel", "extend", "bump", "raise", "increase", "decrease", "lower", "override", "waive", "comp", "issue", "revoke"],
    reason: "billing/pricing change — pricing is a founder-only hard stop",
  },
  {
    name: "data deletion",
    singles: ["delete", "deletes", "deletion", "deletions", "erase", "erasure", "purge", "purges", "wipe", "wipes", "truncate", "destroy", "expunge", "shred", "forgotten", "anonymize", "anonymise", "gdpr", "ccpa"],
    nouns: ["record", "records", "data", "account", "accounts", "org", "orgs", "organization", "organizations", "lead", "leads", "customer", "customers", "table", "tables", "row", "rows"],
    verbs: ["remove", "drop", "clear", "prune", "scrub", "clean", "cleanup"],
    reason: "customer-data deletion — a founder-only hard stop",
  },
  {
    name: "legal signing",
    singles: ["sign", "signing", "signed", "signature", "signatures", "esign", "countersign", "notarize", "notarization", "loi", "docusign"],
    nouns: ["contract", "contracts", "agreement", "agreements", "envelope", "envelopes", "document", "documents", "terms", "addendum", "lease", "deed"],
    verbs: ["execute", "send", "accept", "bind", "countersign", "finalize", "ratify", "deliver"],
    reason: "legally binding act — legal signing is founder-only forever",
  },
  {
    name: "money movement",
    singles: ["payout", "payouts", "disburse", "disbursement", "disbursements", "wire", "ach", "remit", "remittance"],
    nouns: ["payment", "payments", "funds", "money", "balance", "escrow"],
    verbs: ["transfer", "send", "move", "initiate", "execute", "release", "capture", "charge"],
    reason: "money movement — customer money never moves autonomously",
  },
];

export function classifyHardStopIntent(tokens: Set<string>): HardStopIntent | null {
  for (const intent of HARD_STOP_INTENTS) {
    if (intent.singles.some((t) => tokens.has(t))) return intent;
    const noun = intent.nouns.some((t) => tokens.has(t));
    const verb = intent.verbs.some((t) => tokens.has(t));
    if (noun && verb) return intent;
  }
  return null;
}
