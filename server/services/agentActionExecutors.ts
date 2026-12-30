/**
 * Agent Action Executors — Sovereign Company Protocol v4
 *
 * The execution layer. Maps agent+action pairs to real side-effect functions.
 *
 * v4 changes:
 * - All 10 agents now have executors (Oracle, Compass, Shield, Crucible added)
 * - Persistent outcome verification via outcomeVerifiers.ts (replaces setTimeout)
 * - Undo registration for reversible actions
 * - Proactive push notifications for high-priority actions
 *
 * Pattern: execute → log → register undo → broadcast → verify outcome
 */

import { db } from "../db";
import {
  supportTickets, supportTicketMessages, campaigns,
  churnRiskScores, organizations, systemAlerts, agentActionLog, users,
} from "@shared/schema";
import { eq } from "drizzle-orm";
import { emailService } from "./emailService";
import { jobSupervisor } from "./jobSupervisor";
import { agentCommsService } from "./agentComms";
import { wsServer } from "../websocket";
import { scheduleVerification } from "./outcomeVerifiers";
import { registerActionUndo } from "./undoRegistry";
import { isQuietHours, shouldBreakQuietHours } from "./quietHours";
import { logger } from "../utils/logger";
import { resolveCodename } from "./agentCodenameAlias";
import { clock } from "../utils/clock";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface ActionResult {
  success: boolean;
  detail: string;
  metrics?: Record<string, any>;
  /** If set, schedule an outcome verification check after this many ms */
  verifyAfterMs?: number;
}

export interface ActionContext {
  agentCodename: string;
  actionName: string;
  input: Record<string, any>;
  triggeredBy?: string; // "proactive" | "reaction" | "approval" | "goal"
}

type ExecutorFn = (context: ActionContext) => Promise<ActionResult>;

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Resolve a contact email for an organization. The organizations table has no
 * dedicated email column — the canonical address is settings.companyEmail,
 * falling back to the owner user's email (same convention as dunning.ts).
 */
async function resolveOrgContactEmail(
  org: typeof organizations.$inferSelect,
): Promise<string | null> {
  const settings = org.settings as Record<string, unknown> | null;
  if (settings?.companyEmail && typeof settings.companyEmail === "string") {
    return settings.companyEmail;
  }
  try {
    const [owner] = await db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, org.ownerId))
      .limit(1);
    return owner?.email ?? null;
  } catch {
    return null;
  }
}

// ─── Executor Registry ──────────────────────────────────────────────────────

const executors = new Map<string, ExecutorFn>();

function registerExecutor(agentCodename: string, actionName: string, fn: ExecutorFn) {
  executors.set(`${agentCodename}:${actionName}`, fn);
}

// ─── Sentinel DevOps Executors ──────────────────────────────────────────────

registerExecutor("sentinel_devops", "restart_failed_job", async (ctx) => {
  const { jobName } = ctx.input;
  if (!jobName) return { success: false, detail: "No job name provided" };

  // The job must be one the supervisor tracks
  const allJobs = jobSupervisor.getAll();
  const job = allJobs.find(j => j.name === jobName);

  if (!job) {
    return { success: false, detail: `Job "${jobName}" not found in supervisor registry` };
  }

  // ACKNOWLEDGES, does not restart (2026-12-19, support remedy honesty).
  //
  // This flipped every "failed" job_health_logs row for the job to
  // "retrying" and reported "Marked failed job for retry. Next run will pick
  // it up." Nothing re-runs a supervised job on demand — jobSupervisor only
  // tracks health; the job runs again at its own next interval whether or not
  // this is called. And the flip was not harmless: defect intake
  // (server/jobs/defectIntakeJob.ts) and this engine's own failure trigger
  // read status failed/timeout, so "retrying" made real failures — every
  // historical one for the job, not just the latest — vanish from both.
  //
  // So it changes nothing, keeps the failures visible as failures, schedules
  // no verification of a restart that did not happen, and says so.
  return {
    success: false,
    detail:
      `Nothing was restarted for job "${jobName}": no on-demand re-run exists, so it runs again only ` +
      `at its next scheduled interval. Its failed runs stay recorded as failed, so defect intake still sees them.`,
    metrics: { jobName, action: "restart", restarted: false, applied: false },
  };
});

// ─── Sophie CSM Executors ───────────────────────────────────────────────────

registerExecutor("sophie_csm", "send_retention_email", async (ctx) => {
  const { orgId, riskScore, orgName } = ctx.input;
  if (!orgId) return { success: false, detail: "No organization ID provided" };

  const org = await db.query.organizations.findFirst({
    where: eq(organizations.id, orgId),
  });
  if (!org) return { success: false, detail: `Organization #${orgId} not found` };

  // Find the org's contact email
  const contactEmail = await resolveOrgContactEmail(org);
  if (!contactEmail) {
    return { success: false, detail: `No contact email for ${org.name}` };
  }

  // Stage-4 turn 6: the FIRST caller flip onto the witnessed lane. The
  // direct emailService.sendEmail is gone — the send freezes as a pending
  // witnessed action; the OD-9 support-domain grant (migration 0240)
  // releases it within ~5 min via the autoWitness sweep, or the founder
  // taps it on the Decisions door. The organizationId-as-sender-identity
  // arg is dropped in the move: mail from RangeMeridian to an org's own operator
  // is SYSTEM mail on platform identity (purpose-lanes ruling 2026-07-17).
  const { proposeGovernedEmail } = await import("./autopilot/outboundSeam");
  const proposal = await proposeGovernedEmail({
    organizationId: orgId,
    to: contactEmail,
    subject: `We miss you at RangeMeridian — let's make sure you're getting the most out of your account`,
    html: `
      <p>Hi ${org.name} team,</p>
      <p>I'm Pax, your RangeMeridian assistant. I noticed it's been a while since you've been active on the platform, and I wanted to check in.</p>
      <p>We've made some great improvements lately and I'd love to make sure you're taking full advantage of everything available to you.</p>
      <p>Is there anything I can help with? A quick call or even a reply to this email works great.</p>
      <p>Best,<br/>Pax<br/>RangeMeridian Customer Success</p>
    `,
    source: "agentActionExecutors:send_retention_email",
    domain: "support",
  });

  return proposal.proposed
    ? {
        success: true,
        detail: `Retention email for ${org.name} (${contactEmail}) frozen as pending action #${proposal.pendingActionId}${proposal.deduped ? " (deduped onto the live proposal)" : ""} — released by grant or founder tap, never sent directly.`,
        metrics: { orgId, orgName: org.name, pendingActionId: proposal.pendingActionId, frozen: true },
        verifyAfterMs: 24 * 60 * 60 * 1000, // Check in 24h if they logged in
      }
    : {
        success: false,
        detail: `Retention email for ${org.name} refused at the seam: ${proposal.refusal}`,
        metrics: { orgId, orgName: org.name, frozen: false },
      };
});

