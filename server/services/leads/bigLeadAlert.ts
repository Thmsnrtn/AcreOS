/**
 * The "a lead scores 80 or more" message to the team's Slack or Teams channel.
 *
 * It used to be sent from the code that creates a lead, which read the score
 * of a lead that has none yet: scoring happens later, in the nightly pass or
 * when someone asks for it. So the message, on by default, was never sent.
 * Every place that writes a score calls this instead, with the score before
 * and after, and only a lead that has just reached the line is in it.
 */
import type { Lead } from "@shared/schema";
import { SAMPLE_LEAD_SOURCE } from "../onboarding/sampleMarkers";

const BIG_LEAD_SCORE = 80;

/** How many leads one message names; the rest are counted. */
const NAMED_IN_ONE_MESSAGE = 10;

export interface ScoredLead {
  lead: Pick<Lead, "id" | "firstName" | "lastName" | "source">;
  before: number | null;
  after: number;
}

/** True when this scoring took a customer's own lead from under the line to it or over it. */
function becameBig({ lead, before, after }: ScoredLead): boolean {
  if (lead.source === SAMPLE_LEAD_SOURCE || lead.source === "sample") return false;
  return after >= BIG_LEAD_SCORE && (before ?? 0) < BIG_LEAD_SCORE;
}

/** One message for everything one scoring run found, never one per lead. */
export async function tellTeamOfBigLeads(organizationId: number, scored: ScoredLead[]): Promise<void> {
  const big = scored.filter(becameBig);
  if (big.length === 0) return;
  const line = ({ lead, after }: ScoredLead) => {
    const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim();
    return `${name || "No name"} (lead ${lead.id}): ${after} out of 100`;
  };
  const more = big.length - NAMED_IN_ONE_MESSAGE;
  const lines = big.slice(0, NAMED_IN_ONE_MESSAGE).map(line);
  if (more > 0) lines.push(`and ${more} more`);
  const { dispatchTeamEvent } = await import("../teamWebhookDispatcher");
  await dispatchTeamEvent(organizationId, "big_lead_arrived", {
    title: big.length === 1 ? `A lead now scores ${BIG_LEAD_SCORE} or more` : `${big.length} leads now score ${BIG_LEAD_SCORE} or more`,
    body: lines.join("\n"),
  });
}
