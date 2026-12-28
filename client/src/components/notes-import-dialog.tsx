import { useState, useCallback } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { Upload, FileText, CheckCircle2, AlertCircle, Loader2, X } from "lucide-react";
import { queryClient } from "@/lib/queryClient";
import { Verbs } from "@/lib/labels";
import { cn } from "@/lib/utils";
import { useTerm } from "@/hooks/use-persona";
import { NoteTapeImport } from "@/components/notes/NoteTapeImport";

type ImportIntent = "acquired" | "originated";

// Field set varies by intent. Acquired imports require acquisition price /
// dates / original lender — the IRS basis line. Originated doesn't.
const ACQUIRED_NOTE_FIELDS = [
  { value: "borrowerFirstName", label: "Borrower First Name *" },
  { value: "borrowerLastName", label: "Borrower Last Name *" },
  { value: "borrowerEmail", label: "Borrower Email" },
  { value: "borrowerPhone", label: "Borrower Phone" },
  { value: "noteNumber", label: "Note / Loan Number" },
  { value: "originalPrincipal", label: "Original Face Value *" },
  { value: "currentBalance", label: "Current Balance" },
  { value: "acquisitionPrice", label: "Acquisition Price *" },
  { value: "acquisitionDate", label: "Acquisition Date *" },
  { value: "originationDate", label: "Origination Date *" },
  { value: "maturityDate", label: "Maturity Date" },
  { value: "interestRate", label: "Interest Rate" },
  { value: "termMonths", label: "Term (Months)" },
  { value: "monthlyPayment", label: "Monthly Payment" },
  { value: "paymentDayOfMonth", label: "Payment Day of Month" },
  { value: "originalLender", label: "Original Lender / Seller" },
  { value: "status", label: "Status" },
  // Rendered as "<persona's property word> address" (Collateral address for
  // a note book) — see fieldLabel in NotesImportDialog.
  { value: "propertyAddress", label: "address" },
  { value: "internalNotes", label: "Internal Notes" },
  { value: "__skip__", label: "— Skip this column —" },
];

// Only what the importer stores. It never kept a payment day (the due day comes
// from the First Payment Date) or a property address, so neither is offered.
const ORIGINATED_NOTE_FIELDS = [
  { value: "borrowerFirstName", label: "Borrower First Name *" },
  { value: "borrowerLastName", label: "Borrower Last Name *" },
  { value: "borrowerName", label: "Borrower Full Name (one column)" },
  { value: "borrowerEmail", label: "Borrower Email" },
  { value: "borrowerPhone", label: "Borrower Phone" },
  { value: "originalPrincipal", label: "Original Principal *" },
  { value: "currentBalance", label: "Current Balance" },
  { value: "interestRate", label: "Interest Rate" },
  { value: "termMonths", label: "Term (Months)" },
  { value: "monthlyPayment", label: "Monthly Payment" },
  { value: "startDate", label: "Start Date *" },
  { value: "firstPaymentDate", label: "First Payment Date *" },
  { value: "nextPaymentDate", label: "Next Payment Date" },
  { value: "paidThroughDate", label: "Paid Through Date" },
  { value: "serviceFee", label: "Service Fee" },
  { value: "lateFeeAmount", label: "Late Fee Amount" },
  { value: "gracePeriodDays", label: "Grace Period (Days)" },
  { value: "status", label: "Status" },
  { value: "internalNotes", label: "Internal Notes" },
  { value: "__skip__", label: "— Skip this column —" },
];

