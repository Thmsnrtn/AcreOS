/**
 * The Pax priority list — the up-to-three routine prompts Today (and the
 * dashboard briefing endpoint) derive from the org's own counts.
 *
 * One rule, two production callers (`server/routes-today.ts` and
 * `server/routes-dashboard.ts`). They used to carry a hand-mirrored copy
 * each, and both copies PADDED the list: with nothing to say they pushed
 * "Check your primary county intelligence snapshot" and "Review your deal
 * pipeline for stuck deals". Today counts every row of its queue as a
 * decision, so a brand-new org with zero leads and zero deals was greeted
 * with "2 decisions need your attention today" — one of them about land
 * values in a county it never named, the other about stuck deals it does not
 * have. That is activity that did not happen, shown as if it had.
 *
 * So: every entry this returns is caused by a count the caller measured.
 * Nothing is added because the list is short. An org with nothing to act on
 * gets an empty list, and Today says so.
 *
 * (An earlier fallback, the "Open Evening Review" card, was deleted for the
 * same reason plus a dead link: `/evening-review` and `/night-cap` no longer
 * exist. Do not bring any fallback card back.)
 */

export interface PaxPriorityInputs {
  /** Open leads with no score. */
  unscoredCount: number;
  /** Open leads not contacted in 28+ days. */
  staleCount: number;
  /**
   * Whole days since the org's newest campaign, or null when it has never
   * created one (or the read failed). Null is not "a long time ago": an org
   * that never mailed has no mailing history to be reminded of, and "you
   * haven't mailed in 90+ days" would state one. Its first send is the
   * Getting Started checklist's job, not a decision on Today.
   */
  lastCampaignDaysAgo: number | null;
  /** False for a pure note book, which runs no land mail. */
  runsLandMail: boolean;
}

export interface PaxPriority {
  id: "score-leads" | "follow-up" | "send-campaign";
  type: "acrescore" | "follow-up" | "campaign";
  priority: "high" | "medium" | "low";
  title: string;
  description: string;
  actionLabel: string;
  actionUrl: string;
  count?: number;
}

export function buildPaxPriorities(input: PaxPriorityInputs): PaxPriority[] {
  const { unscoredCount, staleCount, lastCampaignDaysAgo, runsLandMail } = input;
  const priorities: PaxPriority[] = [];

  if (unscoredCount > 0) {
    priorities.push({
      id: "score-leads",
      type: "acrescore",
      priority: "high",
      title: `Score ${unscoredCount} unscored lead${unscoredCount !== 1 ? "s" : ""}`,
      description: `You have ${unscoredCount} lead${unscoredCount !== 1 ? "s" : ""} without a score yet.`,
      // The Leads list has no "unscored" or "stale" filter, so neither link
      // promises one: it opens the list.
      actionLabel: "Open leads",
      actionUrl: "/leads",
      count: unscoredCount,
    });
  }

  if (staleCount > 0) {
    priorities.push({
      id: "follow-up",
      type: "follow-up",
      priority: staleCount > 10 ? "high" : "medium",
      title: `Follow up with ${Math.min(staleCount, 5)} seller${staleCount > 1 ? "s" : ""} who haven't responded`,
      description: `${staleCount} lead${staleCount !== 1 ? "s" : ""} haven't been contacted in 28+ days. Consistent follow-up is the key to conversion.`,
      actionLabel: "Open leads",
      actionUrl: "/leads",
      count: staleCount,
    });
  }

  // A pure note book runs no land mail (/campaigns is hidden for it —
  // sidebar-hidden-routes.ts byOrgInvestorType.notes): never suggest it.
  if (runsLandMail && lastCampaignDaysAgo !== null && lastCampaignDaysAgo > 45) {
    priorities.push({
      id: "send-campaign",
      type: "campaign",
      priority: lastCampaignDaysAgo > 60 ? "high" : "medium",
      title: `Send a direct mail campaign — you haven't mailed in ${Math.min(lastCampaignDaysAgo, 90)}+ days`,
      description: "The mailer that goes out today is the passive income that arrives next quarter. Keep your pipeline full.",
      actionLabel: "Plan Campaign",
      actionUrl: "/campaigns",
    });
  }

  return priorities.slice(0, 3);
}
