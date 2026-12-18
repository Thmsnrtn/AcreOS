/**
 * S5 defect intake — the job end to end against an in-memory inbox, the SQL
 * its readers hand Drizzle, and the inbox writes it relies on.
 *
 *  1. runDefectIntake over two runs: the first files ONE card per recurring
 *     fingerprint, the second refreshes it instead of filing again; once the
 *     founder answers, only a NEW recurrence files, linked to the old card.
 *  2. The readers really select failure rows (status filters, the window,
 *     count_5xx > 0) — rendered through the pg dialect, not read as source.
 *  3. decisionsInboxService: the filed card keeps actionPayload null and its
 *     identity (subject, options) whatever context is passed; the refresh is
 *     pinned to the null lane and to OPEN cards.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const h = vi.hoisted(() => ({
  selects: [] as Array<{ table: unknown; where: unknown; limit: number | null }>,
  selectRows: [] as unknown[][],
  findFirstWhere: null as unknown,
  inserted: [] as Array<Record<string, any>>,
  updateSet: null as Record<string, any> | null,
  updateWhere: null as unknown,
  updateReturns: [] as Array<{ id: number }>,
  throttleInputs: [] as unknown[],
  throttleAllow: true,
}));

vi.mock("../../server/utils/logger", async () => {
  // The real redactor is what the job ships with; keep it, silence the sink.
  const actual = await vi.importActual<typeof import("../../server/utils/logger")>("../../server/utils/logger");
  return { ...actual, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } };
});

vi.mock("../../server/services/founderInterruptArbiter", () => ({
  arbitrateFounderInterrupt: vi.fn(async () => ({ outcome: "deliver", deferUntil: null })),
  recordDeferredInterrupt: vi.fn(async () => null),
}));
vi.mock("../../server/services/agentActionExecutors", () => ({ executeAction: vi.fn(), hasExecutor: vi.fn(() => false) }));
vi.mock("../../server/services/customerSupportAutoResolver", () => ({ customerSupportAutoResolver: { attemptResolution: vi.fn() } }));
vi.mock("../../server/utils/openaiClient", () => ({ requireOpenAIClient: vi.fn() }));
vi.mock("../../server/services/decisionsInboxThrottle", () => ({
  raiseIfAllowed: vi.fn(async (input: unknown, insertFn: () => Promise<unknown>) => {
    h.throttleInputs.push(input);
    if (!h.throttleAllow) return { verdict: { allow: false, reason: "suppressed_daily_cap" }, inserted: false };
    const result = await insertFn();
    return { verdict: { allow: true, reason: "new_subject" }, inserted: true, result };
  }),
}));

vi.mock("../../server/db", () => {
  const select = () => {
    const rec: { table: unknown; where: unknown; limit: number | null } = { table: null, where: null, limit: null };
    h.selects.push(rec);
    const chain: any = {
      from: (t: unknown) => { rec.table = t; return chain; },
      where: (w: unknown) => { rec.where = w; return chain; },
      orderBy: () => chain,
      limit: async (n: number) => { rec.limit = n; return h.selectRows.shift() ?? []; },
    };
    return chain;
  };
  const db = {
    select,
    query: {
      decisionsInboxItems: { findFirst: vi.fn(async (args: any) => { h.findFirstWhere = args?.where ?? null; return null; }) },
    },
    insert: () => ({
      values: (row: Record<string, any>) => {
        h.inserted.push(row);
        return { returning: () => Promise.resolve([{ id: 500 + h.inserted.length, ...row }]) };
      },
    }),
    update: () => ({
      set: (s: Record<string, any>) => {
        h.updateSet = s;
        return { where: (w: unknown) => { h.updateWhere = w; return { returning: async () => h.updateReturns }; } };
      },
    }),
  };
  return { db };
});
vi.mock("../../server/utils/orgScopedDb", async () => {
  const { db } = await import("../../server/db");
  return { unscopedForPlatformOps: vi.fn(() => db) };
});

import { apiTelemetrySamples, decisionsInboxItems, jobHealthLogs, jobRuns } from "@shared/schema";
import { DEFECT_INTAKE_ITEM_TYPE, type DefectIntakeCard, type PriorIntakeCard } from "../../shared/decisions/defectIntake";
import { runDefectIntake, type DefectSignals, type FileOutcome } from "../../server/jobs/defectIntakeJob";
import { JOB_ROSTER } from "../../server/jobs/jobRegistry";
import { decisionsInboxService } from "../../server/services/decisionsInbox";

const dialect = new PgDialect();
const render = (w: unknown) => dialect.sqlToQuery(w as SQL);
const NOW = new Date("2026-12-18T12:00:00.000Z");
const H = 60 * 60 * 1000;
const ago = (hours: number, from = NOW) => new Date(from.getTime() - hours * H);

beforeEach(() => {
  h.selects = [];
  h.selectRows = [];
  h.inserted = [];
  h.findFirstWhere = null;
  h.updateSet = null;
  h.updateWhere = null;
  h.updateReturns = [];
  h.throttleInputs = [];
  h.throttleAllow = true;
});

/** An in-memory stand-in for the decisions inbox, shaped like the real rows. */
function memoryInbox() {
  const rows: Array<{ id: number; status: string; closedAt: Date | null; card: DefectIntakeCard }> = [];
  return {
    rows,
    readPriorCards: async (): Promise<PriorIntakeCard[]> =>
      rows.map((r) => ({
        itemId: r.id,
        fingerprint: r.card.evidence.fingerprint,
        status: r.status,
        closedAt: r.closedAt,
        lastSeenAt: new Date(r.card.evidence.lastSeenAt),
        count: r.card.evidence.count,
        previousItemId: r.card.evidence.previousItemId,
      })),
    fileCard: async (card: DefectIntakeCard): Promise<FileOutcome> => {
      const open = rows.find((r) => r.card.subject === card.subject && (r.status === "pending" || r.status === "deferred"));
      if (open) return { outcome: "already_open", itemId: open.id };
      rows.push({ id: rows.length + 1, status: "pending", closedAt: null, card });
      return { outcome: "created", itemId: rows.length };
    },
    refreshCard: async (itemId: number, card: DefectIntakeCard) => {
      const r = rows.find((x) => x.id === itemId && (x.status === "pending" || x.status === "deferred"));
      if (!r) return false;
      r.card = card;
      return true;
    },
  };
}

