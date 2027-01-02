/**
 * Slack / Teams webhook dispatcher — Phase 5 §5 Part D (team readiness).
 *
 * Fires-and-forgets a JSON payload to every active org_integrations_slack
 * row whose `eventTypes` includes the requested event. Slack uses the
 * Incoming Webhook payload format ({ text }); Teams uses the simpler
 * MessageCard format. Failures are caught and logged so a misconfigured
 * webhook never breaks a deal-closed workflow.
 *
 * Every delivery goes through the shared outbound URL check, run by the pinned client (`safePinnedPost`: resolved once, every address public, sent to exactly that address) — the same client every customer webhook
 * sender uses — does not follow
 * redirects, and is bounded by a request timeout. A URL the check does not
 * accept is recorded on the integration's `lastError` and not fetched.
 *
 * Supported event keys:
 *   • deal_closed       — payload: { dealId, propertyAddress, purchasePrice }
 *   • big_lead_arrived  — sent by services/leads/bigLeadAlert.ts when a lead reaches the score
 *   • offer_pending_approval — payload: { offerId, offerAmount, threshold }
 */

import { db } from "../storage";
import { orgIntegrationsSlack } from "@shared/schema";
import { and, eq, sql } from "drizzle-orm";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { safePinnedPost } from "./mail/safeFetch";

/** Same per-request bound as the customer webhook dispatcher. */
const TEAM_WEBHOOK_TIMEOUT_MS = 10_000;

export type TeamEventKey =
  | "deal_closed"
  | "big_lead_arrived"
  | "offer_pending_approval";

interface DispatchPayload {
  title: string;
  body: string;
  context?: Record<string, unknown>;
}

export async function dispatchTeamEvent(
  organizationId: number,
  eventKey: TeamEventKey,
  payload: DispatchPayload,
): Promise<void> {
  try {
    const integrations = await db
      .select()
      .from(orgIntegrationsSlack)
      .where(
        and(
          eq(orgIntegrationsSlack.organizationId, organizationId),
          eq(orgIntegrationsSlack.isActive, true),
        ),
      );

    const targets = integrations.filter((i) =>
      Array.isArray(i.eventTypes) && i.eventTypes.includes(eventKey),
    );
    if (targets.length === 0) return;

    await Promise.allSettled(
      targets.map(async (target) => {
        const body = target.provider === "teams"
          ? buildTeamsPayload(payload)
          : buildSlackPayload(payload);
        // Checked and sent in ONE step, to the address the check resolved
        // (safePinnedPost): a name that rebinds to a private address between
        // a check and a separate fetch cannot reach AcreOS's network.
        const sent = await safePinnedPost(target.webhookUrl, {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
          timeoutMs: TEAM_WEBHOOK_TIMEOUT_MS,
          responseBodyBytes: 200,
        });
        if (sent.kind === "refused") {
          await markError(organizationId, target.id, `Webhook URL not accepted: ${sent.reason}`);
        } else if (sent.kind === "failed") {
          await markError(organizationId, target.id, sent.timedOut ? `Timed out after ${TEAM_WEBHOOK_TIMEOUT_MS / 1000}s` : sent.reason);
        } else if (sent.status >= 300 && sent.status < 400) {
          await markError(organizationId, target.id, `HTTP ${sent.status}: redirects are not followed`);
        } else if (sent.status < 200 || sent.status >= 300) {
          await markError(organizationId, target.id, `HTTP ${sent.status}: ${sent.body ?? ""}`);
        } else {
          await markDispatched(organizationId, target.id);
        }
      }),
    );
  } catch (err) {
    logger.warn("dispatchTeamEvent failed", {
      organizationId,
      eventKey,
      error: (err as Error).message,
    });
  }
}

function buildSlackPayload(p: DispatchPayload) {
  return {
    text: `*${p.title}*\n${p.body}`,
    attachments: p.context ? [{ text: JSON.stringify(p.context, null, 2) }] : undefined,
  };
}

function buildTeamsPayload(p: DispatchPayload) {
  return {
    "@type": "MessageCard",
    "@context": "https://schema.org/extensions",
    summary: p.title,
    title: p.title,
    text: p.body,
    sections: p.context
      ? [{
          facts: Object.entries(p.context).map(([name, value]) => ({
            name,
            value: String(value),
          })),
        }]
      : undefined,
  };
}

async function markDispatched(organizationId: number, integrationId: number): Promise<void> {
  try {
    await db
      .update(orgIntegrationsSlack)
      .set({ lastDispatchedAt: clock.now(), lastError: null })
      .where(and(eq(orgIntegrationsSlack.id, integrationId), eq(orgIntegrationsSlack.organizationId, organizationId)));
  } catch { /* non-fatal */ }
}

async function markError(organizationId: number, integrationId: number, message: string): Promise<void> {
  try {
    await db
      .update(orgIntegrationsSlack)
      .set({ lastError: message })
      .where(and(eq(orgIntegrationsSlack.id, integrationId), eq(orgIntegrationsSlack.organizationId, organizationId)));
  } catch { /* non-fatal */ }
}
