/**
 * What a tile says about a source that gave no value, or whose value is an
 * older one shown because the source could not be reached. One wording for the
 * public parcel report and the parcel check: "returned no record here" is only
 * said when the source answered.
 */
import { couldNotReachText, type LookupMissKind } from "@shared/parcel/lookupMiss";
import { formatDate } from "@/lib/format";

interface SourceMissProps {
  source: string | null;
  /** Undefined when nothing said why: treated as no answer. */
  miss: LookupMissKind | null | undefined;
  /** When the value shown beside this was read, or null when none is shown. */
  retrievedAt?: string | null;
  /** Whether a value is shown beside this. */
  hasValue: boolean;
  /** Whether the source gave an answer, even one with nothing to show. */
  available: boolean;
}

export function SourceMiss({ source, miss, retrievedAt, hasValue, available }: SourceMissProps) {
  const unreachable = miss === "unreachable" || (!available && miss == null);
  if (hasValue && !unreachable) return null;
  const parts: string[] = [];
  if (available && unreachable && retrievedAt) parts.push(`Read on ${formatDate(retrievedAt)}.`);
  if (!hasValue && (available || miss === "no_record")) {
    parts.push("No data at this point.", source ? `${source} returned no record here.` : "");
  } else if (!hasValue && miss === "not_available") {
    parts.push("This check isn't available for this location.");
  }
  if (unreachable) parts.push(couldNotReachText(source));
  return <p className="mt-2 text-sm text-muted-foreground italic">{parts.filter(Boolean).join(" ")}</p>;
}
