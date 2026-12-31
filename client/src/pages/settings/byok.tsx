/**
 * Settings → BYOK (Bring-Your-Own-Key)
 *
 * Pillar 5 cross-cutting (2026-05-22). Per-channel credential management
 * for Pro+ customers who want to plug their own provider accounts in
 * behind RangeMeridian. When a credential is active for a channel, that
 * channel's spend bypasses the RangeMeridian credit pool — the customer pays
 * the provider directly.
 *
 * Surface:
 *   - One row per supported channel (Twilio, Lob, SendGrid, ...)
 *   - "Platform" badge when no BYOK; fingerprint + lastUsedAt when BYOK
 *   - "Add credential" dialog per row → POST /api/byok
 *   - Revoke button when BYOK active → DELETE /api/byok/:channel
 *
 * Plain-language explainer at the top: "When you use your own keys, your
 * spend on that channel doesn't draw from your RangeMeridian credit pool — you
 * pay the provider directly."
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { PageShell } from "@/components/page-shell";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { getErrorMessage } from "@/lib/error-utils";
import { Trash2, KeyRound, ShieldCheck, MessageSquare, Mail, Printer, Sparkles, Database, MapPin, type LucideIcon } from "lucide-react";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { MailboxConnect } from "@/components/settings/mailbox-connect";
import { MailLaneCard } from "@/components/settings/mail-lane-card";
import { useOrganization } from "@/hooks/use-organization";
import { QueryErrorState } from "@/components/query-error-state";
import { planMayConnect, planMayListByok, tierInEffect } from "@/lib/byok-plan";
import { Link } from "wouter";

interface ChannelStatus {
  channel: string;
  status: "platform" | "byok";
  fingerprint: string | null;
  lastUsedAt: string | null;
  createdAt: string | null;
}

interface ByokGetResponse {
  channels: ChannelStatus[];
  history: Array<{
    channel: string;
    fingerprint: string;
    createdAt: string | null;
    lastUsedAt: string | null;
    revokedAt: string | null;
  }>;
}

// C1 legibility: lead with what the channel DOES in plain words; the
// "Format:" fragment stays as an input hint for the technical half.
const CHANNEL_LABELS: Record<string, { name: string; help: string; placeholder: string; ownOnly?: boolean }> = {
  twilio: {
    name: "Twilio",
    help: "Texts and calls. Format: accountSid:authToken:phoneNumber",
    placeholder: "ACxxxxxxxx:xxxxxxxx:+15551234567",
    ownOnly: true,
  },
  telnyx: { name: "Telnyx", help: "Texts and calls (alternate carrier).", placeholder: "KEYxxxxxxxxxxxxxxxxxxxx" },
  sendgrid: { name: "SendGrid", help: "Domain authentication (DKIM/SPF) for your sending domain, in your own SendGrid account. Email is sent via Amazon SES, not SendGrid.", placeholder: "SG.xxxxxxxxxx" },
  ses: { name: "Amazon SES", help: "Email sending (via your AWS account).", placeholder: "AKIAxxxxxxxxxxxxxxxx", ownOnly: true },
  lob: { name: "Lob", help: "Prints and mails your letters.", placeholder: "live_xxxxxxxxxx" },
  postgrid: { name: "PostGrid", help: "Prints and mails your letters (alternate).", placeholder: "key_live_xxxxxxxxxx" },
  openrouter: { name: "OpenRouter", help: "Powers Pax with your own AI account.", placeholder: "sk-or-v1-xxxxxxxx" },
  anthropic: { name: "Anthropic", help: "Powers Pax with your own Claude account.", placeholder: "sk-ant-xxxxxxxx" },
  openai: { name: "OpenAI", help: "Powers Pax with your own OpenAI account.", placeholder: "sk-xxxxxxxx" },
  batch_skiptracing: { name: "BatchData", help: "Finds owners' phones and addresses, and pulls property details — your BatchData account, billed direct.", placeholder: "xxxxxxxx-xxxx-xxxx" },
  mapbox: { name: "Mapbox", help: "Maps and address lookups.", placeholder: "pk.xxxxxxxx" },
  s3: { name: "S3 / R2", help: "Stores your files. Format: accessKeyId:secretAccessKey:bucket", placeholder: "AKIA...:wJalr...:my-bucket" },
  attom: { name: "ATTOM Data", help: "Property details, valuations, and comps — your ATTOM account, billed direct.", placeholder: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
  regrid: { name: "Regrid", help: "Nationwide parcel boundaries and owner data — your Regrid account, billed direct.", placeholder: "xxxxxxxx-xxxx-xxxx" },
  rapidapi: { name: "RapidAPI", help: "Property boundary lines — your RapidAPI account, billed direct.", placeholder: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
};

/** Amazon SES needs several values, so its form has a field for each. */
const SES_FIELDS = [
  { key: "accessKeyId", label: "Access key ID", placeholder: "AKIAxxxxxxxxxxxxxxxx", secret: false, help: "" },
  { key: "secretAccessKey", label: "Secret access key", placeholder: "", secret: true, help: "" },
  { key: "region", label: "AWS region", placeholder: "us-east-1", secret: false, help: "Leave blank for us-east-1." },
  { key: "fromEmail", label: "Send from", placeholder: "you@yourcompany.com", secret: false, help: "An address or domain you've verified in Amazon SES." },
  { key: "fromName", label: "Sender name", placeholder: "", secret: false, help: "Optional. The name people see on your email." },
] as const;

