/**
 * A support remedy reports only the effect it had (2026-12-19).
 *
 * ── THE DEFECTS ─────────────────────────────────────────────────────────────
 * A read-only inventory of the support agent's "fix it" tools found seven that
 * told a paying customer something happened when it had not. Each is driven
 * here through the REAL `executeSupportTool` switch (and the real
 * `paxLearningService` behind two of them), with only the I/O edges stubbed,
 * so the assertions are about what the tool RETURNS, not what its source says:
 *
 *   apply_bulk_fix            refresh_sessions / reset_limits only logged a
 *                             line, resync_data ran a platform health check,
 *                             retry_failed_jobs called processJobs() — a no-op
 *                             under BullMQ — and every one counted as "fixed".
 *   fix_data_integrity_issue  orphaned_deals ran `SET property_id = NULL` on a
 *                             NOT NULL, RESTRICT-FK column and returned
 *                             fixed:true for 0 rows.
 *   unlock_stuck_jobs         flipped in-memory copies to "pending" (any org's);
 *                             now reads the queue itself (findStuckJobs) and
 *                             never gives an all-clear on a failed read
 *                             and said "They will be retried automatically".
 *   schedule_proactive_outreach  said outreach was "scheduled via email" — the
 *                             email branch was a comment.
 *   send_proactive_warning    said "warning sent to user"; it inserts one in-app
 *                             system_alerts row.
 *   apply_billing_fix (send_update_payment_link)  creates a portal link and
 *                             sends nothing, under a card titled as a send.
 *   PAX_SYSTEM_PROMPT         still advertised "Clear cached data", a tool
 *                             deleted 2026-08-20.
 *
 * ── RED ON THE ORIGINAL ─────────────────────────────────────────────────────
 * Each `it` was run against the pre-fix code (the fix reverted with `git stash`
 * on the touched server files) and went red; recorded in the next-moves entry
 * docs/company/next-moves/2026-12-19-support-remedy-honesty.md.
 *
 * ── THE OTHER DIRECTION ─────────────────────────────────────────────────────
 * A fix that made every remedy refuse would satisfy every "did not happen"
 * assertion while disabling the tools. So each tool also has a case where it
 * DOES have its effect and must still say so.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { systemAlerts, paxMemory } from "@shared/schema";

const H = vi.hoisted(() => {
  const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = [];
  const updates: Array<{ table: unknown; set: Record<string, unknown> }> = [];
  const executes: string[] = [];
  const state = { executeRows: [{ count: 0 }] as Array<Record<string, unknown>> };
  const sqlText = (q: any): string => {
    const chunks = q?.queryChunks ?? [];
    return chunks
      .map((c: any) => (typeof c === "string" ? c : Array.isArray(c?.value) ? c.value.join("") : "?"))
      .join("");
  };
  const db: any = {
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ table, values });
        const p: any = Promise.resolve(undefined);
        p.returning = async () => [{ id: 1, ...values }];
        return p;
      },
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => {
        updates.push({ table, set });
        return { where: async () => ({ rowCount: 0 }) };
      },
    }),
    execute: async (q: unknown) => {
      executes.push(sqlText(q));
      return { rows: state.executeRows, rowCount: 0 };
    },
    select: () => {
      const chain: any = {
        from: () => chain, where: () => chain, orderBy: () => chain, limit: async () => [],
        then: (r: (v: unknown[]) => unknown) => Promise.resolve([]).then(r),
      };
      return chain;
    },
  };
  return {
    db, inserts, updates, executes, state,
    jobQueue: {
      getJobsByStatus: vi.fn((_s: string) => [] as any[]),
      findStuckJobs: vi.fn(
        async (_o: number, _ms: number, _t?: string): Promise<{
          jobs: Array<{ type: string; startedAt: Date }>;
          source: "bullmq_active_set" | "single_process_queue";
          readOk: boolean;
        }> => ({ jobs: [], source: "bullmq_active_set", readOk: true }),
      ),
      retryFailedJobs: vi.fn((_t?: string, _o?: number, _m?: number): number | Promise<number> => 0),
      processJobs: vi.fn(async () => ({ processed: 0, failed: 0 })),
    },
    invalidateContextCache: vi.fn(),
    checkAll: vi.fn(async () => ({})),
    portalCreate: vi.fn(async () => ({ url: "https://billing.example/session" })),
  };
});

vi.mock("../../server/db", () => ({ db: H.db }));
vi.mock("../../server/storage", () => ({ storage: {}, db: H.db }));
vi.mock("../../server/middleware/roleScope", () => ({ userHasScope: vi.fn(async () => true) }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/paxReceipts", () => ({ recordPaxEffect: vi.fn(async () => ({ written: true })) }));
vi.mock("../../server/services/jobQueue", () => ({ jobQueueService: H.jobQueue }));
vi.mock("../../server/services/aiContextAggregator", () => ({
  getSystemContext: vi.fn(),
  formatContextForAI: vi.fn(),
  invalidateContextCache: H.invalidateContextCache,
}));
vi.mock("../../server/services/healthCheck", () => ({ healthCheckService: { checkAll: H.checkAll } }));
vi.mock("openai", () => ({ default: class {} }));
vi.mock("stripe", () => ({
  default: class {
    invoices = { pay: vi.fn(), voidInvoice: vi.fn(), retrieve: vi.fn() };
    customers = { update: vi.fn() };
    billingPortal = { sessions: { create: H.portalCreate } };
  },
}));
vi.mock("../../server/stripeClient", () => ({ subscriptionPeriodIso: vi.fn(), STRIPE_API_VERSION: "2024-06-20" }));
vi.mock("../../server/services/decisionsInbox", () => ({ decisionsInboxService: {} }));
vi.mock("../../server/services/data-source-broker.js", () => ({ dataSourceBroker: {} }));
vi.mock("../../server/services/propertyEnrichment.js", () => ({ propertyEnrichmentService: {} }));
vi.mock("../../server/services/complianceValidator", () => ({ validateCompliance: vi.fn() }));
vi.mock("../../server/services/aiSpendGuard", () => ({
  assertAiSpendAllowed: vi.fn(),
  recordExternalAiSpend: vi.fn(),
  meteredChatCompletion: vi.fn(),
}));

import { executeSupportTool, PAX_SYSTEM_PROMPT } from "../../server/ai/supportAgent";
import { paxLearningService } from "../../server/services/paxLearning";
import { summarizeAsk } from "../../server/services/paxAskSummary";

const org = { id: 7, name: "Test Org", ownerId: "u-owner", stripeCustomerId: "cus_1" } as any;

/** The human-approved replay, run by the owner: past the stance, ask and pause gates, onto the case. */
function run(tool: string, args: Record<string, unknown>) {
  return executeSupportTool(tool, args, org, undefined, { trustedApproval: true, userId: "u-owner" } as any);
}

