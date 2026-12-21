/**
 * The decision-experiment input rules, db-free so a route can validate a body
 * with the same predicate the service enforces.
 *
 * Weights are percentages; a split within one point of 100 is accepted, so
 * an even three-way split (33 / 33 / 34) or a rounding remainder passes.
 */
export function variantWeightsSumTo100(variants: ReadonlyArray<{ weight: number }>): boolean {
  const sum = variants.reduce((s, v) => s + v.weight, 0);
  return Math.abs(sum - 100) <= 1;
}