/** What to save, or "" while a value that has to be there is missing. */
function sesCredential(fields: Record<string, string>): string {
  const filled = SES_FIELDS.flatMap(({ key }) => (fields[key]?.trim() ? [[key, fields[key].trim()]] : []));
  const bag = Object.fromEntries(filled);
  return bag.accessKeyId && bag.secretAccessKey ? JSON.stringify(bag) : "";
}

// R1 Connectors hub: group the channels by what they DO, so the surface reads
// as "connect the tools your business runs on" (the home-base reshape) rather
// than a flat key list. Each group leads with the capability, not the vendor.
// Any channel not listed here still renders under "More connectors" so a newly
// added channel is never silently hidden.
const CHANNEL_GROUPS: Array<{ title: string; blurb: string; channels: string[]; icon: LucideIcon }> = [
  { title: "Texts & calls", blurb: "Reach sellers by SMS and phone on your own carrier account.", channels: ["twilio", "telnyx"], icon: MessageSquare },
  { title: "Email", blurb: "Send on your own Amazon SES account, or authenticate your domain with SendGrid for better deliverability.", channels: ["sendgrid", "ses"], icon: Mail },
  { title: "Print & mail", blurb: "Print and post physical letters and postcards to owners.", channels: ["lob", "postgrid"], icon: Printer },
  { title: "AI & Pax", blurb: "Power Pax and every AI feature with your own AI account past the included monthly AI.", channels: ["openrouter", "anthropic", "openai"], icon: Sparkles },
  { title: "Property data", blurb: "Pull parcels, owners, comps, and skip-trace on your own data account.", channels: ["batch_skiptracing", "attom", "regrid", "rapidapi"], icon: Database },
  { title: "Storage & maps", blurb: "Bring your own file storage and mapping tokens.", channels: ["s3", "mapbox"], icon: MapPin },
];

