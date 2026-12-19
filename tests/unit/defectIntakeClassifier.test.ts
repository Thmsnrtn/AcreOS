/**
 * S5 defect intake — the pure planner (shared/decisions/defectIntake.ts).
 *
 * Pins: fingerprint stability, the recurrence thresholds, one card per
 * fingerprint (refresh, never duplicate), the closed-card rule (never reopen;
 * only post-answer failures count; the new card links back), redaction of
 * the evidence through the job's REAL redactor, and that a card can never
 * carry an executable recommendation or a diagnosis it did not make.
 */
import { describe, expect, it } from "vitest";

import {
  DEFECT_INTAKE_ITEM_TYPE,
  DEFECT_INTAKE_WINDOW_MS,
  fingerprintOf,
  planDefectIntake,
  type DefectIntakeAction,
  type JobFailureRecord,
  type PlanInput,
  type PriorIntakeCard,
  type Route5xxRecord,
} from "../../shared/decisions/defectIntake";
import { redactPII } from "../../server/utils/logger";
import { redactCredentials } from "../../server/utils/redactCredentials";

/** The same composition the job passes (defectIntakeJob.ts redactFailureText; pinned end to end in defectIntakeJob.test.ts). */
const redactFailureText = (t: string) => redactCredentials(redactPII(t));

/** The planner's pinned thresholds, restated here so a change to them is a visible test edit. */
const JOB_FAILURE_THRESHOLD = 3;
const ROUTE_5XX_THRESHOLD = 5;
const ROUTE_5XX_MIN_WINDOWS = 2;
const SAMPLE_ERROR_MAX_CHARS = 300;

const NOW = new Date("2026-12-18T12:00:00.000Z");
const H = 60 * 60 * 1000;
const ago = (hours: number) => new Date(NOW.getTime() - hours * H);

const ROSTER = ["lead_nurturing", "refund_sla_sweep", "job_deadman_monitor"];

function fail(jobName: string, hoursAgo: number, errorMessage: string | null = "boom", source: JobFailureRecord["source"] = "job_health_logs"): JobFailureRecord {
  return { source, jobName, at: ago(hoursAgo), errorMessage };
}

function route(r: string, hoursAgo: number, count5xx: number, totalRequests = 100): Route5xxRecord {
  return { route: r, windowStart: ago(hoursAgo + 0.25), windowEnd: ago(hoursAgo), count5xx, totalRequests };
}

function plan(over: Partial<PlanInput>): DefectIntakeAction[] {
  return planDefectIntake({
    jobFailures: [],
    route5xx: [],
    priorCards: [],
    now: NOW,
    redact: redactFailureText,
    knownJobNames: ROSTER,
    ...over,
  });
}

function prior(over: Partial<PriorIntakeCard> & Pick<PriorIntakeCard, "itemId" | "fingerprint" | "status">): PriorIntakeCard {
  return { closedAt: null, lastSeenAt: null, count: null, previousItemId: null, ...over };
}

describe("fingerprint", () => {
  it("is kind + subject only, stable across runs whatever the count, time or error", () => {
    const a = plan({ jobFailures: [fail("lead_nurturing", 1, "x"), fail("lead_nurturing", 2, "y"), fail("lead_nurturing", 3, "z")] });
    const b = plan({ jobFailures: [fail("lead_nurturing", 5, "other"), fail("lead_nurturing", 6), fail("lead_nurturing", 7), fail("lead_nurturing", 8)] });
    expect(a[0].card.evidence.fingerprint).toBe("job_failure:lead_nurturing");
    expect(b[0].card.evidence.fingerprint).toBe(a[0].card.evidence.fingerprint);
    expect(a[0].card.subject).toBe(b[0].card.subject);
  });

  it("normalises whitespace and separates kinds", () => {
    expect(fingerprintOf("route_5xx", "  GET   /api/leads/:id ")).toBe("route_5xx:GET /api/leads/:id");
    expect(fingerprintOf("job_failure", "x")).not.toBe(fingerprintOf("route_5xx", "x"));
  });
});