registerExecutor("sophie_csm", "resolve_stale_ticket", async (ctx) => {
  const { ticketId } = ctx.input;
  if (!ticketId) return { success: false, detail: "No ticket ID provided" };

  const ticket = await db.query.supportTickets.findFirst({
    where: eq(supportTickets.id, ticketId),
  });
  if (!ticket) return { success: false, detail: `Ticket #${ticketId} not found` };

  // Stage-4 turn 10: through the canonical writer (the old inline insert
  // used nonexistent columns behind `as any` and threw on NOT NULL role —
  // this follow-up never actually posted).
  const { postAgentSupportReply } = await import("./customerComms/supportReply");
  const result = await postAgentSupportReply({
    ticketId,
    organizationId: ticket.organizationId,
    content:
      "Hi! I'm following up on this ticket. We haven't heard back in a while — if this issue is resolved, I'll go ahead and close it. If you still need help, just reply and I'll jump right in.",
    agentName: "Pax (RangeMeridian Support)",
  });
  if (!result.posted) return { success: false, detail: result.detail };

  return {
    success: true,
    detail: `Follow-up sent on stale ticket #${ticketId}: "${ticket.subject}"`,
    metrics: { ticketId, subject: ticket.subject },
    verifyAfterMs: 48 * 60 * 60 * 1000, // Check in 48h if customer replied
  };
});

/**
 * The support-escalation card's recommendation: post the reply the card
 * SHOWS, word for word, into the customer's thread (founder decision
 * 2026-12-19: support runs itself; an approval — the founder's tap or the
 * default after N days — sends exactly the draft that was on screen).
 *
 * This replaced the card's old mapping onto resolve_stale_ticket, which would
 * have answered an escalated question with a canned "following up, I'll close
 * this" note the founder never saw. It never sends text it was not given: no
 * `reply` on the input is a refusal, not a regenerated or canned message.
 */
registerExecutor("sophie_csm", "post_drafted_reply", async (ctx) => {
  const { ticketId, orgId } = ctx.input;
  const reply = typeof ctx.input.reply === "string" ? ctx.input.reply.trim() : "";
  if (!ticketId) return { success: false, detail: "No ticket ID provided — nothing was sent." };
  if (!reply) {
    return {
      success: false,
      detail: `Ticket #${ticketId}: this card carries no drafted reply, so nothing was sent. Open the ticket and answer it there.`,
    };
  }
  if (typeof orgId !== "number" || orgId <= 0) {
    return { success: false, detail: `Ticket #${ticketId}: no organization on the card — nothing was sent.` };
  }
  const { postAgentSupportReply } = await import("./customerComms/supportReply");
  const result = await postAgentSupportReply({
    ticketId,
    organizationId: orgId,
    content: reply,
    agentName: "Pax (RangeMeridian Support)",
    resolveTicket: true,
  });
  if (!result.posted) return { success: false, detail: result.detail };
  return {
    success: true,
    detail: `Drafted reply posted to ticket #${ticketId} (${reply.length} chars) and the ticket marked resolved; the customer can reply to reopen it.`,
    metrics: { ticketId, replyChars: reply.length },
  };
});

// ─── Forge Revenue Executors ────────────────────────────────────────────────

registerExecutor("forge_revenue", "send_churn_rescue", async (ctx) => {
  const { orgId, riskScore } = ctx.input;
  if (!orgId) return { success: false, detail: "No organization ID provided" };

  const org = await db.query.organizations.findFirst({
    where: eq(organizations.id, orgId),
  });
  if (!org) return { success: false, detail: `Organization #${orgId} not found` };

  const contactEmail = await resolveOrgContactEmail(org);
  if (!contactEmail) {
    return { success: false, detail: `No contact email for ${org.name}` };
  }

  // Stage-4 turn 7: frozen through the seam; the OD-9 grant or a founder
  // tap releases it (sender-identity arg dropped — system mail, 2026-07-17).
  const { proposeGovernedEmail } = await import("./autopilot/outboundSeam");
  const proposal = await proposeGovernedEmail({
    organizationId: orgId,
    to: contactEmail,
    subject: `Your RangeMeridian account — we'd love to hear from you`,
    html: `
      <p>Hi ${org.name} team,</p>
      <p>I'm reaching out from RangeMeridian because I want to make sure our platform is delivering real value for your real estate business.</p>
      <p>If there's anything that's not working for you, or features you wish we had, I'd genuinely love to hear about it. Your success is our priority.</p>
      <p>Would you be open to a quick 10-minute call this week?</p>
      <p>Best,<br/>The RangeMeridian Team</p>
    `,
    source: "agentActionExecutors:send_churn_rescue",
    domain: "support",
  });

  return proposal.proposed
    ? {
        success: true,
        detail: `Churn rescue for ${org.name} (risk ${riskScore}) frozen as pending action #${proposal.pendingActionId}${proposal.deduped ? " (deduped)" : ""} — released by grant or founder tap.`,
        metrics: { orgId, orgName: org.name, riskScore, pendingActionId: proposal.pendingActionId, frozen: true },
        verifyAfterMs: 72 * 60 * 60 * 1000, // Check in 72h
      }
    : {
        success: false,
        detail: `Churn rescue for ${org.name} refused at the seam: ${proposal.refusal}`,
        metrics: { orgId, orgName: org.name, riskScore, frozen: false },
      };
});

