/**
 * The system_alerts.status vocabulary: the one place it is spelled.
 *
 * The column is free text (shared/schema/founder-intelligence.ts documents
 * `new, acknowledged, resolved, dismissed`), so a writer can put anything in
 * it and every reader that compares against a literal silently disagrees. The
 * autonomous health monitor wrote "open" — a value outside the vocabulary — so
 * its alerts could never be acknowledged (alertAcknowledge only moves "new"),
 * root-cause never saw them (it reads "new"), and the founder's critical-alert
 * count, which compared against "open", counted ONLY the monitor's alerts and
 * missed every other critical alert.
 *
 * `tests/unit/systemAlertStatusVocabulary.test.ts` holds every status literal
 * compared against or written to system_alerts, across server/ and shared/, to
 * this list.
 */
export const SYSTEM_ALERT_STATUSES = ["new", "acknowledged", "resolved", "dismissed"] as const;
export type SystemAlertStatus = (typeof SYSTEM_ALERT_STATUSES)[number];

/** An alert someone still has to deal with. */
const UNRESOLVED_SYSTEM_ALERT_STATUSES: readonly SystemAlertStatus[] = ["new", "acknowledged"];

/**
 * Rows written before the vocabulary was enforced: the health monitor's
 * "open". They mean "unresolved", so readers that ask "is this still open?"
 * include them. Nothing may WRITE them. Normalizing the stored rows to "new"
 * is a data repair, left for the founder's word.
 */
export const LEGACY_UNRESOLVED_SYSTEM_ALERT_STATUSES: readonly string[] = ["open"];

/** What a reader asking "is this alert still unresolved?" compares against. */
export const UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ: readonly string[] = [
  ...UNRESOLVED_SYSTEM_ALERT_STATUSES,
  ...LEGACY_UNRESOLVED_SYSTEM_ALERT_STATUSES,
];
