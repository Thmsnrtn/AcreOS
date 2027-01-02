/**
 * Finishes buyer blasts a restart cut off (every 5 minutes). A blast is sent by
 * the request that made it; when that server goes away, the buyers it hadn't
 * reached were never emailed and the blast read "queued" for good. A thin
 * scheduler over finishCutOffBlasts (services/wholesale/buyerBlastSend.ts).
 * Registered by startSubscriptionLifecycleJobs() — worker process only.
 */
import { withJobLock, jobLog as log } from "../utils/jobRuntime";
import { jobSupervisor } from "../services/jobSupervisor";

const FIVE_MINUTES = 5 * 60 * 1000;
const LOCK_TTL_SECONDS = 4 * 60 + 30; // slightly under the interval

async function processBuyerBlastFinisher() {
  try {
    const { finishCutOffBlasts } = await import("../services/wholesale/buyerBlastSend");
    const r = await finishCutOffBlasts();
    if (r.finished || r.closed) log(`Buyer blasts: finished=${r.finished}, closed=${r.closed}`, "buyer-blasts");
    jobSupervisor.notifyResult("buyer_blast_finisher", FIVE_MINUTES, true);
  } catch (err) {
    log(`Buyer blast finisher error: ${err}`, "buyer-blasts");
    jobSupervisor.notifyResult("buyer_blast_finisher", FIVE_MINUTES, false, undefined, String(err));
  }
}

export function startBuyerBlastFinisherJob(): void {
  log("Starting buyer blast finisher (self-rescheduling, 5m)", "buyer-blasts");
  import("./scheduler").then(({ scheduleSelfRescheduling }) => {
    scheduleSelfRescheduling({
      name: "buyer_blast_finisher",
      intervalMs: FIVE_MINUTES,
      initialDelayMs: 90_000,
      run: async () => {
        await withJobLock("buyer_blast_finisher", LOCK_TTL_SECONDS, processBuyerBlastFinisher);
      },
    });
  });
}