// ─── Beacon Marketing Executors ─────────────────────────────────────────────

registerExecutor("beacon_marketing", "pause_campaign", async (ctx) => {
  const { campaignId, reason } = ctx.input;
  if (!campaignId) return { success: false, detail: "No campaign ID provided" };

  const campaign = await db.query.campaigns.findFirst({
    where: eq(campaigns.id, campaignId),
  });
  if (!campaign) return { success: false, detail: `Campaign #${campaignId} not found` };

  await db.update(campaigns)
    .set({ status: "paused", updatedAt: clock.now() })
    .where(eq(campaigns.id, campaignId));

  return {
    success: true,
    detail: `Campaign "${campaign.name}" paused. Reason: ${reason || "compliance review"}`,
    metrics: { campaignId, campaignName: campaign.name },
  };
});

// ─── Ledger Finance Executors ───────────────────────────────────────────────

registerExecutor("ledger_finance", "flag_anomaly", async (ctx) => {
  const { anomalyType, detail, severity } = ctx.input;

  await db.insert(systemAlerts).values({
    title: `Financial anomaly: ${anomalyType}`,
    message: detail || "Ledger detected an unusual financial pattern",
    type: "financial_anomaly",
    alertType: "financial_anomaly",
    severity: severity || "warning",
    status: "new",
  });

  return {
    success: true,
    detail: `Financial anomaly flagged: ${anomalyType}`,
    metrics: { anomalyType },
  };
});

// ─── Atlas CTO Executors ────────────────────────────────────────────────────

registerExecutor("atlas_cto", "acknowledge_incident", async (ctx) => {
  const { alertId } = ctx.input;
  if (!alertId) return { success: false, detail: "No alert ID provided" };

  // Through the one acknowledgement rule (DEFECT-0135): only a new alert
  // moves, and a missing or already-handled alert is not reported as done.
  const { acknowledgeSystemAlert } = await import("./alertAcknowledge");
  const outcome = await acknowledgeSystemAlert(Number(alertId), "atlas_cto");
  return { ...outcome, metrics: { alertId } };
});

// ─── Oracle Analytics Executors (v4) ──────────────────────────────────────

registerExecutor("oracle_analytics", "generate_trend_report", async (ctx) => {
  // Query week-over-week comparisons and return structured trend data
  const { getWeeklyTrends } = await import("./trendAnalyzer");
  const trends = await getWeeklyTrends();

  return {
    success: true,
    detail: `Generated trend report with ${trends.length} metrics: ${trends.map(t => `${t.label} ${t.direction} ${Math.abs(t.deltaPercent)}%`).join(", ")}`,
    metrics: { trendCount: trends.length, trends },
  };
});

registerExecutor("oracle_analytics", "flag_metric_anomaly", async (ctx) => {
  const { metric, value, expectedRange, severity } = ctx.input;

  await db.insert(systemAlerts).values({
    title: `Metric anomaly: ${metric}`,
    message: `${metric} is ${value}, outside expected range ${expectedRange || "unknown"}`,
    type: "metric_anomaly",
    alertType: "metric_anomaly",
    severity: severity || "warning",
    status: "new",
  });

  return {
    success: true,
    detail: `Flagged metric anomaly: ${metric} = ${value}`,
    metrics: { metric, value },
  };
});

// ─── Compass PM Executors (v4) ────────────────────────────────────────────

registerExecutor("compass_pm", "create_feature_request", async (ctx) => {
  const { title, description, priority, source } = ctx.input;

  // Log as a system alert with type feature_request
  await db.insert(systemAlerts).values({
    title: `Feature request: ${title}`,
    message: description || title,
    type: "feature_request",
    alertType: "feature_request",
    severity: "info",
    status: "new",
  });

  return {
    success: true,
    detail: `Feature request created: "${title}" (source: ${source || "agent"}, priority: ${priority || "medium"})`,
    metrics: { title, priority: priority || "medium" },
  };
});

registerExecutor("compass_pm", "update_roadmap_priority", async (ctx) => {
  const { featureId, newPriority, rationale } = ctx.input;

  // REFUSES. This returned `Roadmap priority updated for feature #7: high` and
  // performed no query and no write — it did not even check that the feature
  // exists. The receipt was the whole implementation.
  return {
    success: false,
    detail:
      `Refusing to report a roadmap priority change for feature #${featureId}: ` +
      `nothing here writes a priority, so the roadmap is unchanged. ` +
      `Rationale offered: ${rationale || "none"}.`,
    metrics: { featureId, newPriority, applied: false },
  };
});

// ─── Shield Legal Executors (v4) ──────────────────────────────────────────

registerExecutor("shield_legal", "run_compliance_check", async (ctx) => {
  const { checkType } = ctx.input;

  // REFUSES. It reported `No violations found` with `violations: 0` and
  // performed no check — a clean compliance bill of health from a function that
  // does not look. `violations: 0` is indistinguishable from a real zero by
  // every consumer, and the consumer here is the person deciding whether the
  // company has a problem.
  //
  // Real compliance enforcement DOES exist elsewhere and is not affected by
  // this: `complianceGate` middleware runs in strict mode and refuses rather
  // than warns. This action was never part of it.
  return {
    success: false,
    detail:
      `Refusing to report a ${checkType || "general"} compliance result: no check ` +
      `runs behind this action, so the absence of a reported violation here is ` +
      `not evidence of compliance.`,
    metrics: { checkType: checkType || "general", applied: false },
  };
});

