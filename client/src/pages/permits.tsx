/**
 * /permits — org-wide permit tracker (SD-3).
 *
 * Brigid §2: "Knowing whether Earl's stormwater plan got submitted to TDEC
 * three weeks ago and is now stuck on a reviewer's desk — that I'd pay for
 * tomorrow."
 *
 * Surfaces all stalled gates (past expected_return_at) across the org plus
 * a quick-select checklist per parent parcel. Per-checklist editing happens
 * inline on /parcels/:id (Subdivision tab → Permits sub-section). This page
 * is the org-wide "where am I behind today?" dashboard.
 */

import { useQuery } from "@tanstack/react-query";
import { ClipboardList, AlertTriangle, ArrowRight, Calendar } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { QueryErrorState } from "@/components/query-error-state";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { formatDate } from "@/lib/format";
import { TableScroll } from "@/components/ui/table";

interface StalledGate {
  id: string;
  gateKey: string;
  label: string;
  status: string;
  submittedAt: string | null;
  expectedReturnAt: string | null;
  checklistId: string;
  contactName: string | null;
}

interface StalledResponse {
  count: number;
  stalled: StalledGate[];
  /** Gates submitted or in review, late or not. */
  submitted: number;
  /** Those with no expected date, which nothing can call late or on time. */
  submittedWithoutDate: number;
  asOf: string;
}

interface Template {
  templateKey: string;
  state: string;
  county: string;
  description: string;
  gateCount: number;
}

function daysOverdue(expected: string | null): number | null {
  if (!expected) return null;
  const exp = new Date(expected).getTime();
  if (Number.isNaN(exp)) return null;
  return Math.floor((Date.now() - exp) / 86_400_000);
}

export default function PermitsPage() {
  useDocumentTitle("Permits — RangeMeridian");

  const stalled = useQuery<StalledResponse>({
    queryKey: ["/api/permits/stalled"],
    queryFn: async () => {
      const res = await fetch("/api/permits/stalled", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const templates = useQuery<{ templates: Template[] }>({
    queryKey: ["/api/permit-templates"],
    queryFn: async () => {
      const res = await fetch("/api/permit-templates", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  return (
    <PageShell label="Permits">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
          <ClipboardList className="w-6 h-6 text-primary" aria-hidden="true" />
          Permits
        </h1>
        <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
          County-by-county subdivision permit checklists. Open a parent parcel and
          attach a checklist from the Subdivision tab to start tracking gates.
        </p>
      </div>

      {/* Stalled gates */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <AlertTriangle className="w-4 h-4 text-acr-warning" aria-hidden="true" />
            Stalled gates {stalled.data ? `(${stalled.data.count})` : ""}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {stalled.isLoading ? (
            <Skeleton className="h-20" />
          ) : stalled.isError ? (
            <QueryErrorState
              error={stalled.error instanceof Error ? stalled.error : null}
              onRetry={() => stalled.refetch()}
              isRetrying={stalled.isRefetching}
              compact
              title="Couldn't load stalled gates"
              description="We hit a snag loading your permit gates. Your data is safe — try again."
              testId="permits-query-error"
            />
          ) : stalled.data && stalled.data.count > 0 ? (
            <TableScroll>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground border-b border-border">
                  <th className="px-2 py-2 text-left font-medium">Gate</th>
                  <th className="px-2 py-2 text-left font-medium">Submitted</th>
                  <th className="px-2 py-2 text-left font-medium">Expected back</th>
                  <th className="px-2 py-2 text-right font-medium">Days late</th>
                  <th className="px-2 py-2 text-left font-medium">Contact</th>
                  <th className="px-2 py-2"></th>
                </tr>
              </thead>
              <tbody>
                {stalled.data.stalled.map((g) => {
                  const od = daysOverdue(g.expectedReturnAt);
                  return (
                    <tr key={g.id} className="border-b border-border/40">
                      <td className="px-2 py-2 font-medium">{g.label}</td>
                      <td className="px-2 py-2 text-muted-foreground">{formatDate(g.submittedAt)}</td>
                      <td className="px-2 py-2 text-muted-foreground">{formatDate(g.expectedReturnAt)}</td>
                      <td className="px-2 py-2 text-right">
                        <Badge variant="destructive">{od === null ? "—" : `${od}d`}</Badge>
                      </td>
                      <td className="px-2 py-2 text-muted-foreground">{g.contactName ?? "—"}</td>
                      <td className="px-2 py-2 text-right">
                        <Badge variant="outline" className="text-xs">{g.status}</Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </TableScroll>
          ) : (
            <p className="text-sm text-muted-foreground py-3">
              {!stalled.data || stalled.data.submitted === 0
                ? "No permit gate is submitted or in review right now."
                : stalled.data.submittedWithoutDate === 0
                  ? `Nothing stalled. ${stalled.data.submitted === 1 ? "The one submitted gate is" : `All ${stalled.data.submitted} submitted gates are`} still before the expected date.`
                  : "No gate is past its expected date."}
            </p>
          )}
          {stalled.data && stalled.data.submittedWithoutDate > 0 && (
            <p className="text-sm text-acr-warning" data-testid="permits-undated">
              {stalled.data.submittedWithoutDate === 1 ? "1 submitted gate has" : `${stalled.data.submittedWithoutDate} submitted gates have`} no
              expected date, so we can't tell whether {stalled.data.submittedWithoutDate === 1 ? "it is" : "they are"} late. Add the date on the parcel's Subdivision tab.
            </p>
          )}
        </CardContent>
      </Card>

      {/* Templates */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Calendar className="w-4 h-4" aria-hidden="true" />
            Available templates
          </CardTitle>
        </CardHeader>
        <CardContent>
          {templates.isLoading ? (
            <Skeleton className="h-32" />
          ) : (
            <div className="grid gap-2">
              {templates.data?.templates.map((t) => (
                <div key={t.templateKey} className="flex items-start justify-between gap-3 py-2 border-b border-border/40 last:border-0">
                  <div>
                    <p className="text-sm font-medium">
                      {t.state === "*" ? "Generic" : `${t.county}, ${t.state}`}
                    </p>
                    <p className="text-xs text-muted-foreground">{t.description}</p>
                  </div>
                  <Badge variant="outline" className="whitespace-nowrap">{t.gateCount} gates</Badge>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <p className="text-xs text-muted-foreground mt-6">
        Attach a checklist on a parcel's Subdivision tab. Once gates are
        submitted with an expected-return date, they'll appear above when stalled.
        <ArrowRight className="w-3 h-3 inline" aria-hidden="true" />
      </p>
    </PageShell>
  );
}
