/**
 * Stripe Connect endpoint assertion (every 6 hours) — P-14 B-6. A thin
 * scheduler over runConnectEndpointAssertion
 * (server/services/connectEndpointAssertion.ts): reads the live Stripe
 * webhook endpoints, compares them with what the code expects, and raises
 * through the alert spine on drift. Read-only; changes nothing in Stripe.
 *
 * Self-rescheduling and lock-guarded, like the other Connect sweeps.
 * Registered by startSubscriptionLifecycleJobs() — worker process only.
 */
import { withJobLock, jobLog as log } from "../utils/jobRuntime";
import { jobSupervisor } from "../services/jobSupervisor";

const INTERVAL_MS = 6 * 60 * 60 * 1000;
const LOCK_TTL_SECONDS = 5 * 60 * 60; // slightly under the interval

async function processConnectEndpointAssertion() {
  try {
    const { runConnectEndpointAssertion } = await import("../services/connectEndpointAssertion");
    const r = await runConnectEndpointAssertion();
    // Every outcome is logged, ok included: a clean pass after a drift is the
    // record that the alert cleared (B-6 proof), and silence is not evidence.
    log(`Connect endpoint assertion: ${r.status}${"reason" in r ? ` (${r.reason})` : ""}${r.status === "drift" ? ` drifts=${r.drifts.map((d) => d.kind).join(",")}` : ""}${r.status === "ok" ? ` checked=${r.checked}` : ""}${"cleared" in r ? ` cleared=${r.cleared}` : ""}`, "connect-endpoint-assertion");
    // A probe that could not look is not a healthy probe: unreadable and
    // unconfigured are reported as not-ok runs (three in a row raise the
    // supervisor's alert). Drift is the alert's job, not the job's failure.
    if (r.status === "unreadable" || r.status === "unconfigured") {
      jobSupervisor.notifyResult("connect_endpoint_assertion", INTERVAL_MS, false, undefined, `${r.status}: ${r.reason}`);
    } else {
      jobSupervisor.notifyResult("connect_endpoint_assertion", INTERVAL_MS, true);
    }
  } catch (err) {
    log(`Connect endpoint assertion error: ${err}`, "connect-endpoint-assertion");
    jobSupervisor.notifyResult("connect_endpoint_assertion", INTERVAL_MS, false, undefined, String(err));
  }
}

export function startConnectEndpointAssertionJob(): void {
  log("Starting Connect endpoint assertion (self-rescheduling, 6h)", "connect-endpoint-assertion");
  import("./scheduler").then(({ scheduleSelfRescheduling }) => {
    scheduleSelfRescheduling({
      name: "connect_endpoint_assertion",
      intervalMs: INTERVAL_MS,
      initialDelayMs: 10 * 60 * 1000,
      run: async () => {
        await withJobLock("connect_endpoint_assertion", LOCK_TTL_SECONDS, processConnectEndpointAssertion);
      },
    });
  });
}
