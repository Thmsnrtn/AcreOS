/**
 * Import tax certificates from a CSV — the bulk path behind "bring in your
 * certificates". The file is parsed here (the same parser the lead importer
 * uses), each column is mapped to a certificate field, and every row is sent
 * to POST /api/tax-certificates/import/preview, which judges it with the SAME
 * rule as a single "Add certificate" (deadline computed from the encoded state
 * rule, the deed for a no-redemption state, or the county's own deadline with
 * its source — never a guessed one) and checks duplicates. Nothing is written
 * until every row is clean; then POST /api/tax-certificates/import writes all
 * of them in one transaction, or none.
 */
import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, Upload } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { parseCsv } from "@shared/leads/csvImportMapping";
import { formatCents } from "@shared/finance/cents";
import { readCsvFile } from "@shared/csv/decodeCsvText";

/** Mirrors TAX_CERT_IMPORT_MAX_ROWS on the server, which refuses above it. */
const MAX_ROWS = 2_000;

export type CertImportField =
  | "state" | "county" | "apn" | "certificateNumber" | "saleType" | "saleDate"
  | "purchaseAmount" | "rate" | "ownerName" | "ownerOccupied"
  | "redemptionDeadline" | "redemptionDeadlineSource";

export const CERT_IMPORT_FIELDS: ReadonlyArray<{ key: CertImportField; label: string; required?: boolean; aliases: string[] }> = [
  { key: "state", label: "State", required: true, aliases: ["state", "st", "state code"] },
  { key: "county", label: "County", required: true, aliases: ["county", "county name"] },
  { key: "apn", label: "APN / parcel number", required: true, aliases: ["apn", "parcel", "parcel number", "parcel id", "parcel no", "pin", "folio", "folio number", "account number", "parcel apn"] },
  { key: "certificateNumber", label: "Certificate number", aliases: ["certificate number", "certificate", "certificate no", "certificate id", "cert", "cert number", "cert no", "cert id"] },
  { key: "saleType", label: "Sale type", aliases: ["sale type", "type", "certificate type", "lien type"] },
  { key: "saleDate", label: "Sale date", required: true, aliases: ["sale date", "date of sale", "auction date", "sold date", "issue date", "purchase date"] },
  { key: "purchaseAmount", label: "Purchase amount ($)", required: true, aliases: ["purchase amount", "amount", "amount paid", "face amount", "face value", "certificate amount", "bid amount", "purchase price", "price"] },
  { key: "rate", label: "Interest / bid-down rate (%)", aliases: ["rate", "interest rate", "bid rate", "bid down rate", "winning rate", "interest", "rate percent"] },
  { key: "ownerName", label: "Owner name", aliases: ["owner", "owner name", "owner of record", "taxpayer", "taxpayer name"] },
  { key: "ownerOccupied", label: "Owner-occupied at sale (yes / no)", aliases: ["owner occupied", "owner occupied at sale", "homestead"] },
  { key: "redemptionDeadline", label: "County redemption deadline", aliases: ["redemption deadline", "redemption date", "redemption expires", "redemption expiration", "redemption expiration date"] },
  { key: "redemptionDeadlineSource", label: "Where the deadline came from", aliases: ["deadline source", "redemption source", "redemption deadline source", "source"] },
];

const SKIP = "skip";
type Mapping = Partial<Record<CertImportField, number>>;
type SaleType = "lien" | "deed" | "redeemable_deed";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Header → field, exact alias matches first, then a header containing a long alias. Each header is used once. */
export function suggestCertMapping(headers: string[]): Mapping {
  const mapping: Mapping = {};
  const used = new Set<number>();
  const normalized = headers.map(norm);
  for (const pass of ["exact", "contains"] as const) {
    for (const f of CERT_IMPORT_FIELDS) {
      if (mapping[f.key] !== undefined) continue;
      const at = normalized.findIndex((h, i) =>
        !used.has(i) && f.aliases.some((a) => (pass === "exact" ? h === a : a.length >= 6 && h.includes(a))),
      );
      if (at >= 0) {
        mapping[f.key] = at;
        used.add(at);
      }
    }
  }
  return mapping;
}

