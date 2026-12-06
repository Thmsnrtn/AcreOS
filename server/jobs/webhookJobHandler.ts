/**
 * Webhook job handler — extracted from runScheduledJobs.ts for T0-11
 * (2026-06-10).
 *
 * The jobQueue `webhook` handler fetched job.payload.url with a timeout but
 * NO SSRF validation — unlike /api/webhooks/test (server/routes-integrations.ts)
 * and server/services/webhookDispatcher.ts, which both run the shared guard.
 * A queued job with an internal URL (169.254.169.254, 10.x, localhost, …)
 * would have been fetched from inside the worker's network.
 *
 * Now every webhook job goes through the pinned client (safePinnedPost: the
 * URL check and the send are one step, to the checked address). A blocked URL is a
 * PERMANENT failure: both queue implementations (BullMQ + in-memory, see
 * server/services/jobQueue.ts) decide retry-vs-fail by comparing
 * `job.attempts >= job.maxAttempts` on the same mutable job object handed to
 * the handler, so pinning maxAttempts to the current attempt marks the job
 * failed immediately — no retry storm against the guard.
 */

import { logger } from "../utils/logger";

/** The slice of the queue's Job shape this handler needs (keeps the module
 *  independently testable without importing the full jobQueue service). */
export interface WebhookJobLike {
  payload: Record<string, any>;
  attempts: number;
  maxAttempts: number;
}

/** Hostname-only extraction for log lines — never log the full URL (it can
 *  carry tokens in query strings). */
function safeHost(url: unknown): string {
  try {
    return new URL(String(url)).hostname;
  } catch {
    return "<unparseable>";
  }
}

export async function handleWebhookJob(
  job: WebhookJobLike,
): Promise<Record<string, any>> {
  const { url, method = "POST", payload } = job.payload;
  const verb = String(method).toUpperCase();

  // T0-11 + AUTH-3: checked and sent in ONE step, to the address the check
  // resolved (safePinnedPost) — a name that rebinds between a check and a
  // separate fetch cannot reach the worker's network. A refused URL, or a
  // method this sender does not use, fails terminally (see module header).
  const { safePinnedPost } = await import("../services/mail/safeFetch");
  if (verb !== "POST" && verb !== "PUT" && verb !== "PATCH") {
    job.maxAttempts = job.attempts;
    throw new Error(`Webhook job refused: method ${verb} is not sent`);
  }
  const sent = await safePinnedPost(String(url), {
    method: verb,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    timeoutMs: 10_000,
  });
  if (sent.kind === "refused") {
    logger.error("[jobQueue] webhook job blocked by SSRF guard", undefined, {
      source: "jobQueue",
      metadata: { host: safeHost(url), reason: sent.reason },
    });
    // Pin the failure as terminal under the queue's retry math.
    job.maxAttempts = job.attempts;
    throw new Error(`Webhook job blocked by SSRF guard: ${sent.reason}`);
  }
  if (sent.kind === "failed") throw new Error(`Webhook job failed: ${sent.reason}`);
  // A 3xx is a failed delivery, never followed (auth audit AUTH-3).
  if (sent.status < 200 || sent.status >= 300) throw new Error(`Webhook job failed: HTTP ${sent.status}`);
  return { statusCode: sent.status };
}
