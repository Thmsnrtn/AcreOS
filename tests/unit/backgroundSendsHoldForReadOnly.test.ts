/**
 * Every place the server can send an email, a text or a letter, or place a call, and what it
 * does while the account it acts for is read-only.
 *
 * A send that runs by itself on a customer's behalf must be HELD while the
 * account is paused or far past due (scheduledWorkHold, orgOperating.ts). The
 * list below is checked against the code in both directions: a new file that
 * sends fails here until someone says which kind it is, and a file that stops
 * sending must leave the list. What holding looks like on real rows is
 * readOnlyAccountHoldsItsSends.realdb.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { SERVICING_WORKFLOW_EVENTS } from "../../shared/workflows/servicingEvents";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const SERVER = path.resolve(__dirname, "../../server");
const SENDS =
  /\b(?:sendOrgSMS|sendSMSToLead|sendSMS|sendEmail|sendTransactionalEmail|sendRegisteredEmail|sendLifecycleMessage|deliverRailLetterByMail|sendOwnerTaxNotice|sendToLead|sendLetter|sendPostcard)\(|\bnew MailRouter\(|\bcommsRouter\.(?:route|initiateCall)\(/;

/** Runs by itself for a customer, and waits: each file that decides it, and what it must contain. */
const HELD: Record<string, Array<[file: string, anchor: string]>> = {
  "services/sequenceProcessor.ts": [
    ["storage/sequencesRepo.ts", "scheduledWorkMayRunFilter()"],
    ["services/sequenceProcessor.ts", "controls.accountHold"],
  ],
  "services/workflow-engine.ts": [
    ["storage/agentWorkflowsRepo.ts", "scheduledWorkMayRunFilter()"],
    ["services/workflow-engine.ts", "controls.accountHold"],
  ],
  // Pax's own send tools. In a chat the request is gated; in a scheduled
  // prompt the task runner holds the whole task before the prompt starts.
  "ai/tools.ts": [["services/task-runner.ts", "controls.accountHold"]],
  "services/mail/mailFlusher.ts": [["services/mail/mailFlusher.ts", "scheduledWorkMayRunFilter()"]],
  // 2027-01-02: a blast is sent by the request that made it, and finished by a job if a restart cut it off.
  "services/wholesale/buyerBlastSend.ts": [["services/wholesale/buyerBlastSend.ts", "scheduledWorkMayRunFilter()"]],
  "services/settlementRail/offerMailTransport.ts": [["services/settlementRail/offerMailTransport.ts", "scheduledWorkMayRunFilter()"]],
  "jobs/autonomousDealMachine.ts": [["jobs/autonomousDealMachine.ts", "orgMayActFilter()"]],
};

/** A person pressed a button: the request itself is refused while read-only. */
const ON_REQUEST = [
  "routes-campaigns.ts", "routes-communications.ts", "routes-core-ai.ts", "routes-deal-rooms.ts",
  "routes-inbound-email.ts", "routes-integrations.ts", "routes-marketplace.ts", "routes-misc.ts",
  "services/clickToCall.ts", "services/communications.ts", "services/settlementRail/routes.ts", "services/settlementRail/taxNotice.ts",
];

/** Founder ruling (servicingPhase.ts): a borrower is served whatever the lender's bill says. */
const SERVICING = [
  "services/financeAgent.ts", "services/periodicStatements/delivery.ts", "services/borrower/portalPaymentPosting.ts",
  "services/borrower/servicingWindDown.ts", "services/borrower/servicingWindDownBorrowerNotice.ts",
];

/** RangeMeridian's own mail to the account's own people, or to the founder. Nobody outside is written to. */
const OUR_OWN_MAIL = [
  "agents/base-agent.ts", "jobs/accessReview.ts", "jobs/costOptimizerWeeklyDigest.ts", "jobs/customerConcentration.ts",
  "jobs/founderWeeklyDigest.ts", "jobs/growthAutomation.ts", "jobs/lifecycleDispatch.ts",
  "routes-admin-recovery.ts", "routes-feedback.ts", "routes-founder-appeals.ts", "routes-founder-intelligence.ts",
  "routes-founder-letters.ts", "routes-founder-recourse.ts",
  "services/aiCostAlert.ts", "services/alertPolicy.ts", "services/annualRenewalNotice.ts", "services/churnEngine.ts",
  "services/credits.ts", "services/customerComms/supportReply.ts", "services/customerNarrative.ts", "services/dailyAiCostGuard.ts",
  "services/dealHandoffService.ts", "services/digest.ts", "services/dunning.ts", "services/emailChangeDetector.ts",
  "services/finance/costWarning.ts", "services/founderBriefing.ts", "services/founderDigest.ts", "services/loginAnomalyDetector.ts",
  "services/mentionService.ts", "services/notificationDispatcher.ts", "services/onboardingAutonomy.ts", "services/oncall.ts",
  "services/refunds/executeRefund.ts", "services/refunds/refundQueue.ts", "services/revenueProtection.ts",
  "services/solene/pagerService.ts", "services/teamInviteEmail.ts", "services/trialEngine.ts", "webhookHandlers.ts", "worker.ts",
];

