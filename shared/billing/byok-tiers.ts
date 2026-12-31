/**
 * Which plan may connect which bring-your-own key — ONE rule.
 *
 * It lived inline in `server/routes-byok.ts → requireByokTier`, which is the
 * gate that enforces it. Pax's product facts must be able to say "connecting
 * your own Twilio number needs the Pro plan" without restating the rule, so
 * the rule moved here and the route now asks this function. The answer Pax
 * gives and the answer the route enforces are the same call.
 *
 * Tier 1I (2026-06-10): AI channels are open to every PAID tier, because BYOK
 * is the continuation path past the monthly AI-turn threshold and Starter has
 * a threshold too.
 *
 * Founder decision 2026-12-30: so are the customer's own texting and email.
 * Texts and email to sellers, buyers and borrowers go out ONLY on the
 * customer's own accounts, so without this a Starter customer could reach
 * nobody. Printed mail and property data stay Pro and above. Free gets none.
 */
import type { Tier } from "./tier-pricing";

export const BYOK_AI_CHANNELS: readonly string[] = ["anthropic", "openrouter", "openai"];

/** The customer's own texting and email: Twilio, Amazon SES, and SendGrid for its domain's DNS records. */
export const BYOK_SENDING_CHANNELS: readonly string[] = ["twilio", "ses", "sendgrid"];

/** The channels every paid plan may connect. Everything else is Pro and above. */
const BYOK_ALL_PAID_CHANNELS: readonly string[] = [...BYOK_AI_CHANNELS, ...BYOK_SENDING_CHANNELS];

/** Tiers (in `Tier` vocabulary) on which any BYOK channel may be connected. */
const BYOK_ALL_CHANNEL_TIERS: readonly Tier[] = ["pro", "scale"];

/**
 * May an org on `tier` connect a key for `channel`? `channel` undefined means
 * "no particular channel" (the listing), which any paid tier may read.
 * `tier` null is Free / unknown.
 */
export function byokTierAllows(tier: Tier | null, channel?: string): boolean {
  if (tier && BYOK_ALL_CHANNEL_TIERS.includes(tier)) return true;
  const isPaid = tier === "starter" || tier === "pro" || tier === "scale";
  return isPaid && (channel === undefined || BYOK_ALL_PAID_CHANNELS.includes(channel));
}

/**
 * Channels that have a place in the vault but nothing that uses the key: no text
 * goes out through Telnyx, no file is stored in the customer's own bucket and no
 * map is drawn with their own Mapbox token. Offering one would show "Connected"
 * for a service that never runs, so none can be connected. A key saved earlier
 * is still listed, so the customer can remove it.
 *
 * Delete a channel from this list in the change that makes something read it.
 */
export const BYOK_CHANNELS_NOT_BUILT: readonly string[] = ["telnyx", "mapbox", "s3"];
