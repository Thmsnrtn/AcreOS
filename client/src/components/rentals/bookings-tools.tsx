/**
 * The two Bookings-tab tools that had a server route and no screen:
 *
 *   - ImportStaysForm  → POST /api/properties/:id/reservations/import
 *       reads the operator's OWN channel CSV in the browser
 *       (shared/rental/stayCsvImport.ts), shows what it understood and what it
 *       left out BEFORE anything is sent, then reports exactly what the server
 *       did: created, already-recorded, skipped.
 *   - TurnoverPanel    → POST /api/properties/:id/turnovers/generate
 *                        GET  /api/properties/:id/turnovers
 *       creates one cleaning task per stay checkout (idempotent) and lists the
 *       turnover tasks already on the property.
 *
 * Both live INSIDE the existing Bookings tab — no route, no nav entry.
 * RECORD-ONLY: the import records stays from the operator's own export (no
 * channel sync, no vendor API); a turnover is a task, not a message or a
 * payment. Nothing here sends anything or moves a cent.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ClipboardList } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { getErrorMessage } from "@/lib/error-utils";
import { parseCsv } from "@shared/leads/csvImportMapping";
import { RESERVATION_CHANNELS } from "@shared/constants/rental";
import { buildStayImport, STAY_IMPORT_MAX_ROWS, type StayImportPreview } from "@shared/rental/stayCsvImport";
import { readCsvFile } from "@shared/csv/decodeCsvText";

/**
 * A server refusal as plain sentences. A validation refusal names the rows the
 * server rejected (`rows.3.checkIn`); `lineOf` maps a payload row back to its
 * line in the operator's file so the sentence points at something they can find.
 */
export function refusalSentences(err: unknown, lineOf?: (payloadIndex: number) => number | undefined): string[] {
  const details = err instanceof ApiError ? err.body?.details : undefined;
  if (Array.isArray(details) && details.length > 0) {
    const out = details.slice(0, 5).map((d: { path?: unknown[]; message?: string }) => {
      const path = Array.isArray(d.path) ? d.path : [];
      const rowIdx = path[0] === "rows" && typeof path[1] === "number" ? path[1] : undefined;
      const line = rowIdx !== undefined ? lineOf?.(rowIdx) : undefined;
      const field = typeof path[path.length - 1] === "string" ? String(path[path.length - 1]) : "";
      return `${line !== undefined ? `Line ${line} of your file` : "Your request"}${field ? ` (${field})` : ""} was refused: ${d.message ?? "it is not valid"}.`;
    });
    if (details.length > 5) out.push(`${details.length - 5} more problems were refused too.`);
    return out;
  }
  const said = err instanceof ApiError ? err.body?.message : undefined;
  const text = said ?? getErrorMessage(err);
  return [/[.!?]$/.test(text) ? text : `${text}.`];
}