/** "6/1/2024" → "2024-06-01". Anything else passes through for the server to judge. */
export function toIsoDate(raw: string): string {
  const s = raw.trim();
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (us) return `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
  return s;
}

/** "$1,234.50" → 123450 cents; unreadable text passes through (the server names it). */
export function dollarsToCents(raw: string): number | string {
  const s = raw.replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return raw.trim();
  return Math.round(Number(s) * 100);
}

/** "14.25%" → 1425 basis points; unreadable text passes through. */
export function percentToBps(raw: string): number | string {
  const s = raw.replace(/[%\s]/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return raw.trim();
  return Math.round(Number(s) * 100);
}

function saleTypeOf(raw: string): string {
  const s = norm(raw);
  if (["lien", "tax lien", "certificate", "tax certificate", "tax lien certificate"].includes(s)) return "lien";
  if (["deed", "tax deed"].includes(s)) return "deed";
  if (["redeemable deed", "redeemable tax deed"].includes(s)) return "redeemable_deed";
  return raw.trim();
}

function yesNo(raw: string): boolean | string {
  const s = norm(raw);
  if (["yes", "y", "true", "1", "x"].includes(s)) return true;
  if (["no", "n", "false", "0"].includes(s)) return false;
  return raw.trim();
}

/** One CSV row → the create fields. Empty cells are left out; a blank sale type takes the file's default. */
export function mapCertRow(cells: string[], mapping: Mapping, defaultSaleType: SaleType): Record<string, unknown> {
  const cell = (f: CertImportField) => {
    const i = mapping[f];
    return i === undefined ? "" : (cells[i] ?? "").trim();
  };
  const out: Record<string, unknown> = {};
  const put = (k: string, v: unknown) => { if (v !== "" && v !== undefined) out[k] = v; };
  put("state", cell("state").toUpperCase());
  put("county", cell("county"));
  put("apn", cell("apn"));
  put("certificateNumber", cell("certificateNumber"));
  out.saleType = cell("saleType") ? saleTypeOf(cell("saleType")) : defaultSaleType;
  put("saleDate", cell("saleDate") && toIsoDate(cell("saleDate")));
  put("purchaseAmountCents", cell("purchaseAmount") && dollarsToCents(cell("purchaseAmount")));
  put("bidDownRateBps", cell("rate") && percentToBps(cell("rate")));
  put("ownerName", cell("ownerName"));
  put("ownerOccupiedAtSale", cell("ownerOccupied") && yesNo(cell("ownerOccupied")));
  put("redemptionDeadline", cell("redemptionDeadline") && toIsoDate(cell("redemptionDeadline")));
  put("redemptionDeadlineSource", cell("redemptionDeadlineSource"));
  return out;
}

interface RowVerdict {
  index: number;
  ok: boolean;
  errors?: string[];
  redemptionDeadline?: string;
  deadlineSource?: "computed_preliminary" | "operator_entered";
  status?: "active" | "deed_obtained";
}
interface Verdict {
  rows: RowVerdict[];
  counts: { total: number; ok: number; failed: number };
}

/** A mapped amount: exact money when it parsed, the cell as written when it did not. */
const amountCell = (v: unknown) => (typeof v === "number" ? formatCents(v) : String(v ?? "—"));

export function ImportCertificatesDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { toast } = useToast();
  const [fileName, setFileName] = useState("");
  const [headers, setHeaders] = useState<string[]>([]);
  const [cells, setCells] = useState<string[][]>([]);
  const [mapping, setMapping] = useState<Mapping>({});
  const [defaultSaleType, setDefaultSaleType] = useState<SaleType>("lien");
  const [fileError, setFileError] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<Verdict | null>(null);

  const reset = () => {
    setFileName(""); setHeaders([]); setCells([]); setMapping({});
    setDefaultSaleType("lien"); setFileError(null); setVerdict(null);
  };

  const rows = useMemo(
    () => cells.filter((r) => r.some((c) => c.trim() !== "")).map((r) => mapCertRow(r, mapping, defaultSaleType)),
    [cells, mapping, defaultSaleType],
  );
  const missingRequired = CERT_IMPORT_FIELDS.filter((f) => f.required && mapping[f.key] === undefined);

  const onFile = async (file: File) => {
    reset();
    setFileName(file.name);
    try {
      const parsed = parseCsv(await readCsvFile(file));
      const body = parsed.rows.filter((r) => r.some((c) => c.trim() !== ""));
      if (parsed.headers.length === 0 || body.length === 0) {
        setFileError("This file has no certificate rows under its header row.");
        return;
      }
      if (body.length > MAX_ROWS) {
        setFileError(`One import can hold at most ${MAX_ROWS.toLocaleString()} certificates; this file has ${body.length.toLocaleString()}. Split it and import each part.`);
        return;
      }
      setHeaders(parsed.headers);
      setCells(body);
      setMapping(suggestCertMapping(parsed.headers));
    } catch {
      setFileError("This file couldn't be read as a CSV. Save it from your spreadsheet as CSV and try again.");
    }
  };

  const setField = (f: CertImportField, value: string) => {
    setVerdict(null);
    setMapping((m) => {
      const next = { ...m };
      if (value === SKIP) delete next[f];
      else next[f] = Number(value);
      return next;
    });
  };

  // allow-no-invalidation: the preview writes nothing; its verdict lives in local state
  const preview = useMutation({
    mutationFn: async () => (await (await apiRequest("POST", "/api/tax-certificates/import/preview", { rows })).json()) as Verdict,
    onSuccess: (v) => setVerdict(v),
    onError: (err: unknown) => toast({ title: "Couldn't check the file", description: err instanceof Error ? err.message : "Try again.", variant: "destructive" }),
  });

  const commit = useMutation({
    mutationFn: async () => (await (await apiRequest("POST", "/api/tax-certificates/import", { rows })).json()) as { created: number },
    onSuccess: (r) => {
      toast({ title: `${r.created.toLocaleString()} certificates imported`, description: "Their redemption deadlines are now on the clock." });
      queryClient.invalidateQueries({ queryKey: ["/api/tax-certificates"] });
      queryClient.invalidateQueries({ queryKey: ["/api/tax-certificates/dashboard/summary"] });
      reset();
      onOpenChange(false);
    },
    onError: (err: unknown) => {
      // A refused import carries each row's verdict: show them, nothing was written.
      const details = err instanceof ApiError ? (err.body as { details?: Verdict } | null)?.details : undefined;
      if (details?.rows) setVerdict(details);
      toast({ title: "Nothing was imported", description: err instanceof Error ? err.message : "Try again.", variant: "destructive" });
    },
  });

  const canImport = verdict !== null && verdict.counts.failed === 0 && verdict.counts.total === rows.length && rows.length > 0;

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); onOpenChange(o); }}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Import certificates</DialogTitle>
          <DialogDescription>
            Bring in the certificates you already hold from a CSV. Each row is checked with the same rules as
            adding one by hand. Nothing is imported until every row is clean — then all of them are, or none.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-1">
            <Label htmlFor="cert-import-file">CSV file</Label>
            <div className="flex items-center gap-2">
              <Upload className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <Input
                id="cert-import-file"
                type="file"
                accept=".csv,text/csv"
                data-testid="cert-import-file"
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void onFile(f); }}
              />
            </div>
            {fileName && !fileError && <p className="text-xs text-muted-foreground">{fileName} — {cells.length.toLocaleString()} rows</p>}
            {fileError && <p role="alert" className="text-sm text-destructive">{fileError}</p>}
          </div>

          {headers.length > 0 && (
            <fieldset className="space-y-3 rounded-md border border-border/60 p-3">
              <legend className="px-1 text-xs font-medium">Match your columns</legend>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {CERT_IMPORT_FIELDS.map((f) => {
                  const id = `cert-import-map-${f.key}`;
                  return (
                    <div key={f.key} className="space-y-1">
                      <Label htmlFor={id} className="text-xs">{f.label}{f.required ? " *" : ""}</Label>
                      <Select value={mapping[f.key] === undefined ? SKIP : String(mapping[f.key])} onValueChange={(v) => setField(f.key, v)}>
                        <SelectTrigger id={id}><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value={SKIP}>Not in this file</SelectItem>
                          {headers.map((h, i) => <SelectItem key={`${h}-${i}`} value={String(i)}>{h || `Column ${i + 1}`}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                  );
                })}
                <div className="space-y-1">
                  <Label htmlFor="cert-import-default-type" className="text-xs">Sale type when a row has none</Label>
                  <Select value={defaultSaleType} onValueChange={(v) => { setVerdict(null); setDefaultSaleType(v as SaleType); }}>
                    <SelectTrigger id="cert-import-default-type"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="lien">Lien</SelectItem>
                      <SelectItem value="deed">Deed</SelectItem>
                      <SelectItem value="redeemable_deed">Redeemable deed</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <p className="text-caption text-muted-foreground">
                Amounts are read as dollars, rates as percents. Dates may be YYYY-MM-DD or M/D/YYYY. A county
                redemption deadline is only used for a state RangeMeridian has no rule for, and needs its source.
              </p>
              {missingRequired.length > 0 && (
                <p role="alert" className="text-sm text-destructive">
                  Match a column for: {missingRequired.map((f) => f.label).join(", ")}.
                </p>
              )}
            </fieldset>
          )}

          {verdict && (
            <div className="space-y-2" data-testid="cert-import-preview">
              <p className="flex items-center gap-2 text-sm" role="status">
                {verdict.counts.failed === 0
                  ? <CheckCircle2 className="h-4 w-4 text-acr-pos" aria-hidden="true" />
                  : <AlertCircle className="h-4 w-4 text-destructive" aria-hidden="true" />}
                {verdict.counts.ok.toLocaleString()} ready · {verdict.counts.failed.toLocaleString()} need a fix
                {verdict.counts.failed > 0 && " — fix them in the file and choose it again, or change the column matches."}
              </p>
              <div className="max-h-80 overflow-auto rounded-md border border-border/60">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-14">Row</TableHead>
                      <TableHead>APN</TableHead>
                      <TableHead>County</TableHead>
                      <TableHead>Sale date</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead>Redemption deadline / problem</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {verdict.rows.map((v) => {
                      const r = rows[v.index] ?? {};
                      return (
                        <TableRow key={v.index}>
                          <TableCell className="tabular-nums text-muted-foreground">{v.index + 1}</TableCell>
                          <TableCell className="font-mono text-xs">{String(r.apn ?? "—")}</TableCell>
                          <TableCell className="text-xs">{[r.county, r.state].filter(Boolean).join(", ") || "—"}</TableCell>
                          <TableCell className="text-xs">{String(r.saleDate ?? "—")}</TableCell>
                          <TableCell className="text-right text-xs tabular-nums">{amountCell(r.purchaseAmountCents)}</TableCell>
                          <TableCell className="text-xs">
                            {v.ok ? (
                              v.status === "deed_obtained"
                                ? "No redemption in this state — recorded as the deed"
                                : `${formatDate(v.redemptionDeadline ?? "")}${v.deadlineSource === "operator_entered" ? " (county's, as entered)" : " (computed, preliminary)"}`
                            ) : (
                              <span className="text-destructive">{(v.errors ?? []).join(" ")}</span>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => { reset(); onOpenChange(false); }}>{Verbs.CANCEL}</Button>
          <Button
            variant="secondary"
            onClick={() => preview.mutate()}
            disabled={rows.length === 0 || missingRequired.length > 0 || preview.isPending || commit.isPending}
            data-testid="cert-import-preview-button"
          >
            {preview.isPending ? "Checking…" : verdict ? "Check again" : "Check rows"}
          </Button>
          <Button onClick={() => commit.mutate()} disabled={!canImport || commit.isPending} data-testid="cert-import-commit">
            {commit.isPending ? "Importing…" : `Import ${rows.length.toLocaleString()} certificates`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