describe("recurrence threshold", () => {
  it("files nothing below the job threshold and one card at it", () => {
    const below = Array.from({ length: JOB_FAILURE_THRESHOLD - 1 }, (_, i) => fail("lead_nurturing", i + 1));
    expect(plan({ jobFailures: below })).toEqual([]);
    const at = [...below, fail("lead_nurturing", 10)];
    const actions = plan({ jobFailures: at });
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe("file");
    expect(actions[0].card.evidence.count).toBe(JOB_FAILURE_THRESHOLD);
  });

  it("ignores failures outside the 72h window and in the future", () => {
    const windowH = DEFECT_INTAKE_WINDOW_MS / H;
    // Two stale, one in-window, two stamped in the future: only ONE may count.
    const rows = [fail("lead_nurturing", windowH + 1), fail("lead_nurturing", windowH + 2), fail("lead_nurturing", 1), fail("lead_nurturing", -1), fail("lead_nurturing", -2)];
    expect(plan({ jobFailures: rows })).toEqual([]);
  });

  it("does not count one failure twice when it left a row in BOTH job tables", () => {
    const twice = [1, 2].flatMap((h) => [fail("lead_nurturing", h, "e", "job_health_logs"), fail("lead_nurturing", h, "e", "job_runs")]);
    expect(plan({ jobFailures: twice }), "4 rows = 2 failures, below the threshold of 3").toEqual([]);
    const three = [...twice, fail("lead_nurturing", 3, "e", "job_runs")];
    const a = plan({ jobFailures: three });
    expect(a).toHaveLength(1);
    expect(a[0].card.evidence.count).toBe(3);
    expect(a[0].card.evidence.sources).toEqual(["job_health_logs", "job_runs"]);
  });

  it("only counts roster jobs — probes, shadow rows and operator markers are not jobs", () => {
    const names = ["email_send", "ops_probe:stripe", "ops_probe:sign_in", "trustSeamShadow:divergence", "manual:lead_nurturing", "restart:x"];
    const rows = names.flatMap((n) => [fail(n, 1), fail(n, 2), fail(n, 3), fail(n, 4)]);
    expect(plan({ jobFailures: rows })).toEqual([]);
  });

  it("routes: needs the 5xx threshold AND at least two flush windows", () => {
    const r = "GET /api/leads/:id";
    expect(plan({ route5xx: [route(r, 1, ROUTE_5XX_THRESHOLD - 1), route(r, 2, 0)] })).toEqual([]);
    expect(plan({ route5xx: [route(r, 1, ROUTE_5XX_THRESHOLD + 10)] }), "one burst in one window is not a recurrence").toEqual([]);
    const ok = plan({ route5xx: [route(r, 1, 3, 40), route(r, 5, 2, 60)] });
    expect(ok).toHaveLength(1);
    expect(ok[0].card.evidence).toMatchObject({ kind: "route_5xx", count: 5, totalRequests: 100, distinctWindows: ROUTE_5XX_MIN_WINDOWS, sampleError: null });
    expect(ok[0].card.evidence.fingerprint).toBe(`route_5xx:${r}`);
  });
});

describe("one card per fingerprint", () => {
  const rows = [fail("lead_nurturing", 1), fail("lead_nurturing", 2), fail("lead_nurturing", 3), fail("lead_nurturing", 4)];
  const fp = "job_failure:lead_nurturing";

  it("an open card is refreshed with the new count and last-seen time, never duplicated", () => {
    for (const status of ["pending", "deferred"]) {
      const actions = plan({ jobFailures: rows, priorCards: [prior({ itemId: 7, fingerprint: fp, status, lastSeenAt: ago(30), count: 3 })] });
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ kind: "refresh", itemId: 7 });
      expect(actions[0].card.evidence.count).toBe(4);
      expect(actions[0].card.evidence.lastSeenAt).toBe(ago(1).toISOString());
    }
  });

  it("an open card with nothing new is left alone", () => {
    const actions = plan({ jobFailures: rows, priorCards: [prior({ itemId: 7, fingerprint: fp, status: "pending", lastSeenAt: ago(1), count: 4 })] });
    expect(actions).toEqual([]);
  });

  it("the NEWEST card for a fingerprint decides, and a refresh keeps its back-link", () => {
    const actions = plan({
      jobFailures: rows,
      priorCards: [
        prior({ itemId: 3, fingerprint: fp, status: "approved", closedAt: ago(200) }),
        prior({ itemId: 9, fingerprint: fp, status: "pending", lastSeenAt: ago(10), count: 2, previousItemId: 3 }),
      ],
    });
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "refresh", itemId: 9 });
    expect(actions[0].card.evidence.previousItemId).toBe(3);
  });
});

describe("closed cards are never reopened", () => {
  const fp = "job_failure:lead_nurturing";

  it("failures from before the founder answered do not file a new card", () => {
    const rows = [fail("lead_nurturing", 10), fail("lead_nurturing", 11), fail("lead_nurturing", 12), fail("lead_nurturing", 4)];
    for (const status of ["approved", "rejected", "auto_resolved", "suppressed"]) {
      const actions = plan({ jobFailures: rows, priorCards: [prior({ itemId: 5, fingerprint: fp, status, closedAt: ago(6) })] });
      expect(actions, `status ${status}`).toEqual([]);
    }
  });

  it("a recurrence AFTER the answer files a fresh card that links back to the closed one", () => {
    const rows = [fail("lead_nurturing", 10), fail("lead_nurturing", 3), fail("lead_nurturing", 2), fail("lead_nurturing", 1)];
    const actions = plan({ jobFailures: rows, priorCards: [prior({ itemId: 5, fingerprint: fp, status: "approved", closedAt: ago(6) })] });
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe("file");
    expect(actions[0].card.evidence.previousItemId).toBe(5);
    expect(actions[0].card.evidence.count).toBe(3);
    expect(actions[0].card.evidence.countedSince).toBe(ago(6).toISOString());
    expect(actions[0].card.sophieAnalysis).toContain("card #5");
  });
});

