/**
 * Give a real-database test a clean daily cap for ONE inbox-throttle producer,
 * and put the database back the way it found it.
 *
 * Why: the decisions-inbox throttle (server/services/decisionsInboxThrottle.ts)
 * caps standard cards at STANDARD_DAILY_CAP per PRODUCER per UTC day, and keeps
 * that count in operational_state (`inbox_throttle.day.<producer>.<day>`). It is
 * not per org. A test that makes fresh orgs still shares the day counter, so
 * the initiative and authority dedup suites passed on a fresh database and
 * failed on the second run the same day: run one spent the three raises, and
 * run two's "exactly one card" read as zero (measured 2026-12-08: 4/4, then
 * 3 of 4 red on the same mirror).
 *
 * `isolate()` saves and clears this producer's day rows; `restore()` drops
 * whatever the test wrote and puts the saved rows back. It is scoped to one
 * producer, so suites running in parallel on other producers are untouched.
 */
type Saved = { key: string; value: string; valueType: string; description: string | null; updatedBy: string | null };

export function isolateThrottleDay(producer: string) {
  let saved: Saved[] = [];
  async function handles() {
    const { db } = await import("../../server/db");
    // The service's own constant, so a renamed key cannot silently empty what this isolates.
    const { DAY_KEY_PREFIX } = await import("../../server/services/decisionsInboxThrottle");
    const prefix = `${DAY_KEY_PREFIX}${producer}.`;
    const { operationalState } = await import("@shared/schema");
    const { and, eq, like } = await import("drizzle-orm");
    const where = and(eq(operationalState.namespace, "inbox_throttle"), like(operationalState.key, `${prefix}%`));
    return { db, operationalState, where };
  }
  return {
    async isolate(): Promise<void> {
      const { db, operationalState, where } = await handles();
      saved = await db
        .select({
          key: operationalState.key,
          value: operationalState.value,
          valueType: operationalState.valueType,
          description: operationalState.description,
          updatedBy: operationalState.updatedBy,
        })
        .from(operationalState)
        .where(where);
      await db.delete(operationalState).where(where);
    },
    async restore(): Promise<void> {
      const { db, operationalState, where } = await handles();
      await db.delete(operationalState).where(where);
      if (saved.length) await db.insert(operationalState).values(saved.map((s) => ({ namespace: "inbox_throttle", ...s })));
    },
  };
}
