import { formatCents } from "@shared/finance/cents";

/** "$58,420", or "$13.56" when there are cents: a small difference must not read as $0. */
export function fmtUsd(cents: number | null): string {
  return cents === null ? "—" : formatCents(cents).replace(/\.00$/, "");
}

/** Saved cents as text a dollar box can show and `parseDollarsInput` can read back unchanged. */
export function centsToInput(cents: number | null): string {
  return cents === null ? "" : fmtUsd(cents).replace("$", "");
}
