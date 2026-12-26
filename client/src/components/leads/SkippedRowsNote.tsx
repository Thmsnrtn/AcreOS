export interface SkipReason {
  reason: string;
  count: number;
  rows: number[];
}

/** How many imported rows were skipped, and why. Nothing when none were. */
export function SkippedRowsNote({ reasons }: { reasons?: SkipReason[] }) {
  if (!reasons || reasons.length === 0) return null;
  const total = reasons.reduce((n, r) => n + r.count, 0);
  return (
    <div className="text-sm text-muted-foreground" role="status" data-testid="text-skipped-rows">
      <p>
        {total.toLocaleString()} {total === 1 ? "row" : "rows"} skipped:
      </p>
      <ul className="list-disc pl-5">
        {reasons.map((r) => (
          <li key={r.reason}>
            {r.count.toLocaleString()}: {r.reason} ({r.rows.length === 1 && r.count === 1 ? "row" : "rows"} {r.rows.join(", ")}
            {r.count > r.rows.length ? ` and ${(r.count - r.rows.length).toLocaleString()} more` : ""})
          </li>
        ))}
      </ul>
    </div>
  );
}
