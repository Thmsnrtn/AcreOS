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
  if (known) {
    // The same account, disconnected again. `updated_at` says when that was,
    // by the database's clock, like the alerts it is compared with.
    await tx.update(organizationIntegrations)
      .set({ updatedAt: sql`now()` })
      .where(and(eq(organizationIntegrations.id, known.id), eq(organizationIntegrations.organizationId, orgId)));
    return;
  }
  await tx.insert(organizationIntegrations).values({
    organizationId: orgId,
    provider: FORMER_STRIPE_CONNECT,
    isEnabled: false,
    credentials: { stripeConnectAccountId: accountId },
  });
}

/** One Stripe connection is made or changed at a time for an organization, so two clicks can't leave two rows. */
async function lockStripeConnection(tx: IntegrationsTx, orgId: number): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe_connect_org:${orgId}`}))`);
}

/** Connect `accountId`, once the caller holds the lock and knows no other account is connected. `row` is left over with no account in it. */
async function putStripeConnection(tx: IntegrationsTx, orgId: number, row: OrganizationIntegration | undefined, accountId: string): Promise<void> {
  // No fee percent in the settings: we take no cut of customer money (founder ruling 2026-07-29).
  const connection = {
    isEnabled: true,
    credentials: { stripeConnectAccountId: accountId },
    settings: { stripeConnectOnboardingComplete: false },
    lastValidatedAt: clock.now(),
  };
  if (!row) {
    await tx.insert(organizationIntegrations).values({ organizationId: orgId, provider: STRIPE_CONNECT, ...connection });
    return;
  }
  await tx.update(organizationIntegrations)
    .set({ ...connection, validationError: null, updatedAt: clock.now() })
    .where(and(eq(organizationIntegrations.id, row.id), eq(organizationIntegrations.organizationId, orgId)));
}

async function formerStripeAccountId(on: Pick<IntegrationsTx, "select">, orgId: number, formerId: number): Promise<string | null> {
  const [former] = await on.select().from(organizationIntegrations)
    .where(and(
      eq(organizationIntegrations.id, formerId),
      eq(organizationIntegrations.organizationId, orgId),
      eq(organizationIntegrations.provider, FORMER_STRIPE_CONNECT),
    ))
    .limit(1);
  return former ? stripeAccountOf(former) : null;
}

/** Another organization has this account connected now. */
async function stripeAccountConnectedElsewhere(on: Pick<IntegrationsTx, "select">, orgId: number, accountId: string): Promise<boolean> {
  const [other] = await on.select({ id: organizationIntegrations.id }).from(organizationIntegrations)
    .where(and(
      ne(organizationIntegrations.organizationId, orgId),
      eq(organizationIntegrations.provider, STRIPE_CONNECT),
      sql`${organizationIntegrations.credentials}->>'stripeConnectAccountId' = ${accountId}`,
    ))
    .limit(1);
  return other !== undefined;
}

/** A Stripe account the organization itself had connected, and can be offered back. */
interface FormerStripeAccount {
  /** Names the record to the browser. The account id is only ever read from here. */
  id: number;
  accountId: string;
  disconnectedAt: Date;
}

type StripeConnectionDetails = Partial<Pick<OrganizationIntegration, "settings" | "lastValidatedAt" | "validationError">>;

