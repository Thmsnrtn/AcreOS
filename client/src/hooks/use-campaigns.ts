import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, apiRequest, generateIdempotencyKey } from "@/lib/queryClient";
import { refusalMessage } from "@/lib/error-utils";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import type { Campaign, InsertCampaign, CampaignOptimization, MailingOrder } from "@shared/schema";
import { useOperationKey } from "./use-operation-key";

// Direct mail status response type
export interface DirectMailStatus {
  isConfigured: boolean;
  currentMode: 'test' | 'live';
  availableModes: ('test' | 'live')[];
  hasTestMode: boolean;
  hasLiveMode: boolean;
  pricing: Record<string, number>;
  deliveryDays: { min: number; max: number };
}

/** Leads a mailing passes over for one reason, in the server's words. */
export interface MailLeftOut {
  reason: string;
  count: number;
  /** Up to ten names. */
  leads: string[];
}

export interface MailEstimateResponse {
  /** Whose mail account prints it: the customer's own, RangeMeridian's, or nobody's yet. */
  lane: "own_account" | "house" | "refused";
  /** Why it cannot be sent as things stand; null when it can. */
  refusal: string | null;
  perPieceCost: number;
  totalCost: number;
  recipientCount: number;
  leftOut: MailLeftOut[];
  pieceType: string;
  isTestMode: boolean;
  /** Null when this mail needs no credits. */
  purchasedCredits: number | null;
  hasEnoughCredits: boolean;
  creditsNeeded: number;
}

export interface SendDirectMailResponse {
  success: boolean;
  /** The mailing is still going out: the numbers are so far, and the campaign shows the rest. */
  inProgress?: boolean;
  isTestMode: boolean;
  piecesQueued: number;
  piecesFailed: number;
  /** The mail service did not answer for these, so they may have been mailed. */
  piecesUnconfirmed: number;
  totalCost: number;
  refunded: number;
  leftOut: MailLeftOut[];
  message: string;
  warning?: string;
}

export function useCampaigns() {
  return useQuery<Campaign[]>({
    queryKey: ['/api/campaigns'],
  });
}

export function useCampaign(id: number) {
  return useQuery<Campaign>({
    queryKey: ['/api/campaigns', id],
    enabled: !!id,
  });
}

export function useCreateCampaign() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (data: Omit<InsertCampaign, 'organizationId'>) => {
      const res = await apiRequest("POST", "/api/campaigns", data);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/campaigns'] });
      queryClient.invalidateQueries({ queryKey: ["/api/onboarding/checklist-status"] });
    },
  });
}

export function useUpdateCampaign() {
  // Optimistic campaign update — pause/resume + name edits should feel
  // instant. Backed by useOptimisticUpdate (client/src/lib/optimistic-mutation.ts).
  return useOptimisticUpdate<{ id: number } & Partial<InsertCampaign>, Campaign>({
    mutationFn: async ({ id, ...data }) => {
      const res = await apiRequest("PUT", `/api/campaigns/${id}`, data);
      return res.json();
    },
    listKeys: [["/api/campaigns"]],
    detailKey: ({ id }) => ["/api/campaigns", id],
    getId: ({ id }) => id,
  });
}

// Direct mail hooks
export function useDirectMailStatus() {
  return useQuery<DirectMailStatus>({
    queryKey: ['/api/direct-mail/status'],
  });
}

export function useUpdateMailMode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (mode: 'test' | 'live') => {
      const res = await apiRequest("PATCH", "/api/direct-mail/mode", { mode });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/direct-mail/status'] });
      queryClient.invalidateQueries({ queryKey: ['/api/organization'] });
    },
  });
}

export function useMailEstimate() {
  // allow-no-invalidation: pure quote computation — the POST mutates nothing server-side
  return useMutation({
    mutationFn: async ({ campaignId, ...body }: { campaignId: number; pieceType: string; leadIds: number[] }) => {
      const res = await apiRequest("POST", `/api/campaigns/${campaignId}/pre-send-check`, body);
      return res.json() as Promise<MailEstimateResponse>;
    },
  });
}

