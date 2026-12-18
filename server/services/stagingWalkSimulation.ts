/**
 * Staging walk hook — per-org simulationMode for a fresh journey-walk org.
 *
 * The tax walk's notice leg sends a certified-mail redemption notice, and it
 * may only do that under the walk org's per-org `simulationMode` (the walk
 * re-reads the flag through GET /api/organization and refuses to send without
 * it — the zero-real-mail gate, tests/journey/specs/tax.ts). The flag is
 * privileged: the organization PATCH strips it from any client body
 * (orgSettingsPatchSchema), so a walk could only ever get it from an operator's
 * DB merge (the 2026-11-24 tax walk) or the realdb rehearsal's SQL. The
 * nightly self-test (S4) has neither, so its tax walk stopped at the gate —
 * correctly — on its first run (main 2bf79edd8, run 50325369052).
 *
 * This is the same merge, behind the SAME predicate as the FD1 staging
 * walk-org exception (isStagingWalkOrg in businessTypeMaturityGuard.ts):
 * staging app only (never production, fail closed when FLY_APP_NAME is
 * unknown), a valid staging E2E token on this request, a persona test
 * identity resolved from this request's own cookie, the persona OWNS the org,
 * and the org has not completed onboarding. Anything else is a 404, exactly
 * as if the route did not exist.
 *
 * It only ever turns simulation ON. It takes no body and has no "off": the
 * value it writes is a literal, so the hook can make a walk org send less,
 * never more. The gate in the walk is untouched — the walk still re-reads the
 * flag and refuses to send without it.
 *
 * Every exercise is logged (logger.warn) and written to the hash-chained
 * audit_events log, naming the org and the route.
 */
import { eq, sql } from "drizzle-orm";
import { organizations } from "@shared/schema";
import { db } from "../db";
import { logger } from "../utils/logger";
import { isStagingWalkOrg, type AdoptionOrg, type AdoptionRequest } from "./businessTypeMaturityGuard";

/** The audit action the hook writes (a permanent, grep-able name). */
const STAGING_WALK_SIMULATION_ACTION = "org.staging_walk_simulation_mode";

export type StagingWalkSimulationResult =
  | { applied: false }
  | { applied: true; organizationId: number; simulationMode: boolean };

export interface StagingWalkSimulationDeps {
  /** Merge `simulationMode: true` into the org's settings; the row read back, or null. */
  mergeSimulationModeOn: (organizationId: number) => Promise<{ id: number; simulationMode: boolean } | null>;
}

/**
 * The merge itself: the same jsonb concatenation the realdb rehearsal runs
 * (tests/journey/rehearsal-persona.ts). Every other settings key survives;
 * the value is the literal `true`.
 */
async function mergeSimulationModeOn(organizationId: number): Promise<{ id: number; simulationMode: boolean } | null> {
  const [row] = await db
    .update(organizations)
    .set({ settings: sql`COALESCE(${organizations.settings}, '{}'::jsonb) || '{"simulationMode": true}'::jsonb` })
    .where(eq(organizations.id, organizationId))
    .returning({ id: organizations.id, settings: organizations.settings });
  if (!row) return null;
  return { id: row.id, simulationMode: (row.settings as Record<string, unknown> | null)?.simulationMode === true };
}

const DEFAULT_DEPS: StagingWalkSimulationDeps = { mergeSimulationModeOn };

/**
 * Turn per-org simulationMode on for a fresh staging walk org. Returns
 * `{ applied: false }` — and writes nothing — for every other caller.
 */
export async function enableStagingWalkSimulationMode(
  req: AdoptionRequest,
  org: AdoptionOrg,
  route: string,
  deps: StagingWalkSimulationDeps = DEFAULT_DEPS,
): Promise<StagingWalkSimulationResult> {
  if (!isStagingWalkOrg(req, org)) return { applied: false };

  const row = await deps.mergeSimulationModeOn(org.id);
  if (!row) throw new Error(`staging walk simulation hook: organization ${org.id} was not updated`);

  const trace = { organizationId: org.id, route, flyApp: process.env.FLY_APP_NAME, simulationMode: row.simulationMode };
  logger.warn("[staging-walk] per-org simulationMode turned on for a staging walk org", trace);
  const { auditLog } = await import("../utils/auditLog");
  await auditLog({
    actor: { userId: req.user?.clerkUserId ?? req.user?.id ?? null },
    action: STAGING_WALK_SIMULATION_ACTION,
    target: { type: "organization", id: org.id },
    justification: "Staging walk hook: simulationMode for a fresh dedicated walk org (nightly self-test, S4)",
    metadata: trace,
  });
  return { applied: true, organizationId: row.id, simulationMode: row.simulationMode };
}
