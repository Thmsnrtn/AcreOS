/**
 * "Correct what was typed": the parcel, county, sale date, amount, rate,
 * certificate number and type of one tax certificate. It sends only what
 * changed, through PATCH /api/tax-certificates/:id.
 *
 * After saving it stays open to say what followed: whether the redemption
 * deadline was worked out again or kept, which notices still state the old
 * figures, and that a linked property keeps its own price and date. A
 * certificate cancelled only because it was typed wrongly is corrected and made
 * active again here, because its parcel and sale date cannot be added twice.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { FilePenLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useUserPermissions } from "@/hooks/use-organization";
import { refusalMessage } from "@/lib/error-utils";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { todayForInput } from "@/lib/calendar-date";
import { parseDollarsInput } from "@/lib/dollars-input";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { CORRECTED_FIELD_LABELS, type CertificateChange, type CertificateCorrection, type CorrectionResult } from "@shared/tax/correction";

interface CertificateRecord {
  state: string;
  county: string;
  apn: string;
  certificateNumber: string | null;
  saleType: "lien" | "deed" | "redeemable_deed";
  saleDate: string;
  purchaseAmountCents: number;
  bidDownRateBps: number | null;
  redemptionDeadline: string;
  status: "active" | "redeemed" | "expired_to_deed" | "deed_obtained" | "cancelled";
  redeemedAt: string | null;
}
interface CertificateAnswer {
  certificate: CertificateRecord;
  correcting: { deadlineIsEntered: boolean; noRedemption: boolean; linkedProperty: { id: number; apn: string; county: string } | null };
}

const SALE_TYPE_LABEL: Record<CertificateRecord["saleType"], string> = { lien: "Lien", deed: "Deed", redeemable_deed: "Redeemable deed" };
const usd = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const FIELD_CLASS = "h-9 w-full rounded-md border bg-background px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A percentage typed by hand → basis points; null when blank, undefined when it cannot be read. */
function bpsOf(raw: string): number | null | undefined {
  const v = raw.replace(/[%\s]/g, "");
  if (v === "") return null;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(v)) return undefined;
  const bps = Math.round(Number(v) * 100);
  return bps <= 10_000 ? bps : undefined;
}

function valueText(field: CertificateChange["field"], value: string | number | null): string {
  if (value === null) return "none";
  if (field === "purchaseAmountCents") return usd(Number(value));
  if (field === "bidDownRateBps") return `${(Number(value) / 100).toFixed(2)}%`;
  if (field === "saleDate" || field === "redemptionDeadline") return formatDate(String(value));
  if (field === "saleType") return SALE_TYPE_LABEL[value as CertificateRecord["saleType"]] ?? String(value);
  if (field === "status") return value === "active" ? "Active" : value === "cancelled" ? "Cancelled" : "Deed obtained";
  return String(value);
}

/** One line per changed value: "Amount paid: $9,000.00 → $900.00". */
function ChangeLines({ changes }: { changes: CertificateChange[] }) {
  return (
    <ul>
      {changes.map((c) => (
        <li key={c.field}>{CORRECTED_FIELD_LABELS[c.field]}: {valueText(c.field, c.from)} <span aria-hidden="true">→</span><span className="sr-only">changed to</span> {valueText(c.field, c.to)}</li>
      ))}
    </ul>
  );
}

/** The corrections made to a certificate, for its position record. */
export function CorrectionHistory({ corrections }: { corrections: CertificateCorrection[] }) {
  return (
    <ul className="space-y-1 text-xs" data-testid="ledger-corrections">
      {corrections.map((c) => <li key={c.at}>{formatDate(c.on)}<ChangeLines changes={c.changes} /></li>)}
    </ul>
  );
}