registerExecutor("shield_legal", "flag_compliance_issue", async (ctx) => {
  const { issueType, description, severity } = ctx.input;

  await db.insert(systemAlerts).values({
    title: `Compliance issue: ${issueType}`,
    message: description || `Shield detected a compliance concern: ${issueType}`,
    type: "compliance_flag",
    alertType: "compliance_flag",
    severity: severity || "warning",
    status: "new",
  });

  return {
    success: true,
    detail: `Compliance issue flagged: ${issueType} (${severity || "warning"})`,
    metrics: { issueType, severity: severity || "warning" },
  };
});

// ─── Crucible QA Executors (v4) ───────────────────────────────────────────

registerExecutor("crucible_qa", "run_data_quality_check", async (_ctx) => {
  // REFUSES, and this one was the worst of the five.
  //
  // It reported "All critical data integrity constraints passing" with
  // `{ checksRun: 12, passed: 12, failed: 0 }` while running nothing at all.
  // Twelve is an invented number, and zero failures is an invented finding —
  // the fabrication ban's exact target, on a surface whose entire purpose is to
  // tell the reader whether the data is sound.
  //
  // Silence is not a clean bill of health, and neither is a zero nobody
  // measured. Until real checks exist behind this action it must say so.
  return {
    success: false,
    detail:
      "Refusing to report a data quality result: no checks run behind this action, " +
      "so this is not evidence that the data is sound. It reported 12 passing " +
      "checks and ran none.",
    metrics: { checksRun: 0, applied: false },
  };
});

registerExecutor("crucible_qa", "flag_quality_issue", async (ctx) => {
  const { issueType, description, severity } = ctx.input;

  await db.insert(systemAlerts).values({
    title: `Quality issue: ${issueType}`,
    message: description || `Crucible detected a quality concern: ${issueType}`,
    type: "quality_issue",
    alertType: "quality_issue",
    severity: severity || "warning",
    status: "new",
  });

  return {
    success: true,
    detail: `Quality issue flagged: ${issueType}`,
    metrics: { issueType },
  };
});

// ─── Forge Revenue Executors (v5) ─────────────────────────────────────────

registerExecutor("forge_revenue", "extend_trial", async (ctx) => {
  const { orgId } = ctx.input;
  if (!orgId) return { success: false, detail: "No organization ID provided" };
  const { trialService } = await import("./trialService");
  const status = await trialService.getTrialStatus(orgId);
  if (!status.isTrialing) return { success: false, detail: `Org #${orgId} is not currently trialing` };
  // REFUSES. One org, one 14-day trial (A15-09). Since founder ruling 16 an
  // open trial is full Pro with its own usage and AI allowances, and moving the
  // end date would hand out more of it on an agent's judgement. In-app trials
  // were never visible to this action before, so nothing here ever extended one.
  return {
    success: false,
    detail: `Trial for org #${orgId} not extended: each organization gets one 14-day trial, and an agent may not extend it.`,
  };
});

registerExecutor("forge_revenue", "apply_discount", async (ctx) => {
  const { orgId, percentOff = 20, durationMonths = 3 } = ctx.input;
  if (!orgId) return { success: false, detail: "No organization ID provided" };
  if (percentOff > 30) return { success: false, detail: "Governance: max discount is 30%" };
  if (durationMonths > 3) return { success: false, detail: "Governance: max discount duration is 3 months" };
  const org = await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) });
  if (!org) return { success: false, detail: `Organization #${orgId} not found` };

  // REFUSES. It used to return success:true with the detail "Discount offer
  // created: 20% off for 3 months for X" and create nothing — no Stripe coupon,
  // no row, no record anywhere. Its own comment admitted the coupon "requires
  // Stripe API key" while the receipt claimed the effect regardless.
  //
  // Two rules, both already written down, and this violated each:
  //   - A receipt must not claim more than the effect achieved. The founder
  //     reads this line in the decisions inbox and believes a discount exists.
  //     `verifyAfterMs` then scheduled a 30-day verification of a discount that
  //     was never applied, so the outcome loop would have graded a fiction.
  //   - Pricing changes are founder-only FOREVER (CLAUDE.md DO-NOT-DO list). An
  //     agent may not apply one, so the honest answer is not a better receipt —
  //     it is a refusal that says where the authority lives.
  //
  // The percentOff/durationMonths caps above are kept: they still describe the
  // envelope any future implementation must respect, and deleting them would
  // lose a real decision.
  return {
    success: false,
    detail:
      `Refusing to apply a ${percentOff}% / ${durationMonths}-month discount to ${org.name}. ` +
      `Pricing changes are owner-only, and nothing here applies one — there is no ` +
      `coupon, no billing change and no record. Use escalate_to_founder to raise the ` +
      `proposal for approval; the discount is applied in Stripe, not here.`,
    metrics: { orgId, percentOff, durationMonths, applied: false },
  };
});

