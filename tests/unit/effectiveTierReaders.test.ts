/**
 * Every reader of organizations.subscription_tier is classified, and every
 * feature or limit gate asks effectiveTierFor instead of reading it.
 *
 * THE DEFECT (hunt-signup finding 1). The site promised 14 days with every
 * feature; the org was created on Free and each gate read the stored tier, so
 * a trial had Free's limits. Founder ruling 16 (2026-12-21) makes the trial
 * full Pro, and keeps RangeMeridian-paid consumption on the standing caps. Ruling 20
 * (2026-12-22) moved two of those to the effective tier: the Pax model, and the
 * five-letter count. The trial's AI money has its own ceiling, $20 for the
 * whole trial (server/services/trialAiAllowance.ts), not Pro's allowance.
 *
 * So the stored tier now has two kinds of reader that must not be mixed up:
 *   - a feature/limit gate that reads it raw gives a trial org Free's limits;
 *   - a money or revenue reader that asks for the effective tier hands a free
 *     org Pro's AI allowance, or counts a trial as a paying customer.
 *
 * WHAT IS PINNED. A parse (never a text scan) of server/, client/src and
 * shared/ finds every read of the column. STORED_TIER_READERS says why each
 * file may read it raw and how many reads it has; a file that is not there, or
 * that gained a read, fails until someone classifies it. EFFECTIVE_TIER_GATES
 * is the other half: the files that ask effectiveTierFor / isOnTrial and how
 * often, so a gate cannot quietly go back to the raw column. The money class
 * may not import the effective tier at all, except the two files that hold
 * both kinds of read and say so.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");

/**
 * money     RangeMeridian's own spend, or what the org is billed. Stored tier only.
 * reporting revenue, churn, unit economics, founder and support views, lifecycle audience.
 * plan      shows or changes the plan the org is ON ("current plan", webhooks, refunds).
 * input     hands the column to effectiveTierFor, or is effectiveTierFor.
 * naming    names the column without reading an org (allowlists, classification, schema).
 */
type ReaderClass = "money" | "reporting" | "plan" | "input" | "naming";