/** Carries a message for one of the files above; decides nothing itself. */
const TRANSPORT = [
  "services/directMail.ts", "services/directMailService.ts", "services/emailRegistry.ts", "services/emailService.ts",
  "services/lifecycleProgram.ts", "services/lobService.ts", "services/mail/providers/lob.ts", "services/mail/router.ts",
  "services/settlementRail/delivery.ts", "services/smsService.ts",
];

/** Left running on purpose, each with the reason. */
const LEFT: Record<string, string> = {
  "services/disclosureTimingDispatcher.ts": "disclosures with a legal date on a deal already under way; late is a violation for the customer",
  "services/trust/ownerOptOut.ts": "confirms to a property owner that they were taken off every list: the stopping direction",
  "services/autopilot/hands/send-email.ts": "runs only when the founder has approved that one send; it is RangeMeridian's own mail",
  "services/autopilot/hands/send-sms.ts": "runs only when the founder has approved that one send",
  "services/agent-skills.ts": "its email skill refuses every time: a skill has nobody to approve the email",
  "services/apiQueue.ts": "nothing queues a mailing here any more (checked below)",
  "jobs/runScheduledJobs.ts": "the generic job queue's email handler; no screen or job queues one (checked below)",
};

function serverFiles(dir = SERVER): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return ["node_modules", "__tests__"].includes(e.name) ? [] : serverFiles(p);
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [p] : [];
  });
}
const code = new Map(serverFiles().map((p) => [path.relative(SERVER, p).split(path.sep).join("/"), fs.readFileSync(p, "utf8")]));
const senders = [...code].filter(([, text]) => SENDS.test(text) && SENDS.test(stripComments(text))).map(([f]) => f).sort();
const filesMatching = (re: RegExp) => [...code].filter(([, t]) => re.test(t) && re.test(stripComments(t))).map(([f]) => f).sort();

describe("every send has an answer for a read-only account", () => {
  it("the list is exactly the files that send", () => {
    expect(code.size).toBeGreaterThan(900);
    const listed = [...Object.keys(HELD), ...ON_REQUEST, ...SERVICING, ...OUR_OWN_MAIL, ...TRANSPORT, ...Object.keys(LEFT)];
    expect(new Set(listed).size, "a file is listed twice").toBe(listed.length);
    expect(senders.filter((f) => !listed.includes(f)), "a new sender: hold it while the account is read-only, or list it with its reason").toEqual([]);
    expect(listed.filter((f) => !senders.includes(f)), "listed, but no longer sends").toEqual([]);
  });

  it.each(Object.entries(HELD))("%s waits for the account", (_file, gates) => {
    for (const [file, anchor] of gates) expect(stripComments(code.get(file)!), `${file} must use ${anchor}`).toContain(anchor);
  });

  it("the due lists for workflow runs and scheduled tasks each carry the filter", () => {
    const repo = stripComments(code.get("storage/agentWorkflowsRepo.ts")!);
    expect(repo.split("scheduledWorkMayRunFilter()").length - 1).toBe(2);
    expect(stripComments(code.get("services/task-runner.ts")!).split("controls.accountHold)").length - 1).toBeGreaterThanOrEqual(2);
  });

  it("what is called on request is called from nowhere else", () => {
    expect(filesMatching(/\bsendToLead\(/)).toEqual(["routes-core-ai.ts", "services/communications.ts", "services/financeAgent.ts"]);
    expect(filesMatching(/settlementRail\/taxNotice/)).toEqual(["routes-tax-certificates.ts"]);
  });

  it("the email skill still refuses", () => {
    expect(stripComments(code.get("services/agent-skills.ts")!)).toContain("execute: async () => ({ success: false, error: SKILL_EMAIL_REFUSAL })");
  });

  it("the two queues left alone have nobody queueing a send", () => {
    expect(filesMatching(/apiQueueService\.enqueue\(|\bqueueApiCall\(/).filter((f) => f !== "services/apiQueue.ts")).toEqual([]);
    expect(filesMatching(/\baddJob\(\s*["']email["']/)).toEqual([]);
  });

  it("the workflows that keep running are the ones about money and tenancies already under way", () => {
    expect([...SERVICING_WORKFLOW_EVENTS].filter((e) => !/^(payment|note|rent|maintenance|lease|reservation)\./.test(e))).toEqual([]);
  });
});
