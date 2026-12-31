/**
 * Which {{merge tokens}} each campaign channel actually fills (DEFECT-0169).
 *
 * The campaign form used to advertise twelve variables, including
 * {{offerAmount}}, {{acreage}} and {{assessedValue}}. The email send filled
 * five of them, SMS filled three, and direct mail filled none. A token a
 * channel does not fill is sent exactly as written, so a postcard reading
 * "We can offer {{offerAmount}}" was printed and mailed that way: paid for,
 * and impossible to recall. Since 2026-12-31 direct mail fills the facts on
 * the lead (campaignMailMerge.ts); a lead missing one is left out.
 *
 * This table is the one place that answers "what does this channel fill?".
 * Three consumers read it:
 *   - each send route fills tokens through `fillMergeTokens`;
 *   - each send route refuses, before any credit moves, a message holding a
 *     token its channel cannot fill (`unfillableMergeTokens`);
 *   - the campaign form renders its "Variables" help line from it.
 * A token added here and filled nowhere fails to compile, because
 * `fillMergeTokens` needs a value for every token of the channel.
 */

import { isHtmlCopy } from "./plainTextHtml";

const CAMPAIGN_MERGE_TOKENS = {
  email: ["firstName", "lastName", "email", "county", "state"],
  sms: ["firstName", "lastName", "county"],
  // Facts on the lead. An offer amount is not one, so it is never offered here.
  direct_mail: ["firstName", "lastName", "county", "state", "apn"],
} as const;

export type CampaignChannel = keyof typeof CAMPAIGN_MERGE_TOKENS;
export type MergeToken<C extends CampaignChannel> = (typeof CAMPAIGN_MERGE_TOKENS)[C][number];

/** Matches a whole merge token, `{{ name }}`, with optional inner spaces. */
const TOKEN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export function isCampaignChannel(value: unknown): value is CampaignChannel {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CAMPAIGN_MERGE_TOKENS, value);
}

/** The tokens this channel fills, in display order. */
export function fillableMergeTokens(channel: CampaignChannel): readonly string[] {
  return CAMPAIGN_MERGE_TOKENS[channel];
}

/**
 * Every distinct token in `text` that `channel` would send unfilled, in order
 * of first appearance. Spaced forms (`{{ offerAmount }}`) count, because they
 * print just as literally.
 */
export function unfillableMergeTokens(text: string | null | undefined, channel: CampaignChannel): string[] {
  const fillable = new Set<string>(CAMPAIGN_MERGE_TOKENS[channel]);
  return mergeTokensIn(text).filter((name) => !fillable.has(name));
}

/** Every distinct token in the text, in order of first appearance. */
export function mergeTokensIn(text: string | null | undefined): string[] {
  return [...new Set([...(text ?? "").matchAll(TOKEN)].map((m) => m[1]))];
}

/**
 * Blanks still waiting for the customer's own words: "[Your Name]", "{price}",
 * "{{ first name }}". Nothing fills these, so they would go out exactly as
 * written. In copy written as HTML only the words are read, never the markup
 * or the style rules. The brackets in a link ("?area[id]=1") are not a blank.
 */
export function leftoverPlaceholders(text: string | null | undefined): string[] {
  if (!text) return [];
  const words = isHtmlCopy(text)
    ? text
        .split(/<\/?style\b[^<>]*>/i)
        .filter((_, i) => i % 2 === 0)
        .join(" ")
        .replace(/<[^<>]*>/g, " ")
    : text;
  const found = words.replace(TOKEN, " ").match(/\{{1,2}[^{}\n]*\}{1,2}|\[[^[\]\n]*\](?![=[])/g) ?? [];
  return [...new Set(found)].filter((p) => /\p{L}/u.test(p));
}

/** Customer-facing refusal for copy that still has blanks in it. */
function leftoverPlaceholdersMessage(where: string, placeholders: readonly string[]): string {
  return (
    `The campaign's ${where} still says ${placeholders.slice(0, 6).join(", ")}, so nothing was sent. ` +
    `Edit the campaign, put your own words there, and send again. If you meant to print the brackets, use ( ) instead.`
  );
}

/**
 * Why this copy cannot be sent on this channel, or null when it can. The one
 * question every send and test send asks before anything is charged.
 */
export function campaignCopyRefusal(
  channel: CampaignChannel,
  parts: ReadonlyArray<readonly [where: string, text: string]>,
): { message: string; unfillableTokens?: string[]; placeholders?: string[] } | null {
  for (const [where, text] of parts) {
    const unfillableTokens = unfillableMergeTokens(text, channel);
    if (unfillableTokens.length > 0) {
      return { message: unfillableTokensMessage(channel, where, unfillableTokens), unfillableTokens };
    }
    const placeholders = leftoverPlaceholders(text);
    if (placeholders.length > 0) {
      return { message: leftoverPlaceholdersMessage(where, placeholders), placeholders };
    }
  }
  return null;
}

/**
 * Fill the channel's tokens in `template`. The caller must supply a value for
 * every token the channel fills. A token outside the channel is left as
 * written, and the send routes refuse such a message before reaching here.
 */
export function fillMergeTokens<C extends CampaignChannel>(
  template: string,
  channel: C,
  values: Record<MergeToken<C>, string>,
): string {
  const fillable = new Set<string>(CAMPAIGN_MERGE_TOKENS[channel]);
  return template.replace(TOKEN, (whole, name: string) =>
    fillable.has(name) ? (values as Record<string, string>)[name] ?? "" : whole,
  );
}

/** Customer-facing refusal copy for a message holding unfillable tokens. */
function unfillableTokensMessage(channel: CampaignChannel, where: string, tokens: readonly string[]): string {
  const list = tokens.map((t) => `{{${t}}}`).join(", ");
  const fillable = CAMPAIGN_MERGE_TOKENS[channel];
  const label = channel === "direct_mail" ? "Direct mail" : channel === "sms" ? "Text messages" : "Email";
  const fills = `${label} fills only ${fillable.map((t) => `{{${t}}}`).join(", ")}.`;
  return (
    `The campaign's ${where} contains ${list}, which RangeMeridian cannot fill for this channel, ` +
    `so it would be sent with the braces showing. ${fills} Remove or replace it and send again.`
  );
}
