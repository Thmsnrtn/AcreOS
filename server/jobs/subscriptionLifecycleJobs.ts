/**
 * Subscription lifecycle jobs, carved out of runScheduledJobs.ts:
 *   - trial expiry (hourly, 09:00-20:00 UTC): reminders and follow-ups, runTrialExpiryCycle;
 *   - the yearly-plan pre-renewal notice (daily 10:00 UTC).
 *
 * The yearly-plan pre-renewal notice: Cal. Bus. & Prof.
 * Code § 17602(b)(2): 15–45 days before a yearly renewal; 940 CMR
 * 38.05(4): 5–30 days before the cancel-by date. Thin scheduler over
 * runAnnualRenewalNotices (server/services/annualRenewalNotice.ts), which sends
 * once per org and renewal period (idempotency-keyed, so a re-run replays
 * rather than re-sends). Registered by runScheduledJobs() — worker process only.
 */
import { trackInterval, withJobLock, jobLog as log } from "../utils/jobRuntime";
import { startRefundSlaSweepJob } from "./refundSlaSweepJob"; // refund automation: retry / reminder / escalation / uncertain listing
import { startConnectDisputeEscalationJob } from "./connectDisputeEscalationJob"; // B-2: borrower-dispute response-deadline escalations (T-72h / T-24h)
import { startConnectEndpointAssertionJob } from "./connectEndpointAssertionJob"; // P-14 B-6: standing assertion that the live Stripe Connect webhook endpoint is what the code expects (6-hourly)
import { startClerkDomainProbeJob } from "./clerkDomainProbeJob"; // P-14 B-5: standing probe that the Clerk domain config (proxy_url, Frontend API) is what the /__clerk proxy expects (6-hourly, warnings only)
import { startConnectOnboardingStallJob } from "./connectOnboardingStallJob"; // B-7: lender Connect onboarding-stall aging (daily, 7-day founder alert + lender notice)
import { startBuyerBlastFinisherJob } from "./buyerBlastFinisherJob"; // buyer blasts a restart cut off
import { jobSupervisor } from "../services/jobSupervisor";
import { clock } from "../utils/clock";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Both duties; registered by runScheduledJobs() — worker process only. */
export function startSubscriptionLifecycleJobs() {
  startTrialExpiryJob();
  startAnnualRenewalNoticeJob();
  startRefundSlaSweepJob(); // every 10 min — refund queue SLA (retry, reminder at dueAt, escalation at dueAt+24h, uncertain listing)
  startConnectDisputeEscalationJob(); // every 1h — borrower-dispute deadline escalations (T-72h warning, T-24h critical)
  startConnectEndpointAssertionJob(); // every 6h — live Connect webhook endpoint vs STRIPE_CONNECT_WEBHOOK_EVENTS (read-only; raises through the alert spine)
  startClerkDomainProbeJob(); // every 6h — Clerk domain proxy_url / Frontend API vs the proxy's own config (read-only; warnings through the alert spine)
  startConnectOnboardingStallJob(); // every 24h — lender Connect onboarding-stall aging (7-day founder alert + lender notice, once per episode)
  startBuyerBlastFinisherJob(); // every 5 min — emails the buyers an interrupted blast never reached
}

// ── Trial expiry automation (hourly, 9am to 8pm UTC) ─────────────────────────────────
async function processTrialExpiryJob() {
  try {
    const { runTrialExpiryCycle } = await import("../services/trialEngine");
    const result = await runTrialExpiryCycle();
    log(
      `Trial engine: reminders=${result.remindersSent}, followups=${result.followupsSent}, skipped=${result.skipped}`,
      "trial-engine",
    );
    jobSupervisor.notifyResult("trial_engine", DAY_MS, true);
  } catch (err) {
    log(`Trial engine error: ${err}`, "trial-engine");
    jobSupervisor.notifyResult("trial_engine", DAY_MS, false, undefined, String(err));
  }
}

function startTrialExpiryJob() {
  // Every hour rather than once: each notice still goes out once (trialEngine
  // records it), and a restart at 09:00 or a failed send is caught an hour
  // later instead of losing the day.
  log("Starting trial-expiry job (hourly, 9am to 8pm UTC)", "trial-engine");
  trackInterval(() => {
    const now = clock.now();
    if (now.getUTCHours() >= 9 && now.getUTCHours() <= 20 && now.getUTCMinutes() < 5) {
      withJobLock("trial_engine", 30 * 60, processTrialExpiryJob).catch((err) => {
        log(`Trial engine lock error: ${err}`, "trial-engine");
      });
    }
  }, 5 * 60 * 1000);
}

// ── Yearly-plan pre-renewal notice (daily 10am UTC) ─────────────────────────
async function processAnnualRenewalNoticeJob() {
  try {
    const { runAnnualRenewalNotices } = await import("../services/annualRenewalNotice");
    const r = await runAnnualRenewalNotices();
    log(`Annual renewal notices: considered=${r.considered} sent=${r.sent} skipped=${r.skipped} failed=${r.failed}`, "annual-renewal");
    jobSupervisor.notifyResult("annual_renewal_notice", DAY_MS, r.failed === 0, undefined, r.failed ? `${r.failed} notice(s) not sent` : undefined);
  } catch (err) {
    log(`Annual renewal notice error: ${err}`, "annual-renewal");
    jobSupervisor.notifyResult("annual_renewal_notice", DAY_MS, false, undefined, String(err));
  }
}

function startAnnualRenewalNoticeJob() {
  log("Starting annual renewal notice job (daily at 10am UTC)", "annual-renewal");
  trackInterval(() => {
    const now = clock.now();
    if (now.getUTCHours() === 10 && now.getUTCMinutes() < 5) {
      withJobLock("annual_renewal_notice", 23 * 60 * 60, processAnnualRenewalNoticeJob).catch((err) => {
        log(`Annual renewal notice lock error: ${err}`, "annual-renewal");
      });
    }
  }, 5 * 60 * 1000);
}
