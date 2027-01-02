/**
 * Logged replies to a campaign, over the whole book: the one query behind
 * every "Responses" figure (definition: shared/outreach/campaignReplies.ts).
 *
 * Direct mail used to count a lead as a response when its row was edited
 * within 30 days of the letter, so a bulk tag or the scoring job read as a
 * 100% response rate; every other surface read `campaigns.total_responded`,
 * whose only writer is a route no client calls, so it read 0 for everybody.
 *
 * A send is a mail piece that went out or a delivery event that was not a
 * failure or a skip. A reply is a `campaign_responses` row naming the campaign
 * and the lead, or a lead activity of a RESPONSE_SOURCES type. A lead counts
 * once per campaign, and may count for two campaigns that both reached it.
 */
import { sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { RESPONSE_SOURCES } from "../services/leadResponse";
import { CAMPAIGN_REPLY_WINDOW_DAYS } from "@shared/outreach/campaignReplies";

/** Mail pieces that printed nothing, or are still waiting in a mailing that is going out. */
const PIECES_NOT_MAILED = ["failed", "test", "pending", "processing"];
/** Delivery events that record a send that did not happen. */
const EVENTS_NOT_SENT = ["failed", "skipped", "deferred"];

const list = (values: readonly (string | number)[]): SQL =>
  sql.join(values.map((v) => sql`${v}`), sql`, `);

/** Every send of these campaigns, or only those since `since`: campaign, lead, when. */
const sendsOf = (organizationId: number, campaignId?: number, since?: Date): SQL => sql`(
      SELECT o.campaign_id, p.lead_id, p.created_at AS sent_at
        FROM mailing_order_pieces p
        JOIN mailing_orders o ON o.id = p.mailing_order_id
       WHERE o.organization_id = ${organizationId}
         AND o.campaign_id IS NOT NULL
         AND p.lead_id IS NOT NULL
         AND p.status NOT IN (${list(PIECES_NOT_MAILED)})
         ${campaignId === undefined ? sql`` : sql`AND o.campaign_id = ${campaignId}`}
         ${since === undefined ? sql`` : sql`AND p.created_at >= ${since.toISOString()}::timestamp`}
      UNION ALL
      SELECT c.id, e.lead_id, e.sent_at
        FROM campaign_delivery_events e
        JOIN campaigns c ON c.id = e.campaign_id
       WHERE c.organization_id = ${organizationId}
         AND e.sent_at IS NOT NULL
         AND e.status NOT IN (${list(EVENTS_NOT_SENT)})
         ${campaignId === undefined ? sql`` : sql`AND c.id = ${campaignId}`}
         ${since === undefined ? sql`` : sql`AND e.sent_at >= ${since.toISOString()}::timestamp`}
    )`;

/**
 * Every logged reply to one of those sends, inside the window. A row of
 * `campaign_responses` names its campaign; an activity names only the lead, so
 * it answers every campaign that reached that lead (`campaign_id` NULL here).
 */
const repliesTo = (organizationId: number, campaignId?: number): SQL => sql`(
      SELECT s.campaign_id, s.lead_id, r.at, r.channel, r.content
        FROM ${sendsOf(organizationId, campaignId)} s
        JOIN (
          SELECT campaign_id, lead_id, response_date AS at, channel, content
            FROM campaign_responses
           WHERE organization_id = ${organizationId} AND campaign_id IS NOT NULL
          UNION ALL
          SELECT NULL, lead_id, created_at, type, description
            FROM lead_activities
           WHERE organization_id = ${organizationId} AND type IN (${list(RESPONSE_SOURCES)})
        ) r
          ON r.lead_id = s.lead_id
         AND (r.campaign_id IS NULL OR r.campaign_id = s.campaign_id)
         AND r.at >= s.sent_at
         AND r.at <= s.sent_at + ${CAMPAIGN_REPLY_WINDOW_DAYS}::int * interval '1 day'
    )`;

/**
 * The same campaigns with `totalResponded` set to the logged count. The stored
 * column is not a source: read campaigns through this wherever the figure is
 * shown or reasoned from.
 */
export async function withLoggedReplies<T extends { id: number; totalResponded: number | null }>(
  organizationId: number,
  campaigns: T[],
): Promise<T[]> {
  if (campaigns.length === 0) return campaigns;
  const only = campaigns.length === 1 ? campaigns[0].id : undefined;
  const result = await db.execute(sql`
    SELECT campaign_id, count(DISTINCT lead_id)::int AS leads
      FROM ${repliesTo(organizationId, only)} r
     GROUP BY campaign_id
  `);
  const counts = new Map(result.rows.map((r) => [Number(r.campaign_id), Number(r.leads)]));
  return campaigns.map((c) => ({ ...c, totalResponded: counts.get(c.id) ?? 0 }));
}

/**
 * What went out since `since`, and how many leads replied in that time. A reply
 * counts in the week it came in, whenever the letter it answers went out.
 */
export async function campaignActivitySince(organizationId: number, since: Date): Promise<{ sent: number; responded: number }> {
  const result = await db.execute(sql`
    SELECT (SELECT count(*)::int FROM ${sendsOf(organizationId, undefined, since)} s) AS sent,
           (SELECT count(DISTINCT (campaign_id, lead_id))::int FROM ${repliesTo(organizationId)} r
             WHERE at >= ${since.toISOString()}::timestamp) AS responded
  `);
  return { sent: Number(result.rows[0]?.sent ?? 0), responded: Number(result.rows[0]?.responded ?? 0) };
}

export interface LoggedReply {
  leadId: number;
  /** ISO time of the lead's first logged reply to this campaign. */
  at: string;
  channel: string;
  content: string | null;
}

/** RESPONSE_SOURCES in the words the responses list already uses. */
const CHANNEL_OF: Record<string, string> = {
  email_received: "email",
  sms_received: "text",
  sms_response: "text",
  phone_response: "call",
};

/** One row per lead who replied (their first logged reply), newest first. */
export async function listLoggedReplies(organizationId: number, campaignId: number): Promise<LoggedReply[]> {
  const result = await db.execute(sql`
    SELECT lead_id, f.channel, f.content, to_char(f.at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
      FROM (SELECT DISTINCT ON (lead_id) * FROM ${repliesTo(organizationId, campaignId)} r ORDER BY lead_id, at) f
     ORDER BY f.at DESC
  `);
  return result.rows.map((r) => ({
    leadId: Number(r.lead_id),
    at: String(r.at),
    channel: CHANNEL_OF[String(r.channel)] ?? String(r.channel),
    content: r.content === null ? null : String(r.content),
  }));
}