describe("evidence is redacted and truncated", () => {
  const secretText =
    "insert failed for jane.doe@example.com using sk_live_abcdefghijklmnop with Bearer abcdefghijklmnopqrstuvwxyz0123 call 415-555-0134";

  it("the real redactor removes secrets and personal data from the sample error and the card text", () => {
    const rows = [fail("lead_nurturing", 3), fail("lead_nurturing", 2), fail("lead_nurturing", 1, secretText)];
    const [a] = plan({ jobFailures: rows });
    const sample = a.card.evidence.sampleError ?? "";
    expect(sample).toContain("insert failed for");
    for (const leak of ["jane.doe@example.com", "sk_live_abcdefghijklmnop", "abcdefghijklmnopqrstuvwxyz0123", "415-555-0134"]) {
      expect(sample).not.toContain(leak);
      expect(a.card.sophieAnalysis).not.toContain(leak);
      expect(JSON.stringify(a.card)).not.toContain(leak);
    }
  });

  it("long error text is cut to the cap", () => {
    const rows = [fail("lead_nurturing", 3), fail("lead_nurturing", 2), fail("lead_nurturing", 1, "x".repeat(5000))];
    const [a] = plan({ jobFailures: rows });
    expect(a.card.evidence.sampleError!.length).toBeLessThanOrEqual(SAMPLE_ERROR_MAX_CHARS + 20);
    expect(a.card.evidence.sampleError).toContain("[truncated]");
  });

  it("the redactor is applied to the subject too (a route key is free text)", () => {
    const actions = plan({
      redact: (t) => t.replace(/secret-token-\w+/g, "[MASKED]"),
      route5xx: [route("GET /api/x/secret-token-abc", 1, 3), route("GET /api/x/secret-token-abc", 3, 3)],
    });
    expect(actions).toHaveLength(1);
    expect(JSON.stringify(actions[0].card)).not.toContain("secret-token-abc");
    expect(actions[0].card.evidence.subject).toBe("GET /api/x/[MASKED]");
  });
});

describe("a defect-intake card is never executable and never claims a diagnosis or a fix", () => {
  const cards = [
    ...plan({ jobFailures: [fail("lead_nurturing", 3), fail("lead_nurturing", 2), fail("lead_nurturing", 1)] }),
    ...plan({ route5xx: [route("POST /api/deals", 1, 4), route("POST /api/deals", 4, 4)] }),
  ].map((a) => a.card);

  it("both kinds are produced (vacuity)", () => {
    expect(cards.map((c) => c.evidence.kind).sort()).toEqual(["job_failure", "route_5xx"]);
  });

  it.each(["job_failure", "route_5xx"] as const)("%s: no action payload, no option action, flagged non-executable", (kind) => {
    const c = cards.find((x) => x.evidence.kind === kind)!;
    expect(c.itemType).toBe(DEFECT_INTAKE_ITEM_TYPE);
    expect(c.actionPayload).toBeNull();
    expect(c.evidence.executableRecommendation).toBe(false);
    for (const o of c.options) expect(Object.keys(o).sort()).toEqual(["key", "label"]);
  });

  it.each(["job_failure", "route_5xx"] as const)("%s: states observation only", (kind) => {
    const c = cards.find((x) => x.evidence.kind === kind)!;
    expect(c.sophieAnalysis).toMatch(/^Observed, not diagnosed:/);
    expect(c.sophieAnalysis).toContain("the cause has not been investigated and nothing has been changed");
    // Every text field the founder reads is held to the same rule, not just
    // the analysis (falsified 2026-12-18: "Restarting the job automatically
    // fixes this" in recommendedAction passed when only two phrasings of a
    // claim were listed).
    const claims = /root cause|caused by|because of|fix(es|ed)? (this|it)|has been fixed|was fixed|we fixed|will fix|auto-?fix|automatic(ally)?|restart(s|ed|ing)?\b|roll(ed|ing|s)? back|resolv(es|ed)\b|is resolved/i;
    const texts = [c.subject, c.sophieAnalysis, c.recommendedAction, c.recommendedActionLabel, ...c.options.map((o) => o.label)];
    expect(texts.length).toBeGreaterThanOrEqual(5);
    for (const t of texts) expect(t).not.toMatch(claims);
  });

  it("a re-filed card (one that follows a closed card) is no more executable than a first one", () => {
    const fp = "job_failure:lead_nurturing";
    const [a] = plan({
      jobFailures: [fail("lead_nurturing", 3), fail("lead_nurturing", 2), fail("lead_nurturing", 1)],
      priorCards: [prior({ itemId: 12, fingerprint: fp, status: "rejected", closedAt: ago(10) })],
    });
    expect(a.kind).toBe("file");
    expect(a.card.actionPayload).toBeNull();
    expect(a.card.evidence.executableRecommendation).toBe(false);
    expect(a.card.sophieAnalysis).toContain("card #12");
  });
});
