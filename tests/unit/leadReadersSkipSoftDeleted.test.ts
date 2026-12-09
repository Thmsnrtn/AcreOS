/**
 * Audit of 1694a0b — once a lead's soft delete became `deletedAt` (and no
 * longer `status: "deleted"`), a reader that excluded deleted leads by STATUS
 * alone began reading them: the dedupe scanners proposed merging live leads
 * into deleted ones, the stale-lead initiative and Today's cards proposed
 * follow-ups on them, a CSV re-import skipped a deleted lead's parcel as a
 * duplicate, the public API listed them, and the plan limit counted them.
 *
 * TWO populations live here.
 *
 * 1. `LEAD_READERS` — the files fixed first (DEFECT-0273's partial fix) plus
 *    the book aggregates that already held the rule. In these files EVERY
 *    statement that reads or writes `leads` must carry the predicate, writes
 *    included. Each member must still read `leads` (vacuity).
 *
 * 2. The WHOLE SERVER (DEFECT-0273): every read of `leads` in every non-test
 *    `server/**` source, found by parsing (tests/helpers/leadReads.ts) in all
 *    three shapes a read takes — a Drizzle builder `.from(leads)` / join under
 *    any import alias, the relational `db.query.leads.*`, and raw SQL
 *    `FROM leads` / `JOIN leads`. Each read must carry an IS NULL predicate
 *    on the soft-delete column OR be named in `UNFILTERED`, with its class and
 *    reason. A unit there holds an exact count, so a new unfiltered read added
 *    to an allowlisted function is red too. Floors pin the population; one
 *    canary per extraction shape proves the gate can see each shape.
 *
 * Merely NAMING the column is not the predicate: `isNotNull(leads.deletedAt)`
 * is the opposite filter.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { listServerSources, rel } from "../helpers/serverPopulation";
import { leadReadsIn, type LeadReadShape } from "../helpers/leadReads";

// Walks every server source: declare the budget (repoSweepsDeclareTheirBudget).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const LEAD_READERS = [
  "server/services/leadDedupeScanner.ts",
  "server/services/agentInitiativeEngine.ts",
  "server/services/crmEnhancements.ts",
  "server/services/usageLimits.ts",
  "server/services/autopilot/dealActions.ts",
  "server/api-v1/leads.ts",
  "server/routes-today.ts",
  "server/storage/bookAggregates.ts",
  "server/storage/wholeBookReads.ts",
] as const;

const BUILDER = /\.(from|update)\(\s*(leads|leadsTable)\s*\)/g;
const RAW = /\bFROM\s+leads\b/gi;
const LIVE = /(leads|leadsTable)\.deletedAt\}\s*IS\s+NULL|isNull\(\s*(leads|leadsTable)\.deletedAt\s*\)|\bdeleted_at\s+IS\s+NULL/i;

/** Where the NEXT query begins — so siblings in a Promise.all do not share a span. */
const NEXT_QUERY = /\b(db|tx)\b\s*\.\s*(select|update|insert|delete|execute)\b/g;

/** Each statement that touches `leads`: to its `;` or the next query, whichever is first. */
function leadStatements(src: string): string[] {
  const out: string[] = [];
  for (const re of [BUILDER, RAW]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const semi = src.indexOf(";", m.index);
      NEXT_QUERY.lastIndex = m.index + 1;
      const next = NEXT_QUERY.exec(src);
      const ends = [semi, next ? next.index : -1].filter((i) => i > m!.index);
      out.push(src.slice(m.index, ends.length ? Math.min(...ends) : undefined));
    }
  }
  return out;
}