type ReconnectStripeOutcome =
  | "reconnected"
  /** It is the one connected now: a second click, or another tab. */
  | "already_connected"
  | "other_account_connected"
  | "connected_elsewhere"
  | "not_found";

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

    const nextAccount = data.credentials ? stripeAccountOf({ credentials: data.credentials }) : null;
    if (data.provider === STRIPE_CONNECT && nextAccount) {
      return await db.transaction(async (tx) => {
        await lockStripeConnection(tx, data.organizationId);
        const rows = await lockStripeConnectRows(tx, data.organizationId);
        // Connected by another click since the read above: change that row.
        const targetId = existing?.id ?? rows[0]?.id;
        if (targetId === undefined) {
          const [created] = await tx.insert(organizationIntegrations).values(data).returning();
          return created;
        }
        for (const row of rows) {
          const account = stripeAccountOf(row);
          if (row.id === targetId && account && account !== nextAccount) await rememberFormerStripeAccount(tx, data.organizationId, account);
        }
        const [updated] = await tx.update(organizationIntegrations)
          .set({ ...omitProtectedFields(data), updatedAt: clock.now() })
          .where(and(eq(organizationIntegrations.id, targetId), eq(organizationIntegrations.organizationId, data.organizationId)))
          .returning();
        return updated;
      });
    }

    if (existing) {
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

  /** The Stripe accounts this organization has disconnected, the last one first. One that is connected again is still among them. */
  async getFormerStripeAccounts(this: DatabaseStorage, orgId: number): Promise<FormerStripeAccount[]> {
    const rows = await db.select().from(organizationIntegrations)
      .where(and(eq(organizationIntegrations.organizationId, orgId), eq(organizationIntegrations.provider, FORMER_STRIPE_CONNECT)))
      .orderBy(desc(organizationIntegrations.updatedAt), desc(organizationIntegrations.id));
    return rows.flatMap((row) => {
      const accountId = stripeAccountOf(row);
      const disconnectedAt = row.updatedAt ?? row.createdAt;
      return accountId && disconnectedAt ? [{ id: row.id, accountId, disconnectedAt }] : [];
    });
  },

  /** The Stripe account one of this organization's own former records names. Connected again or not. */
  async getFormerStripeAccountId(this: DatabaseStorage, orgId: number, formerId: number): Promise<string | null> {
    return await formerStripeAccountId(db, orgId, formerId);
  },

  async isStripeAccountConnectedElsewhere(this: DatabaseStorage, orgId: number, accountId: string): Promise<boolean> {
    return await stripeAccountConnectedElsewhere(db, orgId, accountId);
  },

  /**
   * Connect an account just made at Stripe. Asking Stripe takes a while, so
   * another account may have been connected since: that one stays, and this
   * says false.
   */
  async connectNewStripeAccount(this: DatabaseStorage, orgId: number, accountId: string): Promise<boolean> {
    return await db.transaction(async (tx) => {
      await lockStripeConnection(tx, orgId);
      const rows = await lockStripeConnectRows(tx, orgId);
      const current = rows.map(stripeAccountOf).find((id) => id !== null);
      if (current) return current === accountId;
      await putStripeConnection(tx, orgId, rows[0], accountId);
      return true;
    });
  },

  /**
   * Save what Stripe says about the connected account. Never makes a
   * connection, and never touches another account's: when `accountId` was
   * disconnected or replaced while Stripe was being asked, nothing is saved and
   * this says false. `change` is given the settings as they are now.
   */
  async updateStripeConnection(
    this: DatabaseStorage,
    orgId: number,
    accountId: string,
    change: (settings: OrganizationIntegration["settings"]) => StripeConnectionDetails,
  ): Promise<boolean> {
    return await db.transaction(async (tx) => {
      const row = (await lockStripeConnectRows(tx, orgId)).find((r) => stripeAccountOf(r) === accountId);
      if (!row) return false;
      const { settings, lastValidatedAt, validationError } = change(row.settings);
      await tx.update(organizationIntegrations)
        .set({ settings, lastValidatedAt, validationError, updatedAt: clock.now() })
        .where(and(eq(organizationIntegrations.id, row.id), eq(organizationIntegrations.organizationId, orgId)));
      return true;
    });
  },

  /**
   * Connect a former account again. The account is read from this
   * organization's own record, never from the caller, and an account another
   * organization has now is refused: its events name the account, not an
   * organization, so two may not hold one.
   */
  async reconnectFormerStripeAccount(this: DatabaseStorage, orgId: number, formerId: number): Promise<ReconnectStripeOutcome> {
    return await db.transaction(async (tx) => {
      const accountId = await formerStripeAccountId(tx, orgId, formerId);
      if (!accountId) return "not_found";
      await lockStripeConnection(tx, orgId);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe_connect_account:${accountId}`}))`);
      const rows = await lockStripeConnectRows(tx, orgId);
      const current = rows.map(stripeAccountOf).find((id) => id !== null);
      if (current) return current === accountId ? "already_connected" : "other_account_connected";
      if (await stripeAccountConnectedElsewhere(tx, orgId, accountId)) return "connected_elsewhere";
      await putStripeConnection(tx, orgId, rows[0], accountId);
      return "reconnected";
    });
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
    const [phone] = await db.insert(provisionedPhoneNumbers).values(data).returning();
    return phone;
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