const roster = () => JOB_ROSTER.map((e) => e.name);
const job = roster()[0];

function signals(jobFailureHoursAgo: number[], now = NOW): DefectSignals {
  return {
    jobFailures: jobFailureHoursAgo.map((x) => ({ source: "job_health_logs" as const, jobName: job, at: ago(x, now), errorMessage: "timeout talking to provider" })),
    route5xx: [],
    cappedSources: [],
  };
}

describe("runDefectIntake — one card per recurring failure, across runs", () => {
  it("files once, refreshes on the next run, and files fresh (linked) only after an answer", async () => {
    const inbox = memoryInbox();
    const deps = { ...inbox, knownJobNames: roster };

    // Run 1: three failures → one card.
    const r1 = await runDefectIntake({ now: NOW, deps: { ...deps, readSignals: async () => signals([1, 2, 3]) } });
    expect(r1.filed).toBe(1);
    expect(inbox.rows).toHaveLength(1);
    expect(inbox.rows[0].card.evidence.count).toBe(3);

    // Run 2 (an hour later): a fourth failure → the SAME card is refreshed.
    const t2 = new Date(NOW.getTime() + H);
    const r2 = await runDefectIntake({ now: t2, deps: { ...deps, readSignals: async () => signals([0.5, 2, 3, 4], t2) } });
    expect(r2).toMatchObject({ filed: 0, refreshed: 1 });
    expect(inbox.rows).toHaveLength(1);
    expect(inbox.rows[0].card.evidence.count).toBe(4);

    // Run 3: nothing new → nothing written.
    const r3 = await runDefectIntake({ now: t2, deps: { ...deps, readSignals: async () => signals([0.5, 2, 3, 4], t2) } });
    expect(r3).toMatchObject({ filed: 0, refreshed: 0 });

    // The founder answers. The same old failures do not re-file it.
    inbox.rows[0].status = "approved";
    inbox.rows[0].closedAt = t2;
    const r4 = await runDefectIntake({ now: t2, deps: { ...deps, readSignals: async () => signals([0.5, 2, 3, 4], t2) } });
    expect(r4.filed).toBe(0);
    expect(inbox.rows).toHaveLength(1);

    // Three NEW failures after the answer → a fresh card linked to #1.
    const t3 = new Date(t2.getTime() + 5 * H);
    const r5 = await runDefectIntake({ now: t3, deps: { ...deps, readSignals: async () => signals([1, 2, 3, 6], t3) } });
    expect(r5.filed).toBe(1);
    expect(inbox.rows).toHaveLength(2);
    expect(inbox.rows[1].card.evidence.previousItemId).toBe(1);
    expect(inbox.rows[1].card.evidence.count).toBe(3);
  });

  it("counts non-roster failure rows separately and never files them", async () => {
    const inbox = memoryInbox();
    const r = await runDefectIntake({
      now: NOW,
      deps: {
        ...inbox,
        knownJobNames: roster,
        readSignals: async () => ({
          jobFailures: [1, 2, 3, 4].map((x) => ({ source: "job_health_logs" as const, jobName: "ops_probe:stripe", at: ago(x), errorMessage: "down" })),
          route5xx: [],
          cappedSources: [],
        }),
      },
    });
    expect(r).toMatchObject({ filed: 0, nonJobFailureRows: 4 });
    expect(inbox.rows).toHaveLength(0);
  });

  it("the real filer goes through the inbox throttle; a held-back card is counted, not filed", async () => {
    const sig = async () => signals([1, 2, 3]);
    const base = { readPriorCards: async () => [], refreshCard: async () => false, knownJobNames: roster, readSignals: sig };

    h.throttleAllow = false;
    const held = await runDefectIntake({ now: NOW, deps: base });
    expect(held).toMatchObject({ filed: 0, throttled: 1 });
    expect(h.inserted).toHaveLength(0);
    expect(h.throttleInputs[0]).toMatchObject({ producer: "defect_intake", subjectKey: `job_failure:${job}`, conditionKey: "first", class: "standard" });

    h.throttleAllow = true;
    const ok = await runDefectIntake({ now: NOW, deps: base });
    expect(ok).toMatchObject({ filed: 1, throttled: 0 });
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0].itemType).toBe(DEFECT_INTAKE_ITEM_TYPE);
    expect(h.inserted[0].actionPayload).toBeNull();
    expect(h.inserted[0].contextBundle.defectIntake.fingerprint).toBe(`job_failure:${job}`);
  });

  it("a recurrence after an answer is a CHANGED throttle condition, so it may file; the subject stays the fingerprint", async () => {
    await runDefectIntake({
      now: NOW,
      deps: {
        readPriorCards: async () => [{ itemId: 5, fingerprint: `job_failure:${job}`, status: "approved", closedAt: ago(10), lastSeenAt: ago(11), count: 3, previousItemId: null }],
        refreshCard: async () => false,
        knownJobNames: roster,
        readSignals: async () => signals([1, 2, 3]),
      },
    });
    expect(h.throttleInputs).toHaveLength(1);
    expect(h.throttleInputs[0]).toMatchObject({ subjectKey: `job_failure:${job}`, conditionKey: "after:5" });
    expect(h.inserted[0].contextBundle.defectIntake.previousItemId).toBe(5);
  });

  it("secrets and personal data in recorded error text never reach the filed row (the job's real redactor)", async () => {
    const leaky = "insert failed for jane.doe@example.com with sk_live_abcdefghijklmnop and Bearer abcdefghijklmnopqrstuvwxyz0123";
    await runDefectIntake({
      now: NOW,
      deps: {
        readPriorCards: async () => [],
        refreshCard: async () => false,
        knownJobNames: roster,
        readSignals: async () => ({
          jobFailures: [1, 2, 3].map((x) => ({ source: "job_health_logs" as const, jobName: job, at: ago(x), errorMessage: leaky })),
          route5xx: [],
          cappedSources: [],
        }),
      },
    });
    const row = JSON.stringify(h.inserted[0]);
    expect(row).toContain("insert failed for");
    for (const leak of ["jane.doe@example.com", "sk_live_abcdefghijklmnop", "abcdefghijklmnopqrstuvwxyz0123"]) expect(row).not.toContain(leak);
  });

  it("new cards file worst-first, so a daily cap admits the most frequent failures", async () => {
    const filed: string[] = [];
    await runDefectIntake({
      now: NOW,
      deps: {
        readPriorCards: async () => [],
        refreshCard: async () => false,
        knownJobNames: roster,
        fileCard: async (c) => { filed.push(c.evidence.subject); return { outcome: "created", itemId: 1 }; },
        readSignals: async () => ({
          jobFailures: [
            ...[1, 2, 3].map((x) => ({ source: "job_health_logs" as const, jobName: roster()[0], at: ago(x), errorMessage: null })),
            ...[1, 2, 3, 4, 5, 6].map((x) => ({ source: "job_health_logs" as const, jobName: roster()[1], at: ago(x), errorMessage: null })),
          ],
          route5xx: [],
          cappedSources: [],
        }),
      },
    });
    expect(filed).toEqual([roster()[1], roster()[0]]);
  });

  it("a write failure is counted and logged, never thrown, and the other cards still file", async () => {
    const inbox = memoryInbox();
    let calls = 0;
    const r = await runDefectIntake({
      now: NOW,
      deps: {
        ...inbox,
        knownJobNames: roster,
        fileCard: async (card) => {
          calls += 1;
          if (calls === 1) throw new Error("db down");
          return inbox.fileCard(card);
        },
        readSignals: async () => ({
          jobFailures: [],
          route5xx: ["GET /api/a", "GET /api/b"].flatMap((route) => [1, 3].map((x) => ({ route, windowStart: ago(x + 0.25), windowEnd: ago(x), count5xx: 3, totalRequests: 9 }))),
          cappedSources: [],
        }),
      },
    });
    expect(r).toMatchObject({ filed: 1, failed: 1 });
  });
});

