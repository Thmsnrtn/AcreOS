/**
 * Which {{merge tokens}} each campaign channel actually fills (DEFECT-0169).
 *
 * The campaign form used to advertise twelve variables, including
 * {{offerAmount}}, {{acreage}} and {{assessedValue}}. The email send filled
 * five of them, SMS filled three, and direct mail filled none. A token a
 * channel does not fill is sent exactly as written, so a postcard reading
 * "We can offer {{offerAmount}}" was printed and mailed that way: paid for,
 * and impossible to recall.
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

const CAMPAIGN_MERGE_TOKENS = {
  email: ["firstName", "lastName", "email", "county", "state"],
  sms: ["firstName", "lastName", "county"],
  // Direct mail prints the campaign's content as written. Nothing is filled.
  direct_mail: [],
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
  if (!text) return [];
  const fillable = new Set<string>(CAMPAIGN_MERGE_TOKENS[channel]);
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const name = m[1];
    if (!fillable.has(name) && !out.includes(name)) out.push(name);
  }
  return out;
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
export function unfillableTokensMessage(channel: CampaignChannel, where: string, tokens: readonly string[]): string {
  const list = tokens.map((t) => `{{${t}}}`).join(", ");
  const fillable = CAMPAIGN_MERGE_TOKENS[channel];
  const label = channel === "direct_mail" ? "Direct mail" : channel === "sms" ? "Text messages" : "Email";
  const fills =
    fillable.length === 0
      ? `${label} fills no variables: it is sent exactly as written.`
      : `${label} fills only ${fillable.map((t) => `{{${t}}}`).join(", ")}.`;
  return (
    `The campaign's ${where} contains ${list}, which RangeMeridian cannot fill for this channel, ` +
    `so it would be sent with the braces showing. ${fills} Remove or replace it and send again.`
  );
}
