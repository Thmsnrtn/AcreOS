/**
 * /api/byok — Universal BYOK API.
 *
 * Pillar 5 cross-cutting (2026-05-22). Customer-facing surface for the
 * "bring-your-own-key" panel at /settings/byok.
 *
 *   GET    /api/byok          → list current org's credential metadata
 *                               (channel, fingerprint, lifecycle dates).
 *                               NEVER returns plaintext.
 *   POST   /api/byok          → set a credential. Body:
 *                               { channel, plaintext, requireValidation? }
 *                               Optionally calls the provider's whoami/account
 *                               endpoint to validate before storing.
 *   DELETE /api/byok/:channel → revoke the active credential.
 *
 * Tier gate (Tier 1I, 2026-06-10): AI channels (anthropic / openrouter /
 * openai) are available to ALL paid tiers — Starter included — because the
 * economics guardrail makes BYOK the continuation path past the monthly
 * AI-turn threshold, and Starter has a threshold too. Non-AI channels
 * (mail/sms/data lanes) remain Pro+: they are a support-heavy path scoped
 * to tiers where the unit economics justify the overhead. Free receives
 * 403 on everything.
 *
 * Audit: every mutation lands in founder_audit via key-vault helpers; the
 * route itself is intentionally thin.
 */

import { requirePermission } from "./utils/permissions";
import { Router, type Response } from "express";
import { z } from "zod";
import {
  setByokCredential,
  revokeByokCredential,
  listByokCredentials,
} from "./services/byok/key-vault";
import { BYOK_CHANNELS, type ByokChannel } from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getOrganization } from "./types/request";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { refusedOr } from "./utils/refusedOr";
import { PhoneNumberRefused, saveTwilioConnection } from "./services/sms/orgPhoneNumbers";
import { effectiveTierFor } from "./services/effectiveTier";
import { isTwilioAccountSid, twilioAccountUrl } from "./utils/twilioIds";
import { tierForSubscriptionTier } from "@shared/billing/tier-pricing";
import { BYOK_AI_CHANNELS, BYOK_CHANNELS_NOT_BUILT, byokTierAllows } from "@shared/billing/byok-tiers";
import { parseSesVaultCredential, type SesCredentialBag } from "./services/providers/sesCredential";
import { routeParam } from "./utils/routeParams";

const router = Router();

/**
 * AI channels — open to every PAID tier (Tier 1I): these are the
 * continuation path past the monthly AI-turn threshold, which applies to
 * Starter as well. Keep in sync with AI_BYOK_CHANNELS in
 * services/byok/aiByok.ts.
 */
const AI_CHANNELS: readonly string[] = BYOK_AI_CHANNELS;

/**
 * Tier gate. Founder bypass is automatic because `req.isFounder` orgs are
 * typically on a paid tier; if a founder org is misconfigured we still let
 * them through to dogfood the flow.
 *
 * - AI channels (anthropic/openrouter/openai): any paid tier (Starter+).
 * - All other channels: Pro+ only.
 *
 * It gates CONNECTING a key. Listing and removing are open to the org on any
 * plan (see the handlers): both only concern keys it already has.
 */
function requireByokTier(
  req: AuthenticatedRequest,
  res: Response,
  channel: string,
): boolean {
  if (req.isFounder) return true;
  const org = getOrganization(req);
  // Connecting an own key is a feature (the org pays its provider), so an open
  // trial has Pro's lanes (founder ruling 16).
  const tier = tierForSubscriptionTier(effectiveTierFor(org));
  const aiChannelScope = AI_CHANNELS.includes(channel);

  // The rule itself is shared with Pax's product facts, so what Pax says a
  // plan can connect is what this gate lets it connect.
  if (byokTierAllows(tier, channel)) return true;

  Errors.forbidden(
    res,
    aiChannelScope
      ? "Bring-your-own AI keys are available on paid plans. Upgrade to add your own Anthropic, OpenRouter, or OpenAI key."
      : "This provider key lane is available on the Pro plan and above. Upgrade to bring your own provider keys.",
  );
  return false;
}

const setBodySchema = z.object({
  channel: z.enum(BYOK_CHANNELS as unknown as [string, ...string[]]),
  plaintext: z.string().min(8, "credential too short").max(8192, "credential too long"),
  requireValidation: z.boolean().optional(),
}).strict();

/**
 * What is wrong with the way a credential is written, or null.
 *
 * Asked on every save, whatever the "check the key" switch says: a value the
 * sender cannot read is not a connection. An Amazon SES key saved as one bare
 * string showed "Connected" while every email was refused.
 */
