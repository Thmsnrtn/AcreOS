// 2026-05-11 — index route /buyer-blasts now redirects to
// /campaigns?channel=buyer-blasts. This component still mounts on
// /buyer-blasts/:id for deep-linked blast detail views.
/**
 * /buyer-blasts — Push-to-buyer-list one-click outreach (W-4).
 *
 * Trey: "Hit a button, RangeMeridian pulls matched cash buyers from
 * buyer_property_matches, sends an email + SMS with property card and
 * photos, tracks who opens, who replies, who books a walkthrough."
 *
 * What it actually does (2026-10-20): email only, on the org's own sending
 * identity; no SMS lane, no open tracking; responses are logged by hand.
 *
 * This is the dashboard: the org's buyers and their buy boxes, matching them to
 * a property (BuyersSection), then the blasts. Composer dialog: pick property
 * → subject + body → minMatchScore + financingType filters → dry-run preview → send.
 * Detail view shows per-recipient status with response-logging buttons.
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useRoute, useLocation, Link } from "wouter";
import DOMPurify from "isomorphic-dompurify";
import { ArrowLeft, Send, Plus, Eye, Check, X as XIcon } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PropertyCombobox } from "@/components/property-combobox";
import { BuyersSection } from "@/components/wholesale/BuyersSection";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/empty-state";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { useOperationKey } from "@/hooks/use-operation-key";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { formatDateTime } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { TableScroll } from "@/components/ui/table";

interface Blast {
  id: string;
  propertyId: number;
  subject: string;
  bodySnapshot: string | null;
  channel: string;
  status: string;
  recipientCount: number;
  sentCount: number;
  failedCount: number;
  repliedCount: number;
  completedAt: string | null;
  createdAt: string;
}

interface Recipient {
  id: string;
  buyerProfileId: number;
  email: string | null;
  matchScore: number | null;
  status:
    | "queued" | "sent" | "delivered" | "opened"
    | "replied_interested" | "replied_not_interested"
    | "bounced" | "failed" | "unconfirmed";
  sentAt: string | null;
  respondedAt: string | null;
  responseNotes: string | null;
  failureReason: string | null;
  buyerFirstName: string | null;
  buyerLastName: string | null;
}

/** The request for a blast got no answer, so nobody knows yet whether it is going out. */
class NoAnswer extends Error {}

/** Still emailing: "queued" is the server's word for it. */
const isGoingOut = (blast: Pick<Blast, "status">) => blast.status === "queued";
/** Emails whose answer was lost. They are not sent again, and not counted as sent or failed. */
const maybeSent = (blast: Pick<Blast, "status" | "recipientCount" | "sentCount" | "failedCount">) =>
  isGoingOut(blast) ? 0 : Math.max(0, blast.recipientCount - blast.sentCount - blast.failedCount);

/** What a blast really did, from the server's own counts. */
function blastOutcome(blast: Pick<Blast, "status" | "recipientCount" | "sentCount" | "failedCount">): { title: string; description: string; failed: boolean } {
  const n = (count: number) => `${count} buyer${count === 1 ? "" : "s"}`;
  if (isGoingOut(blast)) {
    return { title: "Your blast is going out", description: `Sent to ${blast.sentCount} of ${n(blast.recipientCount)} so far. The rest follow by themselves.`, failed: false };
  }
  const maybe = maybeSent(blast);
  if (maybe > 0) {
    return { title: "Check your blast", description: `Sent to ${n(blast.sentCount)}. We can't tell if it reached ${maybe} more, so those weren't sent again.`, failed: true };
  }
  const why = "Open the blast for each reason.";
  if (blast.sentCount === 0) {
    return { title: "Blast failed. Nothing was sent", description: `The send to ${n(blast.failedCount)} failed. ${why}`, failed: true };
  }
  if (blast.failedCount > 0) {
    return { title: "Blast partly sent", description: `Sent to ${n(blast.sentCount)}. The send to ${n(blast.failedCount)} failed. ${why}`, failed: true };
  }
  return { title: "Blast sent", description: `Sent to ${n(blast.sentCount)}.`, failed: false };
}

