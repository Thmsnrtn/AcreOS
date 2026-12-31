import type { Express } from "express";
import { storage, db } from "./storage";
import { z } from "zod";
import { eq, and, desc, sql } from "drizzle-orm";
import {
  organizationIntegrations,
  insertCustomFieldDefinitionSchema, insertCustomFieldValueSchema, insertSavedViewSchema,
} from "@shared/schema";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requireAdminOrAbove, requirePermission } from "./utils/permissions";
import { insertAbTestSchema, insertAbTestVariantSchema, Z_SCORES } from "@shared/schema";
import { logger } from "./utils/logger";
import { isTwilioAccountSid, twilioCountryCode, twilioAccountUrl } from "./utils/twilioIds";
import { Errors, sendError } from "./utils/errors";
import { refusedOr } from "./utils/refusedOr";
import { NOT_YOUR_VIEW, withMayChange } from "./services/savedViewOwnership";
import { omitProtectedFields } from "./utils/updatePayload";
import { getOrganizationId, getUserId, type AuthenticatedRequest } from "./types/request";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { FORMER_STRIPE_CONNECT } from "./storage/integrationsRepo";

/**
 * P9-2d: the vault value for twilio IS the tuple
 * "<accountSid>:<authToken>:<phoneNumber>". Where a surface needs the
 * single token (the display/test surfaces whose legacy field is
 * authToken), parse the tuple: a 3-part colon value yields its middle
 * part. A value with no tuple shape is already a bare token — that is
 * what the resolver's legacy fallback returns (the legacy authToken
 * field), so it passes through unchanged.
 */
function twilioAuthTokenFromResolved(resolved: string): string {
  const parts = resolved.split(":");
  return parts.length === 3 && parts.every(Boolean) ? parts[1] : resolved;
}

/**
 * P9-2d: the {accountSid, authToken} pair the phone-number surfaces act
 * with, resolved vault-first (tuple parse) with the legacy bag as
 * fallback for rows the Stage-2 backfill has not migrated yet.
 */
async function resolveTwilioTuple(
  orgId: number,
): Promise<{ accountSid: string; authToken: string } | null> {
  try {
    const { getByokCredential } = await import('./services/byok/key-vault');
    const blob = await getByokCredential({ organizationId: orgId, channel: 'twilio' });
    if (blob) {
      const parts = blob.split(":");
      if (parts.length === 3 && parts.every(Boolean)) {
        return { accountSid: parts[0], authToken: parts[1] };
      }
    }
  } catch { /* fall through to the legacy bag */ }
  const integration = await storage.getOrganizationIntegration(orgId, 'twilio');
  const { readIntegrationCredentials } = await import('./services/integrationCredentials');
  const creds = readIntegrationCredentials<{ accountSid: string; authToken: string }>(
    integration,
    orgId,
    'twilio',
  );
  if (creds?.accountSid && creds?.authToken) {
    return { accountSid: creds.accountSid, authToken: creds.authToken };
  }
  return null;
}

