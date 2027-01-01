/**
 * /outreach/mail · Compose tab.
 *
 * Vertical stack on mobile, two-column on desktop. Every input mutates the
 * draft state which feeds a debounced `useMailQuote` — so $/piece, totals,
 * and "saved vs Lob" update live as the user tunes the audience or speed.
 *
 * Mistake-resistance hooks built in:
 *   - Preview-all modal (Dialog) renders per-piece recipient + copy.
 *   - 30-minute hold banner after successful queue, with one-click Cancel.
 *   - Recent-mail dedupe modal if >20% of selected recipients have been
 *     mailed in the last 30d, with a way to leave them out.
 *   - Send stays off until there is a message.
 */

import { useEffect, useMemo, useState } from "react";
import { motion } from "@/lib/motion-features";
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardEdit,
  Clock,
  Eye,
  Mail as MailIcon,
  Send,
  Sparkles,
  Truck,
  Users,
  X,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { QueryErrorState } from "@/components/query-error-state";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, generateIdempotencyKey } from "@/lib/queryClient";
import { mergeMailCopy } from "@shared/parcel/ownerName";
import {
  OUTREACH_LANGUAGES,
  OUTREACH_LANGUAGE_LABELS,
  isOutreachLanguage,
  type OutreachLanguage,
} from "@shared/outreach/outreachLanguage";
import { OUTREACH_PREVIEW_STRINGS } from "@/lib/i18n/outreach-preview";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { staggerContainer, staggerItem } from "@/lib/animations";
import {
  type AudienceFilter,
  type MailSpeed,
  type PieceType,
  type QueueResponse,
  useCancelMailShipment,
  useMailQuote,
  useQueueMailShipment,
} from "@/hooks/use-outreach-mail";
import { useUserPermissions } from "@/hooks/use-organization";
import { MailLaneCard } from "@/components/settings/mail-lane-card";
import type { DeliverableMailPieceType, DeliverableMailSpeed } from "@shared/outreach/mailOptions";

// ── Static option metadata ──────────────────────────────────────────────────
// Only products a provider actually delivers (shared/outreach/mailOptions.ts).
// Handwritten, next-day, batch and EDDM were offered here and mailed as plain
// standard-class pieces; the server now refuses them too.

const PIECE_TYPE_OPTIONS: { value: DeliverableMailPieceType; label: string; sub: string; icon: typeof MailIcon }[] = [
  { value: "postcard_4x6", label: "Postcard 4×6", sub: "Highest-volume workhorse", icon: MailIcon },
  { value: "postcard_6x9", label: "Postcard 6×9", sub: "Larger format, higher recall", icon: MailIcon },
  { value: "letter_10", label: "Letter #10", sub: "Personalized, envelope", icon: ClipboardEdit },
];

const SPEED_OPTIONS: {
  value: DeliverableMailSpeed;
  label: string;
  hint: string;
}[] = [
  { value: "standard", label: "Standard", hint: "Standard mail class — about 5 days" },
];

// ── Compose tab ─────────────────────────────────────────────────────────────