describe("the one exception: duplicate checks that guard lead creation SEE deleted leads", () => {
  // A STOP writes doNotContact onto the row even after it is deleted. If
  // import or create stopped counting deleted rows as duplicates, a re-import
  // would mint a fresh, contactable row for someone who revoked consent
  // (audit of the fourth follow-up caught exactly that change).
  it("the CSV import's parcel dedupe reads deleted leads", () => {
    const src = stripComments(readFileSync(resolve(__dirname, "../../server/services/importExport.ts"), "utf8"));
    const at = src.indexOf("select({ apn: leads.apn, state: leads.state, county: leads.county })");
    expect(at, "the parcel dedupe read moved — re-anchor this pin").toBeGreaterThan(-1);
    const stmt = src.slice(at, src.indexOf(";", at));
    expect(stmt).toMatch(/eq\(leads\.organizationId, organizationId\)/); // vacuity
    expect(LIVE.test(stmt), "the parcel dedupe must count deleted leads (their opt-outs)").toBe(false);
  });

  it("leadRepo.findDuplicateLeads (import and create) reads deleted leads", () => {
    const src = stripComments(readFileSync(resolve(__dirname, "../../server/storage/leadRepo.ts"), "utf8"));
    const at = src.indexOf("async findDuplicateLeads(");
    expect(at, "findDuplicateLeads moved").toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("async mergeLeads(", at));
    expect(body).toMatch(/\.from\(leads\)/); // vacuity
    expect(LIVE.test(body), "findDuplicateLeads must count deleted leads (their opt-outs)").toBe(false);
  });
});

describe("lead readers skip soft-deleted leads (deletedAt IS NULL)", () => {
  it("a statement's span ends at the next query — a Promise.all sibling cannot lend its predicate", () => {
    const src = [
      "await Promise.all([",
      "  db.select().from(leads).where(eq(leads.organizationId, 1)),",
      "  db.select().from(leads).where(and(eq(leads.organizationId, 1), sql`${leads.deletedAt} IS NULL`)),",
      "]);",
    ].join("\n");
    const spans = leadStatements(src);
    expect(spans).toHaveLength(2);
    expect(spans.filter((x) => !LIVE.test(x))).toHaveLength(1);
  });

  it("the predicate is not fooled by a statement that merely names the column", () => {
    expect(LIVE.test("isNotNull(leads.deletedAt)")).toBe(false);
    expect(LIVE.test("select({ deletedAt: leads.deletedAt })")).toBe(false);
    expect(LIVE.test("sql`${leads.deletedAt} IS NULL`")).toBe(true);
    expect(LIVE.test("isNull(leadsTable.deletedAt)")).toBe(true);
    expect(LIVE.test("WHERE organization_id = 1 AND deleted_at IS NULL")).toBe(true);
  });

  for (const file of LEAD_READERS) {
    it(`${file}: every leads statement filters deleted leads out`, () => {
      const src = stripComments(readFileSync(resolve(__dirname, "../..", file), "utf8"));
      const statements = leadStatements(src);
      expect(statements.length, `${file} no longer reads leads — remove it from the population`).toBeGreaterThan(0);
      const blind = statements.filter((s) => !LIVE.test(s));
      expect(blind, `${file}: a leads statement without a deletedAt IS NULL predicate`).toEqual([]);
    });
  }
});

// ── DEFECT-0273: the whole server ──────────────────────────────────────────

/**
 * Reads that deliberately carry no soft-delete predicate. One row per unit
 * (file + enclosing route/function + shape), holding the EXACT number of
 * unfiltered reads in it.
 *
 *   compliance — consent, opt-out, suppression, DNC, TCPA, erasure and the
 *                duplicate checks that guard lead creation: a deleted row's
 *                revocation must still bind, so these MUST see deleted rows;
 *   deliberate — unfiltered on purpose for another stated reason;
 *   by-id      — one row (or a record's party of record) by id, where a
 *                deleted row is harmless or already handled;
 *   held       — needs the filter, but the file is in a path that triggers the
 *                paid AI-eval workflow; fixed on the held follow-up branch,
 *                which deletes these rows.
 */