export function registerIntegrationRoutes(app: Express): void {
  const api = app;

  // ORGANIZATION INTEGRATIONS MANAGEMENT
  // ============================================
  
  api.get("/api/integrations", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const integrations = await storage.getOrganizationIntegrations(org.id);
      
      const { maskApiKey } = await import('./services/fieldEncryption');
      const { readIntegrationCredentials } = await import('./services/integrationCredentials');

      // P9-2a: regrid reads go through the vault-first resolver (vault, then
      // legacy fallback) — a vault-only regrid key has no legacy row at all.
      // P9-2b: lob reads go through the same resolver (its legacy fallback is
      // inert once the write freeze + backfill have run).
      // P9-2c: sendgrid reads go through the same resolver.
      const { resolveProviderCredential } = await import('./services/providers/resolveProviderCredential');
      const regridApiKey = await resolveProviderCredential(org.id, {
        channel: 'regrid',
        legacyProvider: 'regrid',
        legacyField: 'apiKey',
      });
      const lobApiKey = await resolveProviderCredential(org.id, {
        channel: 'lob',
        legacyProvider: 'lob',
        legacyField: 'apiKey',
      });
      const sendgridApiKey = await resolveProviderCredential(org.id, {
        channel: 'sendgrid',
        legacyProvider: 'sendgrid',
        legacyField: 'apiKey',
      });
      // P9-2d: twilio resolves through the same resolver (channel/legacy
      // provider 'twilio', legacy field 'authToken'). The resolver returns
      // the stored string: for twilio the vault value IS the tuple
      // "<accountSid>:<authToken>:<phoneNumber>", so the token this
      // display surface masks is parsed out of the tuple; the legacy
      // fallback already returns the bare authToken.
      const twilioResolved = await resolveProviderCredential(org.id, {
        channel: 'twilio',
        legacyProvider: 'twilio',
        legacyField: 'authToken',
      });
      const twilioApiKey = twilioResolved ? twilioAuthTokenFromResolved(twilioResolved) : null;
      // P9-2e: SES resolves vault-first via its JSON bag (channel 'ses',
      // the vault name for the legacy 'aws_ses' provider; sesCredential).
      // The display key is the bag's accessKeyId — an identifier, masked
      // like the other providers' keys. The legacy fallback reads the
      // same field out of the legacy bag.
      const { readSesVaultBag } = await import('./services/providers/sesCredential');
      const sesVaultBag = await readSesVaultBag(org.id);
      const sesAccessKeyId = sesVaultBag?.accessKeyId ?? null;

      const masked = integrations.map(i => {
        // Either stored shape. Keyed on `.encrypted` alone, this reported "not
        // configured" for every key saved through the BYOK panel in Settings.
        const creds = readIntegrationCredentials<{ apiKey?: string; accessKeyId?: string }>(i, org.id, i.provider);
        const apiKey = i.provider === 'regrid' ? (regridApiKey ?? undefined)
          : i.provider === 'lob' ? (lobApiKey ?? undefined)
          : i.provider === 'sendgrid' ? (sendgridApiKey ?? undefined)
          : i.provider === 'twilio' ? (twilioApiKey ?? undefined)
          : i.provider === 'aws_ses' ? (sesAccessKeyId ?? creds?.accessKeyId)
          : creds?.apiKey;
        // An envelope we cannot open is still a configured key; saying "not
        // configured" would be false. Shown as configured but unreadable.
        const unreadable = !!(i.credentials as { encrypted?: string } | null)?.encrypted && !creds;
        return {
          ...i,
          credentials: apiKey || unreadable ? {
            hasApiKey: true,
            maskedKey: apiKey ? maskApiKey(apiKey) : '****',
          } : null,
        };
      });
      
      // A vault-only regrid key has no legacy row to map over — surface it.
      if (regridApiKey && !masked.some(m => m.provider === 'regrid')) {
        masked.push({
          organizationId: org.id,
          provider: 'regrid',
          isEnabled: true,
          credentials: { hasApiKey: true, maskedKey: maskApiKey(regridApiKey) },
        } as typeof masked[number]);
      }

      // P9-2b: same for a vault-only lob key.
      if (lobApiKey && !masked.some(m => m.provider === 'lob')) {
        masked.push({
          organizationId: org.id,
          provider: 'lob',
          isEnabled: true,
          credentials: { hasApiKey: true, maskedKey: maskApiKey(lobApiKey) },
        } as typeof masked[number]);
      }

      // P9-2c: same for a vault-only sendgrid key.
      if (sendgridApiKey && !masked.some(m => m.provider === 'sendgrid')) {
        masked.push({
          organizationId: org.id,
          provider: 'sendgrid',
          isEnabled: true,
          credentials: { hasApiKey: true, maskedKey: maskApiKey(sendgridApiKey) },
        } as typeof masked[number]);
      }

      // P9-2e: same for a vault-only SES credential (provider 'aws_ses',
      // masked on the bag's accessKeyId).
      if (sesAccessKeyId && !masked.some(m => m.provider === 'aws_ses')) {
        masked.push({
          organizationId: org.id,
          provider: 'aws_ses',
          isEnabled: true,
          credentials: { hasApiKey: true, maskedKey: maskApiKey(sesAccessKeyId) },
        } as typeof masked[number]);
      }

      // P9-2d: same for a vault-only twilio credential (masked on its
      // auth token, parsed out of the vault tuple).
      if (twilioApiKey && !masked.some(m => m.provider === 'twilio')) {
        masked.push({
          organizationId: org.id,
          provider: 'twilio',
          isEnabled: true,
          credentials: { hasApiKey: true, maskedKey: maskApiKey(twilioApiKey) },
        } as typeof masked[number]);
      }

      res.json(masked);
    } catch (err) {
      logger.error("Get integrations error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.get("/api/integrations/:provider", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const provider = routeParam(req.params.provider);
      if (provider === FORMER_STRIPE_CONNECT) return Errors.notFound(res, "Integration");
      
      const integration = await storage.getOrganizationIntegration(org.id, provider);
      
      if (!integration) {
        // P9-2a: a vault-only regrid key has no legacy row — check the vault
        // before reporting "not configured". P9-2b: same for lob.
        // P9-2c: same for sendgrid.
        // P9-2d: same for twilio — its resolver legacy field is authToken
        // and its vault value is the tuple, masked on the parsed token.
        if (provider === 'aws_ses') {
          // P9-2e: a vault-only SES credential has no legacy row — check
          // the vault 'ses' bag before reporting "not configured".
          const { readSesVaultBag } = await import('./services/providers/sesCredential');
          const sesBag = await readSesVaultBag(org.id);
          if (sesBag) {
            const { maskApiKey } = await import('./services/fieldEncryption');
            return res.json({
              provider,
              isEnabled: true,
              isConfigured: true,
              credentials: { hasApiKey: true, maskedKey: maskApiKey(sesBag.accessKeyId) },
            });
          }
        }
        if (provider === 'regrid' || provider === 'lob' || provider === 'sendgrid' || provider === 'twilio') {
          const { resolveProviderCredential } = await import('./services/providers/resolveProviderCredential');
          const resolved = await resolveProviderCredential(org.id, {
            channel: provider === 'lob' ? 'lob' : provider === 'sendgrid' ? 'sendgrid' : provider === 'twilio' ? 'twilio' : 'regrid',
            legacyProvider: provider,
            legacyField: provider === 'twilio' ? 'authToken' : 'apiKey',
          });
          const vaultKey = resolved && provider === 'twilio' ? twilioAuthTokenFromResolved(resolved) : resolved;
          if (vaultKey) {
            const { maskApiKey } = await import('./services/fieldEncryption');
            return res.json({
              provider,
              isEnabled: true,
              isConfigured: true,
              credentials: { hasApiKey: true, maskedKey: maskApiKey(vaultKey) },
            });
          }
        }
        return res.json({ provider, isEnabled: false, isConfigured: false });
      }
      
      const { maskApiKey } = await import('./services/fieldEncryption');
      const { readIntegrationCredentials } = await import('./services/integrationCredentials');

      const creds = readIntegrationCredentials<{ apiKey?: string; accessKeyId?: string }>(integration, org.id, provider);
      // P9-2a: regrid resolves vault-first; other providers keep the legacy read.
      // P9-2b: lob resolves vault-first the same way.
      // P9-2c: sendgrid resolves vault-first the same way.
      // P9-2d: twilio resolves vault-first the same way — legacy field
      // authToken; the vault value is the tuple, so the displayed key is
      // the token parsed out of it.
      // P9-2e: aws_ses resolves vault-first via its JSON bag (channel
      // 'ses'); the displayed key is the bag's accessKeyId, falling back
      // to the legacy bag's accessKeyId.
      let apiKey = creds?.apiKey;
      if (provider === 'aws_ses') {
        const { readSesVaultBag } = await import('./services/providers/sesCredential');
        const sesBag = await readSesVaultBag(org.id);
        apiKey = sesBag?.accessKeyId ?? creds?.accessKeyId;
      }
      if (provider === 'regrid' || provider === 'lob' || provider === 'sendgrid' || provider === 'twilio') {
        const { resolveProviderCredential } = await import('./services/providers/resolveProviderCredential');
        const resolved = await resolveProviderCredential(org.id, {
          channel: provider === 'lob' ? 'lob' : provider === 'sendgrid' ? 'sendgrid' : provider === 'twilio' ? 'twilio' : 'regrid',
          legacyProvider: provider,
          legacyField: provider === 'twilio' ? 'authToken' : 'apiKey',
        });
        apiKey = resolved && provider === 'twilio' ? twilioAuthTokenFromResolved(resolved) : (resolved ?? undefined);
      }
      const unreadable =
        !!(integration.credentials as { encrypted?: string } | null)?.encrypted && !creds;

      res.json({
        ...integration,
        isConfigured: !!apiKey || unreadable,
        credentials: apiKey || unreadable ? {
          hasApiKey: true,
          maskedKey: apiKey ? maskApiKey(apiKey) : '****',
        } : null,
      });
    } catch (err) {
      logger.error("Get integration error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.post("/api/integrations/:provider", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const provider = routeParam(req.params.provider);
      const { apiKey, settings } = req.body;

      // P9-2d (coordinator ruling, Option A): twilio writes are REJECTED
      // here. This route receives only a single key (the auth token, with
      // the account SID in settings) and never a phone number, so it
      // cannot form the vault tuple "<accountSid>:<authToken>:<phone
      // Number>" every twilio send path requires — a legacy row written
      // from it was unusable. The full credential is saved via the SMS
      // settings (POST /api/sms/config) or the BYOK hub instead.
      if (provider === 'twilio') {
        return Errors.badRequest(res, "Twilio cannot be saved here: it needs the full credential (account SID, auth token, and phone number). Save it via the SMS settings (POST /api/sms/config) or the BYOK hub.");
      }

      if (!apiKey) {
        return Errors.badRequest(res, "API key is required");
      }

      const validProviders = ['sendgrid', 'twilio', 'lob', 'regrid', 'rapidapi', 'aws_ses'];
      if (!validProviders.includes(provider)) {
        return Errors.badRequest(res, `Invalid provider. Must be one of: ${validProviders.join(', ')}`);
      }

      const { sealIntegrationCredentials } = await import('./services/integrationCredentials');

      // P9-2a write freeze: regrid credentials write through the canonical
      // vault (setByokCredential) — no code path writes a regrid key to the
      // legacy organizationIntegrations store after this PR. Other providers
      // keep the legacy sealed write until their own flip slices.
      // P9-2b: lob is frozen the same way.
      // P9-2c: sendgrid is frozen the same way.
      // P9-2e: aws_ses joins the freeze as the last branch below.
      // P9-2f: rapidapi is frozen the same way (the last legacy-only key).
      let integration: { isEnabled: boolean | null };
      if (provider === 'regrid') {
        const { setByokCredential } = await import('./services/byok/key-vault');
        await setByokCredential({ organizationId: org.id, channel: 'regrid', plaintext: apiKey });
        integration = { isEnabled: true };
      } else if (provider === 'rapidapi') {
        const { setByokCredential } = await import('./services/byok/key-vault');
        await setByokCredential({ organizationId: org.id, channel: 'rapidapi', plaintext: apiKey });
        integration = { isEnabled: true };
      } else if (provider === 'lob') {
        const { setByokCredential } = await import('./services/byok/key-vault');
        await setByokCredential({ organizationId: org.id, channel: 'lob', plaintext: apiKey });
        integration = { isEnabled: true };
      } else if (provider === 'sendgrid') {
        const { setByokCredential } = await import('./services/byok/key-vault');
        await setByokCredential({ organizationId: org.id, channel: 'sendgrid', plaintext: apiKey });
        integration = { isEnabled: true };
      } else if (provider === 'aws_ses') {
        // P9-2e: aws_ses is frozen the same way — and it is NEWLY accepted
        // here: neither generic route took aws_ses before this slice, so
        // there is no live legacy write to freeze; accepting it vault-only
        // (the JSON bag in channel 'ses', built by buildSesVaultPlaintext
        // from this route's historical {apiKey, ...settings} shape) means
        // no aws_ses save can ever create a legacy row. A save missing the
        // access key id or the secret access key is rejected — a partial
        // bag is never vaulted.
        const { buildSesVaultPlaintext } = await import('./services/providers/sesCredential');
        const plaintext = buildSesVaultPlaintext(apiKey, settings);
        if (!plaintext) {
          return Errors.badRequest(res, "AWS SES needs both the access key ID (apiKey, or settings.accessKeyId) and settings.secretAccessKey. Save the full credential here or via the BYOK hub (channel 'ses').");
        }
        const { setByokCredential } = await import('./services/byok/key-vault');
        await setByokCredential({ organizationId: org.id, channel: 'ses', plaintext });
        integration = { isEnabled: true };
      } else {
        integration = await storage.upsertOrganizationIntegration({
          organizationId: org.id,
          provider,
          isEnabled: true,
          credentials: sealIntegrationCredentials({ apiKey, ...settings }, org.id),
          settings: settings || {},
        });
      }

      await storage.updateIntegrationValidation(org.id, provider, null, null);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "integration",
          entityId: org.id,
          changes: { after: { provider, isEnabled: true }, fields: ["provider", "apiKey", "settings"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: { provider },
        });
      } catch (e) { /* non-fatal */ }

      res.json({
        success: true,
        provider,
        isEnabled: integration.isEnabled,
        isConfigured: true,
        message: `${provider} integration configured. Click 'Test Connection' to verify.`,
      });
    } catch (err) {
      logger.error("Save integration error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.post("/api/integrations/:provider/test", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const provider = routeParam(req.params.provider);
      
      const integration = await storage.getOrganizationIntegration(org.id, provider);
      
      const { readIntegrationCredentials } = await import('./services/integrationCredentials');
      // P9-2a: regrid tests the vault-first resolved key; others read legacy.
      // P9-2b: lob tests the vault-first resolved key the same way.
      // P9-2c: sendgrid tests the vault-first resolved key the same way.
      // P9-2f: rapidapi tests the vault-first resolved key the same way.
      let credentials = readIntegrationCredentials<{ apiKey: string }>(
        integration,
        org.id,
        `${provider} test`,
      );
      if (provider === 'regrid' || provider === 'lob' || provider === 'sendgrid' || provider === 'twilio' || provider === 'rapidapi') {
        const { resolveProviderCredential } = await import('./services/providers/resolveProviderCredential');
        const resolved = await resolveProviderCredential(org.id, {
          channel: provider === 'lob' ? 'lob' : provider === 'sendgrid' ? 'sendgrid' : provider === 'twilio' ? 'twilio' : provider === 'rapidapi' ? 'rapidapi' : 'regrid',
          legacyProvider: provider,
          legacyField: provider === 'twilio' ? 'authToken' : 'apiKey',
        });
        // P9-2d: for twilio the resolved vault value IS the tuple; the
        // test branch below Basic-auths with the auth token, parsed out
        // of the tuple here (the legacy fallback already returns the
        // bare authToken, which passes through unchanged).
        credentials = resolved ? { apiKey: provider === 'twilio' ? twilioAuthTokenFromResolved(resolved) : resolved } : null;
      }

      // Was `decryptJsonCredentials(credentials.encrypted)` guarded only by
      // "are there credentials at all", so a key stored in the other shape
      // reached JSON.parse as `undefined` and threw a 500 instead of saying
      // what was wrong.
      if (!credentials?.apiKey) {
        return Errors.badRequest(res, `${provider} is not configured`);
      }
      
      let testResult = { success: false, message: '' };
      
      if (provider === 'sendgrid') {
        const sgMail = (await import('@sendgrid/mail')).default;
        sgMail.setApiKey(credentials.apiKey);
        try {
          await sgMail.send({
            to: 'test@example.com',
            from: 'test@example.com',
            subject: 'Test',
            text: 'Test',
            mailSettings: { sandboxMode: { enable: true } },
          });
          testResult = { success: true, message: 'SendGrid API key is valid' };
        } catch (sgErr: any) {
          if (sgErr.code === 401 || sgErr.response?.body?.errors?.[0]?.message?.includes('API Key')) {
            testResult = { success: false, message: 'Invalid SendGrid API key' };
          } else {
            testResult = { success: true, message: 'SendGrid API key is valid' };
          }
        }
      } else if (provider === 'twilio') {
        try {
          const twilioResponse = await fetch('https://api.twilio.com/2010-04-01/Accounts.json', {
            headers: { 'Authorization': 'Basic ' + Buffer.from(credentials.apiKey + ':').toString('base64') },
          });
          if (twilioResponse.status === 401 || twilioResponse.status === 403) {
            testResult = { success: false, message: 'Invalid Twilio API key' };
          } else {
            testResult = { success: true, message: 'Twilio API key is valid' };
          }
        } catch (twilioErr: any) {
          testResult = { success: false, message: `Twilio test failed: ${twilioErr.message}` };
        }
      } else if (provider === 'lob') {
        try {
          const lobResponse = await fetch('https://api.lob.com/v1/addresses?limit=1', {
            headers: { 'Authorization': 'Basic ' + Buffer.from(credentials.apiKey + ':').toString('base64') },
          });
          if (lobResponse.status === 401 || lobResponse.status === 403) {
            testResult = { success: false, message: 'Invalid Lob API key' };
          } else {
            testResult = { success: true, message: 'Lob API key is valid' };
          }
        } catch (lobErr: any) {
          testResult = { success: false, message: `Lob test failed: ${lobErr.message}` };
        }
      } else if (provider === 'regrid') {
        try {
          // Tier 1E credential hygiene: key in the Authorization header
          // (Regrid supports Bearer auth), never in the URL.
          const testResponse = await fetch(
            `https://app.regrid.com/api/v2/parcels/address?query=1600%20Pennsylvania%20Ave%20NW,%20Washington,%20DC&limit=1`,
            { headers: { Authorization: `Bearer ${credentials.apiKey}` } },
          );
          if (testResponse.status === 401 || testResponse.status === 403) {
            testResult = { success: false, message: 'Invalid Regrid API key' };
          } else {
            testResult = { success: true, message: 'Regrid API key is valid' };
          }
        } catch (regridErr: any) {
          testResult = { success: false, message: `Regrid test failed: ${regridErr.message}` };
        }
      }
      
      if (testResult.success) {
        await storage.updateIntegrationValidation(org.id, provider, clock.now(), null);
      } else {
        await storage.updateIntegrationValidation(org.id, provider, null, testResult.message);
      }
      
      res.json(testResult);
    } catch (err) {
      logger.error("Test integration error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.delete("/api/integrations/:provider", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const provider = routeParam(req.params.provider);
      // The record of past Stripe accounts is not a connection, and late payments are matched by it.
      if (provider === FORMER_STRIPE_CONNECT) return Errors.notFound(res, "Integration");

      // P9-2a: a regrid disconnect must also revoke the vault row, or the
      // credential would keep resolving after its legacy row is gone.
      if (provider === 'regrid') {
        const { revokeByokCredential } = await import('./services/byok/key-vault');
        await revokeByokCredential({ organizationId: org.id, channel: 'regrid' });
      }
      // P9-2b: same for a lob disconnect.
      if (provider === 'lob') {
        const { revokeByokCredential } = await import('./services/byok/key-vault');
        await revokeByokCredential({ organizationId: org.id, channel: 'lob' });
      }
      // P9-2c: same for a sendgrid disconnect.
      if (provider === 'sendgrid') {
        const { revokeByokCredential } = await import('./services/byok/key-vault');
        await revokeByokCredential({ organizationId: org.id, channel: 'sendgrid' });
      }
      // P9-2d: same for a twilio disconnect.
      if (provider === 'twilio') {
        const { revokeByokCredential } = await import('./services/byok/key-vault');
        await revokeByokCredential({ organizationId: org.id, channel: 'twilio' });
      }
      // P9-2e: same for an aws_ses disconnect (vault channel 'ses').
      if (provider === 'aws_ses') {
        const { revokeByokCredential } = await import('./services/byok/key-vault');
        await revokeByokCredential({ organizationId: org.id, channel: 'ses' });
      }
      // P9-2f: same for a rapidapi disconnect.
      if (provider === 'rapidapi') {
        const { revokeByokCredential } = await import('./services/byok/key-vault');
        await revokeByokCredential({ organizationId: org.id, channel: 'rapidapi' });
      }

      await storage.deleteOrganizationIntegration(org.id, provider);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "integration",
          entityId: org.id,
          changes: { before: { provider }, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: { provider },
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true, message: `${provider} integration removed` });
    } catch (err) {
      logger.error("Delete integration error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  // ============================================
  // EMAIL SERVICE STATUS & LOGS
  // ============================================
  
  api.get("/api/email/status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { getEmailServiceStatus, emailService } = await import("./services/emailService");
      
      const status = await getEmailServiceStatus();
      const quota = await emailService.getSendQuota(org.id);
      const credentialSource = await emailService.getCredentialSource(org.id);
      
      res.json({
        ...status,
        credentialSource: credentialSource || 'platform',
        quota,
      });
    } catch (err) {
      logger.error("Get email status error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.get("/api/email/logs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const limit = Math.min(Number(req.query.limit) || 50, 100);
      const { emailService } = await import("./services/emailService");
      
      const logs = emailService.getLogsByOrganization(org.id, limit);
      res.json(logs);
    } catch (err) {
      logger.error("Get email logs error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.post("/api/email/test", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const { to } = req.body;
      
      const recipientEmail = to || user.email || user?.email;
      
      if (!recipientEmail) {
        return Errors.badRequest(res, "No recipient email address provided");
      }
      
      const { emailService } = await import("./services/emailService");
      
      const result = await emailService.sendTransactionalEmail('notification', {
        to: recipientEmail,
        templateData: {
          title: 'Test Email',
          message: `This is a test email from RangeMeridian. If you received this, your AWS SES configuration is working correctly.`,
          subject: 'Test Email - AWS SES Configuration',
        },
        organizationId: org.id,
      });
      
      if (result.success) {
        res.json({ 
          success: true, 
          message: `Test email sent to ${recipientEmail}`,
          messageId: result.messageId,
          attempts: result.attempts,
        });
      } else {
        Errors.badRequest(res, result.error || "Email test failed", {
          errorType: result.errorType,
          attempts: result.attempts,
          retryable: result.retryable,
        });
      }
    } catch (err) {
      logger.error("Test email error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  // ============================================
  // VERIFIED EMAIL DOMAINS (SendGrid Domain Authentication)
  // ============================================
  
  api.get("/api/email-domains", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const domains = await storage.getVerifiedEmailDomains(org.id);
      res.json(domains);
    } catch (err) {
      logger.error("Get email domains error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.post("/api/email-domains", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const { domain, fromEmail, fromName } = req.body;
      
      if (!domain) {
        return Errors.badRequest(res, "Domain is required");
      }
      
      const existing = (await storage.getVerifiedEmailDomains(org.id)).find(d => d.domain === domain);
      if (existing) {
        return Errors.badRequest(res, "Domain already exists");
      }
      
      let dnsRecords: any[] = [];
      let sendgridDomainId: string | undefined;

      // P9-2c: the SendGrid key resolves vault-first (vault, then legacy
      // fallback) — a vault-only key has no legacy row to read here.
      const { resolveProviderCredential } = await import('./services/providers/resolveProviderCredential');
      const sendgridApiKey = await resolveProviderCredential(org.id, {
        channel: 'sendgrid',
        legacyProvider: 'sendgrid',
        legacyField: 'apiKey',
      });
      const credentials = sendgridApiKey ? { apiKey: sendgridApiKey } : null;
      if (credentials?.apiKey) {
        
        try {
          const sgResponse = await fetch('https://api.sendgrid.com/v3/whitelabel/domains', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${credentials.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              domain: domain.toLowerCase(),
              automatic_security: true,
              custom_dkim_selector: 'sg',
            }),
          });
          
          if (sgResponse.ok) {
            const sgData = await sgResponse.json();
            sendgridDomainId = String(sgData.id);
            dnsRecords = [];
            
            if (sgData.dns) {
              for (const [key, record] of Object.entries(sgData.dns)) {
                const rec = record as any;
                dnsRecords.push({
                  type: rec.type || 'CNAME',
                  host: rec.host,
                  data: rec.data,
                  valid: rec.valid || false,
                });
              }
            }
          } else {
            const errText = await sgResponse.text();
            logger.error("[SendGrid] Domain creation failed", { detail: errText });
          }
        } catch (sgErr) {
          logger.error("[SendGrid] Domain API error", sgErr instanceof Error ? sgErr : undefined);
        }
      }
      
      const newDomain = await storage.createVerifiedEmailDomain({
        organizationId: org.id,
        domain: domain.toLowerCase(),
        sendgridDomainId,
        status: 'pending',
        dnsRecords: dnsRecords.length > 0 ? dnsRecords : null,
        fromEmail: fromEmail || `noreply@${domain.toLowerCase()}`,
        fromName: fromName || org.name,
        isDefault: false,
      });

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "email_domain",
          entityId: newDomain.id,
          changes: { after: { domain, fromEmail, fromName }, fields: ["domain", "fromEmail", "fromName"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(newDomain);
    } catch (err) {
      logger.error("Add email domain error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.post("/api/email-domains/:id/verify", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const domainId = Number(routeParam(req.params.id));
      
      const domainRecord = await storage.getVerifiedEmailDomain(org.id, domainId);
      if (!domainRecord || domainRecord.organizationId !== org.id) {
        return Errors.notFound(res, "Domain");
      }

      if (!domainRecord.sendgridDomainId) {
        return Errors.badRequest(res, "Domain not registered with SendGrid");
      }

      // P9-2c: vault-first resolver (see POST /api/email-domains).
      const { resolveProviderCredential } = await import('./services/providers/resolveProviderCredential');
      const sendgridApiKey = await resolveProviderCredential(org.id, {
        channel: 'sendgrid',
        legacyProvider: 'sendgrid',
        legacyField: 'apiKey',
      });
      const credentials = sendgridApiKey ? { apiKey: sendgridApiKey } : null;
      if (!credentials?.apiKey) {
        return Errors.badRequest(res, "SendGrid not configured");
      }
      
      const validateResponse = await fetch(
        `https://api.sendgrid.com/v3/whitelabel/domains/${domainRecord.sendgridDomainId}/validate`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${credentials.apiKey}`,
            'Content-Type': 'application/json',
          },
        }
      );
      
      if (!validateResponse.ok) {
        const errText = await validateResponse.text();
        logger.error("[SendGrid] Domain validation request failed", { detail: errText });
        return Errors.badRequest(res, "Validation request failed");
      }
      
      const validateData = await validateResponse.json();
      const isValid = validateData.valid === true;
      
      let updatedDnsRecords = domainRecord.dnsRecords || [];
      if (validateData.validation_results) {
        for (const [key, result] of Object.entries(validateData.validation_results)) {
          const r = result as any;
          const existingIdx = updatedDnsRecords.findIndex((d: any) => d.host?.includes(key));
          if (existingIdx >= 0) {
            updatedDnsRecords[existingIdx].valid = r.valid || false;
          }
        }
      }
      
      const updatedDomain = await storage.updateVerifiedEmailDomain(domainId, {
        status: isValid ? 'verified' : 'pending',
        dnsRecords: updatedDnsRecords,
        verifiedAt: isValid ? clock.now() : null,
      }, org.id);
      
      res.json({
        verified: isValid,
        domain: updatedDomain,
        validationResults: validateData.validation_results,
      });
    } catch (err) {
      logger.error("Verify email domain error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.patch("/api/email-domains/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const domainId = Number(routeParam(req.params.id));
      const { fromEmail, fromName, isDefault } = req.body;
      
      const domainRecord = await storage.getVerifiedEmailDomain(org.id, domainId);
      if (!domainRecord || domainRecord.organizationId !== org.id) {
        return Errors.notFound(res, "Domain");
      }

      if (isDefault === true) {
        const allDomains = await storage.getVerifiedEmailDomains(org.id);
        for (const d of allDomains) {
          if (d.id !== domainId && d.isDefault) {
            await storage.updateVerifiedEmailDomain(d.id, { isDefault: false }, org.id);
          }
        }
      }
      
      const updatedDomain = await storage.updateVerifiedEmailDomain(domainId, {
        fromEmail: fromEmail ?? domainRecord.fromEmail,
        fromName: fromName ?? domainRecord.fromName,
        isDefault: isDefault ?? domainRecord.isDefault,
      }, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "email_domain",
          entityId: domainId,
          changes: { before: domainRecord, after: req.body, fields: Object.keys(req.body) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(updatedDomain);
    } catch (err) {
      logger.error("Update email domain error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.delete("/api/email-domains/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const domainId = Number(routeParam(req.params.id));

      const domainRecord = await storage.getVerifiedEmailDomain(org.id, domainId);
      if (!domainRecord || domainRecord.organizationId !== org.id) {
        return Errors.notFound(res, "Domain");
      }

      if (domainRecord.sendgridDomainId) {
        // P9-2c: vault-first resolver (see POST /api/email-domains).
        const { resolveProviderCredential } = await import('./services/providers/resolveProviderCredential');
        const sendgridApiKey = await resolveProviderCredential(org.id, {
          channel: 'sendgrid',
          legacyProvider: 'sendgrid',
          legacyField: 'apiKey',
        });
        const credentials = sendgridApiKey ? { apiKey: sendgridApiKey } : null;
        if (credentials?.apiKey) {
          try {

            await fetch(
              `https://api.sendgrid.com/v3/whitelabel/domains/${domainRecord.sendgridDomainId}`,
              {
                method: 'DELETE',
                headers: {
                  'Authorization': `Bearer ${credentials.apiKey}`,
                },
              }
            );
          } catch (sgErr) {
            logger.error("[SendGrid] Domain deletion failed", sgErr instanceof Error ? sgErr : undefined);
          }
        }
      }

      await storage.deleteVerifiedEmailDomain(domainId, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "email_domain",
          entityId: domainId,
          changes: { before: domainRecord, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true });
    } catch (err) {
      logger.error("Delete email domain error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  // ============================================
  // PROVISIONED PHONE NUMBERS (Twilio)
  // ============================================
  
  api.get("/api/phone-numbers", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const phones = await storage.getProvisionedPhoneNumbers(org.id);
      // The default is the number texts really leave from, not a flag of ours.
      const { orgByoTwilioNumber } = await import("./services/comms/providers/twilio");
      const { sameNumber } = await import("./services/sms/orgPhoneNumbers");
      const sendsFrom = await orgByoTwilioNumber(org.id);
      res.json(phones.map((p) => ({ ...p, isDefault: sameNumber(p.phoneNumber, sendsFrom) })));
    } catch (err) {
      logger.error("Get phone numbers error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.get("/api/phone-numbers/available", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { areaCode, contains, country } = req.query;
      
      // P9-2d: the tuple resolves vault-first (legacy bag as fallback).
      const credentials = await resolveTwilioTuple(org.id);
      if (!credentials?.accountSid || !credentials?.authToken) {
        return Errors.badRequest(res, "Twilio not configured. Add your Twilio credentials in Settings.");
      }
      
      // Both go into the request path: refuse any shape Twilio does not use.
      const countryCode = twilioCountryCode(country);
      if (!countryCode) {
        return Errors.badRequest(res, "Country must be a two-letter ISO code, e.g. US");
      }
      if (!isTwilioAccountSid(credentials.accountSid)) {
        return Errors.badRequest(res, "The saved Twilio Account SID is not valid. Re-enter your Twilio credentials in Settings.");
      }
      const url = new URL(twilioAccountUrl(credentials.accountSid, "AvailablePhoneNumbers", countryCode, "Local.json"));
      if (areaCode) url.searchParams.set('AreaCode', areaCode as string);
      if (contains) url.searchParams.set('Contains', contains as string);
      url.searchParams.set('SmsEnabled', 'true');
      url.searchParams.set('PageSize', '10');
      
      const auth = Buffer.from(`${credentials.accountSid}:${credentials.authToken}`).toString('base64');
      
      const response = await fetch(url.toString(), {
        headers: {
          'Authorization': `Basic ${auth}`,
        },
        // A fixed Twilio host, but this file fetches customer URLs too, and
        // one rule for all of them is the one a gate can hold (AUTH-3).
        redirect: "manual",
      });
      
      if (!response.ok) {
        const errText = await response.text();
        logger.error("[Twilio] Available numbers search failed", { detail: errText });
        return Errors.badRequest(res, "Failed to search available numbers");
      }
      
      const data = await response.json();
      const numbers = (data.available_phone_numbers || []).map((n: any) => ({
        phoneNumber: n.phone_number,
        friendlyName: n.friendly_name,
        locality: n.locality,
        region: n.region,
        capabilities: {
          sms: n.capabilities?.sms || false,
          mms: n.capabilities?.mms || false,
          voice: n.capabilities?.voice || false,
        },
      }));
      
      res.json(numbers);
    } catch (err) {
      logger.error("Search available numbers error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.post("/api/phone-numbers", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const { phoneNumber, friendlyName } = req.body;
      
      if (!phoneNumber) {
        return Errors.badRequest(res, "Phone number is required");
      }
      
      // P9-2d: the tuple resolves vault-first (legacy bag as fallback).
      const credentials = await resolveTwilioTuple(org.id);
      if (!credentials?.accountSid || !credentials?.authToken) {
        return Errors.badRequest(res, "Twilio not configured");
      }
      
      const auth = Buffer.from(`${credentials.accountSid}:${credentials.authToken}`).toString('base64');
      
      const { inboundSmsWebhook, whyNotBought } = await import("./services/sms/orgPhoneNumbers");
      const purchaseResponse = await fetch(
        twilioAccountUrl(credentials.accountSid, "IncomingPhoneNumbers.json"),
        {
          method: 'POST',
          redirect: 'manual', // fixed Twilio host; one rule for every fetch in this file (AUTH-3)
          headers: {
            'Authorization': `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            PhoneNumber: phoneNumber,
            FriendlyName: friendlyName || `Acreage - ${org.name}`,
            // Without an address of ours, a reply to the number never reaches the Inbox.
            SmsUrl: inboundSmsWebhook(),
            SmsMethod: "POST",
          }).toString(),
        }
      );
      
      if (!purchaseResponse.ok) {
        const errText = await purchaseResponse.text();
        logger.error("[Twilio] Phone purchase failed", { detail: errText });
        return Errors.badRequest(res, whyNotBought(purchaseResponse.status));
      }
      
      const purchaseData = await purchaseResponse.json();
      
      const newPhone = await storage.createProvisionedPhoneNumber({
        organizationId: org.id,
        phoneNumber: purchaseData.phone_number,
        twilioSid: purchaseData.sid,
        friendlyName: purchaseData.friendly_name,
        capabilities: {
          sms: purchaseData.capabilities?.sms || false,
          mms: purchaseData.capabilities?.mms || false,
          voice: purchaseData.capabilities?.voice || false,
        },
        status: 'active',
        isDefault: false,
        purchasedAt: clock.now(),
      });

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "phone_number",
          entityId: newPhone.id,
          changes: { after: { phoneNumber: newPhone.phoneNumber, friendlyName: newPhone.friendlyName }, fields: ["phoneNumber", "friendlyName"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(newPhone);
    } catch (err) {
      logger.error("Purchase phone number error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.patch("/api/phone-numbers/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const phoneId = Number(routeParam(req.params.id));
      const { friendlyName, isDefault } = req.body;

      const phoneRecord = await storage.getProvisionedPhoneNumber(org.id, phoneId);
      if (!phoneRecord || phoneRecord.organizationId !== org.id) {
        return Errors.notFound(res, "Phone number");
      }

      if (isDefault === true) {
        const { sendFromNumber, PhoneNumberRefused } = await import("./services/sms/orgPhoneNumbers");
        const refused = await refusedOr(PhoneNumberRefused, sendFromNumber(org.id, phoneRecord));
        if (refused instanceof PhoneNumberRefused) return Errors.badRequest(res, refused.message);
      }

      const updatedPhone = await storage.updateProvisionedPhoneNumber(phoneId, {
        friendlyName: friendlyName ?? phoneRecord.friendlyName,
      }, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "phone_number",
          entityId: phoneId,
          changes: { before: phoneRecord, after: req.body, fields: Object.keys(req.body) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(updatedPhone);
    } catch (err) {
      logger.error("Update phone number error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  api.delete("/api/phone-numbers/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const phoneId = Number(routeParam(req.params.id));

      const phoneRecord = await storage.getProvisionedPhoneNumber(org.id, phoneId);
      if (!phoneRecord || phoneRecord.organizationId !== org.id) {
        return Errors.notFound(res, "Phone number");
      }

      let released = false;
      if (phoneRecord.twilioSid) {
        const { releaseFromTwilio, PhoneNumberRefused } = await import("./services/sms/orgPhoneNumbers");
        const refused = await refusedOr(PhoneNumberRefused, releaseFromTwilio(await resolveTwilioTuple(org.id), phoneRecord.twilioSid));
        if (refused instanceof PhoneNumberRefused) return Errors.badRequest(res, refused.message);
        released = refused;
      }

      await storage.deleteProvisionedPhoneNumber(phoneId, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "phone_number",
          entityId: phoneId,
          changes: { before: phoneRecord, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true, released });
    } catch (err) {
      logger.error("Delete phone number error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // ============================================
  // A/B TESTING ROUTES
  // ============================================

  // Calculate statistical significance (z-score)
  function calculateZScore(control: { sent: number; converted: number }, variant: { sent: number; converted: number }): number {
    if (control.sent === 0 || variant.sent === 0) return 0;
    
    const p1 = control.converted / control.sent;
    const p2 = variant.converted / variant.sent;
    const p = (control.converted + variant.converted) / (control.sent + variant.sent);
    
    if (p === 0 || p === 1) return 0;
    
    const se = Math.sqrt(p * (1 - p) * (1 / control.sent + 1 / variant.sent));
    if (se === 0) return 0;
    
    return (p2 - p1) / se;
  }

  // Get confidence level from z-score
  function getConfidenceLevel(zScore: number): number {
    const absZ = Math.abs(zScore);
    if (absZ >= Z_SCORES[0.99]) return 0.99;
    if (absZ >= Z_SCORES[0.95]) return 0.95;
    if (absZ >= Z_SCORES[0.90]) return 0.90;
    return 0;
  }

  // Recommend minimum sample size for statistical significance
  function recommendMinSampleSize(baselineConversionRate: number, minimumDetectableEffect: number = 0.05): number {
    const alpha = 0.05; // 95% confidence
    const beta = 0.20; // 80% power
    const zAlpha = 1.96;
    const zBeta = 0.84;
    
    const p1 = baselineConversionRate;
    const p2 = p1 + minimumDetectableEffect;
    
    const numerator = Math.pow(zAlpha + zBeta, 2) * (p1 * (1 - p1) + p2 * (1 - p2));
    const denominator = Math.pow(p2 - p1, 2);
    
    if (denominator === 0) return 100;
    
    return Math.ceil(numerator / denominator);
  }

  // Get all A/B tests for organization
  api.get("/api/ab-tests", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const tests = await storage.getAbTests(org.id);
      
      const testsWithVariants = await Promise.all(
        tests.map(async (test) => {
          const variants = await storage.getAbTestVariants(org.id, test.id);
          return { ...test, variants };
        })
      );
      
      res.json(testsWithVariants);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // recommend-sample-size — registered BEFORE /api/ab-tests/:id so the literal path wins (2026-07-11 route-order sweep).
  // Get recommended sample size
  api.get("/api/ab-tests/recommend-sample-size", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const baselineRate = parseFloat(req.query.baselineRate as string) || 0.05;
      const minEffect = parseFloat(req.query.minEffect as string) || 0.05;
      
      const sampleSize = recommendMinSampleSize(baselineRate, minEffect);
      
      res.json({ 
        recommendedSampleSize: sampleSize,
        baselineRate,
        minimumDetectableEffect: minEffect,
        confidenceLevel: 0.95,
        power: 0.80
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Get single A/B test with variants
  api.get("/api/ab-tests/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const testId = Number(routeParam(req.params.id));

      const result = await storage.getAbTestWithVariants(org.id, testId);
      if (!result) {
        return Errors.notFound(res, "A/B test");
      }
      
      res.json(result);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Create A/B test for campaign
  api.post("/api/campaigns/:id/ab-test", isAuthenticated, getOrCreateOrg, requirePermission("canCreateCampaign"), async (req, res) => {
    try {
      const org = req.organization;
      const campaignId = Number(routeParam(req.params.id));
      
      const campaign = await storage.getCampaign(org.id, campaignId);
      if (!campaign) {
        return Errors.notFound(res, "Campaign");
      }
      
      // Check if campaign already has an active test
      const existingTest = await storage.getAbTestByCampaign(org.id, campaignId);
      if (existingTest && existingTest.status !== "completed") {
        return Errors.badRequest(res, "Campaign already has an active A/B test");
      }
      
      const input = insertAbTestSchema.parse({
        organizationId: org.id,
        campaignId,
        name: req.body.name || `A/B Test for ${campaign.name}`,
        testType: req.body.testType || "subject",
        sampleSizePercent: req.body.sampleSizePercent || 20,
        winningMetric: req.body.winningMetric || "response_rate",
        minSampleSize: req.body.minSampleSize || 100,
        autoCompleteOnSignificance: req.body.autoCompleteOnSignificance ?? true,
      });
      
      const test = await storage.createAbTest(input);
      
      // Create default variants if provided
      const variants = req.body.variants || [
        { name: "Control", isControl: true, subject: campaign.subject, content: campaign.content },
        { name: "Variant B", isControl: false, subject: req.body.variantSubject, content: req.body.variantContent }
      ];
      
      const createdVariants = await Promise.all(
        variants.map((v: any) => 
          storage.createAbTestVariant({
            testId: test.id,
            name: v.name,
            isControl: v.isControl || false,
            subject: v.subject,
            content: v.content,
            offerAmount: v.offerAmount,
          })
        )
      );
      
      res.status(201).json({ ...test, variants: createdVariants });
    } catch (err: any) {
      if (err.name === "ZodError") {
        return Errors.badRequest(res, "Invalid input");
      }
      Errors.internal(res, err);
    }
  });

  // Start A/B test (split recipients)
  api.patch("/api/ab-tests/:id/start", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const testId = Number(routeParam(req.params.id));
      
      const result = await storage.getAbTestWithVariants(org.id, testId);
      if (!result) {
        return Errors.notFound(res, "A/B test");
      }

      if (result.test.status !== "draft") {
        return Errors.badRequest(res, "Test is not in draft status");
      }

      if (result.variants.length < 2) {
        return Errors.badRequest(res, "Test must have at least 2 variants");
      }
      
      // Update test status to running
      const updatedTest = await storage.updateAbTest(org.id, testId, {
        status: "running",
        startedAt: clock.now(),
      });
      
      res.json({ ...updatedTest, variants: result.variants });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Complete A/B test and declare winner
  api.patch("/api/ab-tests/:id/complete", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const testId = Number(routeParam(req.params.id));
      
      const result = await storage.getAbTestWithVariants(org.id, testId);
      if (!result) {
        return Errors.notFound(res, "A/B test");
      }

      if (result.test.status === "completed") {
        return Errors.badRequest(res, "Test is already completed");
      }
      
      // Determine winner based on winning metric
      let winnerId: number | null = null;
      let winningValue = -Infinity;
      
      for (const variant of result.variants) {
        let value = 0;
        const sent = variant.sent || 0;
        
        switch (result.test.winningMetric) {
          case "open_rate":
            value = sent > 0 ? (variant.opened || 0) / sent : 0;
            break;
          case "click_rate":
            value = sent > 0 ? (variant.clicked || 0) / sent : 0;
            break;
          case "response_rate":
          default:
            value = sent > 0 ? (variant.responded || 0) / sent : 0;
            break;
        }
        
        if (value > winningValue) {
          winningValue = value;
          winnerId = variant.id;
        }
      }
      
      // Calculate confidence levels for all variants against control
      const control = result.variants.find(v => v.isControl);
      if (control) {
        for (const variant of result.variants) {
          if (!variant.isControl) {
            const zScore = calculateZScore(
              { sent: control.sent || 0, converted: control.responded || 0 },
              { sent: variant.sent || 0, converted: variant.responded || 0 }
            );
            const confidence = getConfidenceLevel(zScore);
            
            await storage.updateAbTestVariant(org.id, variant.id, {
              responseRate: String(variant.sent ? ((variant.responded || 0) / variant.sent * 100).toFixed(2) : 0),
              confidenceLevel: String(confidence * 100),
            });
          }
        }
      }
      
      // Update test as completed
      const updatedTest = await storage.updateAbTest(org.id, testId, {
        status: "completed",
        completedAt: clock.now(),
        winnerId,
      });
      
      // Get updated variants
      const updatedVariants = await storage.getAbTestVariants(org.id, testId);
      
      res.json({ ...updatedTest, variants: updatedVariants });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Update variant metrics (for tracking)
  api.patch("/api/ab-test-variants/:id/metrics", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const variantId = Number(routeParam(req.params.id));
      // F-D39: variants reference an A/B test which is org-scoped — resolve and
      // gate so another org can't poison metrics on yours.
      const { abTestVariants } = await import("@shared/schema");
      const [variant] = await db.select().from(abTestVariants).where(eq(abTestVariants.id, variantId));
      if (!variant) return Errors.notFound(res, "Variant");
      const parentTest = await storage.getAbTest(org.id, variant.testId);
      if (!parentTest) return Errors.notFound(res, "Variant");
      const { sent, delivered, opened, clicked, responded, converted } = req.body;
      
      const updates: any = {};
      if (sent !== undefined) updates.sent = sent;
      if (delivered !== undefined) updates.delivered = delivered;
      if (opened !== undefined) updates.opened = opened;
      if (clicked !== undefined) updates.clicked = clicked;
      if (responded !== undefined) updates.responded = responded;
      if (converted !== undefined) updates.converted = converted;
      
      // Calculate rates
      const currentSent = sent || 0;
      if (currentSent > 0) {
        if (delivered !== undefined) updates.deliveryRate = String((delivered / currentSent * 100).toFixed(2));
        if (opened !== undefined) updates.openRate = String((opened / currentSent * 100).toFixed(2));
        if (clicked !== undefined) updates.clickRate = String((clicked / currentSent * 100).toFixed(2));
        if (responded !== undefined) updates.responseRate = String((responded / currentSent * 100).toFixed(2));
        if (converted !== undefined) updates.conversionRate = String((converted / currentSent * 100).toFixed(2));
      }
      
      const updatedVariant = await storage.updateAbTestVariant(org.id, variantId, updates);
      res.json(updatedVariant);
    } catch (err) {
      Errors.internal(res, err);
    }
  });


  // Add variant to existing test
  api.post("/api/ab-tests/:id/variants", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const testId = Number(routeParam(req.params.id));
      
      const result = await storage.getAbTestWithVariants(org.id, testId);
      if (!result) {
        return Errors.notFound(res, "A/B test");
      }

      if (result.test.status !== "draft") {
        return Errors.badRequest(res, "Cannot add variants to a running or completed test");
      }
      
      const input = insertAbTestVariantSchema.parse({
        testId,
        name: req.body.name,
        isControl: req.body.isControl || false,
        subject: req.body.subject,
        content: req.body.content,
        offerAmount: req.body.offerAmount,
      });
      
      const variant = await storage.createAbTestVariant(input);
      res.status(201).json(variant);
    } catch (err: any) {
      if (err.name === "ZodError") {
        return Errors.badRequest(res, "Invalid input");
      }
      Errors.internal(res, err);
    }
  });

  // Delete A/B test
  api.delete("/api/ab-tests/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const testId = Number(routeParam(req.params.id));
      
      const test = await storage.getAbTest(org.id, testId);
      if (!test) {
        return Errors.notFound(res, "A/B test");
      }
      
      await storage.deleteAbTest(org.id, testId);
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Apply winning variant to campaign
  api.post("/api/ab-tests/:id/apply-winner", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const testId = Number(routeParam(req.params.id));
      
      const result = await storage.getAbTestWithVariants(org.id, testId);
      if (!result) {
        return Errors.notFound(res, "A/B test");
      }

      if (result.test.status !== "completed" || !result.test.winnerId) {
        return Errors.badRequest(res, "Test is not completed or has no winner");
      }
      
      const winningVariant = result.variants.find(v => v.id === result.test.winnerId);
      if (!winningVariant) {
        return Errors.notFound(res, "Winning variant");
      }
      
      // Update the campaign with the winning variant
      const updates: any = {};
      if (winningVariant.subject) updates.subject = winningVariant.subject;
      if (winningVariant.content) updates.content = winningVariant.content;
      
      const campaign = await storage.updateCampaign(result.test.campaignId, updates, org.id);
      
      res.json({ 
        success: true, 
        campaign,
        appliedVariant: winningVariant 
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // CUSTOM FIELDS SYSTEM
  // ============================================

  // Custom Field Definitions
  api.get("/api/custom-fields/definitions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const entityType = req.query.entityType as string | undefined;
      const definitions = await storage.getCustomFieldDefinitions(org.id, entityType);
      res.json(definitions);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.get("/api/custom-fields/definitions/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = Number(routeParam(req.params.id));
      const definition = await storage.getCustomFieldDefinition(org.id, id);
      if (!definition) {
        return Errors.notFound(res, "Custom field definition");
      }
      res.json(definition);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Asked before a field is deleted, because its values go with it.
  api.get("/api/custom-fields/definitions/:id/usage", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = getOrganizationId(req as AuthenticatedRequest);
      const id = Number(routeParam(req.params.id));
      const definition = await storage.getCustomFieldDefinition(orgId, id);
      if (!definition) return Errors.notFound(res, "Custom field definition");
      res.json({ records: await storage.countCustomFieldRecords(orgId, id) });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/custom-fields/definitions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = insertCustomFieldDefinitionSchema.parse({
        ...req.body,
        organizationId: org.id
      });
      const definition = await storage.createCustomFieldDefinition(parsed);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "custom_field_definition",
          entityId: definition.id,
          changes: { after: parsed, fields: Object.keys(parsed) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json(definition);
    } catch (err: any) {
      if (err.name === "ZodError") {
        return Errors.badRequest(res, "Invalid data");
      }
      Errors.internal(res, err);
    }
  });

  api.patch("/api/custom-fields/definitions/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = Number(routeParam(req.params.id));

      const existing = await storage.getCustomFieldDefinition(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Custom field definition");
      }

      const updated = await storage.updateCustomFieldDefinition(id, omitProtectedFields(req.body), org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "custom_field_definition",
          entityId: id,
          changes: { before: existing, after: req.body, fields: Object.keys(req.body) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(updated);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Takes every record's value with it, so it is the owner's and admins', as
  // deleting the records themselves is.
  api.delete("/api/custom-fields/definitions/:id", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const id = Number(routeParam(req.params.id));

      const existing = await storage.getCustomFieldDefinition(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Custom field definition");
      }

      await storage.deleteCustomFieldDefinition(id, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "custom_field_definition",
          entityId: id,
          changes: { before: existing, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Custom Field Values
  api.get("/api/custom-fields/values/:entityType/:entityId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const entityType = routeParam(req.params.entityType);
      const entityId = Number(routeParam(req.params.entityId));
      const values = await storage.getCustomFieldValues(entityType, entityId, getOrganizationId(req as AuthenticatedRequest));
      res.json(values);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/custom-fields/values", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { definitionId, entityId, value } = req.body;
      
      const definition = await storage.getCustomFieldDefinition(org.id, definitionId);
      if (!definition) {
        return Errors.notFound(res, "Custom field definition");
      }
      
      const fieldValue = await storage.setCustomFieldValue(definitionId, entityId, value);
      res.json(fieldValue);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/custom-fields/values/bulk", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { entityType, entityId, values } = req.body as {
        entityType: string;
        entityId: number;
        values: { definitionId: number; value: string | null }[];
      };
      
      const results = [];
      for (const { definitionId, value } of values) {
        const definition = await storage.getCustomFieldDefinition(org.id, definitionId);
        if (definition) {
          const result = await storage.setCustomFieldValue(definitionId, entityId, value);
          results.push(result);
        }
      }
      
      res.json(results);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // SAVED VIEWS
  // ============================================

  api.get("/api/saved-views", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const entityType = req.query.entityType as string | undefined;
      const viewerId = getUserId(req as AuthenticatedRequest);
      const views = await storage.getSavedViews(org.id, viewerId, entityType);
      // `mayChange`: whether to offer this person Delete.
      res.json(await withMayChange(org, viewerId, views));
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.get("/api/saved-views/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = Number(routeParam(req.params.id));
      const view = await storage.getSavedView(org.id, getUserId(req as AuthenticatedRequest), id);
      if (!view) {
        return Errors.notFound(res, "Saved view");
      }
      res.json(view);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/saved-views", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const parsed = insertSavedViewSchema.parse({
        ...req.body,
        organizationId: org.id,
        createdBy: user?.id || null
      });
      const view = await storage.createSavedView(parsed);

      try {
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "create",
          entityType: "saved_view",
          entityId: view.id,
          changes: { after: parsed, fields: Object.keys(parsed) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.status(201).json(view);
    } catch (err: any) {
      if (err.name === "ZodError") {
        return Errors.badRequest(res, "Invalid data");
      }
      Errors.internal(res, err);
    }
  });

  api.patch("/api/saved-views/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = Number(routeParam(req.params.id));

      const existing = await storage.getSavedView(org.id, getUserId(req as AuthenticatedRequest), id);
      if (!existing) {
        return Errors.notFound(res, "Saved view");
      }

      const [{ mayChange }] = await withMayChange(org, getUserId(req as AuthenticatedRequest), [existing]);
      if (!mayChange) return Errors.forbidden(res, NOT_YOUR_VIEW);

      const updated = await storage.updateSavedView(id, omitProtectedFields(req.body), org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "saved_view",
          entityId: id,
          changes: { before: existing, after: req.body, fields: Object.keys(req.body) },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(updated);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.delete("/api/saved-views/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = Number(routeParam(req.params.id));

      const existing = await storage.getSavedView(org.id, getUserId(req as AuthenticatedRequest), id);
      if (!existing) {
        return Errors.notFound(res, "Saved view");
      }

      const [{ mayChange }] = await withMayChange(org, getUserId(req as AuthenticatedRequest), [existing]);
      if (!mayChange) return Errors.forbidden(res, NOT_YOUR_VIEW);

      await storage.deleteSavedView(id, org.id);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "delete",
          entityType: "saved_view",
          entityId: id,
          changes: { before: existing, fields: ["deleted"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/saved-views/:id/set-default", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = Number(routeParam(req.params.id));

      const existing = await storage.getSavedView(org.id, getUserId(req as AuthenticatedRequest), id);
      if (!existing) {
        return Errors.notFound(res, "Saved view");
      }

      const updated = await storage.setDefaultView(org.id, getUserId(req as AuthenticatedRequest), existing);

      try {
        const user = req.user;
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId: (user?.id || user?.id)?.toString() || null,
          action: "update",
          entityType: "saved_view",
          entityId: id,
          changes: { after: { isDefault: true }, fields: ["isDefault"] },
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          metadata: {},
        });
      } catch (e) { /* non-fatal */ }

      res.json(updated);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // The SIGNED-IN health view (2026-10-07): the per-service list that used to
  // ride on the public /api/health/cached now lives here, behind a session —
  // the System health card, Pax's provider check and the campaign channel
  // picker read it. Public health is status-only (server/routes.ts).
  api.get("/api/system/health", isAuthenticated, async (req, res) => {
    try {
      const { healthCheckService } = await import("./services/healthCheck");
      const snapshot = healthCheckService.getLastResults() || (await healthCheckService.checkAll());
      const checks = {
        database: false,
        timestamp: clock.now().toISOString(),
        uptime: process.uptime(),
        memory: process.memoryUsage()
      };
      
      try {
        const result = await db.execute(sql`SELECT 1 as ok`);
        checks.database = true;
      } catch (dbErr) {
        logger.error("[Health] Database check failed", dbErr instanceof Error ? dbErr : undefined);
        checks.database = false;
      }
      
      res.json({
        status: checks.database ? 'healthy' : 'degraded',
        checks,
        overall: snapshot.overall,
        services: snapshot.services,
        timestamp: snapshot.timestamp,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================

  // WEBHOOK MANAGEMENT
  // ============================================

  // GET /api/webhooks — list org webhook endpoints
  api.get("/api/webhooks", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // REDACTED read: the stored objects carry the HMAC signing secret, and
      // returning it let any authenticated member (a viewer included) read a key
      // that lets its holder FORGE deliveries into the org's own systems. The
      // PUT that sets it is admin-only; the read was not.
      const { getWebhookEndpointsForDisplay } = await import("./services/webhookDispatcher");
      const endpoints = await getWebhookEndpointsForDisplay(org.id);
      res.json(endpoints);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // PUT /api/webhooks — save/replace all webhook endpoints for org
  api.put("/api/webhooks", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req, res) => {
    try {
      const org = req.organization;
      const { endpoints } = req.body;

      if (!Array.isArray(endpoints)) {
        return Errors.badRequest(res, "endpoints must be an array");
      }
      if (endpoints.length > 10) {
        return Errors.badRequest(res, "Maximum 10 webhook endpoints per organization");
      }

      // Nothing validated this payload, which is the precondition for the two
      // defects found in this area: the client and the server disagreed about
      // both the ACTIVE flag's name and the EVENT vocabulary, and the column
      // accepted either happily because it is opaque jsonb. A subscription to
      // an event the dispatcher has never heard of is stored, displayed as
      // ticked, and can never arrive — so it is refused here, by name, instead.
      const {
        isKnownWebhookEvent,
        LEGACY_EVENT_RENAMES,
        LEGACY_EVENTS_DROPPED,
      } = await import("@shared/webhooks/catalogue");
      const unknown = new Set<string>();
      for (const ep of endpoints) {
        if (!ep || typeof ep.url !== "string" || ep.url.length === 0) {
          return Errors.badRequest(res, "Every webhook endpoint needs a url");
        }
        if (ep.events === "all") continue;
        if (!Array.isArray(ep.events)) {
          return Errors.badRequest(
            res,
            `Webhook endpoint ${ep.url}: events must be an array, or the string "all"`,
          );
        }
        for (const e of ep.events) {
          // Legacy names are accepted and repaired on the way in — they are the
          // same intent under a name this codebase used to offer.
          if (typeof e !== "string") { unknown.add(String(e)); continue; }
          if (isKnownWebhookEvent(e)) continue;
          if (e in LEGACY_EVENT_RENAMES) continue;
          if (LEGACY_EVENTS_DROPPED.includes(e)) continue;
          unknown.add(e);
        }
      }
      if (unknown.size > 0) {
        return Errors.badRequest(
          res,
          `Unknown webhook event(s): ${[...unknown].sort().join(", ")}. ` +
            "A subscription to an event RangeMeridian does not emit would be stored and " +
            "never delivered, so it is refused rather than accepted silently.",
          { unknownEvents: [...unknown].sort() },
        );
      }

      const { saveWebhookEndpoints } = await import("./services/webhookDispatcher");
      await saveWebhookEndpoints(org.id, endpoints);
      res.json({ success: true, count: endpoints.length });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // POST /api/webhooks/test — fire a test event to a given URL
  api.post("/api/webhooks/test", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), async (req, res) => {
    try {
      const org = req.organization;
      const { url, secret } = req.body;

      if (!url || typeof url !== "string") {
        return Errors.badRequest(res, "url is required");
      }

      // F1 SSRF: validate user-supplied webhook URL before contacting the network.
      const { validateUrl, SSRFBlockedError } = await import("./middleware/fileUploadSecurity");
      try {
        await validateUrl(url);
      } catch (err: any) {
        if (err instanceof SSRFBlockedError) {
          return sendError(res, 422, "ssrf_blocked", err.message);
        }
        throw err;
      }

      const { signPayload, resolveTestSigning } = await import("./services/webhookDispatcher");

      // Sign the test the way a REAL delivery is signed — see resolveTestSigning.
      const signing = await resolveTestSigning(org.id, url, secret);
      if (signing.kind === "refused") {
        return Errors.unprocessable(res, signing.reason);
      }
      const signingKey = signing.kind === "signed" ? signing.secret : undefined;

      const payload = JSON.stringify({
        event: "webhook.test",
        timestamp: clock.now().toISOString(),
        organizationId: org.id,
        data: { message: "This is a test event from RangeMeridian" },
      });

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-AcreOS-Event": "webhook.test",
      };
      if (signingKey) headers["X-AcreOS-Signature"] = signPayload(payload, signingKey);

      // Sent to the address that was checked, not to whatever the name
      // resolves to a moment later: validateUrl resolves the name once and
      // fetch would resolve it again, so a name answering public to the check
      // and private to the connection (DNS rebinding) reached RangeMeridian's own
      // network. safePinnedPost resolves once, refuses unless every address is
      // public, connects to exactly that address, and never follows a
      // redirect — one to an internal address would turn this test into a
      // probe whose status we report back (auth audit AUTH-3).
      const { safePinnedPost } = await import("./services/mail/safeFetch");
      const sent = await safePinnedPost(url, { body: payload, headers, timeoutMs: 10_000 });
      if (sent.kind === "refused") {
        return sendError(res, 422, "ssrf_blocked", sent.reason);
      }
      if (sent.kind === "failed") {
        return sendError(res, 502, "ENDPOINT_UNREACHABLE", `Couldn't reach the endpoint: ${sent.reason}`);
      }
      // Reported so the UI can say which of the two things was actually tested.
      res.json({ status: sent.status, ok: sent.status >= 200 && sent.status < 300, signed: !!signingKey });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

}
