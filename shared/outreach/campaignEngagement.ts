/**
 * Which campaign engagement counters AcreOS does NOT measure.
 *
 * The `campaigns` table carries five engagement counters (`total_sent`,
 * `total_delivered`, `total_opened`, `total_clicked`, `total_responded`), all
 * `integer DEFAULT 0`. Only two of them have a production writer: the direct
 * mail send path adds to `totalSent`, and an attributed inbound response adds
 * to `totalResponded`. Nothing writes the other three — the SES event route
 * handles bounces and complaints only, there is no open pixel and no click
 * redirect — so they read 0 forever. A 0 that nothing ever measured is not a
 * measurement, so no surface may show it, rate it or reason from it
 * (CLAUDE.md, "Fabrication is never acceptable").
 *
 * This list is the copy's source: surfaces that leave the counters out say why
 * with `campaignEngagementNotTrackedSentence()`. It is not the gate's source —
 * `tests/unit/campaignEngagementIsMeasuredOrAbsent.test.ts` derives the
 * unwritten set from the code and fails if this list (read from this file's
 * syntax tree) disagrees with it, so adding a writer for one of these forces
 * this list (and the copy) to move.
 *
 * Building open or click tracking (a pixel, a redirect) is a product and
 * privacy decision for the founder, not something to switch on here.
 */
const UNTRACKED_CAMPAIGN_ENGAGEMENT = [
  { column: "totalDelivered", label: "delivery confirmations" },
  { column: "totalOpened", label: "opens" },
  { column: "totalClicked", label: "clicks" },
] as const;

/** "delivery confirmations, opens and clicks" — built from the list above. */
export function untrackedCampaignEngagementPhrase(): string {
  const labels = UNTRACKED_CAMPAIGN_ENGAGEMENT.map((m) => m.label);
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** One plain sentence a surface shows where those counters would have been. */
export function campaignEngagementNotTrackedSentence(): string {
  const phrase = untrackedCampaignEngagementPhrase();
  const sentence = `${phrase.charAt(0).toUpperCase()}${phrase.slice(1)} aren't tracked for campaigns, so no number is shown for them.`;
  return sentence;
}