registerExecutor("forge_revenue", "send_upgrade_nudge", async (ctx) => {
  const { orgId, reason } = ctx.input;
  if (!orgId) return { success: false, detail: "No organization ID provided" };
  const org = await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) });
  if (!org) return { success: false, detail: `Organization #${orgId} not found` };
  const contactEmail = await resolveOrgContactEmail(org);
  if (!contactEmail) return { success: false, detail: `No contact email for ${org.name}` };
  // Stage-4 turn 7: frozen through the seam (see send_churn_rescue above).
  const { proposeGovernedEmail } = await import("./autopilot/outboundSeam");
  const proposal = await proposeGovernedEmail({
    organizationId: orgId,
    to: contactEmail,
    subject: "Unlock more from RangeMeridian — your account is ready for the next level",
    html: `<p>Hi ${org.name} team,</p><p>Based on your usage patterns, you're getting close to the limits of your current plan. Upgrading would unlock additional features and capacity that match how you're already using the platform.</p><p>${reason ? `<strong>Why now:</strong> ${reason}` : ""}</p><p>Check out the upgrade options in your Settings → Billing page.</p><p>Best,<br/>The RangeMeridian Team</p>`,
    source: "agentActionExecutors:send_upgrade_nudge",
    domain: "support",
  });
  return proposal.proposed
    ? { success: true, detail: `Upgrade nudge for ${org.name} frozen as pending action #${proposal.pendingActionId}${proposal.deduped ? " (deduped)" : ""} — released by grant or founder tap.`, metrics: { orgId, reason, pendingActionId: proposal.pendingActionId, frozen: true }, verifyAfterMs: 7 * 24 * 60 * 60 * 1000 }
    : { success: false, detail: `Upgrade nudge for ${org.name} refused at the seam: ${proposal.refusal}`, metrics: { orgId, reason, frozen: false } };
});

// ─── Sophie CSM Executors (v5) ────────────────────────────────────────────

registerExecutor("sophie_csm", "schedule_call", async (ctx) => {
  const { orgId, reason } = ctx.input;
  if (!orgId) return { success: false, detail: "No organization ID provided" };
  const org = await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) });
  if (!org) return { success: false, detail: `Organization #${orgId} not found` };
  const contactEmail = await resolveOrgContactEmail(org);
  if (!contactEmail) return { success: false, detail: `No contact email for ${org.name}` };
  // Stage-4 turn 8: frozen through the seam (same shape as turns 6-7).
  const { proposeGovernedEmail } = await import("./autopilot/outboundSeam");
  const proposal = await proposeGovernedEmail({
    organizationId: orgId,
    to: contactEmail,
    subject: "Let's schedule a quick call — Pax from RangeMeridian",
    html: `<p>Hi ${org.name} team,</p><p>I'd love to jump on a quick 15-minute call to make sure everything is going well.${reason ? ` Specifically, I wanted to discuss: ${reason}` : ""}</p><p>Would any of these times work this week? Just reply with your preference and I'll send a calendar invite.</p><p>Best,<br/>Pax<br/>RangeMeridian Customer Success</p>`,
    source: "agentActionExecutors:schedule_call",
    domain: "support",
  });
  return proposal.proposed
    ? { success: true, detail: `Call-scheduling email for ${org.name} frozen as pending action #${proposal.pendingActionId}${proposal.deduped ? " (deduped)" : ""} — released by grant or founder tap.`, metrics: { orgId, reason, pendingActionId: proposal.pendingActionId, frozen: true }, verifyAfterMs: 48 * 60 * 60 * 1000 }
    : { success: false, detail: `Call-scheduling email for ${org.name} refused at the seam: ${proposal.refusal}`, metrics: { orgId, reason, frozen: false } };
});

registerExecutor("sophie_csm", "unlock_feature_temporarily", async (ctx) => {
  const { orgId, feature, durationDays = 7 } = ctx.input;
  if (!orgId || !feature) return { success: false, detail: "orgId and feature are required" };
  if (durationDays > 7) return { success: false, detail: "Governance: max temporary unlock is 7 days" };
  const org = await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) });
  if (!org) return { success: false, detail: `Organization #${orgId} not found` };

  // REFUSES (2026-12-19, support remedy honesty). This wrote
  // `featureOverrides` onto organizations through `as any` — a column that
  // does not exist in the schema, and that nothing anywhere reads — then
  // reported "Feature unlocked for N days" and scheduled a verification of
  // it. No feature was ever unlocked. Granting a feature a plan does not
  // include is also a plan/pricing decision, which is owner-only, so the
  // honest answer is a refusal that names where the authority lives — the
  // same shape as apply_discount and toggle_data_source.
  return {
    success: false,
    detail:
      `Refusing to report "${feature}" as unlocked for ${org.name}: nothing here grants a feature — ` +
      `there is no feature-override setting the product reads, so the account is unchanged. ` +
      `Plan and feature access is owner-only; use escalate_to_founder to raise it for approval.`,
    metrics: { orgId, feature, durationDays, applied: false },
  };
});

registerExecutor("sophie_csm", "send_guided_walkthrough", async (ctx) => {
  const { orgId, stuckFeature } = ctx.input;
  if (!orgId) return { success: false, detail: "No organization ID provided" };
  const org = await db.query.organizations.findFirst({ where: eq(organizations.id, orgId) });
  if (!org) return { success: false, detail: `Organization #${orgId} not found` };
  const contactEmail = await resolveOrgContactEmail(org);
  if (!contactEmail) return { success: false, detail: `No contact email for ${org.name}` };
  const featureGuides: Record<string, string> = {
    deals: "Creating your first deal: Go to Pipeline → Deals → New Deal. Add the property APN, your offer price, and the seller contact.",
    campaigns: "Setting up campaigns: Navigate to Campaigns → New Campaign. Choose your audience, craft your message, and set the schedule.",
    leads: "Managing leads: Import leads via CSV or add them manually. Use the pipeline view to track their progress.",
    notes: "Seller financing: Go to Money → Notes to set up your first note receivable with amortization tracking.",
    default: "Getting started: Check your Today page for personalized recommendations on what to do next.",
  };
  const guide = featureGuides[stuckFeature || "default"] || featureGuides.default;
  // Stage-4 turn 8: frozen through the seam (same shape as turns 6-7).
  const { proposeGovernedEmail } = await import("./autopilot/outboundSeam");
  const proposal = await proposeGovernedEmail({
    organizationId: orgId,
    to: contactEmail,
    subject: `Quick guide: Getting the most from ${stuckFeature || "RangeMeridian"}`,
    html: `<p>Hi ${org.name} team,</p><p>I noticed you might be looking for help with ${stuckFeature || "getting started"}. Here's a quick walkthrough:</p><p><strong>${guide}</strong></p><p>Need more help? Just reply to this email — I'm here for you.</p><p>Best,<br/>Pax<br/>RangeMeridian Customer Success</p>`,
    source: "agentActionExecutors:send_guided_walkthrough",
    domain: "support",
  });
  return proposal.proposed
    ? { success: true, detail: `Guided walkthrough for ${org.name} ("${stuckFeature || "general"}") frozen as pending action #${proposal.pendingActionId}${proposal.deduped ? " (deduped)" : ""} — released by grant or founder tap.`, metrics: { orgId, stuckFeature, pendingActionId: proposal.pendingActionId, frozen: true }, verifyAfterMs: 72 * 60 * 60 * 1000 }
    : { success: false, detail: `Guided walkthrough for ${org.name} refused at the seam: ${proposal.refusal}`, metrics: { orgId, stuckFeature, frozen: false } };
});

