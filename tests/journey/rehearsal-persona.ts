/**
 * Journey-proof harness — the realdb rehearsal's "fresh persona" setup.
 *
 * The notes and tax walks begin where a customer begins: in the onboarding
 * wizard. On staging the walk persona signs up, so its org arrives
 * un-onboarded, the persona is that org's owner, and the persona has a user
 * row. The realdb driver provisions every walk org already onboarded (the
 * other specs start past the wizard), owned by `${tag}-owner`, and
 * authenticates as `${tag}-user`, which has no user row and no seat.
 *
 * This returns a rehearsal to the state staging's setupOrg hands the walk —
 * and on staging does only what setupOrg cannot (the simulationMode hook) —
 * so the onboard legs walk the same wizard calls and
 * prove that they set the completion flag, the business type and the
 * persona, instead of reading back values the driver wrote.
 *
 * Like every spec module: types only, no server import (the staging CLI
 * loads specs under Node type-stripping).
 */
import type { WalkContext } from "./walk-spec";

export async function rehearseAsFreshPersona(
  ctx: WalkContext,
  businessType: string,
  opts: { simulationMode?: boolean } = {},
): Promise<void> {
  if (ctx.driver !== "realdb") {
    // Staging: the org is already fresh and owned by the persona (setupOrg).
    // The one thing the walk still needs from outside its own flow is the
    // privileged per-org simulationMode, which no client route takes. The
    // staging walk hook sets it behind the FD1 walk-org predicate (staging
    // app, the walk's E2E token, the persona's own cookie, owner, not yet
    // onboarded — server/services/stagingWalkSimulation.ts), at the point
    // an operator's DB merge did on the 2026-11-24 tax walk: after setupOrg,
    // before any send. The send leg still re-reads it and refuses without it.
    if (opts.simulationMode) {
      const sim = await ctx.api("POST", "/api/test/staging-walk/simulation-mode", {});
      ctx.check(
        sim.status === 200 && sim.body?.simulationMode === true && String(sim.body?.organizationId) === String(ctx.orgId),
        `the staging walk hook must turn simulationMode on for walk org ${String(ctx.orgId)}, got ${sim.status}: ${JSON.stringify(sim.body).slice(0, 300)}`,
      );
    }
    return;
  }
  const reset = await ctx.sql(
    `UPDATE organizations SET onboarding_completed = false, onboarding_data = '{}'::jsonb WHERE id = $1 RETURNING id`,
    [ctx.orgId],
  );
  ctx.check(reset.length === 1, `the rehearsal must reset walk org ${String(ctx.orgId)} to un-onboarded`);
  // The persona lives on the user row (GET /api/me/persona reads it); the
  // driver's walk user has none until it is created here. The driver deletes
  // it on cleanup ("walk_user" in the spec's cleanupTables).
  const user = await ctx.sql(`INSERT INTO users (id) VALUES ($1) RETURNING id`, [`${ctx.tag}-user`]);
  ctx.check(user.length === 1, "the rehearsal must create the walk user's row");
  // The persona created its org on staging, so it owns it. Without the seat
  // the wizard's org-level keys (businessType, noteRole) are refused to a
  // non-owner — the guard working, not the walk.
  const member = await ctx.sql(
    `INSERT INTO team_members (organization_id, user_id, role, is_active) VALUES ($1, $2, 'owner', true) RETURNING id`,
    [ctx.orgId, `${ctx.tag}-user`],
  );
  ctx.check(member.length === 1, "the walk user must be seated as the org's owner");
  // The staging driver's setupOrg ends by provisioning the vertical's
  // templates through the product's own route; the rehearsal makes the same
  // call, with the same requirement (the owner moves the org).
  const provision = await ctx.api("POST", "/api/onboarding/provision", { businessType });
  ctx.check(
    provision.status === 200 && provision.body?.organizationUpdated === true,
    `POST /api/onboarding/provision for ${businessType} must update the org, got ${provision.status}: ${JSON.stringify(provision.body).slice(0, 300)}`,
  );
  if (opts.simulationMode) {
    // Per-org simulationMode is privileged — the organization route never
    // takes it from a client. On staging the walk hook above sets it (the
    // hook refuses everywhere but staging, so it is not reachable here); the
    // rehearsal sets it at the same point with the same jsonb merge. The
    // walk's send leg still re-reads it through the API and refuses to send
    // without it.
    const sim = await ctx.sql(
      `UPDATE organizations SET settings = COALESCE(settings, '{}'::jsonb) || '{"simulationMode": true}'::jsonb WHERE id = $1 RETURNING id`,
      [ctx.orgId],
    );
    ctx.check(sim.length === 1, `the rehearsal must set simulationMode on walk org ${String(ctx.orgId)}`);
  }
}