const STATUS_TONE: Record<Recipient["status"], string> = {
  queued:                 "bg-muted text-muted-foreground",
  sent:                   "bg-acr-pos/10 text-acr-pos",
  delivered:              "bg-acr-pos/10 text-acr-pos",
  opened:                 "bg-primary/10 text-primary",
  replied_interested:     "bg-acr-pos/20 text-acr-pos font-semibold",
  replied_not_interested: "bg-muted text-muted-foreground",
  bounced:                "bg-acr-warning/10 text-acr-warning",
  failed:                 "bg-acr-neg/10 text-acr-neg",
  unconfirmed:            "bg-acr-warning/10 text-acr-warning",
};

export default function BuyerBlastsPage() {
  const [matchDetail, params] = useRoute<{ id: string }>("/buyer-blasts/:id");
  if (matchDetail && params?.id) return <BlastDetail blastId={params.id} />;
  return <BlastIndex />;
}

function BlastIndex() {
  useDocumentTitle("Buyer blasts — RangeMeridian");
  return (
    <PageShell label="Buyer blasts">
      <BuyerBlastsPanel />
    </PageShell>
  );
}

/**
 * The buyer-blast list + composer, without a page shell, so the Deals door's
 * marketing hub can mount it as its "Buyer blasts" tab. /buyer-blasts
 * redirects to /campaigns?channel=buyer-blasts; until 2026-10-20 that hub
 * never read `?channel=` and had no such tab, so the redirect, the sidebar's
 * Wholesale module and its "Buyer blasts" child all landed on generic
 * Campaigns and this list and composer could not be reached at all.
 */