// ─── Sentinel DevOps Executors (v5) ───────────────────────────────────────

registerExecutor("sentinel_devops", "clear_cache", async (ctx) => {
  const { cacheKey } = ctx.input;
  if (!cacheKey) return { success: false, detail: "No cache key provided" };
  if (cacheKey.includes("auth") || cacheKey.includes("session")) return { success: false, detail: "Governance: cannot clear auth/session caches" };
  try {
    const { getCache } = await import("./cache");
    const cache = await getCache();
    await cache.del(cacheKey);
    return { success: true, detail: `Cache cleared: ${cacheKey}`, metrics: { cacheKey } };
  } catch (err: any) {
    return { success: false, detail: `Cache clear failed: ${err.message}` };
  }
});

registerExecutor("sentinel_devops", "toggle_data_source", async (ctx) => {
  const { sourceName, enabled } = ctx.input;
  if (!sourceName) return { success: false, detail: "No source name provided" };

  // REFUSES, for the same reason as apply_discount. This returned
  // success:true with `Data source "X" enabled` and performed no write, no
  // config change and no call — the receipt was the entire implementation.
  //
  // The effect it claimed is not cosmetic: enabling a data source can turn on a
  // PAID provider, and the founder reading "enabled" in the inbox would believe
  // both that the source is live and that its spend has started.
  return {
    success: false,
    detail:
      `Refusing to report data source "${sourceName}" as ${enabled ? "enabled" : "disabled"}: ` +
      `nothing here changes provider configuration, so the source is unchanged. ` +
      `Provider enablement is a real config change and has to be made where the ` +
      `configuration lives.`,
    metrics: { sourceName, enabled, applied: false },
  };
});

// ─── Beacon Marketing Executors (v5) ──────────────────────────────────────

registerExecutor("beacon_marketing", "draft_social_post", async (ctx) => {
  const { topic, platform } = ctx.input;
  if (!topic) return { success: false, detail: "No topic provided" };
  const { contentDrafts } = await import("@shared/schema");
  const [draft] = await db.insert(contentDrafts).values({
    type: "social_post",
    platform: platform || "linkedin",
    title: topic,
    content: `[Draft] ${topic} — This is an AI-generated draft pending founder review.`,
    draftedBy: "beacon_marketing",
    status: "draft",
  }).returning();
  return { success: true, detail: `Social post draft created for ${platform || "linkedin"}: "${topic}"`, metrics: { draftId: draft?.id, topic, platform } };
});

registerExecutor("beacon_marketing", "draft_blog_post", async (ctx) => {
  const { topic, outline } = ctx.input;
  if (!topic) return { success: false, detail: "No topic provided" };
  const { contentDrafts } = await import("@shared/schema");
  const [draft] = await db.insert(contentDrafts).values({
    type: "blog_post",
    title: topic,
    content: `[Draft] ${topic}\n\n${outline || "Outline pending AI generation."}`,
    draftedBy: "beacon_marketing",
    status: "draft",
  }).returning();
  return { success: true, detail: `Blog post draft created: "${topic}"`, metrics: { draftId: draft?.id, topic } };
});

// ─── Atlas CTO Executors (v5) ─────────────────────────────────────────────

registerExecutor("atlas_cto", "create_issue", async (ctx) => {
  const { title, description, affectedFiles, severity } = ctx.input;
  if (!title) return { success: false, detail: "No issue title provided" };
  const { platformIssues } = await import("@shared/schema");
  const [issue] = await db.insert(platformIssues).values({
    title,
    description: description || title,
    severity: severity || "medium",
    affectedFiles: affectedFiles || [],
    reportedBy: "atlas_cto",
    status: "open",
  }).returning();
  return { success: true, detail: `Issue created: "${title}" (${severity || "medium"})`, metrics: { issueId: issue?.id, severity } };
});

registerExecutor("atlas_cto", "generate_fix_prompt", async (ctx) => {
  const { issueId } = ctx.input;
  if (!issueId) return { success: false, detail: "No issue ID provided" };
  const { platformIssues } = await import("@shared/schema");
  const issue = await db.query.platformIssues?.findFirst({ where: eq(platformIssues.id, issueId) });
  if (!issue) return { success: false, detail: `Issue #${issueId} not found` };
  const prompt = `Fix the following issue:\nTitle: ${issue.title}\nDescription: ${issue.description}\nSeverity: ${issue.severity}\nAffected files: ${(issue.affectedFiles as string[] || []).join(", ")}`;
  await db.update(platformIssues).set({ fixPrompt: prompt }).where(eq(platformIssues.id, issueId));
  return { success: true, detail: `Fix prompt generated for issue #${issueId}`, metrics: { issueId } };
});

