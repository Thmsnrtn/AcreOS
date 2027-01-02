/**
 * Pillar 2 — Lob adapter.
 *
 * Wraps the existing `server/services/directMailService.ts` so the
 * Pillar 1.6 ledger hook (postOpexSpent) inside that file remains the
 * sole writer to opex_available for Lob spend. We do NOT post here —
 * directMailService already does, and double-posting would corrupt
 * contribution margin.
 *
 * Per-piece cost constants (cents) live in this adapter for quoting.
 * The actual debit uses the (slightly different) numbers inside
 * directMailService's `lobPieceCostCents` — those drive the ledger
 * row, these drive the router's decision. Keeping them separate lets
 * a founder retune routing without retraining the books.
 */

import type {
  MailProvider,
  MailShipment,
  PieceType,
  ProviderQuote,
  ProviderSendResult,
} from "../router";
import { averageCostCentsPerPiece, PartialMailSendError } from "../router";
import { logger } from "../../../utils/logger";
import { clock } from "../../../utils/clock";
import { isDeliverablePieceType, undeliverableMailReason, type DeliverableMailPieceType } from "@shared/outreach/mailOptions";

// Approximate Lob 2026 retail per-piece cost in cents (HTML templates).
// Numbers used purely for routing decisions; the ledger reads its own
// env-overridable table inside directMailService. Only what Lob actually
// prints is priced: there is no Lob handwriting integration, so a
// "handwritten" piece has no price and is refused (mailOptions.ts).
const LOB_COSTS: Record<DeliverableMailPieceType, number> = {
  postcard_4x6: 75,
  postcard_6x9: 95,
  letter_10: 120,
};

function lobPieceCost(pieceType: PieceType): number {
  if (!isDeliverablePieceType(pieceType)) throw new Error(`Lob does not print "${pieceType}" pieces.`);
  return LOB_COSTS[pieceType];
}

/**
 * PLATFORM AVAILABILITY PROBE — NOT a credential path.
 *
 * Read this before assuming it is a fourth Lob client (2026-08-20 send-rail
 * audit checked exactly that). The value returned here is never handed to the
 * Lob SDK by this adapter: `send()` below delegates every piece to
 * `directMailService.sendLetter/sendPostcard`, which resolve the client
 * through `getLobClient` — the single BYO-aware authority (BYOK vault →
 * legacy organization_integrations row → platform key). So no counterparty
 * piece ships on an env key picked here.
 *
 * Its ONLY job is answering the router's synchronous `isConfigured()`, which
 * takes no organizationId and therefore cannot ask "does THIS org have its own
 * key". The consequence is a conservative FALSE NEGATIVE, not a doctrine
 * breach: an org whose only Lob credential lives in the BYOK vault, on a
 * deployment with no platform Lob key at all, sees the router skip Lob rather
 * than send on somebody else's account. Fixing that requires an org-scoped
 * `isConfigured` on the MailProvider interface (server/services/mail/router.ts)
 * — a change to the shared provider contract, deliberately not made here.
 */
function lobApiKey(): string | null {
  const isProd = process.env.NODE_ENV === "production";
  return (isProd ? process.env.LOB_LIVE_API_KEY : process.env.LOB_TEST_API_KEY || process.env.LOB_LIVE_API_KEY) ?? null;
}

/** Whether a Lob acceptance is real mail: the key in use is a live key. */
export function lobSendsLive(): boolean {
  return (lobApiKey() ?? "").startsWith("live_");
}

