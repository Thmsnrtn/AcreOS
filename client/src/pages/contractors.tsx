/**
 * /contractors — bench list w/ YTD totals + 1099-NEC entry point (FF-3).
 *
 * Devon §4: "1099-NEC for every sub I paid >$600 — Fail. No contractor
 * entity, no W-9 storage, no YTD totals, no form generator."
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { Users, PlusCircle, FileText, AlertTriangle } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { getErrorMessage, getErrorTitle } from "@/lib/error-utils";
import { TableScroll } from "@/components/ui/table";
import { useUserPermissions } from "@/hooks/use-organization";
import { Verbs } from "@/lib/labels";
import { formatCents } from "@shared/finance/cents";
import {
  EditContractorDialog, PaymentsDialog, RecordPaymentDialog, type ContractorFacts,
} from "@/components/contractors/contractor-dialogs";

interface Contractor extends ContractorFacts {
  /** Everything paid this calendar year, by date paid. */
  ytdPaidCents: number;
  /** The part of it that is added to a 1099-NEC (not card, not payment app). */
  ytdCountedCents: number;
  lifetimePaidCents: number;
  /** Everything paid in each calendar year that has a payment. */
  paidByYear: Record<string, number>;
}

interface ContractorList {
  contractors: Contractor[];
  /** The organization's own calendar year and day. */
  year: number;
  today: string;
  /** The server's NEC_THRESHOLD_CENTS (server/services/form1099NecPayer.ts). The copy below states the same figure. */
  necThresholdCents: number;
}

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