function Refusal({ lines, testId }: { lines: string[]; testId: string }) {
  return (
    <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" data-testid={testId}>
      {lines.map((l, i) => <p key={i}>{l}</p>)}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Import — POST /api/properties/:id/reservations/import
// ---------------------------------------------------------------------------

interface ImportReport { createdCount: number; duplicateCount: number; skippedRowCount: number; rowsSubmitted: number; skippedRows: Array<{ row: number; message: string }> }

export function ImportStaysForm({ propertyId, onDone }: { propertyId: number; onDone: () => void }) {
  const { toast } = useToast();
  const [channel, setChannel] = useState<string>("other");
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<StayImportPreview | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);

  const send = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/properties/${propertyId}/reservations/import`, { channel, rows: preview!.rows })).json() as Promise<ImportReport>,
    onSuccess: (r) => { setReport(r); queryClient.invalidateQueries({ queryKey: ["/api/properties", propertyId] }); toast({ title: "Import finished" }); },
  });

  async function onFile(file: File | undefined) {
    setReport(null); setPreview(null); setReadError(null); send.reset();
    if (!file) return;
    setFileName(file.name);
    try {
      const { headers, rows } = parseCsv(await readCsvFile(file));
      if (headers.length === 0 || rows.length === 0) {
        setReadError("That file has no stays in it — it needs a header row and at least one row below it.");
        return;
      }
      setPreview(buildStayImport(headers, rows));
    } catch {
      setReadError("We couldn't read that file. Export it from your channel as a CSV and choose it again.");
    }
  }

  const ready = preview && preview.missing.length === 0 ? preview.rows.length : 0;
  const tooMany = ready > STAY_IMPORT_MAX_ROWS;
  const accounted = report ? report.createdCount + report.duplicateCount + report.skippedRowCount : 0;

  return (
    <div className="space-y-3 rounded-md border border-border p-3" data-testid="import-stays-form">
      <p className="text-sm text-muted-foreground">
        Choose the CSV you exported from your own channel account. It is read in your browser first and nothing is sent until you
        confirm. Dates are read as 2026-11-06 or month/day/year (11/6/2026). Amounts you leave blank stay unrecorded, never $0.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Label htmlFor="import-channel" className="text-xs">Where is this export from?</Label>
          <Select value={channel} onValueChange={setChannel}>
            <SelectTrigger id="import-channel" className="h-9 mt-1"><SelectValue /></SelectTrigger>
            <SelectContent>{RESERVATION_CHANNELS.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <div>
          <Label htmlFor="import-file" className="text-xs">CSV file</Label>
          <Input id="import-file" type="file" accept=".csv,text/csv" className="h-9 mt-1" onChange={(e) => onFile(e.target.files?.[0])} />
        </div>
      </div>

      {readError && <Refusal lines={[readError]} testId="import-read-error" />}

      {preview && preview.missing.length > 0 && (
        <Refusal
          testId="import-missing-columns"
          lines={[`We couldn't find a ${preview.missing.map((m) => (m === "checkIn" ? "check-in" : "check-out")).join(" or ")} column in ${fileName}, so nothing can be imported. Rename the column header to “Check-in” / “Check-out” and choose the file again.`]}
        />
      )}

      {preview && preview.missing.length === 0 && !report && (
        <div className="space-y-2 text-sm" data-testid="import-preview">
          <p data-testid="import-preview-summary">
            <strong>{ready}</strong> {ready === 1 ? "stay is" : "stays are"} ready to import from {fileName}
            {preview.problems.length > 0 && <>; <strong>{preview.problems.length}</strong> {preview.problems.length === 1 ? "row was" : "rows were"} left out</>}.
          </p>
          <p className="text-micro text-muted-foreground">
            Read: {preview.mapped.map((m) => `${m.header} → ${m.field.replace(/Cents$/, "").replace(/([A-Z])/g, " $1").toLowerCase()}`).join("; ")}.
            {preview.ignoredHeaders.length > 0 && <> Ignored columns: {preview.ignoredHeaders.join(", ")}.</>}
          </p>
          {preview.problems.length > 0 && (
            <ul className="list-disc pl-5 text-muted-foreground" data-testid="import-problems">
              {preview.problems.slice(0, 5).map((p) => <li key={p.line}>Line {p.line}: {p.message}</li>)}
              {preview.problems.length > 5 && <li>…and {preview.problems.length - 5} more.</li>}
            </ul>
          )}
          {tooMany && <Refusal lines={[`This file has ${ready} readable stays, and RangeMeridian imports up to ${STAY_IMPORT_MAX_ROWS} at a time. Split the file and import each part.`]} testId="import-too-many" />}
        </div>
      )}

      {send.isError && (
        <Refusal lines={refusalSentences(send.error, (i) => preview?.sourceLines[i])} testId="import-refusal" />
      )}

      {report && (
        <div className="space-y-1 text-sm" role="status" data-testid="import-report">
          <p>
            Imported <strong>{report.createdCount}</strong> {report.createdCount === 1 ? "stay" : "stays"}.
            {" "}{report.duplicateCount} {report.duplicateCount === 1 ? "was" : "were"} already recorded and left alone.
            {" "}{report.skippedRowCount} {report.skippedRowCount === 1 ? "row was" : "rows were"} skipped.
          </p>
          {report.skippedRows.slice(0, 5).map((s) => <p key={s.row} className="text-muted-foreground">Row {s.row} of what we sent: {s.message}</p>)}
          {accounted !== report.rowsSubmitted && (
            <p className="text-destructive" data-testid="import-mismatch">
              The counts don't add up ({accounted} of {report.rowsSubmitted} accounted for). Reload the list and check it before importing again.
            </p>
          )}
        </div>
      )}

      <div className="flex gap-2">
        {!report && (
          <Button size="sm" disabled={ready === 0 || tooMany || send.isPending} onClick={() => send.mutate()} data-testid="button-import-stays-submit">
            {send.isPending ? "Importing…" : `Import ${ready} ${ready === 1 ? "stay" : "stays"}`}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onDone}>{report ? "Close" : "Cancel"}</Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Turnover cleaning — POST …/turnovers/generate, GET …/turnovers
// ---------------------------------------------------------------------------

interface TurnoverRow { id: string; title: string; status: string; createdAt: string | null }
interface GenerateReport { createdCount: number; existingCount: number; candidateCount: number }

const SCOPES = {
  upcoming: { label: "Booked and checked-in stays", statuses: ["booked", "checked_in"] },
  all: { label: "Every stay that is not cancelled, including past ones", statuses: undefined },
} as const;

export function TurnoverPanel({ propertyId }: { propertyId: number }) {
  const { toast } = useToast();
  const [scope, setScope] = useState<keyof typeof SCOPES>("upcoming");
  const [report, setReport] = useState<GenerateReport | null>(null);

  const list = useQuery<{ turnovers: TurnoverRow[]; count: number }>({
    queryKey: ["/api/properties", propertyId, "turnovers"],
    queryFn: async () => {
      const res = await fetch(`/api/properties/${propertyId}/turnovers`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const generate = useMutation({
    mutationFn: async () => {
      const statuses = SCOPES[scope].statuses;
      return (await apiRequest("POST", `/api/properties/${propertyId}/turnovers/generate`, statuses ? { statuses } : {})).json() as Promise<GenerateReport>;
    },
    onSuccess: (r) => { setReport(r); queryClient.invalidateQueries({ queryKey: ["/api/properties", propertyId] }); toast({ title: "Turnover tasks updated" }); },
  });

  return (
    <div className="space-y-3 rounded-md border border-border p-3" data-testid="turnover-panel">
      <div className="flex items-center gap-2 text-sm font-medium"><ClipboardList className="w-4 h-4 text-primary" aria-hidden="true" />Turnover cleaning</div>
      <p className="text-sm text-muted-foreground">
        Creates one cleaning task per stay checkout on this property. Running it again never doubles a task. A turnover is a task for you —
        nothing is sent to a cleaner or a guest, and no money moves.
      </p>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <div>
          <Label htmlFor="turnover-scope" className="text-xs">Create tasks for</Label>
          <Select value={scope} onValueChange={(v) => setScope(v as keyof typeof SCOPES)}>
            <SelectTrigger id="turnover-scope" className="h-9 mt-1"><SelectValue /></SelectTrigger>
            <SelectContent>{(Object.keys(SCOPES) as Array<keyof typeof SCOPES>).map((k) => <SelectItem key={k} value={k}>{SCOPES[k].label}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <Button size="sm" disabled={generate.isPending} onClick={() => generate.mutate()} data-testid="button-generate-turnovers">
          {generate.isPending ? "Creating…" : "Create turnover tasks"}
        </Button>
      </div>

      {generate.isError && <Refusal lines={refusalSentences(generate.error)} testId="turnover-refusal" />}
      {report && (
        <p className="text-sm" role="status" data-testid="turnover-report">
          {report.candidateCount === 0
            ? "No stays matched, so no tasks were created."
            : `Created ${report.createdCount} cleaning ${report.createdCount === 1 ? "task" : "tasks"}; ${report.existingCount} ${report.existingCount === 1 ? "stay already had one" : "stays already had one"}.`}
        </p>
      )}

      {list.isLoading ? (
        <div className="space-y-2"><Skeleton className="h-8" /><Skeleton className="h-8" /></div>
      ) : list.isError ? (
        <QueryErrorState
          error={list.error instanceof Error ? list.error : null}
          onRetry={() => list.refetch()}
          isRetrying={list.isRefetching}
          compact
          title="Couldn't load the turnover tasks"
          description="We hit a snag reading this property's tasks. Your data is safe — try again."
          testId="turnover-error"
        />
      ) : (list.data?.turnovers.length ?? 0) === 0 ? (
        <EmptyState
          icon={ClipboardList}
          headline="No turnover tasks yet"
          subtitle="Create them above and each checkout gets a cleaning task."
          framed
          // TODO(cta): the create control sits directly above this list
          cta={{ label: "", _noOp: true }}
          testId="turnover-empty"
        />
      ) : (
        <ul className="divide-y divide-border text-sm" data-testid="turnover-list">
          {list.data!.turnovers.map((t) => (
            <li key={t.id} className="flex justify-between gap-3 py-1.5">
              <span>{t.title}</span>
              <span className="text-muted-foreground">{t.status.replace("_", " ")}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
