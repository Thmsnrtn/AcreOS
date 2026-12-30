/**
 * The quiet-title "Open case" certificate field: a picker of the org's OWN
 * certificates in place of a pasted UUID. Reads GET /api/tax-certificates (org-
 * scoped on the server) once per live status, so a certificate past its
 * redemption date is findable whatever status the operator last gave it.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import {
  PICKER_CERTIFICATE_STATUSES,
  certificateEligibility,
  certificateOptionLabel,
  type PickerCertificate,
} from "@/lib/quietTitleCertificates";
import { todayForInput } from "@/lib/calendar-date";

async function fetchCertificates(): Promise<PickerCertificate[]> {
  const lists = await Promise.all(
    PICKER_CERTIFICATE_STATUSES.map(async (status) => {
      const res = await fetch(`/api/tax-certificates?status=${status}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      const body = (await res.json()) as { certificates?: PickerCertificate[] };
      return body.certificates ?? [];
    }),
  );
  const seen = new Set<string>();
  return lists.flat().filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
}

export function QuietTitleCertificatePicker({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (certificateId: string) => void;
}) {
  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ["/api/tax-certificates", "quiet-title-picker"],
    queryFn: fetchCertificates,
  });
  const today = todayForInput();

  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs">Certificate *</Label>
      {isLoading ? (
        <Skeleton className="h-8 w-full" data-testid="qt-cert-loading" />
      ) : error ? (
        <QueryErrorState error={error as Error} onRetry={() => refetch()} isRetrying={isFetching} compact testId="qt-cert-error" />
      ) : !data || data.length === 0 ? (
        <div className="rounded-md border border-dashed p-3 text-sm" data-testid="qt-cert-empty">
          <p className="text-muted-foreground">
            You have no tax certificates yet. A quiet-title case is opened on a certificate, so add one first.
          </p>
          <Link href="/redemption-clock?action=new" className="mt-1 inline-block font-medium underline underline-offset-2" data-testid="qt-cert-add-link">
            Add a certificate on the redemption clock
          </Link>
        </div>
      ) : (
        <>
          <select
            id={id}
            data-testid="qt-cert-select"
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            value={value}
            onChange={(e) => onChange(e.target.value)}
          >
            <option value="">Choose a certificate…</option>
            {data.map((c) => {
              const e = certificateEligibility(c, today);
              return (
                <option key={c.id} value={c.id} disabled={!e.eligible}>
                  {certificateOptionLabel(c)}
                  {e.eligible ? "" : ` — ${e.reason}`}
                </option>
              );
            })}
          </select>
          <p className="text-xs text-muted-foreground">
            A case opens once the redemption period has run out. Certificates still redeemable are listed but can't be chosen yet.
          </p>
        </>
      )}
    </div>
  );
}