export default function ContractorsPage() {
  useDocumentTitle("Contractors — RangeMeridian");
  const { toast } = useToast();
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [businessName, setBusinessName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [taxId, setTaxId] = useState("");
  const [taxIdType, setTaxIdType] = useState<"ein" | "ssn">("ein");

  const [open, setOpen] = useState<{ what: "pay" | "payments" | "edit"; contractor: Contractor } | null>(null);
  /** The year whose payments are shown; null follows the organization's own year. */
  const [pickedYear, setPickedYear] = useState<number | null>(null);
  const viewOnly = useUserPermissions().data?.role === "viewer";

  const list = useQuery<ContractorList>({
    queryKey: ["/api/contractors"],
    queryFn: async () => {
      const res = await fetch("/api/contractors", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const create = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/contractors", {
        method: "POST", credentials: "include", headers: csrf(),
        body: JSON.stringify({
          name, businessName, email, phone,
          // Server-side encryption-at-rest is handled by the contractors
          // route handler (AES-256-GCM via ENCRYPTION_KEY). The wire field
          // name is preserved for API stability.
          taxIdEncrypted: taxId,
          taxIdType,
        }),
      });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Contractor added" });
      queryClient.invalidateQueries({ queryKey: ["/api/contractors"] });
      setShowCreate(false);
      setName(""); setBusinessName(""); setEmail(""); setPhone(""); setTaxId("");
    },
    onError: (error) => {
      const title = getErrorTitle(error);
      const description = getErrorMessage(error);
      toast({ title, description, variant: "destructive" });
    },
  });

  const book = list.data;
  const year = pickedYear ?? book?.year ?? 0;
  const isThisYear = year === book?.year;
  const years = book
    ? [...new Set([book.year, year, ...book.contractors.flatMap((c) => Object.keys(c.paidByYear).map(Number))])].sort((a, b) => b - a)
    : [];
  const paidIn = (c: Contractor) => c.paidByYear[year] ?? 0;
  const rows = book ? [...book.contractors].sort((a, b) => paidIn(b) - paidIn(a)) : [];
  const overThreshold = book?.contractors.filter((c) => c.ytdCountedCents >= book.necThresholdCents).length;

  return (
    <PageShell label="Contractors">
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <Users className="w-6 h-6 text-primary" aria-hidden="true" />
            Contractors
          </h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            Sub bench with YTD payment totals. Auto-flags contractors over the
            1099-NEC reporting threshold RangeMeridian currently applies ($600) so
            you're not chasing W-9s in December. The $600 reporting threshold
            has not been confirmed for this tax year — confirm it with your tax
            professional. RangeMeridian flags against the unconfirmed figure so no one
            is missed while it is confirmed; the flag is a reminder, not a
            determination that a form is owed. A contractor under it may still
            need one. Only cash, checks and bank transfers are counted; card and
            payment-app payments are listed but left out, because the card
            company or app normally reports those on a 1099-K.
          </p>
        </div>
        <div className="flex flex-wrap lg:flex-nowrap items-center gap-2">
          <Button asChild variant="outline">
            <Link href="/contractors/1099-nec">
              <FileText className="w-4 h-4 mr-1" aria-hidden="true" />
              1099-NEC{overThreshold === undefined ? "" : ` (${overThreshold})`}
            </Link>
          </Button>
          {!viewOnly && (
            <Button onClick={() => setShowCreate((v) => !v)}>
              <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" />
              {showCreate ? "Cancel" : "Add contractor"}
            </Button>
          )}
        </div>
      </div>

      {showCreate && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle className="text-base">New contractor</CardTitle>
            <CardDescription>Tax ID is required to issue a 1099-NEC. Add it now, or later with Edit.</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <div><Label className="text-xs" htmlFor="contractor-name">Name *</Label><Input id="contractor-name" value={name} onChange={(e) => setName(e.target.value)} className="h-9" /></div>
            <div><Label className="text-xs" htmlFor="contractor-business-name">Business name</Label><Input id="contractor-business-name" value={businessName} onChange={(e) => setBusinessName(e.target.value)} className="h-9" placeholder="Marcus Construction LLC" /></div>
            <div><Label className="text-xs" htmlFor="contractor-email">Email</Label><Input id="contractor-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="h-9" /></div>
            <div><Label className="text-xs" htmlFor="contractor-phone">Phone</Label><Input id="contractor-phone" value={phone} onChange={(e) => setPhone(e.target.value)} className="h-9" /></div>
            <div><Label className="text-xs">Tax ID type</Label>
              <select className="h-9 border rounded px-2 w-full" value={taxIdType} onChange={(e) => setTaxIdType(e.target.value as any)}>
                <option value="ein">EIN</option>
                <option value="ssn">SSN</option>
              </select>
            </div>
            <div><Label className="text-xs" htmlFor="contractor-tax-id">Tax ID</Label><Input id="contractor-tax-id" value={taxId} onChange={(e) => setTaxId(e.target.value)} className="h-9" placeholder="XX-XXXXXXX" /></div>
            <div className="col-span-full">
              <Button disabled={!name || create.isPending} onClick={() => create.mutate()}>Add contractor</Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-0">
          {list.isError ? (
            <QueryErrorFor q={list} what="contractors" />
          ) : list.isLoading ? (
            <Skeleton className="h-32 m-4" />
          ) : book && book.contractors.length > 0 ? (
            <>
            {years.length > 1 && <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
              <Label htmlFor="contractors-year" className="text-xs">Show payments made in</Label>
              <Select value={String(year)} onValueChange={(v) => setPickedYear(Number(v) === book.year ? null : Number(v))}>
                <SelectTrigger id="contractors-year" className="h-9 w-28"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {years.map((y) => <SelectItem key={y} value={String(y)}>{y}</SelectItem>)}
                </SelectContent>
              </Select>
              {!isThisYear && (
                <p className="text-xs text-muted-foreground" data-testid="contractors-past-year">
                  The totals you recorded for {year}, card and payment-app payments included. They don't say whether a form is owed.
                </p>
              )}
            </div>}
            <TableScroll>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
                  <th className="px-3 py-2 text-left font-medium">Name</th>
                  <th className="px-3 py-2 text-left font-medium">Business</th>
                  <th className="px-3 py-2 text-left font-medium">Tax ID</th>
                  <th className="px-3 py-2 text-right font-medium">Paid in {year}</th>
                  <th className="px-3 py-2 text-right font-medium">Lifetime</th>
                  {isThisYear && <th className="px-3 py-2 text-left font-medium">1099 status</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id} className="border-b border-border/40">
                    <td className="px-3 py-2 font-medium">
                      {c.name}
                      <div className="-ml-2 flex flex-wrap">
                        {!viewOnly && (
                          <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" aria-label={`Record a payment to ${c.name}`} onClick={() => setOpen({ what: "pay", contractor: c })}>
                            Record payment
                          </Button>
                        )}
                        <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" aria-label={`Payments to ${c.name}`} onClick={() => setOpen({ what: "payments", contractor: c })}>
                          Payments
                        </Button>
                        {!viewOnly && (
                          <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" aria-label={`Edit ${c.name}`} onClick={() => setOpen({ what: "edit", contractor: c })}>
                            {Verbs.EDIT}
                          </Button>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{c.businessName || "—"}</td>
                    <td className="px-3 py-2 font-mono text-xs">{c.taxIdMasked}</td>
                    <td className="px-3 py-2 text-right">
                      {formatCents(paidIn(c))}
                      {isThisYear && c.ytdCountedCents !== c.ytdPaidCents && (
                        <p className="text-xs text-muted-foreground">{formatCents(c.ytdCountedCents)} toward 1099-NEC</p>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right text-muted-foreground">{formatCents(c.lifetimePaidCents)}</td>
                    {isThisYear && <td className="px-3 py-2">
                      {c.ytdCountedCents >= book.necThresholdCents ? (
                        c.taxIdMasked === "—" ? (
                          <Badge variant="destructive" className="text-xs"><AlertTriangle className="w-3 h-3 mr-1" /> need W-9</Badge>
                        ) : (
                          <Badge variant="default" className="text-xs">over threshold — W-9 on file</Badge>
                        )
                      ) : (
                        <Badge variant="outline" className="text-xs">below current threshold</Badge>
                      )}
                    </td>}
                  </tr>
                ))}
              </tbody>
            </table>
            </TableScroll>
            </>
          ) : (
            <div className="p-8 text-center text-sm text-muted-foreground">
              No contractors yet. Add your sub bench above so YTD totals + 1099-NEC tracking start working.
            </div>
          )}
        </CardContent>
      </Card>
      {open?.what === "pay" && book && (
        <RecordPaymentDialog contractor={open.contractor} today={book.today} onClose={() => setOpen(null)} />
      )}
      {open?.what === "payments" && (
        <PaymentsDialog contractor={open.contractor} viewOnly={viewOnly} onClose={() => setOpen(null)} />
      )}
      {open?.what === "edit" && <EditContractorDialog contractor={open.contractor} onClose={() => setOpen(null)} />}
    </PageShell>
  );
}