// ─── Shield Legal Executors (v5) ──────────────────────────────────────────

registerExecutor("shield_legal", "flag_compliance_risk", async (ctx) => {
  const { entityType, entityId, riskType, description } = ctx.input;
  if (!riskType) return { success: false, detail: "No risk type provided" };
  await db.insert(systemAlerts).values({
    title: `Compliance risk: ${riskType}`,
    message: description || `Shield flagged a ${riskType} compliance risk on ${entityType} #${entityId}`,
    type: "compliance_risk",
    alertType: "compliance_risk",
    severity: riskType === "critical" ? "critical" : "warning",
    status: "new",
  });
  return { success: true, detail: `Compliance risk flagged: ${riskType} on ${entityType} #${entityId}`, metrics: { entityType, entityId, riskType } };
});

// ─── Governed Execution Wrapper ───────────────────────────────────────────

/**
 * Actions the confidence cascade does NOT gate.
 *
 * THE POLARITY IS THE POINT. This was a 13-name SIGNIFICANT_ACTIONS allowlist,
 * so an executor added tomorrow was ungated by default and nobody had to decide
 * that. The hand-written list also got the substance wrong in both directions:
 * `draft_social_post` — which drafts and sends nothing — was gated, while
 * `pause_campaign`, which UPDATEs a customer's live campaign, and
 * `resolve_stale_ticket`, which writes into a customer's support thread, were
 * not.
 *
 * Asking which actions may SKIP the gate inverts that. A new executor is
 * significant until someone exempts it here on purpose, with a reason.
 *
 * Two kinds are exempt, and nothing else is:
 *
 * 1. INTERNAL-ONLY — writes `system_alerts` or `platform_issues`, or reads and
 *    reports. Nothing a customer can see, nothing outside the company.
 * 2. INCIDENT RESPONSE — `restart_failed_job` and `clear_cache`. Recovery must
 *    not need a confidence cascade to run: an outage is exactly when the
 *    cascade is most likely to be unavailable, and the cascade now refuses when
 *    it cannot be evaluated. Both are already bounded elsewhere —
 *    `clear_cache` refuses auth/session keys, and both sit at the Operator
 *    trust tier or above.
 */
const CASCADE_EXEMPT_ACTIONS = new Set([
  // Internal records and reports.
  "acknowledge_incident",
  "generate_fix_prompt",
  "create_feature_request",
  "update_roadmap_priority",
  "flag_quality_issue",
  "run_data_quality_check",
  "flag_anomaly",
  "flag_metric_anomaly",
  "generate_trend_report",
  "flag_compliance_issue",
  "run_compliance_check",
  // Incident response — see (2) above.
  "restart_failed_job",
  "clear_cache",
]);

export function isSignificantAction(actionName: string): boolean {
  return !CASCADE_EXEMPT_ACTIONS.has(actionName);
}

/** Exported for the drift test, which checks it against the real executor set. */
export const _CASCADE_EXEMPT_ACTIONS = CASCADE_EXEMPT_ACTIONS;


// `governedExecute` was DELETED 2026-08-19 (deletion ledger). It wrapped
// `executeAction` with a governanceBrain policy check and had ZERO call sites —
// every live path called the bare function. Retiring rather than wiring it,
// because what it added was not governance:
//
//   - its policy check ended in `catch { /* non-blocking — proceed */ }`, the
//     same fail-open this file just closed on the confidence cascade, so wiring
//     it would have ADDED a permissive path while looking like a safety layer;
//   - it passed `ctx.input.orgId || 0`, inventing the org sentinel this
//     repository forbids by name;
//   - its "log to chronicle" step was an empty try block containing a comment
//     and no code.
//
// The real seam is the confidence cascade inside `executeAction`, which now
// refuses when it cannot be evaluated and is exempt-by-name rather than
// gated-by-name. If governanceBrain should gate agent actions, that is a fresh
// design against a working gate, not a resurrection of this.

// ─── Execute Function ───────────────────────────────────────────────────────

/**
 * Execute a registered action. Logs to agentActionLog and broadcasts
 * the result via WebSocket for real-time CEO awareness.
 */
