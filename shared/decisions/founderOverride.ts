/**
 * Did the FOUNDER override this decision? The one place that question is answered.
 *
 * `decisions_inbox_items.founder_override_action` is where a founder's
 * reversal, rejection reason, custom action or chosen option is recorded. Two
 * machine paths also write into it:
 *
 * - the autonomous executor's model path stamps `[AUTO] <reasoning>` on an
 *   approval and `[AUTO-REJECT] <reasoning>` on a rejection;
 * - the decision default stamps `[DEFAULT after Nd] <label>` when a card's
 *   recommendation applies on its own.
 *
 * Every reader asked "is the column non-null?", so the model's own decisions
 * were counted as founder interventions: the monthly letter's "founder
 * reversed" figure, the autonomy-health intervention grade (red at seven a
 * week, so a working executor graded itself red), the trust and override-rate
 * trends, the prompt-evolution and memory inputs that teach agents from
 * founder reversals, and the decisions page, which told the founder "You
 * overrode this with: [AUTO] …".
 *
 * A stamp is recognised by prefix. `founderOverrideRecorded` in
 * server/services/decisions/founderOverrideSql.ts is the SQL twin, built from
 * the same list. `tests/unit/founderOverrideIsTheFounders.test.ts` holds every
 * reader of the column to one of the two.
 */
export const MACHINE_RESOLUTION_STAMP_PREFIXES: readonly string[] = [
  "[AUTO] ",
  "[AUTO-REJECT] ",
  "[DEFAULT after ",
];

/** True when the column holds something the founder did, not a machine stamp. */
export function isFounderOverride(action: string | null | undefined): action is string {
  if (action == null || action === "") return false;
  return !MACHINE_RESOLUTION_STAMP_PREFIXES.some((p) => action.startsWith(p));
}
