/**
 * S5 defect intake — every RECORDED production-failure source is classified.
 *
 * The intake job (server/jobs/defectIntakeJob.ts) reads three tables. This
 * gate derives the population it must answer for from the schema itself:
 * every pgTable declared anywhere under shared/ whose SQL name is
 * failure-shaped (alert, incident, health, circuit, error, failure, dead
 * letter, dlq, trip, anomaly, probe, uptime, outage, deadman, heartbeat,
 * job_runs). Each one must be either READ by the job or EXCLUDED below with a
 * reason. So a new failure table added later, and classified nowhere, is what
 * goes red — not a list someone has to remember to extend.
 *
 * The READ side is derived too: it is every table whose identifier appears in
 * a `.from(<ident>)` of the job's comment-stripped source. So a reader that
 * stops selecting from a table drops out of READ, and that table must then be
 * excluded with a reason or this goes red. A canary pins that the parse still
 * finds the three signal tables the job is documented to read.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { stripComments } from "../helpers/stripComments";

// Walks every .ts file under shared/.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");

/** Failure-shaped SQL table names, judged on whole name segments. */
const FAILURE_SEGMENT = /^(alerts?|incidents?|health|circuit|errors?|failures?|failed|dlq|dead|trips?|anomal(y|ies)|probes?|uptime|outages?|deadman|heartbeat)$/;
function isFailureShaped(sqlName: string): boolean {
  if (/(^|_)job_runs(_|$)/.test(sqlName)) return true;
  return sqlName.split("_").some((seg) => FAILURE_SEGMENT.test(seg));
}

/**
 * Failure-shaped tables the intake deliberately does NOT read, and why.
 * "Already intake" means another path already turns the signal into one
 * founder-visible item; reading it here would file the same failure twice.
 */
