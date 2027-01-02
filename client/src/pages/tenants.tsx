/**
 * /tenants — tenant list (BH-2).
 *
 * Imelda §2.6: "When I'm talking to a tenant applicant, anything I write
 * down is FCRA-discoverable in an adverse-action dispute. I cannot write
 * 'seems unstable' in a tenant-applicant note. I can write 'credit score
 * 612, prior eviction 2022, denied per company criteria.'"
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { Users, PlusCircle, AlertTriangle } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { QueryErrorFor } from "@/components/query-error-state";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { isSameNumber } from "@shared/phone/sameNumber";
import { tenantDisplayName } from "@shared/rental/tenantName";
import { TableScroll } from "@/components/ui/table";

interface Tenant {
  id: string;
  firstName: string | null;
  lastName: string | null;
  isEntity: boolean;
  companyName: string | null;
  email: string | null;
  phone: string | null;
  status: string;
  smsConsent: boolean;
  screeningCreditScore: number | null;
  screeningCriteriaMet: boolean | null;
  screeningCompletedAt: string | null;
  adverseActionNoticeSentAt: string | null;
  updatedAt: string;
}

const STATUSES = ["applicant", "approved", "active", "former", "denied", "eviction"] as const;

function statusTone(s: string): "default" | "secondary" | "outline" | "destructive" {
  if (s === "active") return "secondary";
  if (s === "denied" || s === "eviction") return "destructive";
  if (s === "approved") return "default";
  return "outline";
}

export default function TenantsPage() {
  useDocumentTitle("Tenants — RangeMeridian");
  const { toast } = useToast();
  const [showCreate, setShowCreate] = useState(false);
  // The tenant whose details are in the form; null while adding a new one.
  const [editing, setEditing] = useState<Tenant | null>(null);
  const [isEntity, setIsEntity] = useState(false);
  const [company, setCompany] = useState("");
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [smsConsent, setSmsConsent] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>("all");

  // An entity (company) tenant is complete with a company name; a person needs
  // first + last. Mirrors the server's zod refinement so the button gates the
  // same way the API validates.
  const canSubmit = isEntity ? company.trim() !== "" : first.trim() !== "" && last.trim() !== "";

  const list = useQuery<{ tenants: Tenant[] }>({
    queryKey: ["/api/tenants", statusFilter],
    queryFn: async () => {
      const url = statusFilter === "all" ? "/api/tenants" : `/api/tenants?status=${statusFilter}`;
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const fill = (t: Tenant | null) => {
    setEditing(t);
    setIsEntity(t?.isEntity ?? false); setCompany(t?.companyName ?? "");
    setFirst(t?.firstName ?? ""); setLast(t?.lastName ?? "");
    setEmail(t?.email ?? ""); setPhone(t?.phone ?? ""); setSmsConsent(t?.smsConsent ?? false);
  };

  // Texting consent was given for the number on file: the tick comes off as the
  // number leaves it, and is back if the number is put back.
  const consentWasForAnotherNumber = editing?.smsConsent === true && !isSameNumber(editing.phone, phone);
  const changePhone = (next: string) => {
    if (editing?.smsConsent) {
      const still = isSameNumber(editing.phone, next);
      if (still !== isSameNumber(editing.phone, phone)) setSmsConsent(still);
    }
    setPhone(next);
  };

  const save = useMutation({
    mutationFn: async (tenantId: string | null) => {
      // For an entity tenant send companyName + isEntity and OMIT the person
      // names; for a person send first/last. Never send an empty person name as
      // a placeholder — the server rejects a blank required field.
      const body = isEntity
        ? { isEntity: true, companyName: company, email, phone, smsConsent }
        : { firstName: first, lastName: last, email, phone, smsConsent };
      if (tenantId) await apiRequest("PATCH", `/api/tenants/${tenantId}`, { isEntity: false, ...body });
      else await apiRequest("POST", "/api/tenants", body);
    },
    onSuccess: (_done, tenantId) => {
      toast({ title: tenantId ? "Tenant saved" : "Tenant added" });
      queryClient.invalidateQueries({ queryKey: ["/api/tenants"] });
      // A lease is named after the people on it.
      if (tenantId) queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      setShowCreate(false);
      fill(null);
    },
    onError: (error, tenantId) => {
      toast({ title: tenantId ? "Tenant not saved" : "Tenant not added", description: refusalMessage(error), variant: "destructive" });
    },
  });

  return (
    <PageShell label="Tenants">
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <Users className="w-6 h-6 text-primary" aria-hidden="true" />
            Tenants
          </h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            Tenants live in their own CRM, separate from acquisition leads.
            FCRA-discoverable fields use structured outcomes only.
          </p>
        </div>
        <div className="flex flex-wrap lg:flex-nowrap items-center gap-2">
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="h-9 w-32"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              {STATUSES.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button onClick={() => { fill(null); setShowCreate((v) => !v); }}>
            <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" />
            {showCreate ? Verbs.CANCEL : "Add tenant"}
          </Button>
        </div>
      </div>

      {showCreate && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle className="text-base">{editing ? `Edit ${tenantDisplayName(editing) ?? "tenant"}` : "New tenant"}</CardTitle>
            <CardDescription>SMS consent is required before sending text reminders (TCPA).</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {/* Organization / entity tenant toggle. When on, the tenant is a
                company (common for commercial leases) and is entered under a
                company name instead of a person's first/last. */}
            <div className="col-span-full">
              <label className="text-xs flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={isEntity}
                  onChange={(e) => setIsEntity(e.target.checked)}
                  data-testid="tenant-is-entity"
                />
                Organization / entity tenant (a company, not a person)
              </label>
            </div>
            {isEntity ? (
              <div className="col-span-full md:col-span-2">
                <Label className="text-xs" htmlFor="tenant-company">Company name *</Label>
                <Input id="tenant-company" value={company} onChange={(e) => setCompany(e.target.value)} className="h-9" data-testid="tenant-company-name" />
              </div>
            ) : (
              <>
                <div><Label className="text-xs" htmlFor="tenant-first-name">First name *</Label><Input id="tenant-first-name" value={first} onChange={(e) => setFirst(e.target.value)} className="h-9" /></div>
                <div><Label className="text-xs" htmlFor="tenant-last-name">Last name *</Label><Input id="tenant-last-name" value={last} onChange={(e) => setLast(e.target.value)} className="h-9" /></div>
              </>
            )}
            <div><Label className="text-xs" htmlFor="tenant-email">Email</Label><Input id="tenant-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="h-9" /></div>
            <div><Label className="text-xs" htmlFor="tenant-phone">Phone</Label><Input id="tenant-phone" value={phone} onChange={(e) => changePhone(e.target.value)} className="h-9" /></div>
            <div className="flex items-end">
              <label className="text-xs flex items-center gap-2">
                <input type="checkbox" checked={smsConsent} onChange={(e) => setSmsConsent(e.target.checked)} />
                SMS consent given
              </label>
            </div>
            {consentWasForAnotherNumber && (
              <p className="col-span-full text-xs text-muted-foreground" data-testid="text-new-number-needs-consent">
                They agreed to texts on the old number. Tick SMS consent only if they agreed to texts on this one too.
              </p>
            )}
            <div className="col-span-full">
              <Button disabled={!canSubmit || save.isPending} onClick={() => save.mutate(editing?.id ?? null)} data-testid="button-save-tenant">
                {editing ? "Save changes" : "Add tenant"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-0">
          {list.isError ? (
            <QueryErrorFor q={list} what="tenants" />
          ) : list.isLoading ? (
            <Skeleton className="h-32 m-4" />
          ) : list.data && list.data.tenants.length > 0 ? (
            <TableScroll>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
                  <th className="px-3 py-2 text-left font-medium">Name</th>
                  <th className="px-3 py-2 text-left font-medium">Email</th>
                  <th className="px-3 py-2 text-left font-medium">Phone</th>
                  <th className="px-3 py-2 text-left font-medium">Status</th>
                  <th className="px-3 py-2 text-right font-medium">Credit</th>
                  <th className="px-3 py-2 text-left font-medium">Flags</th>
                  <th className="px-3 py-2"><span className="sr-only">Edit</span></th>
                </tr>
              </thead>
              <tbody>
                {list.data.tenants.map((t) => (
                  <tr key={t.id} className="border-b border-border/40">
                    <td className="px-3 py-2 font-medium">
                      {tenantDisplayName(t) ?? "—"}
                      {t.isEntity && <Badge variant="outline" className="text-micro ml-2">entity</Badge>}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{t.email ?? "—"}</td>
                    <td className="px-3 py-2 text-muted-foreground">{t.phone ?? "—"}</td>
                    <td className="px-3 py-2"><Badge variant={statusTone(t.status)} className="text-xs">{t.status}</Badge></td>
                    <td className="px-3 py-2 text-right">{t.screeningCreditScore ?? "—"}</td>
                    <td className="px-3 py-2 text-xs text-muted-foreground space-x-1">
                      {!t.smsConsent && <Badge variant="outline" className="text-micro">no SMS</Badge>}
                      {t.adverseActionNoticeSentAt && <Badge variant="destructive" className="text-micro"><AlertTriangle className="w-3 h-3 mr-1" />adverse-action sent</Badge>}
                      {t.screeningCriteriaMet === false && <Badge variant="destructive" className="text-micro">criteria not met</Badge>}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`Edit ${tenantDisplayName(t) ?? "this tenant"}`}
                        data-testid={`button-edit-tenant-${t.id}`}
                        onClick={() => { fill(t); setShowCreate(true); window.scrollTo?.({ top: 0, behavior: "smooth" }); }}
                      >
                        {Verbs.EDIT}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </TableScroll>
          ) : (
            <div className="p-8 text-center text-sm text-muted-foreground">
              No tenants yet. Add applicants from prospect inquiries; they convert to active when a lease starts.
            </div>
          )}
        </CardContent>
      </Card>
    </PageShell>
  );
}