/** Every word the customer's Pax would relay from a result. */
function words(r: { data?: unknown; error?: string }): string {
  return `${JSON.stringify(r.data ?? {})} ${r.error ?? ""}`;
}

beforeEach(() => {
  H.inserts.length = 0;
  H.updates.length = 0;
  H.executes.length = 0;
  H.state.executeRows = [{ count: 0 }];
  vi.clearAllMocks();
  H.jobQueue.getJobsByStatus.mockReturnValue([]);
  H.jobQueue.findStuckJobs.mockResolvedValue({ jobs: [], source: "bullmq_active_set", readOk: true });
  H.jobQueue.retryFailedJobs.mockReturnValue(0);
});

describe("apply_bulk_fix counts an org as fixed only when its fix changed something", () => {
  it("vacuity: the tool reaches applyBulkFix (clear_cache really clears)", async () => {
    const r = await run("apply_bulk_fix", { issue_type: "stale", fix_action: "clear_cache", affected_org_ids: [7] });
    expect(H.invalidateContextCache).toHaveBeenCalledWith(7);
    expect(r.success).toBe(true);
    expect(r.data.fixedCount).toBe(1);
  });

  it("an action with no real effect is never counted as fixed", async () => {
    for (const fix_action of ["refresh_sessions", "reset_limits", "resync_data", "no_such_fix"]) {
      const direct = await paxLearningService.applyBulkFix("stale", fix_action, [7]);
      expect(direct.fixedCount, `${fix_action} counted as fixed`).toBe(0);
      expect(direct.success, `${fix_action} reported success`).toBe(false);
      expect(direct.notAppliedOrgs).toEqual([7]);

      const r = await run("apply_bulk_fix", { issue_type: "stale", fix_action, affected_org_ids: [7] });
      expect(r.success, `${fix_action} tool reported success`).toBe(false);
      expect(words(r), fix_action).not.toMatch(/successfully applied/i);
    }
    // resync_data used to run the platform health check and call it a resync.
    expect(H.checkAll).not.toHaveBeenCalled();
  });

  it("retry_failed_jobs re-queues through the real queue API, never the BullMQ no-op", async () => {
    H.jobQueue.retryFailedJobs.mockReturnValue(3);
    const r = await run("apply_bulk_fix", { issue_type: "jobs", fix_action: "retry_failed_jobs", affected_org_ids: [7] });
    expect(H.jobQueue.retryFailedJobs).toHaveBeenCalledWith("all", 7);
    expect(H.jobQueue.processJobs).not.toHaveBeenCalled();
    expect(r.success).toBe(true);
    expect(r.data.outcomes[0].affected).toBe(3);
  });

  it("retry_failed_jobs counts what an async queue API resolves to (BullMQ failed-set read)", async () => {
    // #1501 makes retryFailedJobs resolve a Promise. A count read without
    // awaiting it would be a Promise object: never `> 0`, so every retry
    // would be reported as nothing to do.
    H.jobQueue.retryFailedJobs.mockImplementation(async () => 2);
    const r = await run("apply_bulk_fix", { issue_type: "jobs", fix_action: "retry_failed_jobs", affected_org_ids: [7] });
    expect(r.success).toBe(true);
    expect(r.data.outcomes[0].affected).toBe(2);
  });

  it("retry_failed_jobs with nothing to retry is not a fix", async () => {
    H.jobQueue.retryFailedJobs.mockReturnValue(0);
    const r = await run("apply_bulk_fix", { issue_type: "jobs", fix_action: "retry_failed_jobs", affected_org_ids: [7] });
    expect(r.success).toBe(false);
    expect(r.data.fixedCount).toBe(0);
  });

  it("reports no notification count — nothing notifies anyone", async () => {
    const r = await run("apply_bulk_fix", { issue_type: "stale", fix_action: "clear_cache", affected_org_ids: [7] });
    expect(r.data).not.toHaveProperty("notifications");
  });
});

