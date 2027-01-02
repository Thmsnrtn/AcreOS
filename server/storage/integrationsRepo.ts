// Connected provider channels: organization integrations (BYOK provider
// credentials), verified email domains, and provisioned phone numbers.
// Extracted from the god-class server/storage.ts in the storage refactor.
// Methods are merged into DatabaseStorage.prototype at construction time;
// `this` therefore refers to the full DatabaseStorage instance and may
// call methods from any sibling repo (e.g. upsertOrganizationIntegration
// reads back via this.getOrganizationIntegration).

import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { omitProtectedFields } from "../utils/updatePayload";
import { db } from "../db";
import { forOrg, unscopedForPlatformOps } from "../utils/orgScopedDb";
import {
  organizationIntegrations,
  verifiedEmailDomains,
  provisionedPhoneNumbers,
  type OrganizationIntegration,
  type InsertOrganizationIntegration,
  type VerifiedEmailDomain,
  type InsertVerifiedEmailDomain,
  type ProvisionedPhoneNumber,
  type InsertProvisionedPhoneNumber,
} from "@shared/schema";
import type { DatabaseStorage } from "../storage";
import { clock } from "../utils/clock";

const STRIPE_CONNECT = "stripe_connect";

/**
 * A Stripe account this organization had connected and no longer does. One row
 * per account, written here when the `stripe_connect` row is deleted or changed
 * to another account, so every way of disconnecting is covered.
 *
 * A record, never a connection: a payment, refund or dispute on a page opened
 * before the disconnect still arrives from that account, and it is this
 * organization's money. Nothing may start a charge from one of these rows.
 * Everything that asks "is Stripe connected?" reads `stripe_connect`.
 */
export const FORMER_STRIPE_CONNECT = "stripe_connect_former";

type IntegrationsTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const stripeAccountOf = (row: Pick<OrganizationIntegration, "credentials">): string | null =>
  row.credentials?.stripeConnectAccountId || null;

/** The organization's connected Stripe rows, locked until the transaction ends. */
async function lockStripeConnectRows(tx: IntegrationsTx, orgId: number): Promise<OrganizationIntegration[]> {
  return await tx.select().from(organizationIntegrations)
    .where(and(eq(organizationIntegrations.organizationId, orgId), eq(organizationIntegrations.provider, STRIPE_CONNECT)))
    .for("update");
}

async function rememberFormerStripeAccount(tx: IntegrationsTx, orgId: number, accountId: string): Promise<void> {
  const [known] = await tx.select({ id: organizationIntegrations.id }).from(organizationIntegrations)
    .where(and(
      eq(organizationIntegrations.organizationId, orgId),
      eq(organizationIntegrations.provider, FORMER_STRIPE_CONNECT),
      sql`${organizationIntegrations.credentials}->>'stripeConnectAccountId' = ${accountId}`,
    ))
    .limit(1);
  if (known) return;
  await tx.insert(organizationIntegrations).values({
    organizationId: orgId,
    provider: FORMER_STRIPE_CONNECT,
    isEnabled: false,
    credentials: { stripeConnectAccountId: accountId },
  });
}

