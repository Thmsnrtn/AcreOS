/**
 * Pillar 2 — Mail Router
 *
 * Single entrypoint for outbound physical mail. Adapters quote per-piece
 * cost against a shipment; the router picks the cheapest viable provider
 * subject to speed / personalization / min-volume constraints.
 *
 * Today only Lob is enabled. PostGrid activates as soon as POSTGRID_API_KEY
 * is set (pay-as-you-go, ~25% cheaper). EDDM / presort / lettrlabs are
 * scaffolded but DISABLED — they unlock at $1k / $5k MRR / premium-SKU
 * revenue triggers respectively. See the per-adapter TODO blocks. Until one
 * of them is real, the products only they could deliver (handwritten,
 * next-day, batch, EDDM) are refused here — see shared/outreach/mailOptions.ts.
 *
 * The router does NOT post to the financial ledger directly — adapters
 * own that (preserves the Pillar 1.6 hook already living inside the Lob
 * adapter). Adapters return providerEventId + cost so the caller can
 * audit downstream.
 */

import { logger } from "../../utils/logger";
import { getStringSetting } from "../settings";
import { ALL_MAIL_PIECE_TYPES, ALL_MAIL_SPEEDS, undeliverableMailReason } from "@shared/outreach/mailOptions";

// ── Public types ─────────────────────────────────────────────────────────────

/** The stored vocabulary (mailOptions.ts); only DELIVERABLE_MAIL_SPEEDS are accepted. */
export type MailShipmentSpeed = (typeof ALL_MAIL_SPEEDS)[number];

export interface MailPiece {
  recipient: {
    firstName?: string;
    lastName?: string;
    address1: string;
    address2?: string;
    city: string;
    state: string;
    zip: string;
  };
  templateId?: string;
  vars?: Record<string, string>;
  pieceType: "postcard_4x6" | "postcard_6x9" | "letter_10" | "handwritten";
  /**
   * Durable identity of this piece across retries (DEFECT-0105) — e.g. the
   * mail_shipment_pieces row id. Adapters that support provider-side
   * idempotency send it as the per-piece key, so a retried shipment replays a
   * piece the provider already accepted instead of printing it twice.
   */
  pieceRef?: string;
}

/**
 * What the caller records about each piece as it goes, so a process that stops
 * half-way leaves the truth behind. Called by every adapter, in piece order.
 */
export interface PieceHandoff {
  /** Just before a piece is handed to the provider. A throw hands over nothing more. */
  before(index: number): Promise<void>;
  /** As soon as the provider has accepted it. `costUsNothing`: counted in unbilledPieceCount. Never throws. */
  accepted(index: number, providerPieceId: string, costUsNothing?: boolean): Promise<void>;
}

export interface MailShipment {
  customerId: number;
  organizationId: number;
  pieces: MailPiece[];
  speed: MailShipmentSpeed;
  budgetCentsPerPiece?: number;
  personalizationRequired: boolean;
  callbackUrl?: string;
  /** e.g. "lead_nurture_campaign" — propagated to per-piece ledger rows. */
  feature?: string;
  /**
   * True when the caller already charged every HOUSE piece of this shipment
   * through the credit pool (the outreach mail queue). Otherwise the Lob send
   * charges each house piece itself (mail/mailLane.ts). Own-key pieces are
   * never charged either way.
   */
  housePrepaid?: boolean;
  /**
   * The only providers this shipment may go out through — the one it was
   * quoted and funded for. A shipment never falls through to a provider (or
   * lane) nobody paid for.
   */
  onlyProviders?: MailProviderName[];
  handoff?: PieceHandoff;
}

export type MailProviderName =
  | "lob"
  | "postgrid"
  | "eddm"
  | "presort"
  | "lettrlabs";

export interface ProviderQuote {
  provider: MailProviderName;
  costPerPieceCents: number;
  deliveryEtaDays: number;
  minVolume: number;
  meetsConstraints: boolean;
  reasonIfNot?: string;
}

export interface ProviderSendResult {
  provider: string;
  providerEventId: string;
  pieces: { providerPieceId: string; recipientRef: string }[];
  totalCostCents: number;
  /**
   * Accepted pieces that cost AcreOS nothing although the shipment may have
   * pre-paid them: sent to Lob's test environment, simulated, or carried by
   * the org's OWN key. The flusher returns their pre-paid share.
   */
  unbilledPieceCount?: number;
}

