/**
 * The "Try with sample data" book a figure leaves out, said in one muted line
 * — "Demonstration data is not counted: 3 sample notes left out of these
 * figures." — or nothing when nothing was left out.
 *
 * Every figure that reads the REAL book only (the portfolio summary, the
 * Finance note tiles, Today's note widgets — founder ruling 2026-12-20, item 6)
 * says what it dropped, so a demo workspace never reads as an empty book with
 * no reason, and a sample's figures never read as earned.
 */
export interface SampleExcludedCounts {
  notes: number;
  deals: number;
  properties: number;
  leases?: number;
}

export function SampleExcludedNote({
  sample,
  testId = "text-sample-excluded",
  className = "text-xs text-muted-foreground mt-3",
}: {
  sample?: Partial<SampleExcludedCounts> | null;
  testId?: string;
  className?: string;
}) {
  if (!sample) return null;
  const notes = sample.notes ?? 0;
  const deals = sample.deals ?? 0;
  const properties = sample.properties ?? 0;
  const leases = sample.leases ?? 0;
  const parts = [
    notes > 0 ? `${notes} sample note${notes === 1 ? "" : "s"}` : null,
    deals > 0 ? `${deals} sample deal${deals === 1 ? "" : "s"}` : null,
    leases > 0 ? `${leases} sample lease${leases === 1 ? "" : "s"}` : null,
    properties > 0 ? `${properties} sample propert${properties === 1 ? "y" : "ies"}` : null,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <p className={className} data-testid={testId}>
      Demonstration data is not counted: {parts.join(", ")} left out of these figures.
    </p>
  );
}