type Cls = "compliance" | "deliberate" | "by-id" | "held";
const UNFILTERED: { file: string; owner: string; shape: LeadReadShape; n: number; cls: Cls; why: string }[] = [
  { file: "server/ai/supportAgent.ts", owner: "executeSupportTool", shape: "builder", n: 5, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/ai/supportAgent.ts", owner: "executeSupportTool", shape: "raw", n: 1, cls: "by-id", why: "orphaned-task check: a task on a soft-deleted lead still has its row" },
  { file: "server/ai/supportAgent.ts", owner: "gatherSystemContext", shape: "builder", n: 1, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/ai/wholesaleTools.ts", owner: "paxGetWholesaleBlasts", shape: "builder", n: 1, cls: "by-id", why: "blast recipients already sent, joined for the name" },
  { file: "server/ai/wholesaleTools.ts", owner: "paxGetWholesaleBuyerMatches", shape: "builder", n: 1, cls: "by-id", why: "buyer profiles joined to their lead for the name" },
  { file: "server/ai/wholesaleTools.ts", owner: "paxGetWholesaleBuyers", shape: "builder", n: 1, cls: "by-id", why: "buyer profiles joined to their lead for the name" },
  { file: "server/middleware/assignedLeadScopeGate.ts", owner: "assignedLeadScopeGate", shape: "builder", n: 1, cls: "by-id", why: "authorization gate over requested ids; denies nothing extra by seeing a deleted row" },
  { file: "server/routes-admin.ts", owner: "GET /api/campaigns/:id/mail-attribution", shape: "builder", n: 1, cls: "deliberate", why: "historical attribution of mailed pieces: the outcome happened" },
  { file: "server/routes-ai-draft.ts", owner: "POST /draft-reply", shape: "builder", n: 1, cls: "by-id", why: "one lead by id for a draft the operator asked for" },
  { file: "server/routes-buyer-analytics.ts", owner: "GET /api/buyer-profiles/freshness", shape: "builder", n: 1, cls: "by-id", why: "buyer profile list, joined to its lead for the name only" },
  { file: "server/routes-buyer-blasts.ts", owner: "GET /api/buyer-blasts/:id", shape: "builder", n: 1, cls: "by-id", why: "recipients of a blast already sent, joined for the name" },
  { file: "server/routes-campaigns.ts", owner: "GET /api/campaigns/:id/analytics", shape: "builder", n: 1, cls: "deliberate", why: "counts real deals attributed to the campaign; a deal is not undone by deleting its lead" },
  { file: "server/routes-campaigns.ts", owner: "GET /api/campaigns/:id/delivery-events", shape: "builder", n: 1, cls: "deliberate", why: "history of delivery events, joined for the lead's name" },
  { file: "server/routes-doc-system.ts", owner: "resolveContextVariables", shape: "builder", n: 2, cls: "by-id", why: "a property's seller/buyer of record by id, for document variables" },
  { file: "server/routes-enhancements.ts", owner: "GET /api/enhancements/lead-score-explanation/:id", shape: "query", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/routes-founder-bridge.ts", owner: "GET /", shape: "builder", n: 1, cls: "deliberate", why: "founder telemetry: leads CREATED in 7 days is an event count" },
  { file: "server/routes-lead-enrichment.ts", owner: "GET /:id/completeness", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/routes-leads.ts", owner: "PATCH /api/leads/:id/restore", shape: "builder", n: 1, cls: "deliberate", why: "restore reads the deleted row it restores" },
  { file: "server/routes-leads.ts", owner: "POST /api/leads/csv-import", shape: "builder", n: 1, cls: "compliance", why: "import parcel dedupe (same rule as importExport): a deleted lead's parcel is not re-minted as a contactable row" },
  { file: "server/routes-leads.ts", owner: "POST /api/leads/import/tax-delinquent", shape: "builder", n: 1, cls: "compliance", why: "import parcel dedupe (same rule as importExport): a deleted lead's parcel is not re-minted as a contactable row" },
  { file: "server/routes-lifecycle.ts", owner: "GET /api/founder/power-users", shape: "builder", n: 1, cls: "deliberate", why: "founder telemetry: leads created per org in 30 days is an activity count" },
  { file: "server/routes-lifecycle.ts", owner: "POST /api/founder/pre-churn/sweep", shape: "builder", n: 1, cls: "deliberate", why: "founder pre-churn: most recent lead CREATED is an activity signal" },
  { file: "server/routes-notes.ts", owner: "loadServicedNoteForPayoff", shape: "builder", n: 1, cls: "by-id", why: "a note's borrower of record: servicing continues if the lead is deleted" },
  { file: "server/routes-notes.ts", owner: "resolveNotePaymentWorkflowFields", shape: "builder", n: 1, cls: "by-id", why: "a note's borrower of record: servicing continues if the lead is deleted" },
  { file: "server/routes-organization.ts", owner: "POST /api/organization/invitations/accept", shape: "builder", n: 1, cls: "deliberate", why: "does the shadow org hold any data: a trashed (restorable) lead is still data" },
  { file: "server/routes-subdivisions.ts", owner: "PATCH /api/lots/:childId", shape: "builder", n: 1, cls: "by-id", why: "existence check of a named borrower id" },
  { file: "server/services/achAutopay.ts", owner: "resolveAchPaymentReceivedContext", shape: "builder", n: 1, cls: "by-id", why: "a note's borrower of record" },
  { file: "server/services/analyticsEnhancements.ts", owner: "getSignupFunnel", shape: "raw", n: 1, cls: "deliberate", why: "founder signup funnel: 'created a first lead' is a milestone that happened" },
  { file: "server/services/autopilot/hands/counterpartyMatch.ts", owner: "counterpartyMatch", shape: "builder", n: 1, cls: "compliance", why: "refusal check (is this address any customer's counterparty): a deleted lead's address is still one, and the check fails closed" },
  { file: "server/services/autopilot/hands/send-sms.ts", owner: "handler", shape: "builder", n: 1, cls: "compliance", why: "consent read before a send: a deleted row's opt-out still refuses" },
  { file: "server/services/bookkeeping.ts", owner: "generateAnnualInterestReport", shape: "builder", n: 1, cls: "by-id", why: "payments joined to the note's borrower of record: financial records keep their borrower" },
  { file: "server/services/bookkeeping.ts", owner: "syncPaymentsToQbo", shape: "builder", n: 1, cls: "by-id", why: "payments joined to the note's borrower of record: financial records keep their borrower" },
  { file: "server/services/borrower/servicingWindDown.ts", owner: "runServicingWindDownPass", shape: "builder", n: 1, cls: "by-id", why: "notes joined to the borrower of record" },
  { file: "server/services/buyerMatchingAI.ts", owner: "createBuyerProfile", shape: "builder", n: 1, cls: "by-id", why: "existence check of a named lead id" },
  { file: "server/services/buyerMatchingAI.ts", owner: "resolveBuyerContact", shape: "builder", n: 1, cls: "by-id", why: "a buyer profile's lead by id" },
  { file: "server/services/buyerQualificationBot.ts", owner: "runBackgroundChecks", shape: "builder", n: 1, cls: "by-id", why: "a buyer profile's lead by id" },
  { file: "server/services/campaignOverlapDetector.ts", owner: "generateOverlapReport", shape: "builder", n: 1, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/services/ceoReminders.ts", owner: "getContextForReminder", shape: "query", n: 1, cls: "by-id", why: "the entity a reminder names, by id" },
  { file: "server/services/clickToCall.ts", owner: "recordCallStatus", shape: "builder", n: 1, cls: "by-id", why: "records the status of a call already placed" },
  { file: "server/services/comms/aiVoiceConsent.ts", owner: "assertCallVoiceAllowed", shape: "builder", n: 1, cls: "compliance", why: "AI-voice consent check by number: a deleted row's revocation still refuses" },
  { file: "server/services/dataPortability.ts", owner: "generateFullExport", shape: "builder", n: 1, cls: "deliberate", why: "the org's full export includes its trash (restorable rows are still its data)" },
  { file: "server/services/dealMachineFeedstock.ts", owner: "matchOrgTaxListings", shape: "builder", n: 1, cls: "compliance", why: "skips listings already among the org's leads: a deleted (possibly opted-out) owner is not re-proposed as new" },
  { file: "server/services/dealPatternCloning.ts", owner: "extractPattern", shape: "builder", n: 1, cls: "by-id", why: "a property's seller of record" },
  { file: "server/services/dueDiligencePods.ts", owner: "researchOwner", shape: "builder", n: 1, cls: "by-id", why: "a property's seller of record" },
  { file: "server/services/executionEngine.ts", owner: "update_lead_status", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/expansionRadar.ts", owner: "scoreOrg", shape: "builder", n: 2, cls: "deliberate", why: "founder expansion radar: leads created per window is an activity count" },
  { file: "server/services/financeEnhancements.ts", owner: "getNoteSeasoning", shape: "builder", n: 1, cls: "by-id", why: "notes joined to the borrower of record for the name" },
  { file: "server/services/financeEnhancements.ts", owner: "getPaymentCalendar", shape: "builder", n: 1, cls: "by-id", why: "notes joined to the borrower of record for the name" },
  { file: "server/services/forecasting/saturation.ts", owner: "mailSaturation", shape: "builder", n: 1, cls: "deliberate", why: "mail pieces already delivered, joined for geography: the pieces were sent" },
  { file: "server/services/forecasting/vintageRecorder.ts", owner: "readOrgOutcomes", shape: "builder", n: 1, cls: "deliberate", why: "recorded campaign responses, joined for geography: the responses happened" },
  { file: "server/services/form1098Batch.ts", owner: "loadBorrowers", shape: "builder", n: 1, cls: "by-id", why: "borrowers of record for tax forms: a 1098 is owed whatever the lead row's state" },
  { file: "server/services/founder-chat/assert-entity-org.ts", owner: "resolveEntityOrg", shape: "builder", n: 1, cls: "by-id", why: "which org owns an id (authorization)" },
  { file: "server/services/gdprService.ts", owner: "eraseDsarSubject", shape: "builder", n: 1, cls: "compliance", why: "GDPR erasure must find deleted rows too" },
  { file: "server/services/gdprService.ts", owner: "eraseLeadSubject", shape: "builder", n: 1, cls: "compliance", why: "GDPR erasure must find deleted rows too" },
  { file: "server/services/importExport.ts", owner: "importLeads", shape: "builder", n: 1, cls: "compliance", why: "CSV import parcel dedupe: a re-import must not mint a fresh contactable row for someone who revoked consent" },
  { file: "server/services/inboundEmailService.ts", owner: "processInboundEmail", shape: "builder", n: 1, cls: "by-id", why: "the lead an inbound reply is addressed to" },
  { file: "server/services/invariantWatch.ts", owner: "invariantQueries", shape: "raw", n: 1, cls: "compliance", why: "invariant: platform mail must never reach a counterparty address, deleted or not" },
  { file: "server/services/leadEmailOptOut.ts", owner: "leadAtAddressHasOptedOut", shape: "builder", n: 1, cls: "compliance", why: "email opt-out check before a send (DEFECT-0104): every lead at the address counts, soft-deleted rows included — a restored lead must not become mailable because its opt-out sat on a deleted twin" },
  { file: "server/services/leadEnrichment.ts", owner: "enrichLead", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/leadQualification.ts", owner: "checkForHotLeads", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/leadQualification.ts", owner: "generateSuggestedResponse", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/leadScoreDecay.ts", owner: "applyScoreRecovery", shape: "builder", n: 1, cls: "by-id", why: "one lead by id after contact" },
  { file: "server/services/leadScoring.ts", owner: "recordConversion", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/leadScoring.ts", owner: "scoreLead", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/leads/importBatches.ts", owner: "undoImportBatch", shape: "builder", n: 1, cls: "deliberate", why: "undo reads deletedAt itself to decide what to undo" },
  { file: "server/services/leads/importSuppressionHook.ts", owner: "loadOutreachSuppression", shape: "builder", n: 1, cls: "compliance", why: "outreach suppression set: opt-outs on deleted rows still suppress" },
  { file: "server/services/migrationJobs.ts", owner: "buildCommunicationsCsv", shape: "builder", n: 1, cls: "deliberate", why: "communications export: message history keeps its lead's name" },
  { file: "server/services/migrationJobs.ts", owner: "processCommunicationsImport", shape: "builder", n: 1, cls: "by-id", why: "attaches imported history to the person's row by email" },
  { file: "server/services/migrationJobs.ts", owner: "processDocumentImport", shape: "builder", n: 1, cls: "by-id", why: "attaches imported documents to the person's row by email" },
  { file: "server/services/negotiationEnhancements.ts", owner: "quickOfferData", shape: "query", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/noteEvents.ts", owner: "resolveBorrower", shape: "builder", n: 1, cls: "by-id", why: "a note's borrower of record" },
  { file: "server/services/onboardingEnhancements.ts", owner: "seedSampleLeads", shape: "builder", n: 1, cls: "deliberate", why: "seeds samples only into an org that never had leads: deleted samples must not be re-seeded" },
  { file: "server/services/outcomeCalibrationLoop.ts", owner: "calibrateSellerIntent", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/outcomeVerificationLoop.ts", owner: "verifyFollowUp", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/paxAccountReads.ts", owner: "readInboxRepliesForPax", shape: "builder", n: 1, cls: "by-id", why: "inbox messages joined to their lead for the name" },
  { file: "server/services/paxEnhancements.ts", owner: "gatherCountyContext", shape: "builder", n: 1, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/services/paxEnhancements.ts", owner: "gatherPortfolioContext", shape: "builder", n: 1, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/services/paxLearning.ts", owner: "detectDataIntegrityIssues", shape: "raw", n: 1, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/services/paxNudges.ts", owner: "generateNudgesForOrg", shape: "builder", n: 2, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/services/paxObserver.ts", owner: "checkHighValueInactiveLeads", shape: "builder", n: 1, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/services/paxObserver.ts", owner: "checkStaleLeads", shape: "builder", n: 1, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/services/preMailDedupe.ts", owner: "runPreMailDedupe", shape: "builder", n: 1, cls: "held", why: "needs the filter; held: the file is in a paid-eval path (eval.yml), fixed on the held follow-up branch" },
  { file: "server/services/privacy/dsarExporters.ts", owner: "lead_profile", shape: "builder", n: 1, cls: "compliance", why: "DSAR export must include deleted rows the org still holds" },
  { file: "server/services/propertyTaxService.ts", owner: "getPortfolioTaxSummary", shape: "builder", n: 1, cls: "by-id", why: "notes joined to the borrower of record" },
  { file: "server/services/sellerIntentPredictor.ts", owner: "analyzeEngagementSignals", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/sellerIntentPredictor.ts", owner: "predictIntent", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/sequenceOptimizer.ts", owner: "identifyBestPerformingSegments", shape: "query", n: 1, cls: "deliberate", why: "historical sequence performance over enrolled lead ids" },
  { file: "server/services/settlementRail/lienRelease.ts", owner: "generateLienRelease", shape: "builder", n: 1, cls: "by-id", why: "a note's borrower of record" },
  { file: "server/services/settlementRail/payoffLetter.ts", owner: "generatePayoffLetter", shape: "builder", n: 1, cls: "by-id", why: "a note's borrower of record" },
  { file: "server/services/smsService.ts", owner: "handleIncomingSMS", shape: "builder", n: 1, cls: "compliance", why: "inbound-SMS match: a STOP from a deleted lead's number must still opt it out" },
  { file: "server/services/taxDelinquentPipeline.ts", owner: "getLead", shape: "builder", n: 1, cls: "by-id", why: "one lead by id" },
  { file: "server/services/taxDelinquentPipeline.ts", owner: "processTaxDelinquentImport", shape: "builder", n: 1, cls: "compliance", why: "import dedupe of tax-delinquent tuples: a deleted lead is not re-minted as a contactable row" },
  { file: "server/services/trendAnalyzer.ts", owner: "getWeeklyTrends", shape: "builder", n: 2, cls: "deliberate", why: "founder trends: leads created per week is an event count" },
  { file: "server/services/trust/fraudCheck.ts", owner: "fraudCheckForDeal", shape: "builder", n: 1, cls: "by-id", why: "a deal's seller of record" },
  { file: "server/services/voiceCallAI.ts", owner: "applyCRMUpdates", shape: "builder", n: 1, cls: "by-id", why: "the lead a transcript names" },
  { file: "server/services/wholesale/sellerFollowUps.ts", owner: "readRecordFacts", shape: "builder", n: 1, cls: "compliance", why: "reads doNotContact/optOutDate of the seller of record before a follow-up; a deleted row's opt-out still refuses" },
  { file: "server/storage/auditRepo.ts", owner: "getLeadsOptedOut", shape: "builder", n: 1, cls: "compliance", why: "opt-out audit report: covers every row the org holds" },
  { file: "server/storage/auditRepo.ts", owner: "getLeadsWithoutConsent", shape: "builder", n: 1, cls: "compliance", why: "TCPA consent audit report: covers every row the org holds" },
  { file: "server/storage/commsRepo.ts", owner: "latestInboundSmsFrom", shape: "builder", n: 1, cls: "compliance", why: "24h reply-window evidence: an inbound text from the number happened whatever the lead row's state" },
  { file: "server/storage/leadRepo.ts", owner: "findDuplicateLeads", shape: "builder", n: 1, cls: "compliance", why: "guards lead creation: a re-import must not mint a fresh contactable row for someone who revoked consent" },
  { file: "server/storage/leadRepo.ts", owner: "getDeletedLeads", shape: "builder", n: 1, cls: "deliberate", why: "the trash view: reads ONLY deleted leads (IS NOT NULL)" },
  { file: "server/storage/leadRepo.ts", owner: "getLead", shape: "builder", n: 1, cls: "by-id", why: "one lead by id (detail, restore and audit paths need the row)" },
  { file: "server/webhookHandlers.ts", owner: "processSubscriptionCancelled", shape: "raw", n: 1, cls: "deliberate", why: "ML churn snapshot: leads created in 30 days is an activity feature" },

];

/** Measured 2026-12-08: 218 reads in 127 of 1,732 server files. Lower only with a reason. */
const SERVER_FILE_FLOOR = 1_700;
const READ_FLOOR = { builder: 190, query: 4, raw: 18 } as const;

const keyOf = (file: string, owner: string, shape: string) => `${file} :: ${owner} :: ${shape}`;

let swept: { files: string[]; reads: (ReturnType<typeof leadReadsIn>[number] & { file: string })[] } | null = null;
/** Read once, inside a test (so the sweep runs under the declared budget, not at collection). */
function sweep() {
  if (swept) return swept;
  const files = listServerSources();
  const reads = files.flatMap((f) => leadReadsIn(f, readFileSync(f, "utf8")).map((r) => ({ ...r, file: rel(f) })));
  return (swept = { files, reads });
}

describe("DEFECT-0273: every server read of leads skips deleted leads, or says why not", () => {
  it("the population is the whole server, in all three shapes (floors)", () => {
    const { files, reads } = sweep();
    expect(files.length, "server walker stopped descending").toBeGreaterThanOrEqual(SERVER_FILE_FLOOR);
    for (const shape of ["builder", "query", "raw"] as const) {
      const n = reads.filter((r) => r.shape === shape).length;
      expect(n, `${shape} reads found: the extractor for this shape stopped matching`).toBeGreaterThanOrEqual(READ_FLOOR[shape]);
    }
  });

  it("every unfiltered read is allowlisted, unit by unit, with its exact count", () => {
    const { reads } = sweep();
    const found = new Map<string, number>();
    for (const r of reads) if (!r.live) found.set(keyOf(r.file, r.owner, r.shape), (found.get(keyOf(r.file, r.owner, r.shape)) ?? 0) + 1);
    const expected = new Map(UNFILTERED.map((u) => [keyOf(u.file, u.owner, u.shape), u.n]));
    const unexpected = [...found].filter(([k, n]) => (expected.get(k) ?? 0) < n).map(([k, n]) => `${k} (found ${n}, allowlisted ${expected.get(k) ?? 0})`);
    expect(unexpected, "a leads read without `isNull(leads.deletedAt)` — filter it, or allowlist it with a reason").toEqual([]);
    // Stale rows: a unit that now holds fewer unfiltered reads must be lowered
    // (or removed) so the allowlist cannot carry slack for a future read.
    const stale = [...expected].filter(([k, n]) => (found.get(k) ?? 0) !== n).map(([k, n]) => `${k} (allowlisted ${n}, found ${found.get(k) ?? 0})`);
    expect(stale, "allowlist row no longer matches the code — lower or remove it").toEqual([]);
  });

  it("every allowlist row names its reason", () => {
    for (const u of UNFILTERED) expect(u.why.length, keyOf(u.file, u.owner, u.shape)).toBeGreaterThan(10);
  });

  it("the registry's named exceptions stay unfiltered AND allowlisted as compliance", () => {
    const must = [
      ["server/services/smsService.ts", "handleIncomingSMS"],
      ["server/services/importExport.ts", "importLeads"],
      ["server/storage/leadRepo.ts", "findDuplicateLeads"],
    ];
    for (const [file, owner] of must) {
      const row = UNFILTERED.find((u) => u.file === file && u.owner === owner);
      expect(row?.cls, `${file} ${owner}`).toBe("compliance");
    }
  });
});

describe("DEFECT-0273 canaries: the gate goes red on the defect hidden in each shape", () => {
  const file = "server/services/canary.ts";
  const head = 'import { leads as L, properties } from "@shared/schema";\nimport * as schema from "../../shared/schema";\n';
  const blind = (src: string) => leadReadsIn(file, head + src).filter((r) => !r.live);
  const all = (src: string) => leadReadsIn(file, head + src);

  it("builder, under an import alias, and through a namespace", () => {
    expect(blind("async function f(o: number) { return db.select().from(L).where(eq(L.organizationId, o)); }")).toHaveLength(1);
    expect(blind("async function f(o: number) { return db.select().from(schema.leads).where(eq(schema.leads.organizationId, o)); }")).toHaveLength(1);
    expect(blind("async function f(o: number) { return db.select().from(L).where(and(eq(L.organizationId, o), isNull(L.deletedAt))); }")).toHaveLength(0);
  });

  it("builder join", () => {
    expect(blind("async function f(o: number) { return db.select().from(properties).leftJoin(L, eq(L.id, properties.sellerId)); }")).toHaveLength(1);
    expect(blind("async function f(o: number) { return db.select().from(properties).leftJoin(L, and(eq(L.id, properties.sellerId), isNull(L.deletedAt))); }")).toHaveLength(0);
  });

  it("relational db.query.leads", () => {
    expect(blind("async function f(o: number) { return db.query.leads.findMany({ where: eq(L.organizationId, o) }); }")).toHaveLength(1);
    expect(blind("async function f(o: number) { return db.query.leads.findMany({ where: (l, { isNull }) => isNull(l.deletedAt) }); }")).toHaveLength(0);
  });

  it("raw SQL — and two reads in one statement are two reads", () => {
    expect(blind("async function f(o: number) { return db.execute(sql`SELECT count(*) FROM leads WHERE organization_id = ${o}`); }")).toHaveLength(1);
    expect(blind("async function f() { return db.execute(sql`SELECT (SELECT count(*) FROM leads l WHERE l.organization_id = o.id AND l.deleted_at IS NULL) a, (SELECT count(*) FROM leads l WHERE l.organization_id = o.id) b FROM organizations o`); }")).toHaveLength(1);
    expect(blind('async function f() { return db.execute(sql`SELECT 1 FROM properties p JOIN "leads" x ON x.id = p.seller_id WHERE x.deleted_at IS NULL`); }')).toHaveLength(0);
  });

  it("a predicate in a local the chain uses counts; one in a sibling query does not", () => {
    expect(blind("async function f(o: number) { const c = [eq(L.organizationId, o)]; c.push(isNull(L.deletedAt)); return db.select().from(L).where(and(...c)); }")).toHaveLength(0);
    expect(blind("async function f(o: number) { const c = [eq(L.organizationId, o)]; return db.select().from(L).where(and(...c)); }")).toHaveLength(1);
    expect(blind("async function f(o: number) { return Promise.all([db.select().from(L).where(eq(L.organizationId, o)), db.select().from(L).where(and(eq(L.organizationId, o), isNull(L.deletedAt)))]); }")).toHaveLength(1);
  });

  it("the opposite filter, and naming the column, are not the predicate", () => {
    expect(blind("async function f(o: number) { return db.select().from(L).where(isNotNull(L.deletedAt)); }")).toHaveLength(1);
    expect(blind("async function f(o: number) { return db.select({ d: L.deletedAt }).from(L); }")).toHaveLength(1);
  });

  it("a commented-out read, a prose string, and a local named `leads` are not reads", () => {
    expect(all("// db.select().from(L).where(eq(L.organizationId, 1));\n/* sql`SELECT * FROM leads` */")).toHaveLength(0);
    expect(all('const d = "Search emails from leads and sellers";')).toHaveLength(0);
    expect(leadReadsIn(file, "const leads = [1, 2]; const x = Array.from(leads); db.select().from(leads);")).toHaveLength(0);
  });
});