export const lobAdapter: MailProvider = {
  name: "lob",

  isConfigured(): boolean {
    return Boolean(lobApiKey());
  },

  async quote(shipment: MailShipment): Promise<ProviderQuote> {
    // Lob mails standard-class postcards and printed letters, nothing else:
    // no mail class is ever passed, so there is no next-day; no handwriting
    // product; no aggregation or EDDM lane.
    const undeliverable = undeliverableMailReason(shipment.pieces.map((p) => p.pieceType), shipment.speed);
    if (undeliverable !== null) {
      return {
        provider: "lob",
        costPerPieceCents: 0,
        deliveryEtaDays: 0,
        minVolume: 1,
        meetsConstraints: false,
        reasonIfNot: undeliverable,
      };
    }
    return {
      provider: "lob",
      costPerPieceCents: averageCostCentsPerPiece(shipment.pieces, LOB_COSTS),
      deliveryEtaDays: 5,
      minVolume: 1,
      meetsConstraints: true,
    };
  },

  async send(shipment: MailShipment): Promise<ProviderSendResult> {
    if (!this.isConfigured()) {
      throw new Error("Lob is not configured (LOB_LIVE_API_KEY / LOB_TEST_API_KEY unset).");
    }
    // Refused before any piece: a handwritten piece would print as a plain
    // letter, a next-day piece would mail standard class.
    const undeliverable = undeliverableMailReason(shipment.pieces.map((p) => p.pieceType), shipment.speed);
    if (undeliverable !== null) {
      throw Object.assign(new Error(undeliverable), { providerNotBilled: true });
    }

    // Defer to the legacy directMailService so the existing Pillar 1.6
    // ledger hook continues to write opex_available exactly once.
    const directMail = await import("../../directMailService");

    // We need a sender identity. The router doesn't pass one (per the
    // simplified MailShipment interface), so we default to the org's
    // primary verified identity. If none exists, callers that need
    // mid-flight identity selection should call directMailService
    // directly until we add senderIdentityId to MailShipment.
    const { NO_RETURN_ADDRESS, returnAddressInUse } = await import("../returnAddress");
    const senderIdentity = await returnAddressInUse(shipment.organizationId);
    if (!senderIdentity) {
      // Refused before Lob is contacted, so nothing was billed.
      throw Object.assign(new Error(NO_RETURN_ADDRESS), { providerNotBilled: true });
    }

    const pieces: { providerPieceId: string; recipientRef: string }[] = [];
    let totalCostCents = 0;
    // Pre-paid pieces that cost AcreOS nothing: Lob's test environment, a
    // simulated send, or the org's OWN key (the org's Lob account billed it).
    let unbilledPieceCount = 0;
    const costsAcreOsNothing = (r: { testMode?: boolean; credentialSource?: string }) =>
      shipment.housePrepaid === true && (r.testMode === true || r.credentialSource === "simulation" || r.credentialSource === "organization");

    for (const [index, piece] of shipment.pieces.entries()) {
      try {
        await shipment.handoff?.before(index);
        const recipientName = `${piece.recipient.firstName ?? ""} ${piece.recipient.lastName ?? ""}`.trim() || "Resident";
        const recipientAddress = {
          line1: piece.recipient.address1,
          line2: piece.recipient.address2,
          city: piece.recipient.city,
          state: piece.recipient.state,
          zip: piece.recipient.zip,
        };

        if (piece.pieceType === "letter_10") {
          const html = piece.vars?.htmlContent ?? piece.templateId ?? "";
          let lobId: string;
          let unbilled = false;
          try {
            const result = await directMail.sendLetter({
              organizationId: shipment.organizationId,
              senderIdentity,
              recipientName,
              recipientAddress,
              htmlContent: html,
              color: piece.vars?.color === "true",
              doubleSided: piece.vars?.doubleSided === "true",
              // DEFECT-0105: the durable piece identity runs the letter
              // through the outward-action guard, so a retry replays it.
              idempotencyKey: piece.pieceRef,
              housePrepaid: shipment.housePrepaid === true,
            });
            lobId = result.lobId;
            unbilled = costsAcreOsNothing(result);
          } catch (err) {
            // Replay of a piece Lob already accepted under this key: it IS
            // in the mail. Record it as accepted with its real id.
            if (err instanceof directMail.LetterAlreadySentError && err.lobId) {
              lobId = err.lobId;
            } else {
              throw err;
            }
          }
          pieces.push({ providerPieceId: lobId, recipientRef: `${shipment.customerId}` });
          if (unbilled) unbilledPieceCount++;
          await shipment.handoff?.accepted(index, lobId, unbilled);
          totalCostCents += lobPieceCost(piece.pieceType);
        } else {
          const size = piece.pieceType === "postcard_6x9" ? "6x9" : "4x6";
          const result = await directMail.sendPostcard({
            organizationId: shipment.organizationId,
            senderIdentity,
            recipientName,
            recipientAddress,
            frontHtml: piece.vars?.frontHtml ?? piece.templateId ?? "",
            backHtml: piece.vars?.backHtml ?? "",
            size: size as "4x6" | "6x9",
            housePrepaid: shipment.housePrepaid === true,
          });
          pieces.push({ providerPieceId: result.lobId, recipientRef: `${shipment.customerId}` });
          const unbilled = costsAcreOsNothing(result);
          if (unbilled) unbilledPieceCount++;
          await shipment.handoff?.accepted(index, result.lobId, unbilled);
          totalCostCents += lobPieceCost(piece.pieceType);
        }
      } catch (err) {
        // DEFECT-0105: a failure after earlier pieces were accepted must say
        // which ones — they are printed and must not be re-sent or refunded.
        if (pieces.length > 0) {
          const { providerDidNotBill } = await import("../mailLane");
          throw new PartialMailSendError(
            "lob",
            pieces,
            shipment.pieces.length,
            err instanceof Error ? err.message : String(err),
            providerDidNotBill(err),
          );
        }
        throw err;
      }
    }

    logger.info(`[lobAdapter] sent ${pieces.length} pieces for org ${shipment.organizationId}`);

    return {
      provider: "lob",
      providerEventId: pieces[0]?.providerPieceId ?? `lob_shipment_${clock.nowMs()}`,
      pieces,
      totalCostCents,
      unbilledPieceCount,
    };
  },
};