export function useSendDirectMail() {
  const queryClient = useQueryClient();
  // One send, once: `{ idempotent: true }` minted a new key per click, so a
  // timed-out send clicked again opened a second mailing order — new piece
  // keys, a second printing (quality directive 2026-09-29). The key is held
  // across retries of the same send and settled once it succeeds.
  const operationKey = useOperationKey();
  return useMutation({
    mutationFn: async (data: { campaignId: number; pieceType: string; leadIds: number[] }) => {
      const body = { pieceType: data.pieceType, leadIds: data.leadIds };
      try {
        const res = await apiRequest("POST", `/api/campaigns/${data.campaignId}/send-direct-mail`, body, {
          idempotencyKey: operationKey.keyFor({ campaignId: data.campaignId, ...body }),
        });
        return (await res.json()) as SendDirectMailResponse;
      } catch (err) {
        // Everyone was left out: a result with reasons, not a failure.
        const refused = err instanceof ApiError ? (err.body as { error?: string; message?: string; leftOut?: MailLeftOut[] } | null) : null;
        if (refused?.error !== "ALL_RECIPIENTS_FILTERED") throw err;
        return {
          success: false, isTestMode: false, piecesQueued: 0, piecesFailed: 0, piecesUnconfirmed: 0, totalCost: 0, refunded: 0,
          leftOut: refused.leftOut ?? [], message: "Nothing was mailed and nothing was charged.",
        };
      }
    },
    onSuccess: (_data, variables) => {
      operationKey.settle();
      queryClient.invalidateQueries({ queryKey: ['/api/campaigns'] });
      queryClient.invalidateQueries({ queryKey: ['/api/organization'] });
      // Campaign attribution + response-trend reads change immediately on
      // queue, plus mail consumes credits. Without these the campaign
      // detail page shows zero sent / no spent credits until refresh.
      queryClient.invalidateQueries({ queryKey: ['/api/campaigns', variables.campaignId, 'mail-attribution'] });
      queryClient.invalidateQueries({ queryKey: ['/api/campaigns', variables.campaignId, 'response-trend'] });
      queryClient.invalidateQueries({ queryKey: ['/api/credits'] });
    },
    // After an error too: some of it may have gone out, and the list shows how much.
    onSettled: (_data, _err, variables) => {
      queryClient.invalidateQueries({ queryKey: ['/api/mailing-orders', variables.campaignId] });
    },
  });
}

/** One mailing of a campaign, as the server keeps it. */
export type CampaignMailing = Pick<
  MailingOrder,
  "id" | "status" | "mailType" | "totalPieces" | "sentPieces" | "failedPieces" | "errorMessage" | "completedAt" | "createdAt"
> & { testPieces: number };

export const mailingIsOpen = (m: Pick<CampaignMailing, "status">) => ["pending", "sending", "settling"].includes(m.status);

/** A campaign's mailings, newest first. Read again every few seconds while one is going out. */
export function useCampaignMailings(campaignId: number) {
  return useQuery<CampaignMailing[]>({
    queryKey: ['/api/mailing-orders', campaignId],
    queryFn: async () => (await apiRequest("GET", `/api/mailing-orders?campaignId=${campaignId}`)).json(),
    refetchInterval: (query) => (query.state.data?.some(mailingIsOpen) ? 5_000 : false),
  });
}

interface VerifyAddressResult {
  isValid: boolean;
  deliverability: string;
  details: {
    components?: {
      primaryNumber?: string;
      streetPredirection?: string;
      streetName?: string;
      streetSuffix?: string;
      city?: string;
      state?: string;
      zipCode?: string;
      zipCodePlus4?: string;
    };
    deliverabilityAnalysis?: {
      dpvConfirmation?: string;
      dpvCmra?: string;
      dpvVacant?: string;
      dpvFootnotes?: string[];
    };
    lobAddressId?: string;
  };
  errorMessage?: string;
}