const STORED_TIER_READERS: Record<string, [reads: number, cls: ReaderClass, why: string]> = {
  // ── money ────────────────────────────────────────────────────────────────
  "server/services/creditPool.ts": [2, "money", "the monthly included credit pool"],
  "server/services/aiCostCeiling.ts": [4, "money", "per-org AI cost ceilings and the background sub-ceiling"],
  "server/services/paxTurnFunding.ts": [3, "money", "who pays for a Pax turn; a trial turn is included until checkAiTurnGate says its $20 is spent"],
  "server/middleware/expensiveEndpointGuard.ts": [2, "money", "daily AI budget: Free $0.50, trial $2"],
  "server/middleware/rateLimit.ts": [1, "money", "request quota by plan"],
  "server/middleware/redisRateLimit.ts": [2, "money", "request and AI-call quota by plan"],
  "server/middleware/publicApiRateLimit.ts": [2, "money", "public API quota by plan"],
  "server/services/mail/mailFlusher.ts": [1, "money", "books free-plan postage as acquisition cost"],
  "server/services/billing/seatBilling.ts": [3, "money", "add-on seats billed in Stripe"],
  "server/routes-team-readiness.ts": [10, "money", "seat bill preview, and the stored seat_count Stripe is billed from"],
  // ── plan the org is on ───────────────────────────────────────────────────
  "client/src/components/billing/CheckoutReturnHandler.tsx": [2, "plan", "is the plan just bought on yet; a trial's lent Pro must not answer yes"],
  "client/src/pages/settings.tsx": [8, "plan", "current plan badge and plan cards: Free during a trial, so it can still upgrade"],
  "server/routes-billing.ts": [6, "plan", "cancel, pause and resume record the plan being left"],
  "server/routes-subscription.ts": [2, "plan", "the plan a lapsed customer had"],
  "server/webhookHandlers.ts": [16, "plan", "Stripe events write and compare the plan"],
  "server/services/dunning.ts": [1, "plan", "the plan being dropped for non-payment"],
  "server/services/refunds/executeRefund.ts": [1, "plan", "the plan being refunded"],
  "server/services/refunds/guaranteeExposureFacts.ts": [2, "plan", "which plan a money-back guarantee covers"],
  "server/services/annualRenewalNotice.ts": [1, "plan", "the plan about to renew"],
  // ── input to the effective tier ──────────────────────────────────────────
  "server/services/effectiveTier.ts": [2, "input", "the function itself"],
  "server/services/usageLimits.ts": [4, "input", "loads the column for effectiveTierFor; the stored tier feeds the monthly AI allowance only"],
  "server/services/paxModelTier.ts": [1, "input", "loads the column for effectiveTierFor: the Pax model is Pro's in a trial (ruling 20)"],
  "server/services/trialAiAllowance.ts": [3, "input", "loads the column for isOnTrial; the ended-trial read asks whether the org is on Free"],
  "server/services/trialService.ts": [2, "input", "trial status, through isOnTrial"],
  "server/services/leadingIndicators.ts": [2, "input", "near-limit signal, through effectiveTierFor"],
  "server/ai/tools.ts": [1, "input", "fallback argument; readSendingIdentityForPax reads the effective tier by org id"],
  "client/src/lib/byok-plan.ts": [1, "input", "tierInEffect's fallback for an organization cached before effectiveTier existed"],
  "server/utils/firstRunRefusals.ts": [3, "input", "words the refusal from the tier its caller passes, which is the effective one"],
  // ── reporting ────────────────────────────────────────────────────────────
  "client/src/components/command-palette.tsx": [1, "reporting", "founder org search"],
  "client/src/components/founder/customers-health/churn-risk-panel.tsx": [1, "reporting", "founder view"],
  "client/src/components/founder/customers-health/org-health-monitor.tsx": [1, "reporting", "founder view"],
  "client/src/pages/founder/growth/campaigns.tsx": [1, "reporting", "founder view"],
  "client/src/pages/founder/inspector/org.tsx": [1, "reporting", "founder view"],
  "client/src/pages/founder/unit-economics.tsx": [3, "reporting", "founder view"],
  "server/agents/growth.ts": [3, "reporting", "who converted to paid"],
  "server/agents/revenue.ts": [5, "reporting", "paid-plan breakdown; its limit nudge goes through effectiveTierFor"],
  "server/ai/supportAgent.ts": [9, "reporting", "tells support and the customer which plan the org is on"],
  "server/jobs/costOptimizer.ts": [2, "reporting", "revenue per org"],
  "server/jobs/customerConcentration.ts": [2, "reporting", "revenue per org"],
  "server/jobs/founderWeeklyDigest.ts": [4, "reporting", "paying and free counts"],
  "server/jobs/growthAutomation.ts": [7, "reporting", "lifecycle mail audience by plan; the upsell skips trials through isOnTrial"],
  "server/jobs/idlePace.ts": [1, "reporting", "count of paying orgs"],
  "server/routes-admin.ts": [12, "reporting", "admin org views and MRR"],
  "server/routes-customer-health.ts": [1, "reporting", "founder view"],
  "server/routes-finance-ledger.ts": [3, "reporting", "revenue by plan"],
  "server/routes-founder-compliance.ts": [1, "reporting", "founder view"],
  "server/routes-founder-customers.ts": [3, "reporting", "paid, trial and churned counts"],
  "server/routes-founder-inspector-finance.ts": [1, "reporting", "founder view"],
  "server/routes-founder-intelligence.ts": [10, "reporting", "paying counts and churn"],
  "server/routes-founder-money.ts": [1, "reporting", "founder view"],
  "server/routes-lifecycle.ts": [1, "reporting", "founder view"],
  "server/routes-support-customer-context.ts": [2, "reporting", "support view of the plan"],
  "server/services/agentDataResolvers.ts": [3, "reporting", "paying counts"],
  "server/services/autonomousDecisionExecutor.ts": [1, "reporting", "support context"],
  "server/services/betaAnalytics.ts": [1, "reporting", "founder view"],
  "server/services/causeGiving.ts": [1, "reporting", "which members pay"],
  "server/services/ceoCommandBridge.ts": [1, "reporting", "founder view"],
  "server/services/churnEngine.ts": [1, "reporting", "paying orgs"],
  "server/services/companyBriefingGenerator.ts": [1, "reporting", "paying counts"],
  "server/services/companyStageDetector.ts": [3, "reporting", "paying counts"],
  "server/services/customerHealthScoring.ts": [4, "reporting", "payment health of the plan"],
  "server/services/customerNarrative.ts": [2, "reporting", "founder view"],
  "server/services/expansionRadar.ts": [3, "reporting", "upgrade candidates and price lift"],
  "server/services/finance/runwayModel.ts": [1, "reporting", "the canonical MRR"],
  "server/services/financialForecaster.ts": [5, "reporting", "revenue forecast"],
  "server/services/founder-chat/tools/inquiry.ts": [2, "reporting", "founder view"],
  "server/services/founderActionQueue.ts": [4, "reporting", "dunning and trials ending"],
  "server/services/lq22Tripwire.ts": [1, "reporting", "paying-customer count for the ladder"],
  "server/services/marketingSpend.ts": [3, "reporting", "paid conversions"],
  "server/services/outcomeLedger.ts": [3, "reporting", "did the org convert"],
  "server/services/revenueRecognition.ts": [1, "reporting", "recognised revenue"],
  "server/services/solene/continuousLoop.ts": [1, "reporting", "company state"],
  "server/services/solene/roleWorkers/tools.ts": [3, "reporting", "at-risk list"],
  "server/services/solene/verifyQueue.ts": [2, "reporting", "checks a stored plan claim"],
  "server/services/supportBrain.ts": [3, "reporting", "support context"],
  "server/services/trialEngine.ts": [2, "reporting", "who gets the trial notices"],
  "server/services/trust/givingService.ts": [1, "reporting", "which orgs pay"],
  "server/services/unitEconomics.ts": [12, "reporting", "revenue and cost to serve"],
  "server/storage.ts": [1, "reporting", "admin list"],
  "server/storage/growthConfigRepo.ts": [1, "reporting", "founder view"],
  "server/storage/supportOpsRepo.ts": [3, "reporting", "orgs by plan and MRR"],
  // ── naming ───────────────────────────────────────────────────────────────
  "shared/accountViews.ts": [1, "naming", "field allowlist"],
  "shared/data-classification.ts": [1, "naming", "data classification"],
  "shared/schema.ts": [1, "naming", "the column"],
};