/**
 * A provider accepted SOME pieces of a shipment and then failed (DEFECT-0105).
 *
 * Adapters send piece by piece. When piece k fails, pieces 0..k-1 are already
 * printed and in the mail — and a plain throw erased that fact: the router
 * failed the whole shipment over to the next provider (a second copy of every
 * accepted piece) and the flusher marked every piece failed and refunded the
 * full debit (charge-without-send reversed on mail that was sent). This error
 * carries the accepted prefix, index-aligned with the shipment's pieces, so
 * the caller can settle what actually happened. It is never failed over.
 */
export class PartialMailSendError extends Error {
  constructor(
    readonly provider: string,
    readonly accepted: { providerPieceId: string; recipientRef: string }[],
    readonly totalPieces: number,
    readonly causeMessage: string,
    /**
     * True only when the provider certainly did not bill the piece that
     * failed (mail/mailLane.ts providerDidNotBill). False = unknown: it may
     * be printed, so its pre-paid charge is never refunded.
     */
    readonly failedPieceNotBilled: boolean = false,
  ) {
    super(`${provider} accepted ${accepted.length} of ${totalPieces} piece(s), then failed: ${causeMessage}`);
    this.name = "PartialMailSendError";
  }
}

export interface MailProvider {
  name: MailProviderName;
  quote(shipment: MailShipment): Promise<ProviderQuote>;
  send(shipment: MailShipment): Promise<ProviderSendResult>;
  isConfigured(): boolean;
}

export interface RouteResult {
  chosenProvider: MailProviderName;
  alternatives: ProviderQuote[];
  savedVsLobCents: number;
  result: ProviderSendResult;
}

// ── Provider registry ────────────────────────────────────────────────────────

// Lazy registry. We instantiate adapters once per process. Adapters
// themselves decide via isConfigured() whether to participate.
let _registry: MailProvider[] | null = null;

async function loadProviders(): Promise<MailProvider[]> {
  if (_registry) return _registry;
  const [{ lobAdapter }, { postgridAdapter }, { eddmAdapter }, { presortAdapter }, { lettrlabsAdapter }] =
    await Promise.all([
      import("./providers/lob"),
      import("./providers/postgrid"),
      import("./providers/eddm"),
      import("./providers/presort"),
      import("./providers/lettrlabs"),
    ]);
  _registry = [lobAdapter, postgridAdapter, eddmAdapter, presortAdapter, lettrlabsAdapter];
  return _registry;
}

/** Test-only — clear the cached provider list between cases. */
export function __resetMailRouterRegistry(): void {
  _registry = null;
}

/** Test-only — inject a custom registry. */
export function __setMailRouterRegistry(providers: MailProvider[]): void {
  _registry = providers;
}

// ── Enablement (founder_settings) ────────────────────────────────────────────

const DEFAULT_ENABLED: MailProviderName[] = ["lob"];

async function resolveEnabledProviders(): Promise<MailProviderName[]> {
  try {
    const raw = await getStringSetting("mail.providers.enabled");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((p) => typeof p === "string")) {
        return parsed as MailProviderName[];
      }
    }
  } catch (err) {
    logger.warn("[MailRouter] mail.providers.enabled invalid; falling back to default", {
      metadata: { error: err instanceof Error ? err.message : String(err) },
    });
  }
  return DEFAULT_ENABLED;
}

// ── Router ───────────────────────────────────────────────────────────────────