export default function ByokSettingsPage() {
  useDocumentTitle("Your provider keys");
  const { toast } = useToast();
  const [openChannel, setOpenChannel] = useState<string | null>(null);
  const [plaintext, setPlaintext] = useState("");
  const [sesFields, setSesFields] = useState<Record<string, string>>({});
  const toSave = openChannel === "ses" ? sesCredential(sesFields) : plaintext;
  const [requireValidation, setRequireValidation] = useState(true);

  // Bring-your-own keys are a paid-plan feature: the server answers 403 to a
  // free org, so do not ask until the plan is known and allows it.
  const { data: organization, isLoading: orgLoading, isError: orgFailed, refetch: refetchOrg } = useOrganization();
  const planTier = tierInEffect(organization);
  const byokAllowed = planMayListByok(planTier);
  const { data, isLoading: keysLoading } = useQuery<ByokGetResponse>({
    queryKey: ["/api/byok"],
    enabled: byokAllowed,
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/byok");
      return (await res.json()) as ByokGetResponse;
    },
  });
  const isLoading = orgLoading || (byokAllowed && keysLoading);

  const setMutation = useMutation({
    mutationFn: async (vars: { channel: string; plaintext: string; requireValidation: boolean }) => {
      const res = await apiRequest("POST", "/api/byok", vars);
      return await res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/byok"] });
      setOpenChannel(null);
      setPlaintext("");
      setSesFields({});
      toast({ title: "Credential saved" });
    },
    onError: (err: Error) => {
      toast({ title: "Save failed", description: getErrorMessage(err), variant: "destructive" });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: async (channel: string) => {
      const res = await apiRequest("DELETE", `/api/byok/${channel}`);
      return await res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/byok"] });
      toast({ title: "Credential revoked" });
    },
    onError: (err: Error) => {
      toast({ title: "Revoke failed", description: getErrorMessage(err), variant: "destructive" });
    },
  });

  return (
    <PageShell label="Your provider keys">
      <div className="mb-4">
        <h1 className="text-hero">Your provider keys</h1>
        <p className="text-sm text-muted-foreground">
          Use your own API keys for any channel — your spend goes straight to the provider, not through RangeMeridian credits.
        </p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-acr-pos" aria-hidden="true" />
            How this works
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground space-y-2">
          <p>
            Texts and email to your sellers always go out on your own
            connected accounts. Printed mail can go out on RangeMeridian's Lob
            account for credits, under your verified return address, or on
            your own Lob or PostGrid key. Other paid actions run on RangeMeridian's
            provider accounts and use your RangeMeridian credit pool unless you
            paste your own key here.
          </p>
          <p>
            <strong>When you use your own keys, your spend on that channel
            doesn't draw from your RangeMeridian credit pool — you pay the
            provider directly.</strong> We keep doing the orchestration; you
            keep your existing volume discounts and invoices.
          </p>
        </CardContent>
      </Card>

      {/* R1c native business inbox — connect your own Gmail/Outlook. */}
      <div className="mt-4">
        <MailboxConnect />
      </div>

      {orgFailed ? (
        // The plan could not be read, so whether this org may hold its own keys
        // is unknown — not "no": never fall through to the paid-plan card.
        <div className="mt-4">
          <QueryErrorState
            error={new Error("organization")}
            onRetry={() => refetchOrg()}
            title="Couldn't load your plan"
            testId="byok-plan-error"
          />
        </div>
      ) : isLoading ? (
        <Card className="mt-4">
          <CardContent className="pt-6">
            <div className="divide-y">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="flex items-center justify-between py-3">
                  <div className="space-y-2">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-3 w-48" />
                  </div>
                  <Skeleton className="h-8 w-32" />
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : !byokAllowed ? (
        <div className="mt-4 space-y-4">
          <Card data-testid="byok-plan-card">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <KeyRound className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                Provider keys are on paid plans
              </CardTitle>
              <CardDescription>
                Your plan runs on RangeMeridian's own provider accounts, so there is nothing to connect here yet.
                Paid plans can connect their own texting, email and AI accounts. Pro and above can also connect their own printed mail and property data accounts.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button asChild variant="outline" data-testid="button-byok-see-plans">
                <Link href="/settings?tab=billing">See plans</Link>
              </Button>
            </CardContent>
          </Card>
          <KeptKeysCard
            onRemove={(channel) => revokeMutation.mutate(channel)}
            removing={revokeMutation.isPending}
          />
          <MailLaneCard />
        </div>
      ) : (
        (() => {
          // Index the API status rows by channel, then render grouped by
          // capability. A trailing "More connectors" group catches any channel
          // the server returns that isn't assigned to a group above, so a new
          // channel is never silently dropped from the surface.
          const byChannel = new Map((data?.channels ?? []).map((r) => [r.channel, r]));
          const grouped = new Set(CHANNEL_GROUPS.flatMap((g) => g.channels));
          const leftover = (data?.channels ?? [])
            .map((r) => r.channel)
            .filter((ch) => !grouped.has(ch));
          const groups = [
            ...CHANNEL_GROUPS.map((g) => ({ ...g, channels: g.channels.filter((ch) => byChannel.has(ch)) })),
            ...(leftover.length
              ? [{ title: "More connectors", blurb: "Other services you can bring your own account for.", channels: leftover, icon: KeyRound as LucideIcon }]
              : []),
          ].filter((g) => g.channels.length > 0);

          const renderRow = (channel: string) => {
            const row = byChannel.get(channel);
            if (!row) return null;
            const meta = CHANNEL_LABELS[channel] ?? { name: channel, help: "", placeholder: "" };
            return (
              <div key={channel} className="flex items-center justify-between py-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{meta.name}</span>
                    {row.status === "byok" ? (
                      <Badge variant="default" className="bg-acr-pos text-acr-brand-ink hover:bg-acr-pos">
                        Connected · …{row.fingerprint}
                      </Badge>
                    ) : (
                      <Badge variant="secondary">{meta.ownOnly ? "Not connected" : "Platform default"}</Badge>
                    )}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {meta.help}
                    {row.lastUsedAt && <> · last used {formatDate(row.lastUsedAt)}</>}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {row.status === "byok" && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Revoke ${meta.name} credential`}
                      onClick={() => revokeMutation.mutate(channel)}
                      disabled={revokeMutation.isPending}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  )}
                  {planMayConnect(planTier, channel) ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setOpenChannel(channel);
                        setPlaintext("");
                        setSesFields({});
                      }}
                    >
                      <KeyRound className="mr-2 h-4 w-4" aria-hidden="true" />
                      {row.status === "byok" ? "Replace" : "Connect"}
                    </Button>
                  ) : (
                    // The server refuses these on Starter, so say so before the form is filled in.
                    <Button asChild variant="outline" size="sm" data-testid={`byok-needs-pro-${channel}`}>
                      <Link href="/settings?tab=billing" aria-label={`${meta.name} needs the Pro plan. See plans`}>On Pro and above</Link>
                    </Button>
                  )}
                </div>
              </div>
            );
          };

          return (
            <div className="mt-4 space-y-4">
              {groups.map((group) => {
                const GroupIcon = group.icon;
                const connectedCount = group.channels.filter((ch) => byChannel.get(ch)?.status === "byok").length;
                return (
                  <Card key={group.title}>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2 text-base">
                        <GroupIcon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                        {group.title}
                        {connectedCount > 0 && (
                          <Badge variant="secondary" className="ml-1 font-normal">
                            {connectedCount} connected
                          </Badge>
                        )}
                      </CardTitle>
                      <CardDescription>{group.blurb}</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      {/* Printed mail has two lanes (founder decision 2026-10-17). */}
                      {group.channels.includes("lob") && <MailLaneCard />}
                      <div className="divide-y">{group.channels.map(renderRow)}</div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          );
        })()
      )}

      <Dialog open={openChannel !== null} onOpenChange={(open) => !open && setOpenChannel(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Add {openChannel ? (CHANNEL_LABELS[openChannel]?.name ?? openChannel) : ""} credential
            </DialogTitle>
            <DialogDescription>
              Your key is encrypted at rest with AES-256-GCM. We display only the last 4 characters.
              Spend on this channel will be billed directly by the provider.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {openChannel === "ses" ? SES_FIELDS.map((field) => (
              <div key={field.key}>
                <Label htmlFor={`byok-ses-${field.key}`}>{field.label}</Label>
                <Input
                  id={`byok-ses-${field.key}`}
                  type={field.secret ? "password" : "text"}
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  placeholder={field.placeholder}
                  value={sesFields[field.key] ?? ""}
                  onChange={(e) => setSesFields((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  aria-describedby={field.help ? `byok-ses-${field.key}-help` : undefined}
                />
                {field.help && (
                  <p id={`byok-ses-${field.key}-help`} className="mt-1 text-xs text-muted-foreground">{field.help}</p>
                )}
              </div>
            )) : <div>
              <Label htmlFor="byok-key">Key</Label>
              <Input
                id="byok-key"
                type="password"
                autoComplete="off"
                placeholder={openChannel ? CHANNEL_LABELS[openChannel]?.placeholder : ""}
                value={plaintext}
                onChange={(e) => setPlaintext(e.target.value)}
              />
            </div>}
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <Label htmlFor="byok-validate" className="text-sm">
                  Check the key works before saving
                </Label>
                <p className="text-xs text-muted-foreground">
                  We make one test call so a wrong key gets caught now, not the first time you try to send.
                </p>
              </div>
              <Switch
                id="byok-validate"
                checked={requireValidation}
                onCheckedChange={setRequireValidation}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpenChannel(null)}>
              {Verbs.CANCEL}
            </Button>
            <Button
              onClick={() => {
                if (!openChannel || !toSave) return;
                setMutation.mutate({ channel: openChannel, plaintext: toSave, requireValidation });
              }}
              disabled={!toSave || setMutation.isPending}
            >
              {setMutation.isPending ? "Saving…" : "Save credential"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}

/**
 * Keys the org connected on a trial or an earlier plan. They keep working and
 * the provider keeps billing the org for them, so a Free org must still be able
 * to see and remove each one. Renders nothing when there are none.
 */
function KeptKeysCard({ onRemove, removing }: { onRemove: (channel: string) => void; removing: boolean }) {
  const { data, isError, refetch } = useQuery<ByokGetResponse>({ queryKey: ["/api/byok"] });
  if (isError) {
    return (
      <QueryErrorState
        error={new Error("provider keys")}
        onRetry={() => refetch()}
        title="Couldn't check for keys you connected earlier"
        compact
        testId="byok-kept-keys-error"
      />
    );
  }
  const kept = (data?.channels ?? []).filter((c) => c.status === "byok");
  if (kept.length === 0) return null;
  return (
    <Card data-testid="byok-kept-keys">
      <CardHeader>
        <CardTitle className="text-base">Keys you already connected</CardTitle>
        <CardDescription>
          These still work, and the provider still bills you directly. You can remove them at any time. Connecting
          or replacing a key needs a paid plan.
        </CardDescription>
      </CardHeader>
      <CardContent className="divide-y">
        {kept.map((row) => {
          const name = CHANNEL_LABELS[row.channel]?.name ?? row.channel;
          return (
            <div key={row.channel} className="flex items-center justify-between py-3">
              <span className="text-sm">
                <span className="font-medium">{name}</span> · …{row.fingerprint}
              </span>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove ${name} key`}
                onClick={() => onRemove(row.channel)}
                disabled={removing}
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </Button>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