export default function ComposeTab() {
  const { toast } = useToast();

  // Audience selection. Exact filters only: a marketing list records no
  // members, so it cannot choose recipients (the server refuses one).
  const [statesText, setStatesText] = useState("");
  const [countiesText, setCountiesText] = useState("");
  const [acreageMinText, setAcreageMinText] = useState("");
  const [acreageMaxText, setAcreageMaxText] = useState("");
  const [ownerStatesText, setOwnerStatesText] = useState("");
  const [includeBuyers, setIncludeBuyers] = useState(false);
  const [skipRecentlyMailed, setSkipRecentlyMailed] = useState(false);

  // Piece + speed + copy
  const [pieceType, setPieceType] = useState<PieceType>("postcard_4x6");
  const [speed, setSpeed] = useState<MailSpeed>("standard");
  const [copy, setCopy] = useState("");
  // The language the customer is writing this copy in — their choice, never
  // derived from the audience (shared/outreach/outreachLanguage.ts).
  const [copyLanguage, setCopyLanguage] = useState<OutreachLanguage>("en");
  const [label, setLabel] = useState("");
  const [templateId, setTemplateId] = useState<number | null>(null);
  // A template waiting for a yes, because its text would replace typed words.
  const [replaceWith, setReplaceWith] = useState<{ id: number; name: string; copy: string } | null>(null);

  // UI state
  const [showPreview, setShowPreview] = useState(false);
  const [showDraftPanel, setShowDraftPanel] = useState(false);
  const [showDedupeWarn, setShowDedupeWarn] = useState(false);
  const [queuedShipment, setQueuedShipment] = useState<QueueResponse | null>(null);

  // Saved views (audience inputs) — keep optional; surface if present.
  const savedViews = useQuery<{ id: number; name: string }[]>({
    queryKey: ["/api/saved-views"],
    queryFn: async () => {
      try {
        const res = await apiRequest("GET", "/api/saved-views");
        const data = await res.json();
        return Array.isArray(data) ? data : data.views ?? [];
      } catch {
        return [];
      }
    },
    retry: false,
  });

  // Mail templates with response-rate badges: the templates this org has
  // actually used (GET /api/outreach/mail/templates answers a bare array).
  // A failed read THROWS and the card says so with a retry — it used to
  // resolve to [] and tell the customer "No templates yet. Save your first
  // copy…" about templates it never read (DEFECT-0281).
  const templates = useQuery<
    { id: number; name: string; copy: string; responseRate?: number; campaigns?: number; sends?: number }[]
  >({
    queryKey: ["/api/outreach/mail/templates"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/outreach/mail/templates");
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error("Unexpected response from /api/outreach/mail/templates");
      return data;
    },
    retry: false,
  });

  // Build the audience filter snapshot we feed to the quote endpoint.
  const audienceFilter: AudienceFilter = useMemo(() => {
    const stateCodes = (t: string) => {
      const codes = t
        .split(/[,\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter((s) => /^[A-Z]{2}$/.test(s));
      return codes.length > 0 ? codes : undefined;
    };
    const counties = countiesText
      .split(/[,;]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const acres = (t: string) => {
      const n = Number(t);
      return t.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    return {
      states: stateCodes(statesText),
      counties: counties.length > 0 ? counties : undefined,
      acreageMin: acres(acreageMinText),
      acreageMax: acres(acreageMaxText),
      ownerStates: stateCodes(ownerStatesText),
      includeBuyers: includeBuyers || undefined,
      skipRecentlyMailed: skipRecentlyMailed || undefined,
    };
  }, [statesText, countiesText, acreageMinText, acreageMaxText, ownerStatesText, includeBuyers, skipRecentlyMailed]);

  // Debounce the quote request so each keystroke doesn't fire a POST. The
  // copy is part of what the investor confirms, so it is debounced with it.
  const [debouncedFilter, setDebouncedFilter] = useState(audienceFilter);
  const [debouncedCopy, setDebouncedCopy] = useState(copy);
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedFilter(audienceFilter);
      setDebouncedCopy(copy);
    }, 400);
    return () => clearTimeout(t);
  }, [audienceFilter, copy]);

  const hasAudience =
    (debouncedFilter.states?.length ?? 0) > 0 ||
    (debouncedFilter.counties?.length ?? 0) > 0 ||
    (debouncedFilter.ownerStates?.length ?? 0) > 0;
  const hasMessage = copy.trim() !== "";

  const quote = useMailQuote(
    hasAudience
      ? { audienceFilter: debouncedFilter, pieceType, speed, copy: debouncedCopy || undefined, language: copyLanguage }
      : null,
  );

  // ONE key for the shipment being composed: a retry of it (after a lost
  // response, a double click) reuses the key and the server answers with
  // the shipment already queued. Composing something different is a new send.
  const newOperationKey = () => generateIdempotencyKey();
  const [operationKey, setOperationKey] = useState(newOperationKey);
  useEffect(() => {
    setOperationKey(newOperationKey());
  }, [debouncedFilter, debouncedCopy, pieceType, speed]);

  const queueMutation = useQueueMailShipment();
  const cancelMutation = useCancelMailShipment();
  // Sending spends the org's credits: the server lets only roles that may
  // create a campaign queue or cancel mail. Say so before the click, not after.
  // (Unknown while loading → the server decides.)
  const userPermissions = useUserPermissions();
  // If the role could not be read, leave the controls live: the server checks
  // the role on every request and refuses a member, so a failed read never
  // hides an action from someone entitled to it.
  const roleUnknown = userPermissions.isError;
  const canSend = roleUnknown || userPermissions.data?.permissions.canCreateCampaign !== false;

  const dedupeWarn =
    quote.data && quote.data.recentlyMailedFraction > 0.2 && quote.data.recentlyMailedCount > 0;

  const handleSend = async (force = false) => {
    if (!quote.data || quote.data.pieceCount === 0) return;
    if (dedupeWarn && !force) {
      setShowDedupeWarn(true);
      return;
    }
    try {
      const result = await queueMutation.mutateAsync({
        audienceFilter: debouncedFilter,
        pieceType,
        speed,
        templateId: templateId ?? undefined,
        copy: debouncedCopy || undefined,
        label: label || undefined,
        expectedAudienceDigest: quote.data.audienceDigest,
        operationKey,
      });
      setShowDedupeWarn(false);
      setOperationKey(newOperationKey());
      if (result.replayed && result.status && result.status !== "queued") {
        // A retry of a send already past the hold (cancelled, sending, sent):
        // show what it IS, not a fresh 30-minute hold card.
        toast({
          title: "Already handled",
          description: `This send was already ${result.status.replace(/_/g, " ")} — nothing new was queued or charged.`,
        });
        return;
      }
      setQueuedShipment(result);
      toast({
        title: result.replayed ? "Already queued" : "Queued",
        description: result.replayed
          ? `This send was already queued (${result.quote.pieceCount} pieces) — nothing new was charged.`
          : `${result.quote.pieceCount} pieces queued. Leaves in ${result.holdWindowMinutes} minutes.`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // The recipients changed after the investor reviewed the quote.
        // Nothing was charged; show the new count and cost to confirm.
        await quote.refetch();
        toast({
          title: "Recipients changed",
          description: "Your audience changed since you reviewed it. Check the new count and cost, then send again.",
        });
        return;
      }
      toast({
        title: "Couldn't queue mail",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    }
  };

  const handleCancelHold = async () => {
    if (!queuedShipment) return;
    try {
      await cancelMutation.mutateAsync({ shipmentId: queuedShipment.shipmentId });
      setQueuedShipment(null);
      toast({ title: "Cancelled", description: "Shipment cancelled before send-off." });
    } catch (err) {
      toast({
        title: "Couldn't cancel",
        description: err instanceof Error ? err.message : "Unknown error",
        variant: "destructive",
      });
    }
  };

  return (
    <motion.div
      variants={staggerContainer}
      initial="initial"
      animate="animate"
      className="grid grid-cols-1 lg:grid-cols-3 gap-6"
      data-testid="compose-tab"
    >
      {/* ── Left column: builder sections ─────────────────────────────── */}
      <div className="lg:col-span-2 space-y-6">
        {/* Audience */}
        <motion.div variants={staggerItem}>
          <Card data-testid="card-audience">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Users className="w-4 h-4" aria-hidden="true" />
                Audience
              </CardTitle>
              <CardDescription>
                Filter your CRM leads directly. Recipient count + cost update live.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-sm text-muted-foreground" data-testid="audience-exact-note">
                Mail goes to the leads in your CRM that match these filters — exactly those, and a
                county needs its state. An owner who lives somewhere else is included; land whose state
                we don&apos;t know is not. Marketing lists don&apos;t record their members yet, so they
                can&apos;t pick recipients.
              </p>

              {(savedViews.data?.length ?? 0) > 0 && (
                <div>
                  <Label className="mb-2 block">Saved views</Label>
                  <div className="flex flex-wrap gap-2">
                    {savedViews.data!.map((v) => (
                      <Badge key={v.id} variant="secondary">
                        {v.name}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="audience-acres-min">Min acres</Label>
                  <Input
                    id="audience-acres-min"
                    inputMode="decimal"
                    value={acreageMinText}
                    onChange={(e) => setAcreageMinText(e.target.value)}
                    placeholder="e.g. 5"
                    data-testid="input-acreage-min"
                  />
                </div>
                <div>
                  <Label htmlFor="audience-acres-max">Max acres</Label>
                  <Input
                    id="audience-acres-max"
                    inputMode="decimal"
                    value={acreageMaxText}
                    onChange={(e) => setAcreageMaxText(e.target.value)}
                    placeholder="e.g. 40"
                    data-testid="input-acreage-max"
                  />
                </div>
                <div>
                  <Label htmlFor="audience-states">Land is in (2-letter states)</Label>
                  <Input
                    id="audience-states"
                    value={statesText}
                    onChange={(e) => setStatesText(e.target.value)}
                    placeholder="TX, OK, NM"
                    data-testid="input-states"
                  />
                </div>
                <div>
                  <Label htmlFor="audience-counties">Land is in (counties)</Label>
                  <Input
                    id="audience-counties"
                    value={countiesText}
                    onChange={(e) => setCountiesText(e.target.value)}
                    placeholder="Hidalgo, Cameron"
                    data-testid="input-counties"
                  />
                </div>
                <div>
                  <Label htmlFor="audience-owner-states">Owner lives in (2-letter states, optional)</Label>
                  <Input
                    id="audience-owner-states"
                    value={ownerStatesText}
                    onChange={(e) => setOwnerStatesText(e.target.value)}
                    placeholder="CA, FL"
                    data-testid="input-owner-states"
                  />
                </div>
              </div>
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="audience-skip-recent"
                    checked={skipRecentlyMailed}
                    onCheckedChange={(v) => setSkipRecentlyMailed(v === true)}
                    data-testid="checkbox-skip-recent"
                  />
                  <Label htmlFor="audience-skip-recent" className="font-normal">
                    Leave out anyone mailed in the last 30 days
                  </Label>
                </div>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="audience-include-buyers"
                    checked={includeBuyers}
                    onCheckedChange={(v) => setIncludeBuyers(v === true)}
                    data-testid="checkbox-include-buyers"
                  />
                  <Label htmlFor="audience-include-buyers" className="font-normal">
                    Include leads saved as buyers
                  </Label>
                </div>
              </div>
            </CardContent>
          </Card>
        </motion.div>

        {/* Piece type */}
        <motion.div variants={staggerItem}>
          <Card data-testid="card-piece-type">
            <CardHeader>
              <CardTitle>Piece type</CardTitle>
              <CardDescription>Per-piece cost reflects the current router quote.</CardDescription>
            </CardHeader>
            <CardContent>
              <div
                className="grid grid-cols-1 sm:grid-cols-2 gap-3"
                role="radiogroup"
                aria-label="Piece type"
              >
                {PIECE_TYPE_OPTIONS.map((opt) => {
                  const selected = pieceType === opt.value;
                  const showCost = quote.data && opt.value === pieceType;
                  const Icon = opt.icon;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setPieceType(opt.value)}
                      className={`text-left p-4 rounded-card border focus:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors ${
                        selected
                          ? "border-primary bg-primary/5"
                          : "border-border hover:bg-muted/40"
                      }`}
                      data-testid={`piece-type-${opt.value}`}
                    >
                      <div className="flex items-center gap-2 mb-1">
                        <Icon className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                        <span className="font-medium">{opt.label}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">{opt.sub}</p>
                      {showCost && (
                        <p className="text-sm mt-2 font-mono">
                          {formatUsd(quote.data!.perPieceCents)}/piece
                        </p>
                      )}
                    </button>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        </motion.div>

        {/* Templates */}
        <motion.div variants={staggerItem}>
          <Card data-testid="card-templates">
            <CardHeader>
              <CardTitle>Template</CardTitle>
              <CardDescription>Response rates are blended across all org campaigns.</CardDescription>
            </CardHeader>
            <CardContent>
              {templates.isLoading ? (
                <div className="space-y-2">
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : templates.isError ? (
                <QueryErrorState
                  compact
                  error={templates.error instanceof Error ? templates.error : null}
                  title="Couldn't load templates"
                  description="Your templates could not be read just now — that is not the same as having none."
                  onRetry={() => templates.refetch()}
                  isRetrying={templates.isRefetching}
                  testId="templates-error"
                />
              ) : (templates.data?.length ?? 0) === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="templates-empty">
                  No templates yet. Write your message below.
                </p>
              ) : (
                <ul className="space-y-2">
                  {templates.data!.map((t) => {
                    const selected = templateId === t.id;
                    return (
                      <li
                        key={t.id}
                        className={`p-3 rounded-md border flex items-center justify-between gap-3 ${
                          selected ? "border-primary bg-primary/5" : "border-border"
                        }`}
                        data-testid={`template-row-${t.id}`}
                      >
                        <div className="min-w-0">
                          <p className="font-medium truncate">{t.name}</p>
                          {t.responseRate !== undefined && (
                            <p className="text-xs text-muted-foreground">
                              {(t.responseRate * 100).toFixed(1)}% response rate
                              {t.campaigns !== undefined && t.sends !== undefined
                                ? ` (${t.campaigns} campaigns, ${t.sends.toLocaleString()} sends)`
                                : ""}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <Button
                            size="sm"
                            variant={selected ? "default" : "outline"}
                            onClick={() => {
                              if (selected) return setTemplateId(null);
                              if (!t.copy) return setTemplateId(t.id);
                              const typed = copy.trim() !== "" && !templates.data!.some((o) => o.copy === copy);
                              if (typed) return setReplaceWith({ id: t.id, name: t.name, copy: t.copy });
                              setTemplateId(t.id);
                              setCopy(t.copy);
                            }}
                            aria-label={selected ? "Deselect template" : "Use template"}
                            data-testid={`template-use-${t.id}`}
                          >
                            {selected ? "Selected" : "Use"}
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        </motion.div>

        {/* Copy */}
        <motion.div variants={staggerItem}>
          <Card data-testid="card-copy">
            <CardHeader>
              <CardTitle>Copy</CardTitle>
              <CardDescription>
                This is what gets printed. Picking a template puts its text here to edit. Use {"{firstName}"} / {"{city}"} / {"{state}"} for merge fields.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="compose-language">Language of this copy</Label>
                <Select
                  value={copyLanguage}
                  onValueChange={(v) => {
                    if (isOutreachLanguage(v)) setCopyLanguage(v);
                  }}
                >
                  <SelectTrigger id="compose-language" className="w-48" aria-describedby="compose-language-help" data-testid="select-copy-language">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {OUTREACH_LANGUAGES.map((l) => (
                      <SelectItem key={l} value={l}>{OUTREACH_LANGUAGE_LABELS[l]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p id="compose-language-help" className="text-xs text-muted-foreground">
                  You choose it. The same honesty checks read Spanish copy as English copy. RangeMeridian never picks a
                  language from an owner&apos;s name or address.
                </p>
              </div>
              <div>
                <Label htmlFor="compose-copy">Message</Label>
                <Textarea
                  id="compose-copy"
                  value={copy}
                  onChange={(e) => setCopy(e.target.value)}
                  rows={6}
                  placeholder="Hi {firstName}, we buy land in {city}…"
                  data-testid="textarea-copy"
                />
              </div>
              <div className="flex flex-wrap gap-2 items-center">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowDraftPanel(true)}
                  data-testid="button-draft-for-me"
                >
                  <Sparkles className="w-4 h-4 mr-2" aria-hidden="true" />
                  Draft for me
                </Button>
                <div className="flex-1" />
                <Label htmlFor="compose-label" className="text-xs text-muted-foreground">
                  Campaign label
                </Label>
                <Input
                  id="compose-label"
                  className="max-w-[16rem]"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="Hidalgo absentees v3"
                  data-testid="input-label"
                />
              </div>
            </CardContent>
          </Card>
        </motion.div>

        {/* Speed */}
        <motion.div variants={staggerItem}>
          <Card data-testid="card-speed">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Truck className="w-4 h-4" aria-hidden="true" />
                Speed
              </CardTitle>
              <CardDescription>
                Every piece mails on the standard class. Faster or batched classes are not available.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <RadioGroup
                value={speed}
                onValueChange={(v) => setSpeed(v as MailSpeed)}
                className="grid grid-cols-1 gap-3"
                aria-label="Mail speed"
              >
                {SPEED_OPTIONS.map((opt) => {
                  const selected = speed === opt.value;
                  const isCurrent = selected && quote.data;
                  return (
                    <label
                      key={opt.value}
                      htmlFor={`speed-${opt.value}`}
                      className={`flex items-center gap-3 p-3 rounded-md border cursor-pointer ${
                        selected ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"
                      }`}
                      data-testid={`speed-${opt.value}`}
                    >
                      <RadioGroupItem id={`speed-${opt.value}`} value={opt.value} />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-3">
                          <span className="font-medium">{opt.label}</span>
                          {isCurrent && (
                            <span className="text-xs font-mono text-muted-foreground">
                              {formatUsd(quote.data!.perPieceCents)}/piece · ETA{" "}
                              {quote.data!.deliveryEtaDays ?? "?"}d ·{" "}
                              {formatUsd(quote.data!.totalCents)}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">{opt.hint}</p>
                      </div>
                    </label>
                  );
                })}
              </RadioGroup>
            </CardContent>
          </Card>
        </motion.div>
      </div>

      {/* ── Right column: live cost + Send ─────────────────────────────── */}
      <aside className="space-y-6 lg:sticky lg:top-4 self-start">
        {/* Which lane these pieces go out on — own Lob key or RangeMeridian mail (credits). */}
        <MailLaneCard compact />
        <Card data-testid="card-summary">
          <CardHeader>
            <CardTitle>Live cost</CardTitle>
            <CardDescription>Updates as filters + speed change.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {!hasAudience ? (
              <p className="text-sm text-muted-foreground" data-testid="summary-empty">
                Enter where the land is (a state, and counties if you like) to see recipients + cost.
              </p>
            ) : quote.isLoading ? (
              <div className="space-y-2" data-testid="summary-loading">
                <Skeleton className="h-7 w-2/3" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-3/4" />
              </div>
            ) : quote.error ? (
              <QueryErrorState
                error={quote.error as Error}
                onRetry={() => quote.refetch()}
                compact
              />
            ) : quote.data ? (
              <>
                <div>
                  <div className="text-2xl font-semibold font-mono" data-testid="summary-piece-count">
                    {quote.data.pieceCount.toLocaleString()}
                    <span className="text-sm font-normal text-muted-foreground ml-1">
                      recipients
                    </span>
                  </div>
                  <div className="text-sm text-muted-foreground" data-testid="summary-per-piece">
                    {formatUsd(quote.data.perPieceCents)}/piece via {quote.data.provider}
                  </div>
                </div>
                <div className="border-t pt-3">
                  <div className="text-xl font-mono" data-testid="summary-total">
                    {formatUsd(quote.data.totalCents)}
                  </div>
                  {quote.data.savedVsLobCents > 0 && (
                    <div className="text-sm text-acr-pos" data-testid="summary-savings">
                      Saved {formatUsd(quote.data.savedVsLobCents)} vs Lob
                    </div>
                  )}
                  {quote.data.deliveryEtaDays !== null && (
                    <div className="text-xs text-muted-foreground">
                      ETA {quote.data.deliveryEtaDays} day{quote.data.deliveryEtaDays === 1 ? "" : "s"}
                    </div>
                  )}
                </div>
                {dedupeWarn && (
                  <div
                    className="rounded-md border border-acr-warn/40 bg-acr-warn/10 p-3 text-sm flex gap-2"
                    role="alert"
                    data-testid="dedupe-warn"
                  >
                    <AlertTriangle className="w-4 h-4 text-acr-warn shrink-0 mt-0.5" aria-hidden="true" />
                    <div>
                      <p className="font-medium">Recent-mail overlap</p>
                      <p className="text-xs text-muted-foreground">
                        {quote.data.recentlyMailedCount} of {quote.data.pieceCount} were mailed in
                        the last 30 days, or have mail waiting to leave.
                      </p>
                    </div>
                  </div>
                )}
                {quote.data.recentlyMailedLeftOut > 0 && (
                  <p className="text-sm text-muted-foreground" data-testid="recent-left-out">
                    {quote.data.recentlyMailedLeftOut.toLocaleString()} mailed in the last 30 days, left out.
                  </p>
                )}
                {quote.data.heirsPropertyCount > 0 && quote.data.heirsPropertyWarning && (
                  <div
                    className="rounded-md border border-acr-warn/40 bg-acr-warn/10 p-3 text-sm flex gap-2"
                    role="alert"
                    data-testid="heirs-property-warn"
                  >
                    <AlertTriangle className="w-4 h-4 text-acr-warn shrink-0 mt-0.5" aria-hidden="true" />
                    <div>
                      <p className="font-medium">
                        {quote.data.heirsPropertyCount} of {quote.data.pieceCount} may be heirs&apos; property or a partial interest
                      </p>
                      <p className="text-xs text-muted-foreground">{quote.data.heirsPropertyWarning}</p>
                    </div>
                  </div>
                )}
                {quote.data.languageMismatch && quote.data.languageMismatch.count > 0 && (
                  <div
                    className="rounded-md border border-border bg-muted/40 p-3 text-sm"
                    role="status"
                    data-testid="language-mismatch-note"
                  >
                    {quote.data.languageMismatch.count} of {quote.data.pieceCount} owners have a different language on
                    their lead (stated by the owner or chosen by you). This copy is in{" "}
                    {OUTREACH_LANGUAGE_LABELS[quote.data.languageMismatch.copyLanguage]}.
                  </div>
                )}
                {(quote.data.outreachCheck ?? []).length > 0 && (
                  <div
                    className="rounded-md border border-acr-warn/40 bg-acr-warn/10 p-3 text-sm flex gap-2"
                    role="alert"
                    data-testid="outreach-check-warn"
                  >
                    <AlertTriangle className="w-4 h-4 text-acr-warn shrink-0 mt-0.5" aria-hidden="true" />
                    <div>
                      <p className="font-medium">Before this goes out</p>
                      <ul className="text-xs text-muted-foreground list-disc pl-4">
                        {quote.data.outreachCheck.map((f, i) => (
                          <li key={i}>
                            {f.severity === "refuse" ? "Can't send: " : ""}
                            {f.match ? `"${f.match}" ` : ""}
                            {f.why}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}
              </>
            ) : null}
          </CardContent>
        </Card>

        <Card data-testid="card-send">
          <CardContent className="pt-6 space-y-2">
            <Button
              className="w-full"
              size="lg"
              disabled={
                !canSend ||
                !hasMessage ||
                !hasAudience ||
                quote.isLoading ||
                !quote.data ||
                quote.data.pieceCount === 0 ||
                queueMutation.isPending ||
                queuedShipment !== null ||
                // The quote on screen must be for what was typed: Send within
                // the debounce would queue the previous copy.
                copy !== debouncedCopy ||
                audienceFilter !== debouncedFilter
              }
              onClick={() => handleSend(false)}
              data-testid="button-send"
            >
              <Send className="w-4 h-4 mr-2" aria-hidden="true" />
              {quote.data
                ? `Queue ${quote.data.pieceCount} ${
                    quote.data.pieceCount === 1 ? "piece" : "pieces"
                  } for ${formatUsd(quote.data.totalCents)}`
                : "Queue"}
            </Button>
            {canSend && !hasMessage && (
              <p className="text-xs text-center text-muted-foreground" data-testid="text-send-needs-message">
                Write your message first.
              </p>
            )}
            {!canSend && (
              <p className="text-xs text-center text-muted-foreground" data-testid="text-send-needs-role">
                Sending mail needs an owner or admin. You can still build the audience, see the quote and
                preview the pieces.
              </p>
            )}
            {quote.data && quote.data.savedVsLobCents > 0 && (
              <p className="text-xs text-center text-muted-foreground">
                {formatUsd(quote.data.perPieceCents)}/piece — saved{" "}
                {formatUsd(quote.data.savedVsLobCents)} vs Lob
              </p>
            )}
            <Button
              variant="outline"
              className="w-full"
              disabled={!hasAudience || !quote.data || quote.data.pieceCount === 0}
              onClick={() => setShowPreview(true)}
              data-testid="button-preview-all"
            >
              <Eye className="w-4 h-4 mr-2" aria-hidden="true" />
              Preview all
            </Button>
          </CardContent>
        </Card>

        {queuedShipment && (
          <Card
            className="border-acr-warn/40 bg-acr-warn/5"
            data-testid="card-hold"
            role="status"
            aria-live="polite"
          >
            <CardContent className="pt-6 space-y-3">
              <div className="flex items-start gap-2">
                <Clock className="w-4 h-4 text-acr-warn mt-0.5 shrink-0" aria-hidden="true" />
                <div className="flex-1">
                  <p className="font-medium text-sm">
                    This send will leave in {queuedShipment.holdWindowMinutes} minutes.
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Cancel anytime before {new Date(queuedShipment.leavesAt).toLocaleTimeString()}.
                  </p>
                </div>
              </div>
              <Button
                variant="outline"
                className="w-full"
                onClick={handleCancelHold}
                disabled={cancelMutation.isPending}
                data-testid="button-cancel-hold"
              >
                <X className="w-4 h-4 mr-2" aria-hidden="true" />
                Cancel send
              </Button>
            </CardContent>
          </Card>
        )}
      </aside>

      {/* ── Preview-all modal ────────────────────────────────────────────── */}
      <Dialog open={showPreview} onOpenChange={setShowPreview}>
        <DialogContent className="max-w-3xl max-h-[80vh] overflow-hidden flex flex-col">
          <DialogHeader>
            <DialogTitle lang={copyLanguage}>{OUTREACH_PREVIEW_STRINGS[copyLanguage].previewAll}</DialogTitle>
            <DialogDescription lang={copyLanguage}>
              {OUTREACH_PREVIEW_STRINGS[copyLanguage].pieces((quote.data?.pieceCount ?? 0).toLocaleString())}
            </DialogDescription>
          </DialogHeader>
          <div className="overflow-auto flex-1">
            <PreviewList
              audienceFilter={debouncedFilter}
              pieceType={pieceType}
              speed={speed}
              copy={debouncedCopy}
              show={showPreview}
              expectedDigest={quote.data?.audienceDigest ?? null}
              language={copyLanguage}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowPreview(false)}>
              {OUTREACH_PREVIEW_STRINGS[copyLanguage].close}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Dedupe warning modal ─────────────────────────────────────────── */}
      <ConfirmDialog
        open={replaceWith !== null}
        onOpenChange={(open) => { if (!open) setReplaceWith(null); }}
        title="Replace your message?"
        description={`"${replaceWith?.name ?? ""}" will take the place of what you wrote. Your words are not kept.`}
        confirmLabel="Replace it"
        cancelLabel="Keep mine"
        variant="default"
        onConfirm={() => {
          if (!replaceWith) return;
          setTemplateId(replaceWith.id);
          setCopy(replaceWith.copy);
          setReplaceWith(null);
        }}
      />

      <Dialog open={showDedupeWarn} onOpenChange={setShowDedupeWarn}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-acr-warn" aria-hidden="true" />
              Recent-mail overlap
            </DialogTitle>
            <DialogDescription>
              {quote.data?.recentlyMailedCount} of {quote.data?.pieceCount} selected recipients have
              been mailed in the last 30 days, or have mail waiting to leave. Mailing again this
              soon usually lowers response rate.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setShowDedupeWarn(false)}>
              Re-tune audience
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setSkipRecentlyMailed(true);
                setShowDedupeWarn(false);
              }}
              data-testid="button-leave-out-recent"
            >
              Leave them out
            </Button>
            <Button onClick={() => handleSend(true)} data-testid="button-send-anyway">
              Send anyway
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Draft-for-me side panel (Pax stub) ───────────────────────────── */}
      <Sheet open={showDraftPanel} onOpenChange={setShowDraftPanel}>
        <SheetContent side="right" className="sm:max-w-md w-full">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2">
              <Sparkles className="w-4 h-4" aria-hidden="true" />
              Draft for me
            </SheetTitle>
            <SheetDescription>
              Pax will read the audience + piece type and propose three copy variants. Wired in a
              later round.
            </SheetDescription>
          </SheetHeader>
          <div className="mt-6 space-y-3">
            {[1, 2, 3].map((n) => (
              <div
                key={n}
                className="rounded-md border p-3 space-y-2"
                data-testid={`draft-variant-${n}`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">Variant {n}</span>
                  <Badge variant="secondary">stub</Badge>
                </div>
                <p className="text-sm text-muted-foreground">
                  Variants will surface here when the Pax draft pipeline ships.
                </p>
                <Button size="sm" variant="outline" disabled aria-label={`Use draft variant ${n}`}>
                  <CheckCircle2 className="w-4 h-4 mr-2" aria-hidden="true" />
                  Use this variant
                </Button>
              </div>
            ))}
          </div>
        </SheetContent>
      </Sheet>
    </motion.div>
  );
}

// ── Preview list ────────────────────────────────────────────────────────────

interface PreviewResponse {
  audienceDigest: string;
  total: number;
  offset: number;
  recipients: {
    leadId: number;
    name: string;
    addressLine1: string;
    city: string;
    state: string;
    zip: string;
    language?: { language: OutreachLanguage; basis: string };
  }[];
}

/**
 * Pages through the SAME recipient set the queue will write (same server
 * resolver, same digest). It used to call a route that did not exist and
 * swallow the failure behind a placeholder, so nobody could see who would be
 * mailed.
 */
function PreviewList({
  audienceFilter,
  pieceType,
  speed,
  copy,
  show,
  expectedDigest,
  language,
}: {
  audienceFilter: AudienceFilter;
  pieceType: PieceType;
  speed: MailSpeed;
  copy: string;
  show: boolean;
  expectedDigest: string | null;
  language: OutreachLanguage;
}) {
  const PAGE = 50;
  const t = OUTREACH_PREVIEW_STRINGS[language];
  const [offset, setOffset] = useState(0);
  useEffect(() => setOffset(0), [audienceFilter, pieceType, copy]);
  const preview = useQuery<PreviewResponse>({
    queryKey: ["/api/outreach/mail/preview", audienceFilter, pieceType, speed, copy, offset],
    enabled: show,
    queryFn: async () => {
      const res = await apiRequest("POST", "/api/outreach/mail/preview", {
        audienceFilter,
        pieceType,
        speed,
        copy: copy || undefined,
        offset,
        limit: PAGE,
      });
      return res.json();
    },
    retry: false,
  });

  if (!show) return null;

  if (preview.isLoading) {
    return (
      <div className="space-y-2 p-2">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  if (preview.error) {
    return <QueryErrorState error={preview.error as Error} onRetry={() => preview.refetch()} compact />;
  }

  if (!preview.data || preview.data.total === 0) {
    return (
      <p className="text-sm text-muted-foreground p-4" data-testid="preview-empty" lang={language}>
        {t.empty}
      </p>
    );
  }

  const { total, recipients } = preview.data;
  const stale = expectedDigest !== null && preview.data.audienceDigest !== expectedDigest;
  return (
    <div lang={language} data-testid="preview-root">
      {stale && (
        <p className="text-sm text-acr-warn p-3" role="status" data-testid="preview-stale">
          {t.stale}
        </p>
      )}
      <p className="text-xs text-muted-foreground px-3 pt-2" data-testid="preview-range">
        {t.showing(offset + 1, offset + recipients.length, total.toLocaleString())}
      </p>
      <ul className="divide-y" data-testid="preview-list">
        {recipients.map((r) => (
          <li key={r.leadId} className="p-3">
            <p className="font-medium">{r.name}</p>
            <p className="text-xs text-muted-foreground">
              {r.addressLine1}, {r.city}, {r.state} {r.zip}
            </p>
            {r.language && r.language.basis !== "default" && r.language.language !== language && (
              <Badge variant="outline" className="mt-1" data-testid={`preview-language-${r.leadId}`}>
                {t.ownerAskedFor(OUTREACH_LANGUAGE_LABELS[r.language.language])}
              </Badge>
            )}
            {copy && <p className="text-sm mt-2 whitespace-pre-wrap">{renderMerge(copy, r)}</p>}
          </li>
        ))}
      </ul>
      <div className="flex justify-between p-3">
        <Button
          variant="outline"
          size="sm"
          disabled={offset === 0}
          onClick={() => setOffset(Math.max(0, offset - PAGE))}
          data-testid="button-preview-prev"
        >
          {t.previous}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={offset + recipients.length >= total}
          onClick={() => setOffset(offset + PAGE)}
          data-testid="button-preview-next"
        >
          {t.next}
        </Button>
      </div>
      {language !== "en" && (
        <p className="text-xs text-muted-foreground px-3 pb-3" data-testid="preview-english-controls">
          {t.englishControls}
        </p>
      )}
    </div>
  );
}

/** The flusher's own merge (shared), so the preview shows what is printed. */
function renderMerge(copy: string, recipient: { name: string; city: string; state: string }): string {
  return mergeMailCopy(copy, recipient, { html: false });
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