export function useVerifyAddress() {
  // allow-no-invalidation: Lob address verification is a read-only lookup — nothing persisted
  return useMutation({
    mutationFn: async (address: { line1: string; line2?: string; city: string; state: string; zip: string }) => {
      const res = await apiRequest("POST", "/api/direct-mail/verify-address", address);
      return res.json() as Promise<VerifyAddressResult>;
    },
  });
}

export function useBulkVerifyAddresses() {
  // allow-no-invalidation: bulk verification only reads leads and returns results — nothing persisted
  return useMutation({
    mutationFn: async (leadIds: number[]) => {
      const res = await apiRequest("POST", "/api/direct-mail/bulk-verify-addresses", { leadIds });
      return res.json() as Promise<{
        total: number;
        verified: number;
        deliverable: number;
        undeliverable: number;
        results: Array<{
          leadId: number;
          isValid: boolean;
          deliverability: string;
          errorMessage?: string;
        }>;
      }>;
    },
  });
}

// Campaign optimization hooks

export function useCampaignOptimizations(campaignId: number) {
  return useQuery<CampaignOptimization[]>({
    queryKey: ['/api/campaigns', campaignId, 'optimizations'],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/campaigns/${campaignId}/optimizations`);
      return res.json();
    },
    enabled: !!campaignId,
  });
}

export interface OptimizeResult {
  success: boolean;
  /** "rules": the AI was unavailable — built-in rule-based suggestions. "none": every benchmark met, no AI call. "no_replies": no reply is logged, so there was nothing to analyze. */
  source: "ai" | "rules" | "none" | "no_replies";
  campaignId: number;
  metrics: Record<string, number | null>;
  score: number | null;
  suggestionsGenerated: number;
  suggestions: CampaignOptimization[];
}

export function useOptimizeCampaign() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (campaignId: number) => {
      const res = await apiRequest("POST", `/api/campaigns/${campaignId}/optimize`);
      return res.json() as Promise<OptimizeResult>;
    },
    onSuccess: (_data, campaignId) => {
      queryClient.invalidateQueries({ queryKey: ['/api/campaigns', campaignId, 'optimizations'] });
    },
  });
}

export function useMarkOptimizationImplemented() {
  // Optimistic flag — mark the suggestion as implemented in the cached
  // list immediately so the "Implement" button reflects done-state, and
  // roll back if the server rejects. listKey resolves per-call against
  // the campaign's optimizations cache.
  return useOptimisticUpdate<{ optimizationId: number; campaignId: number }, CampaignOptimization>({
    mutationFn: async ({ optimizationId }) => {
      const res = await apiRequest("PUT", `/api/optimizations/${optimizationId}/implement`, {});
      return res.json() as Promise<CampaignOptimization>;
    },
    listKeys: [({ campaignId }) => ['/api/campaigns', campaignId, 'optimizations']],
    getId: ({ optimizationId }) => optimizationId,
    buildPatch: () => ({ isImplemented: true }),
    successToast: false,
  });
}

// Campaign response trend (daily counts for the past 7 days)
export interface DailyResponseCount {
  date: string;   // ISO date string YYYY-MM-DD
  count: number;
}

export function useCampaignResponseTrend(campaignId: number) {
  return useQuery<DailyResponseCount[]>({
    queryKey: ['/api/campaigns', campaignId, 'response-trend'],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/campaigns/${campaignId}/response-trend`);
      return res.json();
    },
    enabled: !!campaignId,
  });
}

// Direct mail attribution hook
export interface MailAttributionData {
  totalSent: number;
  totalCostCents: number;
  attributedResponses: number;
  /** Null when no reply is logged: that is not a measured 0%. */
  responseRate: number | null;
  costPerResponse: number | null;
  estimatedDeliveryDate: string | null;
  /**
   * Null unless a benchmark with a real citation is registered server-side
   * (server/services/benchmarks.ts). It used to be two bare numbers — 1 and 3 —
   * rendered to the customer as "Industry benchmark: 1–3%" with nothing behind
   * them, and used to award an "above average" badge.
   */
  industryBenchmark: {
    value: number;
    rangeMin?: number;
    rangeMax?: number;
    unit: string;
    source: string;
    asOf: string;
  } | null;
}