const EXCLUDED: Record<string, string> = {
  system_alerts:
    "Derivative: autonomousHealthMonitor writes a row FROM the same job_health_logs failures this job reads (2 in 4h), plus other monitors' alerts; critical rows already reach the inbox via createFromAlert and the Letter counts unresolved rows. Reading it would file one job failure twice.",
  incidents:
    "Already intake: the ops watch and invariant watch keep ONE incident per outage, page the founder once and show it in the Letter.",
  provider_health:
    "Already intake: openData/selfHealing.annunciateDrift files one decision card per confirmed probe-drift window.",
  circuit_breaker_state:
    "Not countable: one overwritten state row per provider with no trip history, so a recurrence cannot be measured from it without a new table. Follow-up.",
  outbox_dlq:
    "Its `job:<name>` rows are a third copy of a job_runs failure (scheduleSelfRescheduling dead-letters every failed run); its event rows are read by the founder DLQ panel and the morning brief. Event dead-letters are a follow-up.",
  ledger_dead_letters:
    "Owned by the ledger retry/replay queue (services/ledgerDeadLetter.ts). Follow-up.",
  error_boundary_trips:
    "Customer-surface crash ledger: errorBoundaryAggregator already pages on a spike and the founder endpoint lists 7 days; rows carry org and user ids, kept out of founder-global cards in this slice. Follow-up.",
  deadman_page_state:
    "The deadman's own re-page throttle; a job's ABSENCE is paged by the deadman, which runs beside this job.",
  worker_heartbeat:
    "A liveness pulse read by the external probe; it records no failure.",
  uptime_samples:
    "Liveness samples (a gap is downtime) feeding the uptime figure; no failure rows.",
  critical_alert_acks:
    "Ack-timer state for notifications that were already paged.",
  anomaly_detections:
    "Agent-behaviour anomaly ledger (agentRateLimiter / selfHealingMeshV13), not a job or route failure.",
  agent_health_baselines:
    "Agent-behaviour baselines, not failure records.",
  incident_playbooks:
    "Response playbooks, not failure records.",
  spend_anomalies:
    "Spend-control ledger of the financial authority gate; spend is founder hard-stop territory, not defect intake.",
  evolution_circuit_breaker:
    "The self-evolution pipeline's own brake state, not a production failure.",
  org_heartbeat_snapshots:
    "Per-organisation engagement snapshots (customer health), not failures.",
  customer_health_scores:
    "Customer-success scores, not product failures.",
  deal_alerts: "A customer's business alerts about their deals, not product failures.",
  parcel_alerts: "A customer's alerts about parcels, not product failures.",
  portfolio_alerts: "A customer's portfolio alerts, not product failures.",
  compliance_alerts: "A customer's compliance alerts, not product failures.",
  market_watchlist_alerts: "A customer's market-watch alerts, not product failures.",
  escalation_alerts: "Lead-qualification escalations for a customer, not product failures.",
  solene_failure_modes:
    "A library of known failure PATTERNS mirrored from docs/internal/failure-modes/, not a record of failures that happened.",
};

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full));
    else if (e.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** sqlName → TS identifier, for every pgTable under shared/ (multi-line calls included). */
const TABLES = new Map<string, string>();
for (const file of walk(join(ROOT, "shared"))) {
  const src = stripComments(readFileSync(file, "utf8"));
  for (const m of src.matchAll(/export\s+const\s+(\w+)\s*=\s*pgTable\(\s*["']([a-z0-9_]+)["']/g)) {
    TABLES.set(m[2], m[1]);
  }
}
const FAILURE_TABLES = Array.from(TABLES.keys()).filter(isFailureShaped).sort();

/** sqlName of every table the job selects from, parsed from `.from(<ident>)`. */
const JOB_SRC = stripComments(readFileSync(join(ROOT, "server/jobs/defectIntakeJob.ts"), "utf8"));
const IDENT_TO_SQL = new Map(Array.from(TABLES.entries()).map(([sqlName, ident]) => [ident, sqlName]));
const READ = new Set<string>(
  Array.from(JOB_SRC.matchAll(/\.from\(\s*(\w+)\s*\)/g))
    .map((m) => IDENT_TO_SQL.get(m[1]))
    .filter((t): t is string => t != null),
);

describe("defect intake — the failure-signal population is fully classified", () => {
  it("reads a real schema (vacuity floors; measured 2026-12-18: 770 tables, 27 failure-shaped)", () => {
    expect(TABLES.size, "the pgTable walk stopped matching").toBeGreaterThanOrEqual(700);
    expect(FAILURE_TABLES.length, "the failure-shaped predicate stopped matching").toBeGreaterThanOrEqual(25);
    // Canaries for the two declaration shapes: single-line, and a name on the
    // line after `pgTable(` (error_boundary_trips is written that way).
    expect(FAILURE_TABLES).toContain("job_health_logs");
    expect(FAILURE_TABLES).toContain("error_boundary_trips");
  });

  it("every failure-shaped table is read by the intake or excluded with a reason", () => {
    const unclassified = FAILURE_TABLES.filter((t) => !READ.has(t) && !(t in EXCLUDED));
    expect(unclassified, "classify these: read them in defectIntakeJob.ts or add a reasoned EXCLUDED entry").toEqual([]);
  });

  it("no entry is both read and excluded, and no entry names a table that does not exist", () => {
    for (const t of Array.from(READ)) expect(EXCLUDED[t], `${t} is read AND excluded`).toBeUndefined();
    for (const t of [...Array.from(READ), ...Object.keys(EXCLUDED)]) expect(TABLES.has(t), `${t} is not a table`).toBe(true);
    for (const [t, why] of Object.entries(EXCLUDED)) {
      expect(isFailureShaped(t), `${t} is not failure-shaped; drop it from EXCLUDED`).toBe(true);
      expect(why.length, `${t} needs a reason`).toBeGreaterThan(20);
    }
  });

  it("the derived read set still finds the job's three signal tables (parser canary)", () => {
    for (const t of ["job_health_logs", "job_runs", "api_telemetry_samples"]) expect(READ, `${t} is no longer read by defectIntakeJob.ts`).toContain(t);
  });
});