export class MailRouter {
  /**
   * Quote a shipment across every enabled+configured provider. Disabled
   * or mis-configured adapters are silently skipped; their quotes never
   * surface so the caller doesn't see noise.
   */
  async quote(shipment: MailShipment): Promise<ProviderQuote[]> {
    // A product no provider delivers (handwritten, next-day, batch, EDDM) is
    // never quoted: a quote is a price for something that will be mailed.
    if (undeliverableMailReason(shipment.pieces.map((p) => p.pieceType), shipment.speed) !== null) return [];
    const enabled = await resolveEnabledProviders();
    const providers = await loadProviders();
    const quotes: ProviderQuote[] = [];

    for (const p of providers) {
      if (!enabled.includes(p.name)) continue;
      if (!p.isConfigured()) continue;
      try {
        const q = await p.quote(shipment);
        quotes.push(q);
      } catch (err) {
        logger.warn(`[MailRouter] ${p.name} quote failed; skipping`, {
          metadata: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    return quotes;
  }

  /**
   * Pick the cheapest viable provider and send. On send failure, falls
   * through to the next-cheapest viable candidate. Surfaces savings vs.
   * the Lob baseline so the founder dashboard can render the win.
   */
  async route(shipment: MailShipment): Promise<RouteResult> {
    // Refused before any provider is contacted, so nothing was billed and a
    // pre-paid charge is returned (shared/outreach/mailOptions.ts).
    const undeliverable = undeliverableMailReason(shipment.pieces.map((p) => p.pieceType), shipment.speed);
    if (undeliverable !== null) {
      throw Object.assign(new Error(`MailRouter.route: ${undeliverable}`), { providerNotBilled: true });
    }
    const quotes = await this.quote(shipment);
    if (quotes.length === 0) {
      // No provider was contacted, so nothing was billed.
      throw Object.assign(
        new Error("MailRouter.route: no providers available. Ensure at least one of lob/postgrid is configured + enabled."),
        { providerNotBilled: true },
      );
    }

    // Viable = meetsConstraints + within budget if specified.
    const viable = quotes.filter((q) => {
      if (!q.meetsConstraints) return false;
      if (shipment.onlyProviders && !shipment.onlyProviders.includes(q.provider)) return false;
      if (shipment.budgetCentsPerPiece != null && q.costPerPieceCents > shipment.budgetCentsPerPiece) {
        return false;
      }
      if (shipment.pieces.length < q.minVolume) return false;
      return true;
    });

    if (viable.length === 0) {
      const reason = quotes
        .map((q) => `${q.provider}=${q.meetsConstraints ? "over_budget_or_volume" : q.reasonIfNot}`)
        .join(", ");
      // No provider was contacted, so nothing was billed.
      throw Object.assign(new Error(`MailRouter.route: no viable provider matches constraints (${reason}).`), {
        providerNotBilled: true,
      });
    }

    // Sort ascending by cost. Tie-break: prefer aggregation queues (presort)
    // when shipment is patient enough — they amortize postage across orgs.
    const sorted = [...viable].sort((a, b) => {
      if (a.costPerPieceCents !== b.costPerPieceCents) return a.costPerPieceCents - b.costPerPieceCents;
      const aIsBatch = a.provider === "presort" || a.provider === "eddm";
      const bIsBatch = b.provider === "presort" || b.provider === "eddm";
      const canWait = shipment.speed === "batch_3d" || shipment.speed === "batch_weekly";
      if (canWait && aIsBatch !== bIsBatch) return aIsBatch ? -1 : 1;
      return 0;
    });

    const lobQuote = quotes.find((q) => q.provider === "lob");
    const providers = await loadProviders();
    const byName = new Map(providers.map((p) => [p.name, p] as const));

    let lastErr: unknown = null;
    // Whether EVERY failed attempt certainly billed nothing — what decides
    // whether the caller may refund the first piece's pre-paid charge.
    let everyFailureUnbilled = true;
    const { providerDidNotBill } = await import("./mailLane");
    for (const candidate of sorted) {
      const adapter = byName.get(candidate.provider);
      if (!adapter) continue;
      try {
        const result = await adapter.send(shipment);
        const lobBaseline = lobQuote ? lobQuote.costPerPieceCents * shipment.pieces.length : result.totalCostCents;
        const savedVsLobCents = Math.max(0, lobBaseline - result.totalCostCents);
        return {
          chosenProvider: candidate.provider,
          alternatives: sorted.filter((q) => q.provider !== candidate.provider),
          savedVsLobCents,
          result,
        };
      } catch (err) {
        // Pieces already accepted are in the mail. Failing over would print
        // them again through another provider — surface the partial result.
        if (err instanceof PartialMailSendError) throw err;
        lastErr = err;
        if (!providerDidNotBill(err)) everyFailureUnbilled = false;
        logger.warn(`[MailRouter] ${candidate.provider} send failed; falling through`, {
          metadata: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    throw Object.assign(
      new Error(
        `MailRouter.route: every viable provider failed. Last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      ),
      { providerNotBilled: everyFailureUnbilled },
    );
  }
}

export const mailRouter = new MailRouter();

// ── Shared piece-cost helpers (used by Lob + PostGrid adapters) ──────────────

export const PIECE_TYPES = ALL_MAIL_PIECE_TYPES;
export type PieceType = (typeof PIECE_TYPES)[number];

/**
 * Aggregate per-piece cost across a shipment (heterogeneous shipments
 * sum up correctly). Adapters use this to compute a per-piece average
 * for their quote — the router compares averages.
 */
export function averageCostCentsPerPiece(
  pieces: MailPiece[],
  table: Partial<Record<PieceType, number>>,
): number {
  if (pieces.length === 0) return 0;
  const total = pieces.reduce((sum, p) => sum + (table[p.pieceType] ?? 0), 0);
  return Math.round(total / pieces.length);
}
