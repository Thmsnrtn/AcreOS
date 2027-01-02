import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useOrganization, useUpdateOrganization } from "@/hooks/use-organization";
import { planMayConnectProviders, tierInEffect } from "@/lib/byok-plan";
import { TIER_LIMITS, limitsTierFor } from "@shared/billing/tier-limits";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import { Link } from "wouter";
import { CheckCircle2, ArrowRight, X, Sparkles, ChevronDown } from "lucide-react";
import { motion } from "@/lib/motion-features";
import { staggerContainer, staggerItem } from "@/lib/animations";
import {
  type ChecklistItemDef,
  type ChecklistStatus,
  computeChecklistProgress,
  getChecklistItems,
  isItemComplete,
  isOnboardingChecklistData,
  resolveChecklistBusinessType,
  shouldShowChecklist,
} from "@/lib/onboarding-checklist";
import {
  ONBOARDING_CHECKLIST_URL,
  useStaticData,
} from "@/lib/static-data";

// Onboarding rebuild (2026-07-29 audit): this component no longer keys on the
// 3-value investorType fork — items come from the single vertical-aware config
// in @/lib/onboarding-checklist.ts, keyed on the org's 15-value
// onboardingData.businessType (shared/business-types.ts). Every item's
// completion is a REAL signal from GET /api/onboarding/checklist-status
// (derived server-side from actual org rows — leads, imports, campaigns/mail
// shipments, deals, payments, enriched parcels, BYOK credentials). Visibility
// is deliberately independent of the Today empty-state and of
// onboardingData.skipped — see shouldShowChecklist in the config module.

// ── Child: one checklist row ───────────────────────────────────────────────
function ChecklistItemRow({
  item,
  complete,
}: {
  item: ChecklistItemDef;
  complete: boolean;
}) {
  const ItemIcon = item.icon;
  return (
    <Link href={item.href}>
      <div
        className={`flex items-center gap-3 p-3 rounded-card transition-colors cursor-pointer hover-elevate ${
          complete ? "bg-muted/30" : "bg-muted/50"
        }`}
        data-testid={`checklist-item-${item.id}`}
      >
        <div className="flex items-center gap-3 flex-1 min-w-0">
          <Checkbox
            checked={complete}
            className="pointer-events-none"
            aria-label={complete ? `${item.title} — done` : `${item.title} — not done yet`}
            data-testid={`checkbox-${item.id}`}
          />
          <div
            className={`w-9 h-9 rounded-card flex items-center justify-center flex-shrink-0 ${
              complete ? "bg-acr-pos/10 text-acr-pos" : "bg-primary/10 text-primary"
            }`}
          >
            {complete ? (
              <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
            ) : (
              <ItemIcon className="w-4 h-4" aria-hidden="true" />
            )}
          </div>
          <div className="min-w-0">
            <p
              className={`text-sm font-medium truncate ${
                complete ? "line-through text-muted-foreground" : ""
              }`}
            >
              {item.title}
            </p>
            <p className="text-xs text-muted-foreground truncate">{item.description}</p>
          </div>
        </div>
        {!complete && (
          <ArrowRight className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />
        )}
      </div>
    </Link>
  );
}

/**
 * `startCollapsed`: render only the header row (title + progress count + a
 * "Show steps" control) until the person opens it. Today passes it while its
 * single primary first step (the empty-state card) is on screen, so the
 * checklist is a clearly secondary way in, not a competing "start here".
 */