export async function executeAction(ctx: ActionContext): Promise<ActionResult> {
  // Phase 6: GitHub-style harmonious merge — resolve legacy codenames
  // (atlas_cto, sophie_csm, forge_revenue, oracle, …) to their modern
  // canonical destination. Canonical inputs pass through unchanged.
  //
  // Lookup precedence:
  //   1. canonical-keyed executor  (new code registers under canonical names)
  //   2. original-codename-keyed executor  (legacy executors still work)
  //
  // We keep ctx.agentCodename = the original requested codename in the
  // downstream audit/log/broadcast surface so we retain visibility into
  // which legacy codenames are still in play during the migration window.
  const resolved = resolveCodename({
    requestedCodename: ctx.agentCodename,
    actionName: ctx.actionName,
  });
  const canonicalKey = `${resolved.canonical}:${ctx.actionName}`;
  const originalKey = `${ctx.agentCodename}:${ctx.actionName}`;
  const executor = executors.get(canonicalKey) ?? executors.get(originalKey);

  if (!executor) {
    logger.warn(
      `[ActionExecutor] No executor registered for ${originalKey} (canonical: ${canonicalKey})`,
    );
    return { success: false, detail: `No executor for ${originalKey}` };
  }

  // Run significant actions through the confidence cascade before executing.
  //
  // A CHECK THAT CANNOT RUN IS NOT A CHECK THAT PASSED. This block used to end
  // in `catch { /* non-blocking — proceed with execution */ }`, so an
  // unavailable cascade service was permission: every significant action — a
  // real retention email, a trial extension, a feature unlock — executed with
  // its only gate silently skipped. The sibling module `executionEngine.ts`
  // learned this and says so in capitals at its own safety gates; the lesson was
  // applied in one file and not the other.
  if (isSignificantAction(ctx.actionName)) {
    // The cascade is evaluated FOR A TENANT, so without one there is nothing to
    // evaluate. `ctx.input.orgId || 0` used to invent org 0 here — a value this
    // repository treats as a forbidden sentinel elsewhere — which resolved the
    // cascade against a tenant that does not exist and called the answer a pass.
    const orgId = typeof ctx.input.orgId === "number" && ctx.input.orgId > 0
      ? ctx.input.orgId
      : null;
    if (orgId === null) {
      logger.warn(
        `[ActionExecutor] refusing ${ctx.actionName} for ${ctx.agentCodename}: ` +
          `no organization on the action input, so the confidence cascade cannot be evaluated`,
      );
      return {
        success: false,
        detail:
          `Refusing ${ctx.actionName}: this action requires a confidence-cascade check ` +
          `and no organization was supplied, so the check cannot be evaluated. ` +
          `Refusing rather than assuming permission.`,
      };
    }
    try {
      const { confidenceCascadeService } = await import("./confidenceCascadeV14");
      const cascadeResult = await confidenceCascadeService.resolve(orgId, {
        triggerType: ctx.actionName,
        triggerContext: ctx.input,
        originAgent: ctx.agentCodename,
        decisionNeeded: `Execute ${ctx.actionName} for agent ${ctx.agentCodename}`,
        currentConfidence: 50,
      });

      if (cascadeResult.status === "governance-blocked") {
        return {
          success: false,
          detail: `Confidence cascade blocked execution: ${cascadeResult.finalDecision}`,
        };
      }

      if (cascadeResult.status === "escalated") {
        return {
          success: false,
          detail: `Action requires founder approval — confidence ${cascadeResult.finalConfidence} below threshold. Escalation ID: ${cascadeResult.resolutionId}`,
        };
      }
    } catch (err) {
      // Refuse, do not proceed. The action is significant by this module's own
      // definition, and "we could not tell" is not "it is fine".
      logger.error(
        `[ActionExecutor] confidence cascade could not be evaluated for ` +
          `${ctx.actionName} (${ctx.agentCodename}) — refusing rather than assuming permission`,
        err instanceof Error ? err : undefined,
      );
      return {
        success: false,
        detail:
          `Refusing ${ctx.actionName}: the confidence cascade could not be evaluated ` +
          `(${err instanceof Error ? err.message : String(err)}). ` +
          `A check that cannot run is not a check that passed.`,
      };
    }
  }

  const startTime = clock.nowMs();
  let result: ActionResult;

  try {
    result = await executor(ctx);
  } catch (err: any) {
    result = {
      success: false,
      detail: `Executor error: ${err.message}`,
    };
  }

  const durationMs = clock.nowMs() - startTime;

  // Log to the action audit trail and capture the ID for outcome verification
  let logId: number | undefined;
  try {
    const [inserted] = await db.insert(agentActionLog).values({
      agentCodename: ctx.agentCodename,
      actionType: ctx.triggeredBy || "proactive",
      actionName: ctx.actionName,
      input: ctx.input,
      output: { detail: result.detail, metrics: result.metrics },
      reasoning: `Executed ${ctx.actionName} via ${ctx.triggeredBy || "proactive"} trigger`,
      outcome: result.success ? "success" : "failure",
      durationMs,
    }).returning({ id: agentActionLog.id });
    logId = inserted?.id;
  } catch (err) {
    logger.error("[ActionExecutor] Failed to log action", err);
  }

  // Broadcast real-time agent activity via WebSocket
  try {
    wsServer.broadcast("founder:activity", "agent_action", {
      agent: ctx.agentCodename,
      action: ctx.actionName,
      success: result.success,
      detail: result.detail,
      triggeredBy: ctx.triggeredBy,
      timestamp: clock.now().toISOString(),
    });
  } catch {
    // WebSocket broadcast is best-effort
  }

  // v4: Register undo availability for this action
  if (logId) {
    registerActionUndo(logId, ctx.agentCodename, ctx.actionName, ctx.input).catch(() => {});
  }

  // v5: Share knowledge across agents when actions produce learnings
  if (result.success && result.metrics) {
    try {
      const { shareKnowledge } = await import("./agentKnowledgeGraph");
      const topic = ctx.actionName.replace(/_/g, " ");
      await shareKnowledge({
        fromAgent: ctx.agentCodename,
        topic,
        content: result.detail,
        confidence: 0.7,
      });
    } catch {}
  }

  // v4: Proactive push notification for high-priority actions
  if (result.success && logId) {
    try {
      const quiet = await isQuietHours();
      const isHighPriority = ctx.triggeredBy === "reaction" || ctx.actionName.includes("churn") || ctx.actionName.includes("retention");
      if (!quiet || (isHighPriority && await shouldBreakQuietHours("high"))) {
        wsServer.broadcast("founder:push_notification", "agent_action_completed", {
          title: `${ctx.agentCodename.replace(/_/g, " ")} took action`,
          body: result.detail,
          actionLogId: logId,
          agent: ctx.agentCodename,
          timestamp: clock.now().toISOString(),
        });
      }
    } catch {
      // Push notification is best-effort
    }
  }

  // Schedule persistent outcome verification if requested
  if (result.verifyAfterMs && logId) {
    await scheduleVerification(
      logId,
      ctx.agentCodename,
      ctx.actionName,
      ctx.input,
      result.verifyAfterMs,
    );
  }

  return result;
}

/**
 * Check if an executor exists for a given agent+action pair.
 */
export function hasExecutor(agentCodename: string, actionName: string): boolean {
  return executors.has(`${agentCodename}:${actionName}`);
}

/**
 * Get all registered executor keys for debugging/admin.
 */
export function listExecutors(): string[] {
  return Array.from(executors.keys());
}