// Auto-detect RangeMeridian field from a raw CSV column header
function autoDetectField(csvCol: string, intent: ImportIntent): string {
  const lower = csvCol.toLowerCase().replace(/[_\s-]+/g, "");
  if (lower.includes("borrowerfirst") || lower === "firstname") return "borrowerFirstName";
  if (lower.includes("borrowerlast") || lower === "lastname") return "borrowerLastName";
  if (intent === "originated" && (lower === "borrower" || lower === "borrowername" || lower === "borrowerfullname")) return "borrowerName";
  if (lower.includes("email")) return "borrowerEmail";
  if (lower.includes("phone")) return "borrowerPhone";

  // Acquired-only fields take priority when intent is 'acquired' so that
  // ambiguous headers like "purchase date" or "cost basis" map correctly.
  if (intent === "acquired") {
    if (lower.includes("acquisitionprice") || lower.includes("purchaseprice") || lower === "costbasis" || lower === "basis") return "acquisitionPrice";
    if (lower.includes("acquisitiondate") || lower.includes("purchasedate") || lower === "dateacquired") return "acquisitionDate";
    if (lower.includes("originationdate") || lower === "notedate" || lower === "originalnotedate") return "originationDate";
    if (lower.includes("maturitydate") || lower === "maturity") return "maturityDate";
    if (lower.includes("originallender") || lower === "priorholder" || lower === "seller") return "originalLender";
    if (lower === "facevalue" || lower === "originalface" || lower.includes("originalprincipal") || lower === "principal" || lower === "amount") return "originalPrincipal";
    if (lower.includes("notenumber") || lower.includes("loannumber")) return "noteNumber";
  } else {
    if (lower === "startdate" || lower === "notestartdate") return "startDate";
    if (lower.includes("firstpaymentdate") || lower === "firstpaymentdue" || lower === "firstduedate") return "firstPaymentDate";
    if (lower.includes("nextpaymentdate") || lower === "nextpaymentdue" || lower.startsWith("nextdue") || lower === "ndd") return "nextPaymentDate";
    if (lower.startsWith("paidthrough") || lower.startsWith("paidthru") || lower === "paidtodate" || lower === "ptd") return "paidThroughDate";
    if (lower.includes("notea") || lower.includes("originalprincipal") || lower === "principal" || lower === "amount") return "originalPrincipal";
  }

  if (lower.includes("currentbalance") || lower === "balance" || lower === "upb") return "currentBalance";
  if (lower.includes("interestrate") || lower === "rate") return "interestRate";
  if (lower.includes("term")) return "termMonths";
  if (lower.includes("monthlypayment") || lower === "payment" || lower === "pi" || lower === "pandi") return "monthlyPayment";
  if (intent === "acquired" && (lower.includes("paymentday") || lower === "duedate" || lower === "dueday")) return "paymentDayOfMonth";
  if (intent === "originated") {
    if (lower.includes("servicefee")) return "serviceFee";
    if (lower.includes("latefee")) return "lateFeeAmount";
    if (lower.includes("grace")) return "gracePeriodDays";
  }
  if (lower === "status") return "status";
  if (intent === "acquired" && lower.includes("address")) return "propertyAddress";
  if (lower === "notes" || lower === "comments" || lower === "comment") return "internalNotes";
  return "__skip__";
}

type Step = "upload" | "map" | "importing" | "done";