describe("the readers select failure rows, not all rows (run through runDefectIntake's default readers)", () => {
  it("failed/timeout job rows, failure/timeout runs, 5xx-bearing route windows, inside the window; prior cards from the founder-global lane", async () => {
    // Select order is the call order: job_health_logs, job_runs, api_telemetry_samples, then prior cards.
    h.selectRows = [
      [1, 2].map((x) => ({ jobName: job, at: ago(x), errorMessage: "e" })),
      [{ jobName: job, at: ago(3), errorMessage: "e" }],
      [],
      [
        { id: 4, status: "approved", resolvedAt: ago(50), updatedAt: ago(50), contextBundle: { defectIntake: { fingerprint: "job_failure:other", lastSeenAt: ago(60).toISOString(), count: 3, previousItemId: 2 } } },
        { id: 3, status: "pending", resolvedAt: null, updatedAt: ago(1), contextBundle: { unrelated: true } },
      ],
    ];
    const filed: string[] = [];
    const r = await runDefectIntake({
      now: NOW,
      deps: { knownJobNames: roster, refreshCard: async () => false, fileCard: async (c) => { filed.push(c.evidence.fingerprint); return { outcome: "created", itemId: 1 }; } },
    });
    expect(h.selects.map((x) => x.table)).toEqual([jobHealthLogs, jobRuns, apiTelemetrySamples, decisionsInboxItems]);
    const [health, runs, routes, cards] = h.selects.map((x) => render(x.where));
    expect(health.sql).toMatch(/"job_health_logs"\."run_started_at" >= \$1/);
    expect(health.sql).toMatch(/"job_health_logs"\."status" in \(\$2, \$3\)/);
    expect(health.params.slice(1)).toEqual(["failed", "timeout"]);
    expect(runs.sql).toMatch(/"job_runs"\."status" in \(\$2, \$3\)/);
    expect(runs.params.slice(1)).toEqual(["failure", "timeout"]);
    expect(routes.sql).toMatch(/"api_telemetry_samples"\."count_5xx" > \$2/);
    expect(routes.params[1]).toBe(0);
    for (const q of [health, runs, routes]) expect(new Date(q.params[0] as string | Date).toISOString()).toBe(ago(72).toISOString());
    for (const x of h.selects) expect(x.limit).toBeGreaterThan(0);
    expect(cards.sql).toMatch(/"organization_id" is null/);
    expect(cards.params).toContain(DEFECT_INTAKE_ITEM_TYPE);
    // Both job tables fed the same fingerprint: 2 + 1 rows read, max(2, 1) = 2 < 3 → nothing filed.
    expect(filed).toEqual([]);
    expect(r.filed).toBe(0);
  });

  it("three job_health_logs failures read by the default reader file one card", async () => {
    h.selectRows = [[1, 2, 3].map((x) => ({ jobName: job, at: ago(x), errorMessage: "e" })), [], [], []];
    const filed: string[] = [];
    await runDefectIntake({
      now: NOW,
      deps: { knownJobNames: roster, refreshCard: async () => false, fileCard: async (c) => { filed.push(c.evidence.fingerprint); return { outcome: "created", itemId: 1 }; } },
    });
    expect(filed).toEqual([`job_failure:${job}`]);
  });
});

