/**
 * DealJourney — visual timeline of where a deal sits in the
 * negotiation → close workflow.
 *
 * Shows the 6 stages of a land deal as a horizontal progress rail:
 *   Negotiating → Offer Sent → Countered → Accepted → In Escrow → Closed
 *
 * Cancelled deals render the journey greyed out with a "Cancelled"
 * terminal marker. Current stage gets a solid dot; completed stages
 * get a filled connector; upcoming stages stay outlined.
 *
 * Drop-in for deal cards and the deal detail drawer. Compact by
 * default (labels below dots on sm+ screens); pass `dense` for a
 * single-line stage dot strip suitable for list rows.
 *
 * Why it matters (Principle 1 — rock-solid land investing journey):
 * every deal has the same lifecycle, but the UI has been letting
 * users guess what stage a deal is at from its status badge. Making
 * the progression explicit means operators know the next action
 * without opening the deal.
 */

import * as React from "react";
import { CheckCircle2, Circle, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { usePersona } from "@/hooks/use-persona";
import { DEAL_STAGE_ORDER, dealStageLabel, getTerm } from "@/lib/personaVocabulary-runtime";

export type DealStatus =
  | "negotiating"
  | "offer_sent"
  | "countered"
  | "accepted"
  | "in_escrow"
  | "closed"
  | "cancelled";

// Stage order and labels come from the canonical registry (dealStageLabel),
// so the strip names the terminal stage in the persona's vocabulary.
const STAGE_KEYS: readonly Exclude<DealStatus, "cancelled">[] = DEAL_STAGE_ORDER;

interface DealJourneyProps {
  status: DealStatus | string;
  /** One-line compact mode for tight rows. Default false. */
  dense?: boolean;
  className?: string;
}

export function DealJourney({ status, dense = false, className }: DealJourneyProps) {
  const persona = usePersona();
  const dealLabel = getTerm("entity.deal", persona);
  const STAGES = STAGE_KEYS.map((key) => ({ key, label: dealStageLabel(key, persona) }));
  const cancelled = status === "cancelled";
  const currentIdx = cancelled
    ? -1
    : STAGES.findIndex((s) => s.key === status);
  const safeIdx = currentIdx < 0 ? 0 : currentIdx;

  return (
    <div
      className={cn(
        "w-full",
        cancelled && "opacity-50",
        className,
      )}
      role="img"
      aria-label={
        cancelled
          ? `${dealLabel} cancelled`
          : `${dealLabel} stage: ${STAGES[safeIdx]?.label ?? status} (step ${safeIdx + 1} of ${STAGES.length})`
      }
    >
      <div className={cn("flex", dense ? "items-center gap-1" : "items-start sm:items-center gap-0")} aria-hidden="true">
        {STAGES.map((stage, i) => {
          const done = !cancelled && i < safeIdx;
          const current = !cancelled && i === safeIdx;
          const Icon = done ? CheckCircle2 : cancelled && i === 0 ? XCircle : Circle;
          const connector = i < STAGES.length - 1;
          return (
            <React.Fragment key={stage.key}>
              <div className="flex flex-col items-center shrink-0">
                <Icon
                  className={cn(
                    "flex-shrink-0",
                    dense ? "h-3 w-3" : "h-4 w-4",
                    done && "text-emerald-600 dark:text-emerald-400 fill-emerald-500",
                    current && "text-primary fill-primary/20",
                    !done && !current && !cancelled && "text-muted-foreground/40",
                    cancelled && "text-rose-500",
                  )}
                />
                {!dense && (
                  <span
                    className={cn(
                      "text-micro mt-1 whitespace-nowrap",
                      // Six labels are wider than a phone: there, name only
                      // the stage the deal is in (the dots show the rest).
                      !current && "hidden sm:block",
                      current
                        ? "font-semibold text-foreground"
                        : done
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-muted-foreground/70",
                    )}
                  >
                    {stage.label}
                  </span>
                )}
              </div>
              {connector && (
                <div
                  className={cn(
                    "flex-1 h-0.5 min-w-[8px]",
                    dense ? "mx-0.5" : "mx-1 mt-[7px] sm:mt-0 sm:mb-4",
                    done
                      ? "bg-emerald-500/60"
                      : "bg-muted-foreground/20",
                  )}
                />
              )}
            </React.Fragment>
          );
        })}
      </div>
      {cancelled && !dense && (
        <p className="text-caption text-rose-600 dark:text-rose-400 font-medium text-center mt-1" aria-hidden="true">
          Cancelled
        </p>
      )}
    </div>
  );
}
