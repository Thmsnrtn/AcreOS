/**
 * What a portfolio-health alert says about the records behind it (DEFECT-0243).
 *
 * An alert used to carry EVERY matching record id in `metadata` — about 80 KB
 * per alert at 10,000 stale leads — and both alert routes shipped it on every
 * read, while the only reader took `.length`. The count is the fact the
 * product shows; the ids are a bounded, deterministic sample (lowest ids
 * first), kept so a future drill-down has somewhere to start.
 *
 * The server builds the shape with `alertRecords`; the page reads it with
 * `alertRecordCount`. Alerts written before this carried a bare id array
 * under `noteIds` / `leadIds` / `dealIds` / `propertyIds`; the reader still
 * counts those, and the job rewrites every open alert's metadata on its next
 * run.
 */
const ALERT_SAMPLE_IDS = 20;

export interface AlertRecords {
  /** How many records match the condition. This is the number to show. */
  count: number;
  /** At most ALERT_SAMPLE_IDS of their ids, lowest first. Never a count. */
  sampleIds: number[];
}

export function alertRecords(ids: readonly number[]): AlertRecords {
  const sorted = [...ids].sort((a, b) => a - b);
  return { count: ids.length, sampleIds: sorted.slice(0, ALERT_SAMPLE_IDS) };
}

const LEGACY_ID_KEYS = ["noteIds", "leadIds", "dealIds", "propertyIds"] as const;

export function alertRecordCount(metadata: unknown): number {
  if (!metadata || typeof metadata !== "object") return 0;
  const m = metadata as Record<string, unknown>;
  if (typeof m.count === "number" && Number.isFinite(m.count) && m.count >= 0) return m.count;
  for (const key of LEGACY_ID_KEYS) {
    const v = m[key];
    if (Array.isArray(v)) return v.length;
  }
  return 0;
}
