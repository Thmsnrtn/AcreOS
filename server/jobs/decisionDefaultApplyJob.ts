/**
 * decision_default_apply — the founder's per-class "apply the recommendation
 * after N days if I haven't acted" (server/services/decisionDefaults.ts).
 *
 * Hourly. Every pass re-derives each class's eligibility (hard stops and
 * founder-tap-only classes can never apply, whatever the stored policy says), holds
 * instead of applying while the founder is away (founderAway.ts) unless the
 * founder marked the class OK while away, and applies only through the founder's own
 * approve path. With no class switched on — the default — a pass reads one
 * small table and returns.
 */
import { withJobLock, jobLog as log } from "../utils/jobRuntime";
import { runDecisionDefaultApply } from "../services/decisionDefaults";

const HOUR_MS = 60 * 60 * 1000;

export function startDecisionDefaultApplyJob(): void {
  import("./scheduler")
    .then(({ scheduleSelfRescheduling }) => {
      log("Decision default-apply registered (self-rescheduling, 1h)", "decisions");
      scheduleSelfRescheduling({
        name: "decision_default_apply",
        intervalMs: HOUR_MS,
        initialDelayMs: 7 * 60 * 1000,
        run: async () => {
          await withJobLock("decision_default_apply", 50 * 60, async () => {
            const r = await runDecisionDefaultApply();
            if (r.considered > 0) {
              log(
                `[decision-defaults] considered=${r.considered} applied=${r.applied} ` +
                  `notExecuted=${r.notExecuted} held=${r.held} skipped=${r.skipped} away=${r.away}`,
                "decisions",
              );
            }
          });
        },
      });
    })
    .catch((err) => {
      log(`Failed to register decision default-apply: ${err}`, "decisions");
    });
}