export function useMailAttribution(campaignId: number) {
  return useQuery<MailAttributionData>({
    queryKey: ['/api/campaigns', campaignId, 'mail-attribution'],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/campaigns/${campaignId}/mail-attribution`);
      return res.json();
    },
    enabled: !!campaignId,
  });
}

// Test send hook — sends a single test email to the logged-in user
export function useTestSendCampaign() {
  // allow-no-invalidation: sends one test email to the logged-in user — no cached reads change
  return useMutation({
    mutationFn: async (campaignId: number) => {
      const res = await apiRequest("POST", `/api/campaigns/${campaignId}/test-send`, undefined, { idempotent: true });
      return res.json() as Promise<{ success: boolean; to: string; result: any }>;
    },
  });
}

// ─── Sending an email or text campaign ───────────────────────────────────────

export type MessageChannel = "email" | "sms";

/**
 * Recipients per request. A request is cut off at 30 seconds on both ends and
 * the server texts one person a second, so a whole campaign cannot ride one
 * request: it would keep sending after the customer was told it failed. These
 * sizes also match what one answer can name (5 blocked texts, 10 failures), so
 * nobody's reason is dropped.
 */
export const SEND_BATCH_SIZE: Record<MessageChannel, number> = { email: 10, sms: 5 };

export interface SendStop {
  message: string;
  /** Leads whose request got no usable answer: they may or may not have been reached. */
  unknown: number;
  action?: { label: string; href: string };
}

export interface CampaignSendOutcome {
  sent: number;
  failed: number;
  chargedCents: number;
  /** Who was passed over, in the server's words where it gives any. */
  skipped: Array<{ reason: string; count: number }>;
  failures: string[];
  /** Why the send ended early; null when every lead was tried. */
  stopped: SendStop | null;
  /** Leads not settled when it stopped, in order. */
  remaining: number[];
}

interface SendCampaignAnswer {
  sent: number;
  failed: number;
  chargedCents: number;
  total: number;
  skippedDuplicates: number;
  errors: string[];
  // email
  skipped?: { noEmail: number; notContactable: Array<{ reason: string }>; suppressed: number; alreadySent: number };
  // sms
  tcpaBlocked?: number;
  tcpaBlockedSamples?: Array<{ reason: string }>;
  quietHoursBlocked?: number;
  quietHoursBlockedSamples?: Array<{ reason: string }>;
}

type Skip = { reason: string; count: number };

const NO_EMAIL = "No email address on the lead";
const NO_PHONE = "No phone number on the lead";
const SUPPRESSED = "On your suppression list (bounced, complained or unsubscribed)";
const ALREADY_SENT = "Already sent this campaign";
const NOT_FOUND = "Lead no longer in your account";

function reasons(rows: Array<{ reason: string }> | undefined, total: number | undefined, unnamed: string): Skip[] {
  const named = (rows ?? []).map((r) => ({ reason: r.reason, count: 1 }));
  return [...named, { reason: unnamed, count: Math.max(0, (total ?? named.length) - named.length) }];
}

function skipsFromAnswer(channel: MessageChannel, asked: number, a: SendCampaignAnswer): Skip[] {
  if (channel === "email") {
    return [
      { reason: NO_EMAIL, count: a.skipped?.noEmail ?? 0 },
      ...reasons(a.skipped?.notContactable, undefined, ""),
      { reason: SUPPRESSED, count: a.skipped?.suppressed ?? 0 },
      { reason: ALREADY_SENT, count: a.skippedDuplicates },
      { reason: NOT_FOUND, count: asked - a.total },
    ];
  }
  return [
    // The text answer counts only leads with a phone number.
    { reason: NO_PHONE, count: asked - a.total },
    ...reasons(a.tcpaBlockedSamples, a.tcpaBlocked, "No written consent to text"),
    ...reasons(a.quietHoursBlockedSamples, a.quietHoursBlocked, "Quiet hours where the lead lives"),
    { reason: ALREADY_SENT, count: a.skippedDuplicates },
  ];
}

/**
 * A 400 that means "nobody in THIS request can be sent to". It is an answer
 * about these leads, not a reason to stop: the next ones may be fine. Null for
 * every other refusal (no connected identity, empty content, no credits).
 */
function skipsFromRefusal(channel: MessageChannel, asked: number, err: ApiError): Skip[] | null {
  if (err.status !== 400) return null;
  const sentence = err.body?.message ?? "";
  if (/already been sent this campaign/.test(sentence)) return [{ reason: ALREADY_SENT, count: asked }];
  const details = (err.body?.details ?? {}) as {
    skipped?: { noEmail: number; notContactable: Array<{ reason: string }>; suppressed: number };
    tcpaBlocked?: Array<{ reason: string }>;
    quietHoursBlocked?: Array<{ reason: string }>;
  };
  if (channel === "email") {
    if (!details.skipped) return null;
    const { noEmail, notContactable, suppressed } = details.skipped;
    return [
      { reason: NO_EMAIL, count: noEmail },
      ...reasons(notContactable, undefined, ""),
      { reason: SUPPRESSED, count: suppressed },
      { reason: NOT_FOUND, count: asked - noEmail - notContactable.length - suppressed },
    ];
  }
  if (sentence === "No recipients with valid phone numbers") return [{ reason: NO_PHONE, count: asked }];
  if (!details.tcpaBlocked && !details.quietHoursBlocked) return null;
  const consent = reasons(details.tcpaBlocked, undefined, "");
  const quiet = reasons(details.quietHoursBlocked, undefined, "");
  const named = (details.tcpaBlocked?.length ?? 0) + (details.quietHoursBlocked?.length ?? 0);
  return [...consent, ...quiet, { reason: NO_PHONE, count: asked - named }];
}

function mergeSkips(into: Skip[], add: Skip[]): Skip[] {
  const counts = new Map(into.map((s) => [s.reason, s.count]));
  for (const s of add) if (s.count > 0) counts.set(s.reason, (counts.get(s.reason) ?? 0) + s.count);
  return Array.from(counts, ([reason, count]) => ({ reason, count }));
}

/** An error that does not say whether the request took effect. */
function outcomeUnknown(err: unknown): boolean {
  return !(err instanceof ApiError) || err.status >= 500 || err.status === 409;
}

/**
 * Send an email or text campaign to chosen leads through the campaign's own
 * send endpoint, a few at a time, and add up what each answer says. It never
 * throws: a refusal ends the send and is part of the outcome, beside whatever
 * went out before it.
 */
export function useSendCampaign() {
  const queryClient = useQueryClient();
  // One key per batch, kept while the dialog is open: trying the same batch
  // again after a lost connection is answered with what already happened.
  const keys = useRef(new Map<string, string>());
  const stopRequested = useRef(false);
  const [settled, setSettled] = useState(0);
  // Closing the page ends the send after the batch in flight.
  useEffect(() => () => {
    stopRequested.current = true;
  }, []);

  const mutation = useMutation({
    mutationFn: async (v: {
      campaignId: number;
      channel: MessageChannel;
      leadIds: number[];
      /** The outcome so far, when finishing a send that stopped. */
      previous?: CampaignSendOutcome;
    }): Promise<CampaignSendOutcome> => {
      stopRequested.current = false;
      setSettled(0);
      const out: CampaignSendOutcome = {
        sent: v.previous?.sent ?? 0,
        failed: v.previous?.failed ?? 0,
        chargedCents: v.previous?.chargedCents ?? 0,
        skipped: v.previous?.skipped ?? [],
        failures: v.previous?.failures ?? [],
        stopped: null,
        remaining: [],
      };
      const size = SEND_BATCH_SIZE[v.channel];
      for (let i = 0; i < v.leadIds.length; i += size) {
        const batch = v.leadIds.slice(i, i + size);
        const end = (stopped: SendStop) => ({ ...out, stopped, remaining: v.leadIds.slice(i) });
        if (stopRequested.current) return end({ message: "You stopped the send.", unknown: 0 });

        const body = JSON.stringify(batch);
        const key = keys.current.get(body) ?? generateIdempotencyKey();
        keys.current.set(body, key);
        try {
          const res = await apiRequest("POST", `/api/campaigns/${v.campaignId}/send-${v.channel}`, { leadIds: batch }, { idempotencyKey: key });
          const answer = (await res.json()) as SendCampaignAnswer;
          out.sent += answer.sent;
          out.failed += answer.failed;
          out.chargedCents += answer.chargedCents;
          out.failures = [...out.failures, ...answer.errors];
          out.skipped = mergeSkips(out.skipped, skipsFromAnswer(v.channel, batch.length, answer));
        } catch (err) {
          const skips = err instanceof ApiError ? skipsFromRefusal(v.channel, batch.length, err) : null;
          if (!skips) {
            return end(
              outcomeUnknown(err)
                ? {
                    message:
                      "RangeMeridian did not get an answer for the last group, so some of them may have been reached. " +
                      "Wait a minute before trying again. Anyone already recorded as sent is skipped.",
                    unknown: batch.length,
                  }
                : { message: refusalMessage(err), unknown: 0, action: err instanceof ApiError ? err.refusal?.action : undefined },
            );
          }
          out.skipped = mergeSkips(out.skipped, skips);
        }
        setSettled(i + batch.length);
      }
      return out;
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
      queryClient.invalidateQueries({ queryKey: ["/api/organization"] });
      queryClient.invalidateQueries({ queryKey: ["/api/credits"] });
    },
  });

  return {
    ...mutation,
    /** Leads answered for so far in the running send. */
    settled,
    /** End the send after the batch in flight. */
    stop: () => {
      stopRequested.current = true;
    },
  };
}

/** What the server says a campaign email costs, in cents. */
export function useEmailPriceCents() {
  const q = useQuery<{ actions?: { email_sent?: { costCents?: number } } }>({ queryKey: ["/api/pricing/rates"] });
  return { cents: q.data?.actions?.email_sent?.costCents, isLoading: q.isLoading, error: q.error, refetch: q.refetch };
}

// ─── Enrolling leads in a sequence ───────────────────────────────────────────

export interface EnrollOutcome {
  enrolled: number;
  refused: Array<{ leadId: number; message: string }>;
  stopped: string | null;
  remaining: number[];
}

/**
 * Enroll chosen leads one by one through the enroll route. Trying a lead again
 * is safe: the route refuses one who is already in the sequence.
 */
export function useEnrollLeads() {
  const queryClient = useQueryClient();
  const [settled, setSettled] = useState(0);
  const mutation = useMutation({
    mutationFn: async (v: { sequenceId: number; leadIds: number[]; previous?: EnrollOutcome }): Promise<EnrollOutcome> => {
      setSettled(0);
      const out: EnrollOutcome = {
        enrolled: v.previous?.enrolled ?? 0,
        refused: v.previous?.refused ?? [],
        stopped: null,
        remaining: [],
      };
      for (let i = 0; i < v.leadIds.length; i++) {
        const leadId = v.leadIds[i];
        try {
          await apiRequest("POST", `/api/sequences/${v.sequenceId}/enroll`, { leadId });
          out.enrolled++;
        } catch (err) {
          // About this lead: say so and go on. Anything else stops here.
          if (!(err instanceof ApiError) || (err.status !== 400 && err.status !== 404)) {
            return { ...out, stopped: refusalMessage(err), remaining: v.leadIds.slice(i) };
          }
          out.refused = [...out.refused, { leadId, message: refusalMessage(err) }];
        }
        setSettled(i + 1);
      }
      return out;
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/enrollments/active"] });
      queryClient.invalidateQueries({ queryKey: ["/api/sequences/stats"] });
    },
  });
  return { ...mutation, settled };
}