describe("fix_data_integrity_issue reports the rows it really changed", () => {
  it("never writes the impossible NULL into deals.property_id", async () => {
    await run("fix_data_integrity_issue", { issue_type: "orphaned_deals" });
    expect(H.executes.length, "vacuity: the check ran a query").toBeGreaterThan(0);
    for (const q of H.executes) expect(q).not.toMatch(/\bUPDATE\b|SET\s+property_id\s*=\s*NULL/i);
  });

  it("with nothing to fix, says so and does not claim a fix", async () => {
    H.state.executeRows = [{ count: 0 }];
    const r = await run("fix_data_integrity_issue", { issue_type: "orphaned_deals" });
    expect(r.data.fixed).toBe(false);
    expect(r.data.affectedRecords).toBe(0);
    expect(r.data.nothingToFix).toBe(true);
    expect(r.data.details).toMatch(/nothing to fix/i);
  });

  it("with rows found, reports the real count and that none was changed", async () => {
    H.state.executeRows = [{ count: "4" }];
    const r = await run("fix_data_integrity_issue", { issue_type: "orphaned_deals" });
    expect(r.success).toBe(false);
    expect(r.data.fixed).toBe(false);
    expect(r.data.found).toBe(4);
    expect(r.data.affectedRecords).toBe(0);
    expect(words(r)).toMatch(/none was changed/i);
  });

  it("an issue type it does not check is refused, not reported as clean", async () => {
    const r = await run("fix_data_integrity_issue", { issue_type: "duplicate_leads" });
    expect(r.success).toBe(false);
    expect(words(r)).not.toMatch(/nothing to fix/i);
  });
});

