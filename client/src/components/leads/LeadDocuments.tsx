import { useQuery } from "@tanstack/react-query";
import { Download, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { QueryErrorState } from "@/components/query-error-state";
import { formatDate } from "@/lib/format";

interface LeadDocumentList {
  total: number;
  /** False while document storage isn't connected: the files are on record and cannot be opened. */
  storageAvailable: boolean;
  documents: Array<{ id: string; fileName: string; byteSize: number | null; createdAt: string | null }>;
}

/**
 * The files a documents import attached to this lead. Nothing when there are
 * none, because files are only added to a lead by that import.
 */
export function LeadDocuments({ leadId }: { leadId: number }) {
  const base = `/api/leads/${leadId}/documents`;
  const { data, isError, error, refetch, isRefetching } = useQuery<LeadDocumentList>({
    queryKey: ["/api/leads", String(leadId), "documents"],
    queryFn: async () => {
      const res = await fetch(base, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load documents (${res.status})`);
      return res.json();
    },
  });

  if (isError) {
    return (
      <QueryErrorState
        compact
        error={error instanceof Error ? error : null}
        onRetry={() => void refetch()}
        isRetrying={isRefetching}
        title="Couldn't load this lead's documents"
        testId="lead-documents-error"
      />
    );
  }
  if (!data || data.documents.length === 0) return null;

  return (
    <Card className="glass-panel" data-testid="lead-documents">
      <CardHeader className="pb-2">
        <CardTitle className="text-base flex items-center gap-2">
          <FileText className="w-4 h-4" aria-hidden="true" /> Documents
        </CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border/40">
          {data.documents.map((doc) => (
            <li key={doc.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="text-sm font-medium truncate" title={doc.fileName}>{doc.fileName}</p>
                {doc.createdAt && <p className="text-xs text-muted-foreground">Imported {formatDate(doc.createdAt)}</p>}
              </div>
              {data.storageAvailable ? (
                <Button asChild variant="outline" size="sm" className="shrink-0">
                  <a href={`${base}/${doc.id}/download`} aria-label={`Download ${doc.fileName}`}>
                    <Download className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
                    Download
                  </a>
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground whitespace-nowrap">Download unavailable: document storage isn&apos;t connected</span>
              )}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