describe("decisions inbox writes used by the intake", () => {
  it("createDirectDecisionCard stores the evidence, keeps actionPayload null, and context cannot override identity", async () => {
    await decisionsInboxService.createDirectDecisionCard({
      itemType: DEFECT_INTAKE_ITEM_TYPE,
      riskLevel: "medium",
      urgencyScore: 55,
      sophieAnalysis: "Observed, not diagnosed",
      recommendedAction: "Read the evidence",
      recommendedActionLabel: "Review failure",
      subject: "Recurring production failure: scheduled job x",
      options: [{ key: "seen", label: "Seen" }],
      context: { defectIntake: { fingerprint: "job_failure:x" }, directCardSubject: "HIJACK", options: [{ key: "run", label: "Run", action: { do: 1 } }] },
    });
    expect(h.inserted).toHaveLength(1);
    const row = h.inserted[0];
    expect(row.actionPayload).toBeNull();
    expect(row.organizationId).toBeNull();
    expect(row.contextBundle.defectIntake).toEqual({ fingerprint: "job_failure:x" });
    expect(row.contextBundle.directCardSubject).toBe("Recurring production failure: scheduled job x");
    expect(row.contextBundle.options).toEqual([{ key: "seen", label: "Seen" }]);
    expect(row.ownerAgentCodename).toBe("sentinel_devops");
  });

  it("refreshOpenDirectCard touches only an OPEN founder-global card and cannot rewrite its identity", async () => {
    h.updateReturns = [{ id: 9 }];
    const ok = await decisionsInboxService.refreshOpenDirectCard(9, {
      sophieAnalysis: "new text",
      context: { defectIntake: { count: 4 }, directCardSubject: "HIJACK", options: [] },
    });
    expect(ok).toBe(true);
    const q = render(h.updateWhere);
    expect(q.sql).toMatch(/"organization_id" is null/);
    expect(q.sql).toMatch(/"status" = \$\d+ or "decisions_inbox_items"\."status" = \$\d+/);
    expect(q.params).toEqual(expect.arrayContaining([9, "pending", "deferred"]));
    expect(h.updateSet!.sophieAnalysis).toBe("new text");
    expect(h.updateSet!.status).toBeUndefined();
    expect(h.updateSet!.actionPayload).toBeUndefined();
    const merged = dialect.sqlToQuery(h.updateSet!.contextBundle as SQL);
    const json = merged.params.find((p) => typeof p === "string" && p.startsWith("{")) as string;
    expect(JSON.parse(json)).toEqual({ defectIntake: { count: 4 } });

    h.updateReturns = [];
    expect(await decisionsInboxService.refreshOpenDirectCard(9, { sophieAnalysis: "x", context: {} })).toBe(false);
  });
});