/** Every file that asks the effective-tier functions, and how many calls it makes. */
const EFFECTIVE_TIER_GATES: Record<string, number> = {
  "server/services/usageLimits.ts": 4, // record limits, AI-key availability, seats, the trial's AI (ruling 20)
  "server/services/trialAiAllowance.ts": 2, // the open trial's $20, and the spend of an ended one (ruling 20)
  "server/services/paxModelTier.ts": 1, // the Pax model: Pro's in a trial (ruling 20)
  "server/routes-outreach-mail.ts": 1, // the five-letter count, lifted in a trial (ruling 20)
  "server/services/trialService.ts": 1,
  "server/services/paxAccountReads.ts": 1,
  "server/services/featureFlags.ts": 1,
  "server/services/leadingIndicators.ts": 1,
  "server/services/effectiveTier.ts": 1,
  "server/middleware/featureGate.ts": 1,
  "server/routes-byok.ts": 1,
  "server/routes-ai.ts": 6, // assistant skills ×5, credit refusals ×1 (2026-12-30: the trial-token check left with the tokens)
  "server/routes-deals.ts": 1,
  "server/routes-leads.ts": 1,
  "server/routes-realtime.ts": 1,
  "server/routes-organization.ts": 5, // org view ×2, seat copy ×2, invite check
  "server/routes-team-messaging.ts": 1,
  "server/routes-team-readiness.ts": 3, // invite preflight, trial line on the seat summary ×2
  "server/agents/revenue.ts": 1,
  "server/jobs/growthAutomation.ts": 1,
};

/** Files whose money reads sit beside a gate; the rest of the money class must stay clear of it. */
const MONEY_BESIDE_A_GATE = new Set(["server/routes-team-readiness.ts"]);

const COLUMN = /^(subscriptionTier|subscription_tier)$/;

/** Assembled at runtime, so these samples are not raw SQL to rawSqlColumnsExist's repository scan. */
const tagged = (body: string) => "sq" + "l`" + body + "`";