export const integrationsRepo = {
  // Organization Integrations CRUD
  async getOrganizationIntegrations(this: DatabaseStorage, orgId: number): Promise<OrganizationIntegration[]> {
    return await db.select().from(organizationIntegrations)
      .where(and(eq(organizationIntegrations.organizationId, orgId), ne(organizationIntegrations.provider, FORMER_STRIPE_CONNECT)))
      .orderBy(organizationIntegrations.provider);
  },

  async getOrganizationIntegration(this: DatabaseStorage, orgId: number, provider: string): Promise<OrganizationIntegration | undefined> {
    const [integration] = await db.select().from(organizationIntegrations)
      .where(and(
        eq(organizationIntegrations.organizationId, orgId),
        eq(organizationIntegrations.provider, provider)
      ));
    return integration;
  },

  async upsertOrganizationIntegration(this: DatabaseStorage, data: InsertOrganizationIntegration): Promise<OrganizationIntegration> {
    const existing = await this.getOrganizationIntegration(data.organizationId, data.provider);

    if (existing) {
      const nextAccount = data.credentials ? stripeAccountOf({ credentials: data.credentials }) : null;
      if (data.provider === STRIPE_CONNECT && nextAccount) {
        return await db.transaction(async (tx) => {
          for (const row of await lockStripeConnectRows(tx, data.organizationId)) {
            const account = stripeAccountOf(row);
            if (account && account !== nextAccount) await rememberFormerStripeAccount(tx, data.organizationId, account);
          }
          const [updated] = await tx.update(organizationIntegrations)
            .set({ ...omitProtectedFields(data), updatedAt: clock.now() })
            .where(and(eq(organizationIntegrations.id, existing.id), eq(organizationIntegrations.organizationId, data.organizationId)))
            .returning();
          return updated;
        });
      }
      const [updated] = await db.update(organizationIntegrations)
        .set({
          ...omitProtectedFields(data),
          updatedAt: clock.now(),
        })
        .where(and(eq(organizationIntegrations.id, existing.id), eq(organizationIntegrations.organizationId, data.organizationId)))
        .returning();
      return updated;
    } else {
      const [created] = await db.insert(organizationIntegrations).values(data).returning();
      return created;
    }
  },

  async deleteOrganizationIntegration(this: DatabaseStorage, orgId: number, provider: string): Promise<void> {
    if (provider === STRIPE_CONNECT) {
      await db.transaction(async (tx) => {
        for (const row of await lockStripeConnectRows(tx, orgId)) {
          const account = stripeAccountOf(row);
          if (account) await rememberFormerStripeAccount(tx, orgId, account);
        }
        await tx.delete(organizationIntegrations)
          .where(and(eq(organizationIntegrations.organizationId, orgId), eq(organizationIntegrations.provider, provider)));
      });
      return;
    }
    await db.delete(organizationIntegrations)
      .where(and(
        eq(organizationIntegrations.organizationId, orgId),
        eq(organizationIntegrations.provider, provider)
      ));
  },

  /**
   * Every Stripe account this organization has itself had connected: the one
   * connected now first, then former ones, newest first. For recognising and
   * reading money already on its way; a new charge uses only the first, through
   * `resolveOrgCardProcessor`.
   */
  async getStripeAccountsEverConnected(this: DatabaseStorage, orgId: number): Promise<string[]> {
    const rows = await db.select().from(organizationIntegrations)
      .where(and(
        eq(organizationIntegrations.organizationId, orgId),
        inArray(organizationIntegrations.provider, [STRIPE_CONNECT, FORMER_STRIPE_CONNECT]),
      ))
      .orderBy(desc(organizationIntegrations.id));
    const ids = [...rows.filter((r) => r.provider === STRIPE_CONNECT), ...rows.filter((r) => r.provider !== STRIPE_CONNECT)]
      .map(stripeAccountOf)
      .filter((id): id is string => id !== null);
    return [...new Set(ids)];
  },

  /**
   * Every organization that has, or had, this Stripe account connected. An
   * account can pass from one to another, so a caller must still match the
   * record it is after inside ONE of them, never take the first.
   */
  async findOrgIdsThatConnectedStripeAccount(this: DatabaseStorage, accountId: string): Promise<number[]> {
    const rows = await unscopedForPlatformOps("Stripe Connect event: which organizations have had this account connected")
      .selectDistinct({ organizationId: organizationIntegrations.organizationId })
      .from(organizationIntegrations)
      .where(and(
        inArray(organizationIntegrations.provider, [STRIPE_CONNECT, FORMER_STRIPE_CONNECT]),
        sql`${organizationIntegrations.credentials}->>'stripeConnectAccountId' = ${accountId}`,
      ));
    return rows.map((r) => r.organizationId);
  },

  async findOrganizationIntegrationByCredential(
    this: DatabaseStorage,
    provider: string,
    credentialKey: string,
    credentialValue: string
  ): Promise<OrganizationIntegration | undefined> {
    const integrations = await db.select().from(organizationIntegrations)
      .where(eq(organizationIntegrations.provider, provider));

    return integrations.find(integration => {
      const credentials = integration.credentials as Record<string, unknown> | null;
      return credentials && credentials[credentialKey] === credentialValue;
    });
  },

  async updateIntegrationValidation(this: DatabaseStorage, orgId: number, provider: string, validatedAt: Date | null, error: string | null): Promise<void> {
    await db.update(organizationIntegrations)
      .set({
        lastValidatedAt: validatedAt,
        validationError: error,
        updatedAt: clock.now(),
      })
      .where(and(
        eq(organizationIntegrations.organizationId, orgId),
        eq(organizationIntegrations.provider, provider)
      ));
  },

  // Verified Email Domains CRUD
  async getVerifiedEmailDomains(this: DatabaseStorage, orgId: number): Promise<VerifiedEmailDomain[]> {
    return await db.select().from(verifiedEmailDomains)
      .where(eq(verifiedEmailDomains.organizationId, orgId))
      .orderBy(desc(verifiedEmailDomains.isDefault), verifiedEmailDomains.domain);
  },

  // Tier 1F: org-scoped by construction.
  async getVerifiedEmailDomain(this: DatabaseStorage, organizationId: number, id: number): Promise<VerifiedEmailDomain | undefined> {
    return await forOrg(organizationId).findById(verifiedEmailDomains, id);
  },

  async createVerifiedEmailDomain(this: DatabaseStorage, data: InsertVerifiedEmailDomain): Promise<VerifiedEmailDomain> {
    const [domain] = await db.insert(verifiedEmailDomains).values(data).returning();
    return domain;
  },

  async updateVerifiedEmailDomain(this: DatabaseStorage, id: number, data: Partial<InsertVerifiedEmailDomain>, organizationId?: number): Promise<VerifiedEmailDomain> {
    const conditions = [eq(verifiedEmailDomains.id, id)];
    if (organizationId) conditions.push(eq(verifiedEmailDomains.organizationId, organizationId));
    const [domain] = await db.update(verifiedEmailDomains)
      .set({ ...omitProtectedFields(data), updatedAt: clock.now() })
      .where(and(...conditions))
      .returning();
    return domain;
  },

  async deleteVerifiedEmailDomain(this: DatabaseStorage, id: number, organizationId?: number): Promise<void> {
    const conditions = [eq(verifiedEmailDomains.id, id)];
    if (organizationId) conditions.push(eq(verifiedEmailDomains.organizationId, organizationId));
    await db.delete(verifiedEmailDomains).where(and(...conditions));
  },

  // Provisioned Phone Numbers CRUD
  async getProvisionedPhoneNumbers(this: DatabaseStorage, orgId: number): Promise<ProvisionedPhoneNumber[]> {
    return await db.select().from(provisionedPhoneNumbers)
      .where(eq(provisionedPhoneNumbers.organizationId, orgId))
      .orderBy(desc(provisionedPhoneNumbers.isDefault), provisionedPhoneNumbers.phoneNumber);
  },

  // Tier 1F: org-scoped by construction.
  async getProvisionedPhoneNumber(this: DatabaseStorage, organizationId: number, id: number): Promise<ProvisionedPhoneNumber | undefined> {
    return await forOrg(organizationId).findById(provisionedPhoneNumbers, id);
  },

  async createProvisionedPhoneNumber(this: DatabaseStorage, data: InsertProvisionedPhoneNumber): Promise<ProvisionedPhoneNumber> {
    // One active row per number, even when the same form is saved twice at once.
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`phone_number:${data.organizationId}:${data.phoneNumber}`}))`);
      const [listed] = await tx.select().from(provisionedPhoneNumbers)
        .where(and(eq(provisionedPhoneNumbers.organizationId, data.organizationId), eq(provisionedPhoneNumbers.phoneNumber, data.phoneNumber), eq(provisionedPhoneNumbers.status, "active")))
        .limit(1);
      if (listed) {
        // Bought again after it was given up in Twilio, it has a new record there.
        const [known] = await tx.update(provisionedPhoneNumbers)
          .set({ twilioSid: data.twilioSid ?? listed.twilioSid, updatedAt: clock.now() })
          .where(and(eq(provisionedPhoneNumbers.id, listed.id), eq(provisionedPhoneNumbers.organizationId, data.organizationId)))
          .returning();
        return known;
      }
      const [phone] = await tx.insert(provisionedPhoneNumbers).values(data).returning();
      return phone;
    });
  },

  async updateProvisionedPhoneNumber(this: DatabaseStorage, id: number, data: Partial<InsertProvisionedPhoneNumber>, organizationId?: number): Promise<ProvisionedPhoneNumber> {
    const conditions = [eq(provisionedPhoneNumbers.id, id)];
    if (organizationId) conditions.push(eq(provisionedPhoneNumbers.organizationId, organizationId));
    const [phone] = await db.update(provisionedPhoneNumbers)
      .set({ ...omitProtectedFields(data), updatedAt: clock.now() })
      .where(and(...conditions))
      .returning();
    return phone;
  },

  async deleteProvisionedPhoneNumber(this: DatabaseStorage, id: number, organizationId?: number): Promise<void> {
    const conditions = [eq(provisionedPhoneNumbers.id, id)];
    if (organizationId) conditions.push(eq(provisionedPhoneNumbers.organizationId, organizationId));
    await db.delete(provisionedPhoneNumbers).where(and(...conditions));
  },
};

export type IntegrationsRepo = typeof integrationsRepo;
