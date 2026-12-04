/**
 * Clerk domain probe (every 6 hours) — P-14 B-5. A thin scheduler over
 * runClerkDomainProbe (server/services/clerkDomainProbe.ts): reads the Clerk
 * domain configuration, compares it with what the /__clerk proxy presents and
 * relays to, and raises a WARNING through the alert spine on drift. Read-only;
 * changes nothing in Clerk.
 *
 * Self-rescheduling and lock-guarded, like the other standing sweeps.
 * Registered by startSubscriptionLifecycleJobs() — worker process only.
 */
import { withJobLock, jobLog as log } from "../utils/jobRuntime";
import { jobSupervisor } from "../services/jobSupervisor";

const INTERVAL_MS = 6 * 60 * 60 * 1000;
const LOCK_TTL_SECONDS = 5 * 60 * 60; // slightly under the interval

async function processClerkDomainProbe() {
  try {
    const { runClerkDomainProbe } = await import("../services/clerkDomainProbe");
    const r = await runClerkDomainProbe();
    if (r.status !== "ok") {
      log(`Clerk domain probe: ${r.status}${"reason" in r ? ` (${r.reason})` : ""}${r.status === "drift" ? ` drifts=${r.drifts.map((d) => d.kind).join(",")}` : ""}`, "clerk-domain-probe");
    }
    // An unreadable Clerk or a non-live instance is not this job failing.
    jobSupervisor.notifyResult("clerk_domain_probe", INTERVAL_MS, true);
  } catch (err) {
    log(`Clerk domain probe error: ${err}`, "clerk-domain-probe");
    jobSupervisor.notifyResult("clerk_domain_probe", INTERVAL_MS, false, undefined, String(err));
  }
}

export function startClerkDomainProbeJob(): void {
  log("Starting Clerk domain probe (self-rescheduling, 6h)", "clerk-domain-probe");
  import("./scheduler").then(({ scheduleSelfRescheduling }) => {
    scheduleSelfRescheduling({
      name: "clerk_domain_probe",
      intervalMs: INTERVAL_MS,
      initialDelayMs: 15 * 60 * 1000,
      run: async () => {
        await withJobLock("clerk_domain_probe", LOCK_TTL_SECONDS, processClerkDomainProbe);
      },
    });
  });
}