export function GettingStartedChecklist({ startCollapsed = false }: { startCollapsed?: boolean } = {}) {
  const [opened, setOpened] = useState(false);
  const collapsed = startCollapsed && !opened;
  const { data: organization, isError: organizationFailed } = useOrganization();
  const updateOrg = useUpdateOrganization();

  const { data: checklistStatus, isError: statusFailed } = useQuery<ChecklistStatus>({
    queryKey: ["/api/onboarding/checklist-status"],
    staleTime: 30_000,
    refetchInterval: 30_000,
    // Every step is done on another page, so coming back is when to ask again:
    // no importer or form has to remember to refresh this list.
    refetchOnMount: "always",
  });

  const settings = organization?.settings as Record<string, unknown> | null;
  const checklistDismissed = settings?.checklistDismissed === true;

  // Checklist copy is served as a data asset (bundle diet Candidate 1):
  // the per-vertical rows live in /onboarding-checklist.json, fetched
  // through the shared loader and shape-guarded at the boundary — a
  // wrong-shape 200 is a load failure, never items wearing wrong copy.
  const { data: checklistDataRaw, error: checklistDataError } =
    useStaticData<unknown>(ONBOARDING_CHECKLIST_URL);
  const checklistData = isOnboardingChecklistData(checklistDataRaw)
    ? checklistDataRaw
    : null;
  const checklistDataFailed =
    checklistDataError || (checklistDataRaw !== null && checklistData === null);

  // Vertical resolution: the 15-value businessType first, falling back
  // through the coarse investorType fork for orgs that predate the taxonomy.
  const businessType = resolveChecklistBusinessType(
    organization?.onboardingData?.businessType,
    organization?.investorType,
  );
  // The optional "connect your services" step names accounts only Pro and
  // above can connect, so a free (or still-unknown) plan does not get it.
  const verticalItems = checklistData
    ? getChecklistItems(checklistData, businessType, {
        includeConnectServices: planMayConnectProviders(tierInEffect(organization)),
      })
    : [];

  // W2.1 (activation wedge, preserved): every tier can reach the mailer step.
  // Free-tier orgs see wedge-flavored copy for the campaign item — the server
  // caps the pieces (FREE_TIER_LIFETIME_PIECES on the queue route). The cap does
  // not apply during a trial (founder ruling 20), so neither does this wording.
  const tier = limitsTierFor(tierInEffect(organization));
  const campaignsAllowed = TIER_LIMITS[tier]?.campaigns !== 0;
  const items = campaignsAllowed
    ? verticalItems
    : verticalItems.map((item) =>
        item.id === "campaign"
          ? {
              ...item,
              title: "Send your first letters",
              description:
                "The free plan includes 5 letters, mailed with purchased mail credits. Pick a template, pick up to 5 sellers, watch responses land",
            }
          : item,
      );

  // Progress over REQUIRED items only (optional connect-services never
  // blocks completion or auto-dismiss — value before friction).
  const { completedCount, requiredCount, progressPct, allComplete } =
    computeChecklistProgress(items, checklistStatus);

  const handleDismiss = async () => {
    await updateOrg.mutateAsync({
      settings: {
        ...(organization?.settings || {}),
        checklistDismissed: true,
      },
    });
  };

  // FAILED IS NOT EMPTY: whether the checklist was dismissed (organization) and
  // which steps are done (status) are read facts. If either read failed the card
  // cannot honestly show a step as open or a dismissed checklist as live, so it
  // renders nothing — the same as it already does while status has not loaded.
  if (organizationFailed || statusFailed) return null;

  // Loader-failure discipline (the static-data pattern): if the copy asset
  // failed — or arrived in the wrong shape — the checklist renders its
  // shell with a visible failure line, never a silently-vanished card and
  // never a crash. It shows under the same conditions as the checklist
  // itself (not dismissed, real completion state loaded).
  if (checklistDataFailed) {
    if (checklistDismissed || !checklistStatus) return null;
    return (
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -20 }}
        transition={{ duration: 0.3 }}
      >
        <Card className="relative" data-testid="card-getting-started">
          <Button
            variant="ghost"
            size="icon"
            className="absolute top-3 right-3"
            onClick={handleDismiss}
            aria-label="Dismiss checklist"
            data-testid="button-dismiss-checklist"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </Button>
          <CardHeader className="pb-3">
            <div className="flex items-center gap-2 flex-wrap">
              <Sparkles className="w-5 h-5 text-primary" aria-hidden="true" />
              <CardTitle className="text-lg">Getting Started</CardTitle>
            </div>
            <CardDescription>
              Complete these steps to get the most out of RangeMeridian
            </CardDescription>
          </CardHeader>
          <CardContent>
            <p
              role="alert"
              className="text-sm text-muted-foreground"
              data-testid="checklist-load-error"
            >
              We couldn't load your getting-started checklist. Refresh the
              page to try again.
            </p>
          </CardContent>
        </Card>
      </motion.div>
    );
  }

  // While the copy asset is still in flight the checklist waits, exactly
  // as it waits for real completion state (never render unverified rows).
  if (!checklistData) return null;

  // Visibility is independent of empty-state / hasAnyData / skipped-onboarding
  // (audit fixes #1 + #4): hide only on dismiss, genuine completion, or while
  // real completion state hasn't loaded (never render unverified checkboxes).
  if (
    !shouldShowChecklist({
      dismissed: checklistDismissed,
      statusLoaded: !!checklistStatus,
      allComplete,
    })
  ) {
    return null;
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -20 }}
      transition={{ duration: 0.3 }}
    >
      <Card className="relative" data-testid="card-getting-started">
        <Button
          variant="ghost"
          size="icon"
          className="absolute top-3 right-3"
          onClick={handleDismiss}
          aria-label="Dismiss checklist"
          data-testid="button-dismiss-checklist"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </Button>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2 flex-wrap">
            <Sparkles className="w-5 h-5 text-primary" aria-hidden="true" />
            <CardTitle className="text-lg">Getting Started</CardTitle>
            <Badge variant="secondary" className="ml-auto mr-8">
              {completedCount}/{requiredCount}
            </Badge>
          </div>
          {collapsed ? (
            <Button
              variant="ghost"
              size="sm"
              className="mt-1 w-fit px-2"
              onClick={() => setOpened(true)}
              aria-expanded={false}
              aria-controls="getting-started-steps"
              data-testid="button-expand-checklist"
            >
              Show steps
              <ChevronDown className="w-4 h-4 ml-1" aria-hidden="true" />
            </Button>
          ) : (
            <>
              <CardDescription>
                Complete these steps to get the most out of RangeMeridian
              </CardDescription>
              {/* A role="progressbar" with no accessible name is announced as
                  "progress bar" and a percentage with no subject. axe:
                  aria-progressbar-name, serious. */}
              <Progress
                value={progressPct}
                className="mt-3"
                aria-label={`Getting started: ${completedCount} of ${requiredCount} steps complete`}
                data-testid="progress-checklist"
              />
            </>
          )}
        </CardHeader>
        {!collapsed && <CardContent id="getting-started-steps">
          <motion.div
            className="space-y-3"
            variants={staggerContainer}
            initial="hidden"
            animate="visible"
          >
            {items.map((item) => (
              <motion.div key={item.id} variants={staggerItem}>
                <ChecklistItemRow item={item} complete={isItemComplete(item, checklistStatus)} />
              </motion.div>
            ))}
          </motion.div>
        </CardContent>}
      </Card>
    </motion.div>
  );
}