export function BuyerBlastsPanel() {
  const [, navigate] = useLocation();
  // The composer opens empty, or on the property just matched.
  const [composer, setComposer] = useState<{ propertyId: number | null } | null>(null);
  const openComposer = () => setComposer({ propertyId: null });

  const { data, isLoading, isError, error, refetch, isRefetching } = useQuery<{ blasts: Blast[] }>({
    queryKey: ["/api/buyer-blasts"],
    queryFn: async () => {
      const res = await fetch("/api/buyer-blasts", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const blasts = data?.blasts ?? [];

  return (
    <>
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <Send className="w-6 h-6 text-primary" aria-hidden="true" />
            Buyer blasts
          </h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            Email a property to the cash buyers matched to it. Preview who would
            receive it before you send, then log each recipient's response.
          </p>
        </div>
        <Button onClick={openComposer} data-testid="new-blast-button">
          <Plus className="w-4 h-4 mr-1.5" aria-hidden="true" />
          Blast a property
        </Button>
      </div>

      <BuyersSection onBlast={(propertyId) => setComposer({ propertyId })} />

      <h2 className="text-lg font-semibold mb-3">Blasts</h2>
      {isError ? (
        <QueryErrorFor q={{ error, refetch, isRefetching }} what="buyer blasts" />
      ) : isLoading ? (
        <Card><div className="p-5"><Skeleton className="h-32" /></div></Card>
      ) : blasts.length === 0 ? (
        <EmptyState
          icon={Send}
          headline="Send a property to your matched cash buyers"
          subtitle="Pick a property, preview which buyers on file match it, then send one email from your own address. Log each buyer's response here."
          cta={{
            label: "Blast a property",
            onClick: openComposer,
            "data-testid": "buyer-blasts-compose",
          }}
          actionIcon={null}
        />
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground bg-muted/30">
                  <th className="px-3 py-2.5 text-left font-medium">Subject</th>
                  <th className="px-3 py-2.5 text-left font-medium">Property #</th>
                  <th className="px-3 py-2.5 text-right font-medium">Recipients</th>
                  <th className="px-3 py-2.5 text-right font-medium">Sent</th>
                  <th className="px-3 py-2.5 text-right font-medium">Replied</th>
                  <th className="px-3 py-2.5 text-left font-medium">Status</th>
                  <th className="px-3 py-2.5 text-left font-medium">Sent at</th>
                </tr>
              </thead>
              <tbody>
                {blasts.map((b) => (
                  <tr
                    key={b.id}
                    className="border-t border-border/40 hover:bg-accent/30 cursor-pointer"
                    onClick={() => navigate(`/buyer-blasts/${b.id}`)}
                  >
                    <td className="px-3 py-2.5 font-medium">{b.subject}</td>
                    <td className="px-3 py-2.5 font-mono text-xs">{b.propertyId}</td>
                    <td className="px-3 py-2.5 text-right">{b.recipientCount}</td>
                    <td className="px-3 py-2.5 text-right text-acr-pos">{b.sentCount}</td>
                    <td className="px-3 py-2.5 text-right text-primary">{b.repliedCount}</td>
                    <td className="px-3 py-2.5 text-xs capitalize">{isGoingOut(b) ? "Going out" : b.status}</td>
                    <td className="px-3 py-2.5 text-xs">{formatDateTime(b.completedAt ?? b.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {composer && <ComposerDialog initialPropertyId={composer.propertyId} onClose={() => setComposer(null)} />}
    </>
  );
}

function BlastDetail({ blastId }: { blastId: string }) {
  useDocumentTitle("Buyer blast — RangeMeridian");

  const { data, isLoading, isError, error, refetch, isRefetching } = useQuery<{ blast: Blast; recipients: Recipient[] }>({
    queryKey: ["/api/buyer-blasts", blastId],
    queryFn: async () => {
      const res = await fetch(`/api/buyer-blasts/${blastId}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
    // One still going out counts up by itself.
    refetchInterval: (q) => (q.state.data && isGoingOut(q.state.data.blast) ? 5_000 : false),
  });

  if (isLoading) {
    return <PageShell><Skeleton className="h-12 w-72 mb-4" /><Skeleton className="h-60" /></PageShell>;
  }
  if (isError) {
    return <PageShell><QueryErrorFor q={{ error, refetch, isRefetching }} what="this blast" /></PageShell>;
  }
  if (!data) {
    return <PageShell><Card><div className="p-6">Blast not found.</div></Card></PageShell>;
  }
  const { blast, recipients } = data;

  return (
    <PageShell>
      <Link href="/buyer-blasts">
        <Button variant="ghost" size="sm" className="mb-3 -ml-2">
          <ArrowLeft className="w-4 h-4 mr-1.5" aria-hidden="true" /> Back
        </Button>
      </Link>

      <h1 className="text-2xl font-semibold tracking-tight mb-1">{blast.subject}</h1>
      <p className="text-xs text-muted-foreground mb-6">
        Property #{blast.propertyId} · {blast.recipientCount} recipients · {blast.sentCount} sent · {blast.failedCount} failed{maybeSent(blast) > 0 && ` · ${maybeSent(blast)} may have been sent`} · {blast.repliedCount} replied
      </p>
      {isGoingOut(blast) && (
        <p className="text-sm text-muted-foreground -mt-4 mb-6" role="status" data-testid="blast-going-out">
          This blast is still going out. You can leave this page.
        </p>
      )}

      <Card className="mb-6">
        <div className="p-5">
          <h2 className="text-sm font-semibold mb-2">Recipients</h2>
          <Separator className="mb-3" />
          <TableScroll>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs text-muted-foreground">
                <th className="px-2 py-2 text-left font-medium">Buyer</th>
                <th className="px-2 py-2 text-left font-medium">Email</th>
                <th className="px-2 py-2 text-right font-medium">Match</th>
                <th className="px-2 py-2 text-left font-medium">Status</th>
                <th className="px-2 py-2 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody>
              {recipients.map((r) => (
                <tr key={r.id} className="border-t border-border/40">
                  <td className="px-2 py-2">{[r.buyerFirstName, r.buyerLastName].filter(Boolean).join(" ") || `Buyer #${r.buyerProfileId}`}</td>
                  <td className="px-2 py-2 text-xs text-muted-foreground">{r.email}</td>
                  <td className="px-2 py-2 text-right text-xs font-mono">{r.matchScore ?? "—"}</td>
                  <td className="px-2 py-2">
                    <span className={`inline-block rounded-md px-2 py-0.5 text-xs ${STATUS_TONE[r.status]}`}>
                      {r.status === "unconfirmed" ? "may have been sent" : r.status.replace(/_/g, " ")}
                    </span>
                    {r.failureReason && <div className="text-xs text-muted-foreground mt-0.5">{r.failureReason}</div>}
                  </td>
                  <td className="px-2 py-2 text-right">
                    {CAN_RECORD_REPLY.has(r.status) && <RecipientResponseButtons recipientId={r.id} blastId={blastId} status={r.status} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </TableScroll>
        </div>
      </Card>

      {blast.bodySnapshot && (
        <Card>
          <div className="p-5">
            <h2 className="text-sm font-semibold mb-2">What we sent</h2>
            <Separator className="mb-3" />
            <div className="text-sm text-muted-foreground whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(blast.bodySnapshot) }} />
          </div>
        </Card>
      )}
    </PageShell>
  );
}

type RecipientStatus = Recipient["status"];
const CAN_RECORD_REPLY = new Set<RecipientStatus>(["sent", "delivered", "opened", "replied_interested", "replied_not_interested"]);

/** Log a buyer's reply. One already logged can be switched, or cleared if it was the wrong buyer. */
function RecipientResponseButtons({ recipientId, blastId, status }: { recipientId: string; blastId: string; status: RecipientStatus }) {
  const replied = status === "replied_interested" || status === "replied_not_interested";
  const set = useMutation({
    mutationFn: async (next: "replied_interested" | "replied_not_interested" | "sent") => {
      await apiRequest("PATCH", `/api/buyer-blasts/recipients/${recipientId}`, { status: next });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/buyer-blasts", blastId] });
      queryClient.invalidateQueries({ queryKey: ["/api/buyer-blasts"] });
    },
  });
  return (
    <div className="flex justify-end gap-1">
      {status !== "replied_interested" && (
        <Button variant="ghost" size="sm" className="h-7 text-xs text-acr-pos" onClick={() => set.mutate("replied_interested")} disabled={set.isPending}>
          <Check className="w-3 h-3 mr-1" aria-hidden="true" /> Interested
        </Button>
      )}
      {status !== "replied_not_interested" && (
        <Button variant="ghost" size="sm" className="h-7 text-xs text-muted-foreground" onClick={() => set.mutate("replied_not_interested")} disabled={set.isPending}>
          <XIcon className="w-3 h-3 mr-1" aria-hidden="true" /> Not
        </Button>
      )}
      {replied && (
        <Button variant="ghost" size="sm" className="h-7 text-xs text-muted-foreground" onClick={() => set.mutate("sent")} disabled={set.isPending}>
          No reply
        </Button>
      )}
    </div>
  );
}

function ComposerDialog({ initialPropertyId, onClose }: { initialPropertyId: number | null; onClose: () => void }) {
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const [propertyId, setPropertyId] = useState(initialPropertyId === null ? "" : String(initialPropertyId));
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [minScore, setMinScore] = useState("70");
  const [financingType, setFinancingType] = useState<"cash" | "any">("cash");
  const [preview, setPreview] = useState<{
    count: number;
    recipients: Array<{ buyerProfileId: number; name: string; email: string; matchScore: number }>;
    noEmail?: Array<{ buyerProfileId: number; name: string }>;
    otherFinancingCount?: number;
    declinedCount?: number;
    declined?: Array<{ buyerProfileId: number; name: string }>;
    suppressedCount?: number;
    suppressionReason?: string | null;
    suppressed?: any[];
    compliance?: { message: string; citation: string | null; attorneyReviewed?: boolean } | null;
    sendingIdentityWarning?: string | null;
  } | null>(null);
  // A state-rule WARN on a property under an assignable contract: the send
  // needs the operator's acknowledgement, which the server records (Leg 3).
  const [ack, setAck] = useState(false);
  // Buyers unticked in the preview.
  const [leftOut, setLeftOut] = useState<ReadonlySet<number>>(new Set());
  const tick = (buyerId: number, on: boolean) =>
    setLeftOut((was) => new Set(on ? [...was].filter((id) => id !== buyerId) : [...was, buyerId]));
  const sendTo = preview ? preview.recipients.filter((r) => !leftOut.has(r.buyerProfileId)).length : 0;

  // Who gets the mail depends on the property, the score and the filter, so
  // changing any of them retires the preview (and the acknowledgement given on
  // it): Send stays off until the new audience has been seen.
  const retirePreview = () => { setPreview(null); setAck(false); setLeftOut(new Set()); };

  // The wholesale disposition packet (Leg 4): drafted NOW from the deal and the
  // frozen decision — the price re-derived at this moment — and dropped into
  // this composer. Nothing is stored or sent by drafting; the send below is the
  // same blast lane as any other.
  const [packetNote, setPacketNote] = useState<string | null>(null);
  // allow-no-invalidation: drafting writes nothing; it only fills this form
  const packet = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/wholesale/properties/${propertyId}/disposition-packet`, { credentials: "include" });
      const d = await res.json();
      if (!res.ok) throw new Error(d.message);
      return d;
    },
    onSuccess: (d) => {
      setSubject(d.subject);
      setBody(d.html);
      setPreview(null);
      setPacketNote(d.price.withinBuyerCeiling ? "Price derived just now." : `Above your buyer's ceiling of $${Math.round(d.price.buyerSideMaoCents / 100).toLocaleString()}.`);
    },
    onError: (err: any) => toast({ title: err.message, variant: "destructive" }),
  });

  // allow-no-invalidation: dry-run preview — nothing sent, results render from mutation.data
  const dryRun = useMutation({
    mutationFn: async () => {
      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const res = await fetch(`/api/properties/${propertyId}/blast-buyers`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(csrfToken) },
        body: JSON.stringify({
          subject: subject || "(preview)",
          body: body || "(preview)",
          minMatchScore: parseInt(minScore, 10),
          financingType,
          dryRun: true,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "Preview failed");
      }
      return res.json();
    },
    onSuccess: (d) => setPreview({
      count: d.recipientCount,
      recipients: d.recipients,
      noEmail: d.noEmail,
      otherFinancingCount: d.otherFinancingCount,
      declinedCount: d.declinedCount,
      declined: d.declined,
      suppressedCount: d.suppressedCount,
      suppressionReason: d.suppressionReason,
      suppressed: d.suppressed,
      compliance: d.compliance ?? null,
      sendingIdentityWarning: d.sendingIdentityWarning ?? null,
    }),
    onError: (err: any) => toast({ title: "Preview failed", description: err.message, variant: "destructive" }),
  });

  // The same blast pressed twice is one blast: the key stays until something in it changes or it went out.
  const sendKey = useOperationKey();
  const send = useMutation({
    mutationFn: async () => {
      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const request = {
        subject,
        body,
        minMatchScore: parseInt(minScore, 10),
        financingType,
        dryRun: false,
        ackComplianceWarning: ack,
        leaveOutBuyerIds: [...leftOut],
      };
      const res = await fetch(`/api/properties/${propertyId}/blast-buyers`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": decodeURIComponent(csrfToken),
          "Idempotency-Key": sendKey.keyFor({ propertyId, ...request }),
        },
        body: JSON.stringify(request),
      }).catch(() => null);
      // No answer, or a server fault: it may be going out, so never "failed".
      if (!res || res.status >= 500) throw new NoAnswer();
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "The blast was not sent.");
      }
      return res.json() as Promise<{ blast: Blast }>;
    },
    onSuccess: ({ blast }) => {
      sendKey.settle();
      // The blast's own sent and failed counts are the truth (W-DEF-1), never
      // the number attempted.
      const outcome = blastOutcome(blast);
      toast({ title: outcome.title, description: outcome.description, ...(outcome.failed ? { variant: "destructive" as const } : {}) });
      queryClient.invalidateQueries({ queryKey: ["/api/buyer-blasts"] });
      // A blast that went out stamps each buyer's last contact.
      queryClient.invalidateQueries({ queryKey: ["/api/buyer-profiles"] });
      queryClient.invalidateQueries({ queryKey: ["/api/buyer-profiles/freshness"] });
      queryClient.invalidateQueries({ queryKey: ["/api/wholesaler/dashboard"] });
      onClose();
      navigate(`/buyer-blasts/${blast.id}`);
    },
    onError: (err: Error) => {
      if (err instanceof NoAnswer) {
        queryClient.invalidateQueries({ queryKey: ["/api/buyer-blasts"] });
        toast({ title: "We lost contact", description: "Your blast may be going out. Look for it in the list before you send again.", variant: "destructive" });
        return;
      }
      toast({ title: "Blast not sent", description: err.message, variant: "destructive" });
    },
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Blast a property to matched cash buyers</DialogTitle>
          <DialogDescription>
            Pulls matched buyers ≥ score threshold. Dry-run shows who would be
            reached without sending. Send only after confirming recipients.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="bb-property" className="text-xs">Property *</Label>
              <PropertyCombobox id="bb-property" className="" value={propertyId ? Number(propertyId) : null} onChange={(id) => { setPropertyId(String(id)); retirePreview(); }} placeholder="Choose a property…" aria-label="Property" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bb-finance" className="text-xs">Financing filter</Label>
              <Select value={financingType} onValueChange={(v) => { setFinancingType(v as "cash" | "any"); retirePreview(); }}>
                <SelectTrigger id="bb-finance"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="cash">Cash buyers only</SelectItem>
                  <SelectItem value="any">Any financing</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={() => packet.mutate()} disabled={!propertyId || packet.isPending} data-testid="fill-disposition-packet">
            Fill from disposition packet
          </Button>
          {packetNote && <p className="text-xs" data-testid="disposition-packet-note">{packetNote}</p>}
          <div className="space-y-1.5">
            <Label htmlFor="bb-subject" className="text-xs">Subject *</Label>
            <Input id="bb-subject" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="New deal in 85016 — $185K assignment, ARV $310K" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bb-body" className="text-xs">Body (HTML allowed)</Label>
            <Textarea id="bb-body" rows={6} value={body} onChange={(e) => setBody(e.target.value)} placeholder="3-bed/2-bath in Maryvale, repairs ~$45K. Reply YES if you want to walk it." />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bb-score" className="text-xs">Minimum match score (0–100)</Label>
            <Input id="bb-score" inputMode="numeric" value={minScore} onChange={(e) => { setMinScore(e.target.value); retirePreview(); }} />
          </div>

          {preview && (
            <div className="space-y-2">
              <div className="p-3 rounded-md bg-primary/5 border border-primary/20 text-xs">
                <div className="font-semibold mb-1">{preview.count} eligible recipient{preview.count === 1 ? "" : "s"}.</div>
                {preview.count > 0 && (
                  <div className="text-muted-foreground mb-1">Untick anyone you don't want to send this to.</div>
                )}
                <div className="max-h-48 overflow-y-auto">
                  {preview.recipients.map((r) => (
                    <label key={r.buyerProfileId} className="flex items-center gap-2 py-1">
                      <input
                        type="checkbox"
                        className="shrink-0"
                        checked={!leftOut.has(r.buyerProfileId)}
                        onChange={(e) => tick(r.buyerProfileId, e.target.checked)}
                        data-testid={`blast-buyer-${r.buyerProfileId}`}
                      />
                      <span className="min-w-0 flex-1 truncate">{r.name}</span>
                      <span className="min-w-0 truncate text-muted-foreground">{r.email} · {r.matchScore}</span>
                    </label>
                  ))}
                </div>
                {preview.count === 0 && (
                  <div className="text-muted-foreground" data-testid="preview-none">
                    Only buyers matched to this property can get a blast. Add buyers and run "Find matches for this property" on the Buyer blasts page, or lower the score or change the financing filter.
                  </div>
                )}
              </div>
              {preview.compliance && (
                <div className="p-3 rounded-md bg-acr-warning/10 border border-acr-warning/30 text-xs space-y-2" data-testid="blast-compliance-warning">
                  <div>{preview.compliance.message}{preview.compliance.citation ? ` (${preview.compliance.citation})` : ""}</div>
                  {/* The server sends whether the state's rule is attorney-reviewed; an
                      unreviewed rule is preliminary and must not read as settled law.
                      A missing flag is treated as not reviewed. */}
                  {preview.compliance.attorneyReviewed !== true && (
                    <div className="text-muted-foreground" data-testid="blast-compliance-preliminary">
                      This state's rule is preliminary: it has not been reviewed by an attorney.
                    </div>
                  )}
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="blast-compliance-ack" />
                    I've read this state's rule and want to send anyway. This is recorded.
                  </label>
                </div>
              )}
              {preview.sendingIdentityWarning && (
                <div className="p-3 rounded-md bg-acr-warning/10 border border-acr-warning/30 text-xs" data-testid="blast-identity-warning">
                  <div className="font-semibold mb-1 text-acr-warning">No sending identity connected</div>
                  <div className="text-muted-foreground">{preview.sendingIdentityWarning}</div>
                </div>
              )}
              {(preview.noEmail ?? []).length > 0 && (
                <div className="p-3 rounded-md border text-xs" data-testid="blast-no-email">
                  <div className="font-semibold mb-1">
                    {preview.noEmail!.length} left out: no email address on file
                  </div>
                  <div className="text-muted-foreground">
                    {preview.noEmail!.map((b) => b.name || "No name").join(", ")}
                  </div>
                </div>
              )}
              {(preview.otherFinancingCount ?? 0) > 0 && (
                <div className="p-3 rounded-md border text-xs" data-testid="blast-other-financing">
                  <div className="font-semibold mb-1">
                    {preview.otherFinancingCount} left out: not marked as {preview.otherFinancingCount === 1 ? "a cash buyer" : "cash buyers"}
                  </div>
                  <div className="text-muted-foreground">Choose "Any financing" above to include them.</div>
                </div>
              )}
              {(preview.declinedCount ?? 0) > 0 && (
                <div className="p-3 rounded-md border text-xs" data-testid="blast-declined">
                  <div className="font-semibold mb-1">
                    {preview.declinedCount} left out: {preview.declinedCount === 1 ? "this buyer" : "these buyers"} said no to this property
                  </div>
                  <div className="text-muted-foreground">
                    {(preview.declined ?? []).map((b) => b.name || "No name").join(", ")}
                  </div>
                </div>
              )}
              {(preview.suppressedCount ?? 0) > 0 && (
                <div className="p-3 rounded-md bg-acr-warning/10 border border-acr-warning/30 text-xs">
                  <div className="font-semibold mb-1 text-acr-warning">
                    {preview.suppressedCount} suppressed by cadence guardrail
                  </div>
                  <div className="text-muted-foreground">
                    {preview.suppressionReason ??
                      "Buyers with >2 blasts in the last 7 days are skipped to avoid blast fatigue."}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button variant="outline" onClick={() => dryRun.mutate()} disabled={!propertyId || dryRun.isPending}>
            <Eye className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
            {dryRun.isPending ? "Previewing…" : "Preview"}
          </Button>
          <Button
            onClick={() => send.mutate()}
            disabled={!propertyId || !subject || !body || send.isPending || !preview || sendTo === 0 || !!preview.sendingIdentityWarning || (!!preview.compliance && !ack)}
            data-testid="confirm-send-blast"
          >
            <Send className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
            {send.isPending ? "Sending…" : `Send to ${preview ? sendTo : "?"} buyer${sendTo === 1 ? "" : "s"}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
