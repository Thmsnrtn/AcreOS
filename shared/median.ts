/** The middle of a list, or of its middle two. Null when nothing in it is a number. */
export function median(xs: readonly number[]): number | null {
  const v = xs.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (v.length === 0) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