function scan(file: string, text: string): { reads: number; gateCalls: number } {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let reads = 0;
  let gateCalls = 0;
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n) && COLUMN.test(n.name.text)) reads++;
    // SQL text, and a computed key: org["subscriptionTier"].
    if (
      (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) &&
      /\b(subscriptionTier|subscription_tier)\b/.test(n.text)
    ) reads++;
    if (ts.isBindingElement(n) && COLUMN.test((n.propertyName ?? n.name).getText(sf))) reads++;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && /^(effectiveTierFor|isOnTrial)$/.test(n.expression.text)) gateCalls++;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { reads, gateCalls };
}

const files = execSync("git ls-files -co --exclude-standard server shared client/src", { cwd: ROOT, encoding: "utf8" })
  .split("\n")
  .filter((f) => /\.tsx?$/.test(f) && !/\.(test|spec|d)\.tsx?$/.test(f) && fs.existsSync(path.join(ROOT, f)));

const readers = new Map<string, number>();
const gates = new Map<string, number>();
for (const f of files) {
  const text = fs.readFileSync(path.join(ROOT, f), "utf8");
  if (!/subscriptionTier|subscription_tier|effectiveTierFor|isOnTrial/.test(text)) continue;
  const { reads, gateCalls } = scan(f, text);
  if (reads > 0) readers.set(f, reads);
  if (gateCalls > 0) gates.set(f, gateCalls);
}

describe("every reader of the stored tier is classified", () => {
  it("canaries: each read shape is seen; comments and writes are not", () => {
    expect(scan("a.ts", `const t = org.subscriptionTier;`).reads).toBe(1);
    expect(scan("a.ts", `const t = org?.subscriptionTier;`).reads).toBe(1);
    expect(scan("a.ts", `const t = org["subscriptionTier"];`).reads).toBe(1);
    expect(scan("a.ts", `const { subscriptionTier } = org;`).reads).toBe(1);
    expect(scan("a.ts", `const { subscriptionTier: t } = org;`).reads).toBe(1);
    expect(scan("a.ts", tagged("subscription_tier NOT IN ('free')")).reads).toBe(1);
    expect(scan("a.ts", tagged("SELECT ${x} AS y, o.subscription_tier FROM ${z}")).reads).toBe(1);
    expect(scan("a.tsx", `const x = <A tier={org.subscriptionTier} />;`).reads).toBe(1);
    expect(scan("a.ts", `// org.subscriptionTier\ndb.set({ subscriptionTier: "free" });`).reads).toBe(0);
    expect(scan("a.ts", `effectiveTierFor(org); isOnTrial(org); /* effectiveTierFor(org) */`).gateCalls).toBe(2);
  });

  it("the walk read the tree", () => {
    expect(files.length).toBeGreaterThan(2400);
    expect(readers.size).toBeGreaterThan(75); // measured 86 on 2026-12-22
  });

  it("no unclassified reader", () => {
    const unclassified = [...readers]
      .filter(([f, n]) => !STORED_TIER_READERS[f] || n > STORED_TIER_READERS[f][0])
      .map(([f, n]) => `${f}: ${n} read(s), registered ${STORED_TIER_READERS[f]?.[0] ?? 0}`);
    expect(
      unclassified,
      "A new read of the stored tier. If it decides a feature or a limit, call effectiveTierFor(org) " +
        "(server/services/effectiveTier.ts) instead. If it is money, reporting or the plan the org is on, " +
        "register it here with the reason:\n" + unclassified.join("\n"),
    ).toEqual([]);
  });

  it("no stale entry", () => {
    expect(Object.keys(STORED_TIER_READERS).filter((f) => !readers.has(f))).toEqual([]);
  });
});

describe("the gates ask the effective tier, and money does not", () => {
  it("every gate still calls it as often as registered", () => {
    expect(Object.fromEntries([...gates].sort())).toEqual(Object.fromEntries(Object.entries(EFFECTIVE_TIER_GATES).sort()));
  });

  it("no money reader calls it", () => {
    const wrong = Object.entries(STORED_TIER_READERS)
      .filter(([f, [, cls]]) => cls === "money" && !MONEY_BESIDE_A_GATE.has(f) && gates.has(f))
      .map(([f]) => f);
    expect(wrong, "a trial would be handed Pro's paid consumption").toEqual([]);
  });
});
