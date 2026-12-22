/**
 * A typed amount ("$12,500", "4.5"): the number, `null` when the field is
 * blank, and `undefined` when it is not a plain non-negative number — so a
 * form refuses "12k" instead of saving 12 or clearing the field.
 */
export function readNumber(raw: string): number | null | undefined {
  const s = raw.replace(/[$,\s]/g, "");
  if (s === "") return null;
  return /^(\d+(\.\d*)?|\.\d+)$/.test(s) ? Number(s) : undefined;
}