interface ImportResult {
  totalRows: number;
  successCount: number;
  errorCount: number;
  errors: Array<{ row: number; error: string }>;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function NotesImportDialog({ open, onOpenChange }: Props) {
  const { toast } = useToast();
  const [step, setStep] = useState<Step>("upload");
  const [intent, setIntent] = useState<ImportIntent>("acquired");
  const [csvColumns, setCsvColumns] = useState<string[]>([]);
  const [previewRows, setPreviewRows] = useState<Record<string, string>[]>([]);
  const [fieldMap, setFieldMap] = useState<Record<string, string>>({});
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const fieldChoices = intent === "acquired" ? ACQUIRED_NOTE_FIELDS : ORIGINATED_NOTE_FIELDS;
  const propertyLabel = useTerm("entity.property");
  const fieldLabel = (f: { value: string; label: string }) =>
    f.value === "propertyAddress" ? `${propertyLabel} ${f.label}` : f.label;

  const reset = () => {
    setStep("upload");
    // Don't reset intent — it's a workspace-level decision the user just made.
    setCsvColumns([]);
    setPreviewRows([]);
    setFieldMap({});
    setFile(null);
    setResult(null);
  };

  const handleClose = () => {
    reset();
    onOpenChange(false);
  };

  const handleFileChange = useCallback((f: File | null) => {
    if (!f) return;
    setFile(f);

    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result as string;
      const lines = text.trim().split(/\r?\n/);
      if (lines.length < 2) {
        toast({ title: "Invalid CSV", description: "File must have a header row and at least one data row.", variant: "destructive" });
        return;
      }
      // Parse header
      const headerLine = lines[0];
      const cols = headerLine.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
      setCsvColumns(cols);

      // Parse up to 3 preview rows
      const rows: Record<string, string>[] = [];
      for (let i = 1; i <= Math.min(3, lines.length - 1); i++) {
        const vals = lines[i].split(",").map((v) => v.trim().replace(/^"|"$/g, ""));
        const row: Record<string, string> = {};
        cols.forEach((col, idx) => { row[col] = vals[idx] || ""; });
        rows.push(row);
      }
      setPreviewRows(rows);

      // Auto-detect field mappings (intent-aware: acquisition headers
      // outrank ambiguous fallbacks when intent is 'acquired').
      const detected: Record<string, string> = {};
      cols.forEach((col) => { detected[col] = autoDetectField(col, intent); });
      setFieldMap(detected);
      setStep("map");
    };
    reader.readAsText(f);
    // `intent` too: without it every originated file was matched against the
    // acquired columns, the intent the dialog opens with.
  }, [toast, intent]);

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("No file selected");
      const formData = new FormData();
      formData.append("file", file);
      formData.append("intent", intent);
      // Exclude __skip__ mappings
      const effectiveMap: Record<string, string> = {};
      for (const [col, field] of Object.entries(fieldMap)) {
        if (field && field !== "__skip__") effectiveMap[col] = field;
      }
      formData.append("fieldMap", JSON.stringify(effectiveMap));

      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const res = await fetch("/api/import/notes", {
        method: "POST",
        headers: { "x-csrf-token": decodeURIComponent(csrfToken) },
        credentials: "include",
        body: formData,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ message: "Import failed" }));
        throw new Error(err.message || "Import failed");
      }
      return res.json() as Promise<ImportResult>;
    },
    onSuccess: (data) => {
      setResult(data);
      setStep("done");
      // Both query keys cover both list surfaces (the /notes list reads
      // /api/notes, the legacy money panel reads /api/money/notes).
      queryClient.invalidateQueries({ queryKey: ["/api/notes"] });
      queryClient.invalidateQueries({ queryKey: ["/api/money/notes"] });
    },
    onError: (err: any) => {
      toast({ title: "Couldn't import notes", description: `${err.message} — your existing notes are unchanged.`, variant: "destructive" });
      setStep("map");
    },
  });

  const handleImport = () => {
    setStep("importing");
    importMutation.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className={cn("max-h-[85vh] overflow-y-auto", intent === "acquired" ? "max-w-4xl" : "max-w-2xl")}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Upload className="w-5 h-5 text-primary" aria-hidden="true" />
            Import notes from CSV
          </DialogTitle>
          <DialogDescription>
            Import seller-financed notes from any CSV file. We'll auto-detect your
            columns — review the mapping before importing.
          </DialogDescription>
        </DialogHeader>

        {/* Step: Upload */}
        {step === "upload" && (
          <div className="space-y-4 py-4">
            {/* Intent picker — acquired vs originated. Determines which table
                the importer writes to and which columns are required. */}
            <div className="space-y-2">
              <p className="text-sm font-medium">How did you get these notes?</p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setIntent("acquired")}
                  data-testid="notes-import-intent-acquired"
                  className={cn(
                    "text-left rounded-xl border p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                    intent === "acquired"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:border-primary/40",
                  )}
                  aria-pressed={intent === "acquired"}
                >
                  <div className="text-sm font-semibold">I bought these notes</div>
                  <div className="text-xs text-muted-foreground mt-0.5">
                    Acquired from a prior holder. Captures acquisition price + date
                    separately from face value (required for cost basis and year-end interest totals).
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setIntent("originated")}
                  data-testid="notes-import-intent-originated"
                  className={cn(
                    "text-left rounded-xl border p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                    intent === "originated"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:border-primary/40",
                  )}
                  aria-pressed={intent === "originated"}
                >
                  <div className="text-sm font-semibold">I originated these notes</div>
                  <div className="text-xs text-muted-foreground mt-0.5">
                    Carried paper from selling a parcel. Single principal +
                    payment terms; no separate basis tracking.
                  </div>
                </button>
              </div>
            </div>

            {intent === "acquired" ? (
              // Acquired notes go through the note-tape import (V-Notes-1 N1):
              // refusal before build, row-level errors with fixes, provenance
              // on every field. The old acquired path invented missing terms.
              <NoteTapeImport onDone={() => handleClose()} />
            ) : (
            <>
            <button
              type="button"
              className="w-full border-2 border-dashed border-border rounded-xl p-10 text-center cursor-pointer hover:border-primary/50 hover:bg-primary/5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files[0];
                if (f) handleFileChange(f);
              }}
              onClick={() => document.getElementById("notes-csv-input")?.click()}
              aria-label="Upload CSV file: drop a file here or activate to browse"
            >
              <FileText className="w-10 h-10 text-muted-foreground mx-auto mb-3" aria-hidden="true" />
              <p className="font-medium mb-1">Drop your CSV here or click to browse</p>
              <p className="text-sm text-muted-foreground">
                Supports any CSV with note data
              </p>
            </button>
            <input
              id="notes-csv-input"
              type="file"
              accept=".csv"
              className="hidden"
              onChange={(e) => handleFileChange(e.target.files?.[0] || null)}
            />
            <div className="text-xs text-muted-foreground bg-muted/40 rounded-card p-3 space-y-1">
              <p className="font-medium text-foreground">CSV import tips:</p>
              <p>1. Export notes from your current platform as CSV</p>
              <p>2. Upload the downloaded file here</p>
              <p>3. Review the field mapping in the next step</p>
            </div>
            </>
            )}
          </div>
        )}

        {/* Step: Field mapping */}
        {step === "map" && (
          <div className="space-y-4 py-2">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <FileText className="w-4 h-4" aria-hidden="true" />
              <span className="font-medium text-foreground">{file?.name}</span>
              <span>· {previewRows.length > 0 ? "Preview ready" : ""}</span>
            </div>

            <div className="rounded-xl border border-border overflow-hidden">
              <div className="grid grid-cols-3 bg-muted/50 px-4 py-2.5 text-xs font-semibold text-muted-foreground">
                <div>CSV column</div>
                <div>Sample value</div>
                <div>Map to RangeMeridian field</div>
              </div>
              <div className="divide-y divide-border/50 max-h-64 overflow-y-auto">
                {csvColumns.map((col) => (
                  <div key={col} className="grid grid-cols-3 px-4 py-2.5 items-center gap-2">
                    <div className="text-sm font-medium truncate" title={col}>{col}</div>
                    <div className="text-xs text-muted-foreground truncate">
                      {previewRows[0]?.[col] || "—"}
                    </div>
                    <Select
                      value={fieldMap[col] || "__skip__"}
                      onValueChange={(val) => setFieldMap((prev) => ({ ...prev, [col]: val }))}
                    >
                      <SelectTrigger className="h-8 text-xs" aria-label={`RangeMeridian field for ${col}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {fieldChoices.map((f) => (
                          <SelectItem key={f.value} value={f.value} className="text-xs">
                            {fieldLabel(f)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
              </div>
            </div>

            <p className="text-xs text-muted-foreground">
              Fields marked * are required. Columns mapped to "Skip" will be ignored.
            </p>
            {intent === "originated" && (
              <p className="text-xs text-muted-foreground" data-testid="notes-import-seasoned-hint">
                For a loan whose first payment date has passed, also map Next Payment Date or Paid Through
                Date, and Current Balance. Without them we can't tell what is still due, so the row is refused.
              </p>
            )}
          </div>
        )}

        {/* Step: Importing */}
        {step === "importing" && (
          <div
            role="status"
            aria-busy="true"
            aria-live="polite"
            className="py-12 flex flex-col items-center gap-4"
          >
            <Loader2 className="w-10 h-10 text-primary animate-spin" aria-hidden="true" />
            <p className="font-medium">Importing notes…</p>
            <p className="text-sm text-muted-foreground">
              Creating borrower profiles and note records.
            </p>
          </div>
        )}

        {/* Step: Done */}
        {step === "done" && result && (
          <div className="py-6 space-y-5">
            {result.successCount === 0 ? (
              <div role="alert" className="flex items-start gap-3 p-4 rounded-xl bg-destructive/10 border border-destructive/20">
                <AlertCircle className="w-6 h-6 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <p className="font-semibold">No notes were imported</p>
                  <p className="text-sm text-muted-foreground">
                    {result.totalRows === 0
                      ? "The file has no rows under its header."
                      : "Each row needs a fix, listed below. Nothing was saved, so you can correct the file and import it again."}
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-3 p-4 rounded-xl bg-acr-pos/10 border border-acr-pos/20">
                <CheckCircle2 className="w-6 h-6 text-acr-pos shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Import complete</p>
                  <p className="text-sm text-muted-foreground">
                    {result.successCount} of {result.totalRows} notes imported successfully.
                    {result.errorCount > 0 && ` ${result.errorCount} rows had errors.`}
                  </p>
                </div>
              </div>
            )}

            {result.errors.length > 0 && (
              <div className="space-y-2">
                <p className="text-sm font-medium text-destructive flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4" /> Rows with errors
                </p>
                <div className="rounded-card border border-destructive/20 divide-y divide-border/50 max-h-40 overflow-y-auto">
                  {result.errors.slice(0, 20).map((e) => (
                    <div key={e.row} className="px-3 py-2 text-xs">
                      <span className="font-medium">Row {e.row}:</span>{" "}
                      <span className="text-muted-foreground">{e.error}</span>
                    </div>
                  ))}
                  {result.errors.length > 20 && (
                    <div className="px-3 py-2 text-xs text-muted-foreground">
                      …and {result.errors.length - 20} more
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <DialogFooter className="gap-2">
          {step === "upload" && (
            <Button variant="outline" onClick={handleClose}>{Verbs.CANCEL}</Button>
          )}
          {step === "map" && (
            <>
              <Button variant="outline" onClick={() => setStep("upload")}>
                ← Back
              </Button>
              <Button onClick={handleImport}>
                {Verbs.IMPORT} {csvColumns.length > 0 ? "notes" : ""}
              </Button>
            </>
          )}
          {step === "done" && (
            <Button onClick={handleClose}>Done</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