describe("unlock_stuck_jobs does not claim a retry that nothing performs", () => {
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const stuck = (type = "email") => ({ type, startedAt: old });

  it("asks the queue itself for THIS account's jobs, with the threshold in ms", async () => {
    await run("unlock_stuck_jobs", { job_type: "email", older_than_minutes: 45 });
    expect(H.jobQueue.findStuckJobs).toHaveBeenCalledWith(7, 45 * 60 * 1000, "email");
    // The process-local cache is not the source any more.
    expect(H.jobQueue.getJobsByStatus).not.toHaveBeenCalled();
  });

  it("finds this account's stuck job, restarts nothing, and says so", async () => {
    H.jobQueue.findStuckJobs.mockResolvedValue({ jobs: [stuck()], source: "bullmq_active_set", readOk: true });
    const r = await run("unlock_stuck_jobs", { job_type: "email", older_than_minutes: 30 });
    expect(words(r)).not.toMatch(/retried automatically/i);
    expect(r.success).toBe(false);
    expect(r.data.totalStuck).toBe(1);
    expect(r.data.restarted).toBe(0);
    expect(r.data.oldestStartedAt).toBe(old.toISOString());
    expect(H.jobQueue.retryFailedJobs).not.toHaveBeenCalled();
    expect(H.jobQueue.processJobs).not.toHaveBeenCalled();
  });

  it("records no unlock that did not happen", async () => {
    H.jobQueue.findStuckJobs.mockResolvedValue({ jobs: [stuck()], source: "bullmq_active_set", readOk: true });
    await run("unlock_stuck_jobs", { job_type: "all" });
    expect(H.inserts.some((i) => i.values?.action === "stuck_jobs_unlocked")).toBe(false);
  });

  it("nothing stuck is an all-clear only when the queue was read", async () => {
    const r = await run("unlock_stuck_jobs", { job_type: "email" });
    expect(r.success).toBe(true);
    expect(r.data.totalStuck).toBe(0);
    expect(r.data.source).toBe("bullmq_active_set");
  });

  it("a queue that could not be read is a failure, never 'nothing stuck'", async () => {
    H.jobQueue.findStuckJobs.mockResolvedValue({ jobs: [], source: "bullmq_active_set", readOk: false });
    const r = await run("unlock_stuck_jobs", { job_type: "all" });
    expect(r.success).toBe(false);
    expect(words(r)).not.toMatch(/no background jobs/i);
    expect(words(r)).not.toMatch(/no stuck jobs/i);
    expect(words(r)).toMatch(/could not be read/i);
  });
});

describe("outreach and warnings say they were posted in-app — the only real effect", () => {
  it("schedule_proactive_outreach never reports email as a channel", async () => {
    const r = await run("schedule_proactive_outreach", {
      outreach_type: "both", subject: "Heads up", message: "m", urgency: "medium", issue_type: "x",
    });
    expect(r.success).toBe(true);
    expect(r.data.channels).toEqual(["in_app_notification"]);
    expect(r.data.emailSent).toBe(false);
    expect(words(r)).not.toMatch(/scheduled via email|via email and/i);
    expect(H.inserts.filter((i) => i.table === systemAlerts)).toHaveLength(1);
  });

  it("email alone is refused and writes nothing", async () => {
    const r = await run("schedule_proactive_outreach", {
      outreach_type: "email", subject: "Heads up", message: "m", urgency: "low",
    });
    expect(r.success).toBe(false);
    expect(words(r)).toMatch(/no email was sent/i);
    expect(H.inserts).toHaveLength(0);
  });

  it("send_proactive_warning says posted in-app, not sent to the user", async () => {
    const r = await run("send_proactive_warning", {
      warning_type: "quota_approaching", severity: "warning", message: "m", recommended_action: "a",
    });
    expect(r.success).toBe(true);
    expect(r.data.postedInApp).toBe(true);
    expect(r.data).not.toHaveProperty("warningSent");
    expect(words(r)).not.toMatch(/sent to user/i);
    expect(words(r)).toMatch(/posted in the app/i);
    expect(H.inserts.filter((i) => i.table === systemAlerts)).toHaveLength(1);
    const memory = H.inserts.find((i) => i.table === paxMemory);
    expect(JSON.stringify(memory?.values)).not.toMatch(/Sent proactive warning/);
  });
});

describe("send_update_payment_link says the link was created, not sent", () => {
  it("the result and the ask card do not claim a send", async () => {
    const r = await run("apply_billing_fix", { fix_type: "send_update_payment_link", reason: "card expired" });
    expect(H.portalCreate).toHaveBeenCalledTimes(1);
    expect(r.success).toBe(true);
    expect(r.data.portalUrl).toBe("https://billing.example/session");
    expect(r.data.sent).toBe(false);
    expect(r.data.message).toMatch(/not emailed or texted/i);
    const card = summarizeAsk({
      id: 1, toolName: "apply_billing_fix", args: { fix_type: "send_update_payment_link", reason: "r" },
      status: "pending", expiresAt: null,
    });
    expect(card.verb).not.toMatch(/\bsend\b/i);
    expect(card.verb).toMatch(/link/i);
  });
});

describe("the support prompt advertises no capability it lacks", () => {
  it("no cache-clearing claim survives the deleted clear_org_cache tool", () => {
    expect(PAX_SYSTEM_PROMPT.length, "vacuity: the prompt was read").toBeGreaterThan(1000);
    expect(PAX_SYSTEM_PROMPT).not.toMatch(/clear(?:ing)?\s+cache|cache(?:d)?\s+(?:data|clearing)|clear caches/i);
    expect(PAX_SYSTEM_PROMPT).not.toMatch(/clear_org_cache/);
  });
});