export function CorrectCertificate({ certificateId, label, onCorrected }: { certificateId: string; label: string; onCorrected: (label: string) => void }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<CorrectionResult | null>(null);
  // Same people as "Update status": the server takes it from owners and admins only.
  const role = useUserPermissions().data?.role;
  const q = useQuery<CertificateAnswer>({ queryKey: [`/api/tax-certificates/${certificateId}`], enabled: open && done === null });
  if (role && role !== "owner" && role !== "admin") return null;
  const change = (next: boolean) => {
    setOpen(next);
    if (next) setDone(null);
  };
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => change(true)} data-testid="button-correct-certificate">
        <FilePenLine className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
        Correct what was typed
      </Button>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Correct what was typed — {label}</DialogTitle>
            <DialogDescription>For a mistake made when this certificate was entered. This changes your records in RangeMeridian only, and the old values stay on its position record.</DialogDescription>
          </DialogHeader>
          {done ? (
            <Saved result={done} onClose={() => change(false)} />
          ) : q.isLoading ? (
            <Skeleton className="h-64" aria-label="Loading the certificate" />
          ) : q.isError || !q.data?.certificate ? (
            <QueryErrorState error={q.error} onRetry={() => void q.refetch()} isRetrying={q.isFetching} title="The certificate could not be loaded" />
          ) : (
            <CorrectionForm
              certificateId={certificateId}
              answer={q.data}
              onCancel={() => change(false)}
              onSaved={(c, result) => {
                setDone(result);
                onCorrected(`APN ${c.apn}, ${c.county} County, ${c.state}`);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function CorrectionForm({ certificateId, answer, onSaved, onCancel }: { certificateId: string; answer: CertificateAnswer; onSaved: (c: CertificateRecord, r: CorrectionResult) => void; onCancel: () => void }) {
  // What the form was opened on: a refetch behind it must not turn an untouched field into a change.
  const [{ certificate: cert, correcting }] = useState(answer);
  const [county, setCounty] = useState(cert.county);
  const [apn, setApn] = useState(cert.apn);
  const [number, setNumber] = useState(cert.certificateNumber ?? "");
  const [saleType, setSaleType] = useState(cert.saleType);
  const [saleDate, setSaleDate] = useState(cert.saleDate);
  const [amount, setAmount] = useState((cert.purchaseAmountCents / 100).toFixed(2));
  const [rate, setRate] = useState(cert.bidDownRateBps === null ? "" : (cert.bidDownRateBps / 100).toFixed(2));
  const [deadline, setDeadline] = useState(cert.redemptionDeadline);
  const [deadlineSource, setDeadlineSource] = useState("");
  const [reopen, setReopen] = useState(cert.status === "cancelled");
  const id = `correct-cert-${certificateId}`;

  const save = useMutation({
    mutationFn: async (body: Record<string, unknown>) => {
      const res = await apiRequest("PATCH", `/api/tax-certificates/${certificateId}`, body);
      return (await res.json()) as { certificate: CertificateRecord; correction: CorrectionResult };
    },
    onSuccess: (r) => {
      // Every read of this certificate: the list and its counts, the clock, the
      // position record, Today's queue, its property's costs and its quiet-title case.
      queryClient.invalidateQueries({
        predicate: ({ queryKey: [k] }) =>
          typeof k === "string" && (k.startsWith("/api/tax-certificates") || k.startsWith("/api/quiet-title") || k === "/api/today" || k.endsWith("/tax-history")),
      });
      onSaved(r.certificate, r.correction);
    },
  });

  const today = todayForInput();
  const typed = parseDollarsInput(amount);
  const bps = bpsOf(rate);
  const deadlineChanged = correcting.deadlineIsEntered && deadline !== cert.redemptionDeadline;
  const body: Record<string, unknown> = {};
  if (county.trim() !== cert.county) body.county = county.trim();
  if (apn.trim() !== cert.apn) body.apn = apn.trim();
  if ((number.trim() || null) !== cert.certificateNumber) body.certificateNumber = number.trim() || null;
  if (saleType !== cert.saleType) body.saleType = saleType;
  if (saleDate !== cert.saleDate) body.saleDate = saleDate;
  if (typed.kind === "amount" && typed.cents !== cert.purchaseAmountCents) body.purchaseAmountCents = typed.cents;
  if (bps !== undefined && bps !== cert.bidDownRateBps) body.bidDownRateBps = bps;
  if (deadlineChanged) Object.assign(body, { redemptionDeadline: deadline, redemptionDeadlineSource: deadlineSource.trim() });
  if (reopen) body.status = "active";

  const problem =
    !county.trim() ? "Enter the county."
      : !apn.trim() ? "Enter the parcel number."
        : !saleDate ? "Enter the sale date."
          : body.saleDate !== undefined && saleDate > today ? "The sale date is in the future. Enter the day the sale was held."
            : typed.kind !== "amount" ? "Enter the amount as dollars and cents, like 4,512.80."
              : bps === undefined ? "Enter the rate as a percentage from 0 to 100, like 14.25."
                : deadlineChanged && !deadline ? "Enter the redemption deadline."
                  : deadlineChanged && deadlineSource.trim().length < 3 ? "Say where the new deadline comes from, like the county's notice."
                    : null;

  return (
    <form
      className="space-y-3 text-sm"
      aria-label="Correct the certificate"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem === null && Object.keys(body).length > 0) save.mutate(body);
      }}
    >
      {cert.status === "cancelled" && (
        <div className="flex items-start gap-2 rounded-md border p-3">
          <Checkbox id={`${id}-reopen`} className="mt-0.5" checked={reopen} onCheckedChange={(v) => setReopen(v === true)} />
          <Label htmlFor={`${id}-reopen`} className="font-normal"><span className="font-medium">Make it active again.</span> Choose this if it was cancelled only because it was typed wrongly. Leave it off if the county voided it.</Label>
        </div>
      )}
      {cert.status === "redeemed" && <p className="text-xs text-muted-foreground" data-testid="correct-redeemed-note">This certificate is redeemed. What the county paid you and the day stay as recorded. Change those under Update status.</p>}
      {(cert.status === "deed_obtained" || cert.status === "expired_to_deed") && !correcting.noRedemption && (
        <p className="text-xs text-muted-foreground" data-testid="correct-deed-note">The deed is recorded as held, so a date that would still let the owner redeem is refused.</p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${id}-apn`} className="text-xs">Parcel number (APN)</Label>
          <Input id={`${id}-apn`} className="font-mono" maxLength={120} value={apn} onChange={(e) => setApn(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-county`} className="text-xs">County</Label>
          <Input id={`${id}-county`} maxLength={120} value={county} onChange={(e) => setCounty(e.target.value)} />
        </div>
        {correcting.linkedProperty && (
          <p className="text-xs text-muted-foreground sm:col-span-2" data-testid="correct-linked-note">
            Linked to your property APN {correcting.linkedProperty.apn}, {correcting.linkedProperty.county} County. The parcel number and county can only be corrected to match that property, and the property keeps its own price and date.
          </p>
        )}
        <div className="space-y-1">
          <Label htmlFor={`${id}-sale-date`} className="text-xs">Sale date</Label>
          <Input id={`${id}-sale-date`} type="date" max={today} value={saleDate} onChange={(e) => setSaleDate(e.target.value)} aria-describedby={`${id}-deadline-hint`} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-amount`} className="text-xs">Amount paid ($)</Label>
          <Input id={`${id}-amount`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </div>
        {correcting.deadlineIsEntered && (
          <>
            <div className="space-y-1">
              <Label htmlFor={`${id}-deadline`} className="text-xs">Redemption deadline</Label>
              <Input id={`${id}-deadline`} type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} aria-describedby={`${id}-deadline-hint`} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-deadline-source`} className="text-xs">Where the new deadline comes from</Label>
              <Input id={`${id}-deadline-source`} maxLength={500} placeholder="County certificate #, notice" value={deadlineSource} disabled={!deadlineChanged} onChange={(e) => setDeadlineSource(e.target.value)} />
            </div>
          </>
        )}
        <p id={`${id}-deadline-hint`} className="text-xs text-muted-foreground sm:col-span-2" data-testid="correct-deadline-hint">
          {correcting.noRedemption
            ? `RangeMeridian's rule for ${cert.state} has no redemption period, so there is no deadline to follow the sale date.`
            : correcting.deadlineIsEntered
              ? `The deadline, ${formatDate(cert.redemptionDeadline)}, was entered from the county's records. It is kept unless you change it here.`
              : `The deadline, ${formatDate(cert.redemptionDeadline)}, is worked out from the sale date. If you change the sale date, it is worked out again.`}
        </p>
        <div className="space-y-1">
          <Label htmlFor={`${id}-rate`} className="text-xs">Rate won at the sale (%)</Label>
          <Input id={`${id}-rate`} inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} aria-describedby={`${id}-rate-hint`} />
          <p id={`${id}-rate-hint`} className="text-xs text-muted-foreground">Only for a sale where the rate was bid down. Leave it blank otherwise.</p>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-number`} className="text-xs">Certificate number</Label>
          <Input id={`${id}-number`} maxLength={120} value={number} onChange={(e) => setNumber(e.target.value)} />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-type`} className="text-xs">Type</Label>
          <select id={`${id}-type`} className={FIELD_CLASS} value={saleType} onChange={(e) => setSaleType(e.target.value as CertificateRecord["saleType"])}>
            {(Object.keys(SALE_TYPE_LABEL) as CertificateRecord["saleType"][]).map((t) => <option key={t} value={t}>{SALE_TYPE_LABEL[t]}</option>)}
          </select>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">Wrong state? {cert.state} can't be changed here because each state has its own rules. Mark this one Cancelled under Update status and add it again in the right state.</p>
      {problem && <p className="text-xs text-muted-foreground" data-testid="correct-problem">{problem}</p>}
      {save.isError && (
        <p role="alert" className="rounded-md border border-destructive/40 p-3 text-destructive" data-testid="correct-refused">
          Not saved. {refusalMessage(save.error)}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onCancel}>{Verbs.CANCEL}</Button>
        <Button type="submit" size="sm" disabled={problem !== null || Object.keys(body).length === 0 || save.isPending} data-testid="button-save-correction">{save.isPending ? "Saving…" : "Save correction"}</Button>
      </div>
    </form>
  );
}