async function credentialShapeProblem(organizationId: number, channel: string, plaintext: string): Promise<string | null> {
  if (channel === "twilio") {
    const parts = plaintext.split(":");
    if (parts.length !== 3) return "Twilio key must be formatted accountSid:authToken:phoneNumber";
    // The SID goes into the request path; refuse any other shape.
    if (!isTwilioAccountSid(parts[0])) return "Twilio Account SID must start with AC followed by 32 hex characters";
    return null;
  }
  if (channel !== "ses") return null;
  const bag = parseSesVaultCredential(plaintext);
  if (!bag) return "Amazon SES needs both an access key ID and its secret access key";
  if (!/^[A-Z0-9]{16,128}$/.test(bag.accessKeyId)) return "That access key ID doesn't look right. It is the short one, usually starting with AKIA";
  // The region becomes part of the address the request goes to.
  if (bag.region && !/^[a-z]{2}(-[a-z]+){1,2}-\d$/.test(bag.region)) return "Write the AWS region the way Amazon does, such as us-east-1";
  if (bag.fromEmail && !z.string().email().safeParse(bag.fromEmail).success) return "The address to send from isn't a valid email address";
  if (!bag.fromEmail) {
    // Without either, the sender has no address of the customer's to write
    // from and refuses every message.
    const { storage } = await import("./storage");
    const domains = await storage.getVerifiedEmailDomains(organizationId);
    if (!domains.some((d) => d.status === "verified")) return "Add the email address to send from. It must be one you've verified in Amazon SES";
  }
  return null;
}

/** Ask Amazon whether the pair signs in. A key allowed only to send is a good key. */
async function amazonAcceptsKey(bag: SesCredentialBag): Promise<boolean> {
  const { SESClient, GetSendQuotaCommand } = await import("@aws-sdk/client-ses");
  const client = new SESClient({
    region: bag.region || "us-east-1",
    credentials: { accessKeyId: bag.accessKeyId, secretAccessKey: bag.secretAccessKey },
  });
  try {
    await client.send(new GetSendQuotaCommand({}));
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (["InvalidClientTokenId", "SignatureDoesNotMatch", "UnrecognizedClientException"].includes(name)) return false;
    if (name !== "AccessDenied" && name !== "AccessDeniedException") throw err;
  }
  return true;
}

/**
 * Best-effort credential validation. Calls the provider's "whoami" /
 * account-info endpoint to confirm the key authenticates. Soft-fails (we
 * don't reject the store on network errors), but throws when the
 * provider explicitly returns 401/403 so the UI can show "key rejected
 * by provider".
 */
async function validateCredential(channel: ByokChannel, plaintext: string): Promise<{ ok: boolean; reason?: string }> {
  try {
    switch (channel) {
      case "anthropic": {
        // Cheap auth probe — list models endpoint requires only auth.
        const r = await fetch("https://api.anthropic.com/v1/models", {
          headers: { "x-api-key": plaintext, "anthropic-version": "2023-06-01" },
        });
        if (r.status === 401 || r.status === 403) return { ok: false, reason: "Anthropic rejected the key" };
        return { ok: true };
      }
      case "openai":
      case "openrouter": {
        const base = channel === "openai" ? "https://api.openai.com" : "https://openrouter.ai/api";
        const r = await fetch(`${base}/v1/models`, {
          headers: { Authorization: `Bearer ${plaintext}` },
        });
        if (r.status === 401 || r.status === 403) return { ok: false, reason: `${channel} rejected the key` };
        return { ok: true };
      }
      case "sendgrid": {
        const r = await fetch("https://api.sendgrid.com/v3/user/account", {
          headers: { Authorization: `Bearer ${plaintext}` },
        });
        if (r.status === 401 || r.status === 403) return { ok: false, reason: "SendGrid rejected the key" };
        return { ok: true };
      }
      case "lob": {
        // Lob uses Basic auth with the API key as the username.
        const auth = Buffer.from(`${plaintext}:`).toString("base64");
        const r = await fetch("https://api.lob.com/v1/addresses?limit=1", {
          headers: { Authorization: `Basic ${auth}` },
        });
        if (r.status === 401 || r.status === 403) return { ok: false, reason: "Lob rejected the key" };
        return { ok: true };
      }
      case "twilio": {
        // credentialShapeProblem has already checked "<accountSid>:<authToken>:<phoneNumber>".
        const [sid, token] = plaintext.split(":");
        const auth = Buffer.from(`${sid}:${token}`).toString("base64");
        const r = await fetch(twilioAccountUrl(sid), {
          headers: { Authorization: `Basic ${auth}` },
        });
        if (r.status === 401 || r.status === 403) return { ok: false, reason: "Twilio rejected the credentials" };
        return { ok: true };
      }
      case "mapbox": {
        const r = await fetch(`https://api.mapbox.com/tokens/v2?access_token=${encodeURIComponent(plaintext)}`);
        if (r.status === 401 || r.status === 403) return { ok: false, reason: "Mapbox rejected the token" };
        return { ok: true };
      }
      case "ses": {
        const bag = parseSesVaultCredential(plaintext);
        if (!bag || !(await amazonAcceptsKey(bag))) return { ok: false, reason: "Amazon rejected the key" };
        return { ok: true };
      }
      // batch_skiptracing, postgrid, attom, regrid, rapidapi — no cheap
      // auth-only probe; skip validation, defer to first real use.
      default:
        return { ok: true };
    }
  } catch (err) {
    logger.warn(`[byok] validateCredential network error for ${channel} — accepting`, err instanceof Error ? err : undefined);
    return { ok: true };
  }
}

