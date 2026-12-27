/**
 * Which deployed app this process is — the one canonical answer.
 *
 * Fly sets FLY_APP_NAME on every machine of every app (web + worker,
 * staging + production). Production is the app "acreos"; staging is
 * "acreos-staging". Local dev, CI and the simulations have no FLY_APP_NAME.
 *
 * Both predicates are POSITIVE identifications and fail closed: an unset,
 * empty or unrecognised FLY_APP_NAME is neither production nor staging.
 * So a rule that must only ever run on staging asks `isStagingApp()` — it is
 * false in production by construction (the two names are different exact
 * strings) and false everywhere the environment is not known.
 *
 * Precedents this consolidates: server/services/reconciliation.ts (pages only
 * on production) and server/utils/clock.ts (refuses the simulated clock file
 * on production) each compared FLY_APP_NAME to "acreos" inline.
 */

const PRODUCTION_FLY_APP = "acreos";
const STAGING_FLY_APP = "acreos-staging";
const STAGING_SUBJECT_LABEL = "[Staging]";

/** True only on the production Fly app. */
export function isProductionApp(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FLY_APP_NAME === PRODUCTION_FLY_APP;
}

/**
 * True only on the staging Fly app — never in production, never when
 * FLY_APP_NAME is unset or names any other app.
 */
export function isStagingApp(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FLY_APP_NAME === STAGING_FLY_APP && !isProductionApp(env);
}

/**
 * The subject a message leaves with. Staging runs the same scheduled mail as
 * production, to the same inboxes, over test organizations. So its briefings
 * and alerts read exactly like production's: a test organization's plan showed
 * up as monthly revenue. On staging every subject says so; everywhere else the
 * subject is returned untouched.
 */
export function subjectForThisApp(subject: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isStagingApp(env) || subject.startsWith(STAGING_SUBJECT_LABEL)) return subject;
  return `${STAGING_SUBJECT_LABEL} ${subject}`;
}