/** What the correction did, in the words the customer needs next. */
function Saved({ result: r, onClose }: { result: CorrectionResult; onClose: () => void }) {
  const before = r.changes.find((c) => c.field === "redemptionDeadline")?.from;
  const n = r.noticesWithOldFacts;
  return (
    <div className="space-y-3 text-sm" role="status" data-testid="correction-saved">
      <p className="font-medium">Saved.</p>
      <ChangeLines changes={r.changes} />
      {r.deadline.outcome === "recomputed" && (
        <p data-testid="correction-deadline">
          {before ? <>The redemption deadline was worked out again from the new sale date: it is now {formatDate(r.deadline.date)}, not {formatDate(String(before))}.</> : <>The redemption deadline was worked out again from the new sale date. It is still {formatDate(r.deadline.date)}.</>}
        </p>
      )}
      {r.deadline.outcome === "kept" && <p data-testid="correction-deadline">The redemption deadline is still {formatDate(r.deadline.date)}, because you entered it from the county's records. If it is wrong too, correct it here.</p>}
      {r.deadline.outcome === "entered" && <p data-testid="correction-deadline">The redemption deadline is now {formatDate(r.deadline.date)}, as you entered it.</p>}
      {n.count > 0 && (
        <p role="note" className="rounded-md border border-destructive/40 p-3" data-testid="correction-notices">
          {n.count === 1 ? "A redemption notice" : `${n.count} redemption notices`} already on record {n.count === 1 ? "keeps" : "keep"} the old figures{n.lastSentOn ? ` (${n.count === 1 ? "sent" : "last sent"} ${formatDate(n.lastSentOn)})` : ""}. Nothing was sent again. Check with the county whether you need to send a corrected notice.
        </p>
      )}
      {r.propertyKeepsOwnFigures && <p data-testid="correction-property">The property linked to this certificate keeps its own purchase price and date. Correct those on the property if they are wrong too.</p>}
      {r.quietTitleCaseUpdated && <p data-testid="correction-quiet-title">The quiet-title case for this certificate now shows the new parcel. Papers already made or filed keep what they said.</p>}
      <div className="flex justify-end"><Button type="button" size="sm" onClick={onClose} data-testid="button-correction-done">Done</Button></div>
    </div>
  );
}