router.get("/", async (req: AuthenticatedRequest, res: Response) => {
  try {
    // No plan check on the listing: it is the org's own key metadata (never a
    // key). After a trial or a downgrade the org must still see the keys it
    // left connected, so it can remove them. Connecting is what needs a plan.
    const organizationId = getOrganizationId(req);
    const credentials = await listByokCredentials(organizationId);
    // Derive a per-channel status snapshot so the UI can render one row
    // per supported channel without doing this client-side.
    const activeByChannel = new Map<string, typeof credentials[number]>();
    for (const c of credentials) {
      if (!c.revokedAt && !activeByChannel.has(c.channel)) {
        activeByChannel.set(c.channel, c);
      }
    }
    const listed = BYOK_CHANNELS.filter((ch) => !BYOK_CHANNELS_NOT_BUILT.includes(ch) || activeByChannel.has(ch));
    const channels = listed.map((ch) => {
      const active = activeByChannel.get(ch) ?? null;
      return {
        channel: ch,
        status: active ? "byok" : "platform",
        fingerprint: active?.fingerprint ?? null,
        lastUsedAt: active?.lastUsedAt ?? null,
        createdAt: active?.createdAt ?? null,
      };
    });
    res.json({ channels, history: credentials });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/", requirePermission("canAccessSettings"), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const parsed = setBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return Errors.validationFailed(res, parsed.error.issues);
    }
    const { channel, plaintext, requireValidation } = parsed.data;
    if (!requireByokTier(req, res, channel)) return;
    if (BYOK_CHANNELS_NOT_BUILT.includes(channel)) {
      return Errors.badRequest(res, "RangeMeridian doesn't use this service yet, so there is nothing to connect");
    }
    const problem = await credentialShapeProblem(organizationId, channel, plaintext);
    if (problem) return Errors.badRequest(res, problem);

    if (requireValidation) {
      const v = await validateCredential(channel as ByokChannel, plaintext);
      if (!v.ok) {
        return Errors.badRequest(res, v.reason ?? "Provider rejected the credential");
      }
    }

    if (channel === "twilio") {
      // credentialShapeProblem has already checked "<accountSid>:<authToken>:<phoneNumber>".
      const [accountSid, authToken, phoneNumber] = plaintext.split(":");
      const saved = await refusedOr(PhoneNumberRefused, saveTwilioConnection(organizationId, { accountSid, authToken, phoneNumber }));
      if (saved instanceof PhoneNumberRefused) return Errors.badRequest(res, saved.message);
      return res.json({ ok: true, credential: saved });
    }

    const meta = await setByokCredential({
      organizationId,
      channel: channel as ByokChannel,
      plaintext,
    });
    res.json({ ok: true, credential: meta });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.delete("/:channel", requirePermission("canAccessSettings"), async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const channel = routeParam(req.params.channel);
    // No plan check: removing your own credential must always be possible. A
    // key connected during a trial or on an earlier plan keeps working after
    // it, so the org has to be able to take it back.
    if (!BYOK_CHANNELS.includes(channel as ByokChannel)) {
      return Errors.badRequest(res, `Unknown channel: ${channel}`);
    }
    const revoked = await revokeByokCredential({
      organizationId,
      channel: channel as ByokChannel,
    });
    if (!revoked) {
      return Errors.notFound(res, "BYOK credential");
    }
    res.json({ ok: true, channel });
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
