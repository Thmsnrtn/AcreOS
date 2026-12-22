/**
 * What a person typed in a dollar field, as integer cents. A blank is an
 * answer ("not known"), and an amount that cannot be read says so. Neither may
 * become $0 or be dropped: "1,150" in a number input reads as empty.
 */
export type DollarsInput =
  | { kind: "blank" }
  | { kind: "invalid" }
  | { kind: "amount"; cents: number };

export function parseDollarsInput(raw: string): DollarsInput {
  const text = raw.trim();
  if (text === "") return { kind: "blank" };
  if (!/^\$?\s*(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/.test(text)) return { kind: "invalid" };
  return { kind: "amount", cents: Math.round(Number(text.replace(/[$,\s]/g, "")) * 100) };
}
