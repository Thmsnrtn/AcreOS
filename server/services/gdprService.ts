/**
 * T174 — GDPR Data Service
 *
 * Handles GDPR/CCPA data requests:
 * - Data export: delegated to the declared DSAR domain registry
 *   (shared/privacy/dsarDomains.ts) via privacy/dsarExporters.ts
 *   buildSubjectExport — for user AND lead subjects (PKG-1 §4)
 * - Data deletion: permanently delete all personal data for a user
 * - Anonymization: replace personal data with hashed/anonymized values
 *
 * Deletion follows a defined order to respect foreign keys:
 * 1. Agent events (logs)
 * 2. Activity logs
 * 3. Support tickets
 * 4. Team messages
 * 5. Notes (seller-financed notes are retained for legal compliance)
 * 6. Leads (with anonymization option to keep business records)
 * 7. User sessions
 * 8. User account
 */

import { db } from "../db";
import {
  users,
  leads,
  aiConversations,
  teamMessages,
  memberCauseSelections,
  supportTickets,
  notes,
  teamMembers,
  pushSubscriptions,
  organizations,
  tenants,
  tenantScreenings,
} from "@shared/schema";
import { eq, and, inArray } from "drizzle-orm";
import crypto from "crypto";
import { getActiveHoldsForOrg, assertNotUnderLegalHold, LegalHoldViolationError } from "./legalHold";
import { clock } from "../utils/clock";
import { liveOrgBilling, OrgErasureBillingError } from "./orgErasureBilling";
import { DSAR_DOMAINS, DSAR_UNDECIDED_NAMED_TO_USER, type DsarSubjectKind } from "@shared/privacy/dsarDomains";
// Type-only: the gate is the only producer of a DsarSubject for the founder
// routes, so erasure cannot be reached around it.
import type { DsarSubject } from "./privacy/dsarActionGate";
import { buildSubjectExport, type DsarSubjectExport } from "./privacy/dsarExporters";
import {
  tenantDepositRows,
  tenantLeaseRows,
  tenantLedgerRows,
  tenantPropertyConditionRows,
  tenantScreeningRows,
} from "./privacy/tenantSubjectRecords";
import { screeningRetainedUntil, tenantMirrorRetainedUntil, tenantScreeningRetentionDays } from "@shared/privacy/tenantScreeningRetention";

/**
 * Safety limit per export domain. privacy/dsarExporters.ts holds a
 * module-private mirror of this value (it enforces the cap); keep the two equal.
 */
export const MAX_EXPORT_RECORDS = 100_000;

/**
 * The refusal past the cap (413 via Errors.internal's name mapping). Lives in
 * privacy/dsarExporters.ts — the module that enforces it — and is re-exported
 * here so existing imports keep one class and there is no import cycle.
 */
export { ExportTooLargeError } from "./privacy/dsarExporters";

type DeletionReport = {
  userId: string;
  deletedAt: string;
  itemsDeleted: {
    agentEvents: number;
    teamMessages: number;
    supportTickets: number;
    tasks: number;
    sessions: number;
    aiMemory: number;
    aiConversations: number;
    pushSubscriptions: number;
    causeSelections: number;
  };
  leadsAnonymized: number;
  userAnonymized: boolean;
};

/** What `eraseLeadSubject` changed on the lead row (PKG-1 §3). */
export type LeadErasureReport = {
  organizationId: number;
  leadId: number;
  erasedAt: string;
  /** Lead columns overwritten with a placeholder / null / doNotContact=true. */
  fieldsAnonymized: string[];
  /** Lead rows updated — 1 on success. */
  leadsAnonymized: number;
};

/**
 * A DSAR erasure refused BY NAME (PKG-1 §3). The route maps it to 422 with
 * `details.reason === reason`; nothing has been written when it is thrown.
 */
export class DsarErasureRefusedError extends Error {
  constructor(
    public readonly reason:
      | "SUBJECT_ALREADY_ERASED"
      | "RETENTION_REQUIRED_LOAN_RECORDS"
      | "RETENTION_REQUIRED_SCREENING_RECORDS"
      | "OWNS_ORG_WITH_LIVE_BILLING"
      | "OWNED_ORG_BILLING_UNCONFIRMED",
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "DsarErasureRefusedError";
  }
}

/**
 * Resolve a user subject for the registry export: the account row plus the
 * organizations the user is a member of (teamMembers).
 */
async function resolveUserSubject(userId: string): Promise<Extract<DsarSubject, { kind: "user" }>> {
  const [user] = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new Error(`User ${userId} not found`);
  const memberships = await db
    .select({ organizationId: teamMembers.organizationId })
    .from(teamMembers)
    .where(eq(teamMembers.userId, userId));
  return {
    kind: "user",
    userId: user.id,
    email: user.email ?? "",
    organizationIds: Array.from(new Set(memberships.map((m) => m.organizationId))),
  };
}

/**
 * Export all personal data for a user (GDPR Article 15 — Right of Access).
 *
 * PKG-1 §4: delegates to the declared registry. The old inline fan-out is
 * gone — including the hard-coded empty `properties` (now an explicit
 * `properties_user` exclusion: no column links a property to a user) and the
 * assigned leads/deals/tasks reads (now the `assigned_records` exclusion:
 * third parties' data and the org's own records).
 *
 * NOT identity-gated: the founder DSAR routes call gateDsarAction and
 * buildSubjectExport directly. Callers of this function own the
 * authorization decision.
 */
export async function exportUserData(userId: string): Promise<DsarSubjectExport> {
  return buildSubjectExport(await resolveUserSubject(userId));
}

/** The organizations this user owns, with what identifies each one to Stripe. */
async function ownedOrganizations(userId: string) {
  return db
    .select({
      orgId: organizations.id,
      stripeCustomerId: organizations.stripeCustomerId,
      stripeSubscriptionId: organizations.stripeSubscriptionId,
    })
    .from(organizations)
    .where(eq(organizations.ownerId, userId));
}

/**
 * An owner erased while their organization's subscription is live would keep
 * being charged with no account to sign in to and cancel from. Ruling 17
 * settles that for erasing an ORGANIZATION; erasing its owner is a different
 * request (the organization may have other members), so this does not cancel
 * anything. It refuses, writing nothing, and says what to do first. Not being
 * able to read Stripe refuses too.
 */
async function assertOwnsNoLiveBilling(owned: Awaited<ReturnType<typeof ownedOrganizations>>): Promise<void> {
  const live: Array<{ organizationId: number; subscriptionIds: string[] }> = [];
  for (const org of owned) {
    try {
      const subscriptionIds = await liveOrgBilling(org);
      if (subscriptionIds.length > 0) live.push({ organizationId: org.orgId, subscriptionIds });
    } catch (err) {
      if (!(err instanceof OrgErasureBillingError)) throw err;
      throw new DsarErasureRefusedError(
        "OWNED_ORG_BILLING_UNCONFIRMED",
        `This person owns organization #${org.orgId}, and Stripe could not confirm that its subscription has ended, so erasing them could leave it billing with nobody able to cancel. Nothing was changed. Try again when Stripe is reachable, or erase the organization first.`,
        { organizationId: org.orgId, billingReason: err.reason },
      );
    }
  }
  if (live.length > 0) {
    throw new DsarErasureRefusedError(
      "OWNS_ORG_WITH_LIVE_BILLING",
      `This person owns ${live.map((o) => `organization #${o.organizationId}`).join(", ")} with a live RangeMeridian subscription, which would keep charging with nobody able to cancel it. Nothing was changed. First erase the organization (that cancels its subscription), transfer it to another owner, or cancel the subscription in Stripe, effective immediately. Then run this erasure again.`,
      { organizations: live },
    );
  }
}

/**
 * Anonymize a user's personal data (GDPR Article 17 — Right to Erasure).
 * Soft-deletion: replaces PII with hashed/placeholder values.
 * Business records (deals, notes with legal significance) are retained.
 */
// Module-private: the only production caller is eraseDsarSubject (PKG-1), which the DSAR gate feeds.
async function anonymizeUser(userId: string): Promise<DeletionReport> {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw new Error(`User ${userId} not found`);

  // Phase 3 Week 11 (FRCP 37(e)): GDPR erasure must NOT proceed when the
  // user belongs to an org under an active legal hold. The 30-day GDPR
  // response window contemplates exactly this kind of "lawful obligation
  // overrides erasure" carve-out (Art. 17(3)(b/e)). Operators must release
  // the hold (or carve out the user via scoped erasure outside the
  // automated pipeline) before this path can run.
  //
  // PKG-1 C-5: the error names the FIRST REAL active hold (id, caseRef,
  // scope) so the 423 tells the operator which case blocks it — it used to
  // carry a fabricated `{ id: "(see legal_holds)", caseRef: "active" }`.
  // Strictness is unchanged: ANY active hold in ANY member org blocks.
  const memberships = await db
    .select({ orgId: teamMembers.organizationId })
    .from(teamMembers)
    .where(eq(teamMembers.userId, userId));
  for (const { orgId } of memberships) {
    const [hold] = await getActiveHoldsForOrg(orgId);
    if (hold) {
      throw new LegalHoldViolationError(orgId, "user", userId, {
        id: hold.id,
        caseRef: hold.caseRef,
        scope: hold.scope,
      });
    }
  }

  await assertOwnsNoLiveBilling(await ownedOrganizations(userId));

  const hash = crypto.createHash("sha256").update(String(userId)).digest("hex").substring(0, 8);
  const anonEmail = `deleted-user-${hash}@gdpr-deleted.invalid`;
  const anonName = `[Deleted User ${hash}]`;

  // 1. Delete agent events (logs)
  // TODO(tsc): agent_events has no userId column (events are org-scoped, with
  // any agent identity living in payload), so they cannot be deleted per-user.
  const deletedEvents: { id: number }[] = [];

  // 2. Delete team messages
  const deletedMessages = await db.delete(teamMessages).where(eq(teamMessages.senderId, userId)).returning({ id: teamMessages.id });

  // 3. Delete support tickets
  const deletedTickets = await db.delete(supportTickets).where(eq(supportTickets.userId, userId)).returning({ id: supportTickets.id });

  // 4. REMOVED (PKG-1 C-5): this step deleted every task assigned to the
  // user. Tasks are the organization's own business records, not the
  // subject's personal data — once the membership (step 6a) and users row
  // (step 7) are anonymized a teamMembers.id reference identifies no one. The count stays in the
  // report shape, truthfully zero.
  const deletedTasks: { id: number }[] = [];

  // 5. Sessions: the `sessions` table was dropped 2026-08-01 (founder ruling —
  // Clerk JWT auth, no session store, zero rows ever written; even here it was
  // imported but never queried because its integer userId could not match the
  // UUID users.id). Auth-session revocation is Clerk's job, not a table purge.
  // The count stays in the erasure report shape, truthfully zero.
  const deletedSessions: { id: number }[] = [];

  // 5a. Task #48: Delete AI conversation history and org-scoped agent memory
  // aiConversations are user-scoped; agentMemory is org-scoped (deleted if user owns the org)
  const deletedAiMemory: { id: number }[] = []; // agentMemory is org-scoped, not user-scoped
  // Org-level agentMemory (and every other org-scoped table) is purged by
  // server/services/orgDeletion.ts deleteOrganization(orgId) — implemented
  // 2026-07-04; this comment referenced it for months before it existed.

  const deletedAiConversations = await db.delete(aiConversations)
    .where(eq(aiConversations.userId, String(userId)))
    .returning({ id: aiConversations.id })
    .catch(() => [] as { id: number }[]);

  // 5b. Delete web-push subscriptions (DSAR domain push_subscriptions,
  // erasure: delete). The rows are the subject's own device endpoints plus
  // their push key material; no other subject's row shares the user_id.
  const deletedPushSubscriptions = await db.delete(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, userId))
    .returning({ id: pushSubscriptions.id });

  // 5c. Delete the member's cause selections (DSAR domain
  // member_cause_selections, erasure: delete). Only the member's own rows;
  // the aggregate snapshot/allocation/money tables carry no member id and are
  // untouched.
  const deletedCauseSelections = await db.delete(memberCauseSelections)
    .where(eq(memberCauseSelections.memberUserId, userId))
    .returning({ id: memberCauseSelections.id });

  // 6. REMOVED (PKG-1 C-5): this step anonymized every lead ASSIGNED to the
  // user. Those leads are third parties' personal data and the org's
  // records — the org is their controller, not this user — and they include
  // borrower leads that 1099-INT/1098 read (bookkeeping.ts, form1098Batch.ts),
  // so erasing a team member silently rewrote tax-form recipients
  // (DEFECT-0101 fence). A lead is erased only as its OWN DSAR subject, via
  // eraseLeadSubject. `leadsAnonymized` stays in the report, truthfully zero.
  const leadsAnonymized = 0;

  // 6a. The person's memberships carry their own copy of the name and email
  // (DSAR domain team_memberships, erasure: anonymize). The row stays: it is
  // the organization's record of who had access, and tasks and leads point at it.
  const memberOf = await db.select({ orgId: teamMembers.organizationId }).from(teamMembers).where(eq(teamMembers.userId, userId));
  for (const orgId of new Set(memberOf.map((m) => m.orgId))) {
    await db
      .update(teamMembers)
      .set({ displayName: null, email: null })
      .where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.userId, userId)));
  }

  // 7. Anonymize user account. This MUST stay LAST: the anonymized email is
  // the idempotency marker isUserDeleted() reads. A crash before this line
  // leaves the subject NOT erased, so a retry is allowed rather than locked
  // out. There is deliberately no transaction — the ordering is the guarantee.
  await db.update(users).set({
    email: anonEmail,
    firstName: anonName,
    lastName: "",
    profileImageUrl: null,
  }).where(eq(users.id, userId));

  return {
    userId,
    deletedAt: clock.now().toISOString(),
    itemsDeleted: {
      agentEvents: deletedEvents.length,
      teamMessages: deletedMessages.length,
      supportTickets: deletedTickets.length,
      tasks: deletedTasks.length,
      sessions: deletedSessions.length,
      aiMemory: deletedAiMemory.length,
      aiConversations: deletedAiConversations.length,
      pushSubscriptions: deletedPushSubscriptions.length,
      causeSelections: deletedCauseSelections.length,
    },
    leadsAnonymized,
    userAnonymized: true,
  };
}

/** Lead columns erasure overwrites — the one field set (PKG-1 §3 lead step 3). */
const LEAD_ERASURE_FIELDS = [
  "firstName",
  "lastName",
  "email",
  "phone",
  "notes",
  "address",
  "city",
  "zip",
  "doNotContact",
  "taxId",
  "taxIdType",
] as const;

/**
 * Anonymize a lead's contact fields — the identity anchor (PKG-1 §3). The
 * field set and the `deleted-${id}@gdpr-deleted.invalid` marker are the ones
 * the old anonymizeUser step 6 used, extended with the address fields and
 * doNotContact = true.
 *
 * Deviation from design §3 (code facts): `leads` has NO mailingAddress /
 * mailingCity / mailingZip columns (shared/schema.ts leads table), so only
 * address / city / zip are nulled — all three are nullable. `state`,
 * `propertyAddress` and the parcel fields describe the parcel, not the
 * person, and are left as the org's record. firstName/lastName are NOT NULL,
 * hence placeholders. `taxId` / `taxIdType` are cleared: a borrower of record is
 * refused before this runs, but a person who was once a loan's borrower and is
 * no longer on one can still have a tax id here (recorded from Tax readiness),
 * and nothing requires keeping it. `deletedAt` is never set — soft-deleting would hide the lead
 * from the org's own records and is a separate decision.
 *
 * Carries its own org scope: the update is filtered by `organizationId` as
 * well as `leadId`.
 */
async function anonymizeLeadContactFields(organizationId: number, leadId: number): Promise<number> {
  const updated = await db.update(leads).set({
    firstName: "[Deleted]",
    lastName: "[User]",
    email: `deleted-${leadId}@gdpr-deleted.invalid`,
    phone: null,
    notes: null,
    address: null,
    city: null,
    zip: null,
    doNotContact: true,
    taxId: null,
    taxIdType: null,
  }).where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId))).returning({ id: leads.id });
  return updated.length;
}

/** A lead is erased when its email carries the per-id erasure marker. */
export function isLeadErased(lead: { id: number; email: string | null }): boolean {
  return lead.email === `deleted-${lead.id}@gdpr-deleted.invalid`;
}

/**
 * Erase an account-less lead subject in ONE organization (PKG-1 §3).
 *
 * Order — every refusal happens before the first write:
 *   1. legal hold (org_wide or lead_specific) → LegalHoldViolationError naming the hold;
 *   2. borrower on ANY note in the org, any status → RETENTION_REQUIRED_LOAN_RECORDS (S-1);
 *   3. already erased → SUBJECT_ALREADY_ERASED;
 *   4. anonymize the contact fields.
 */
async function eraseLeadSubject(organizationId: number, leadId: number): Promise<LeadErasureReport> {
  await assertNotUnderLegalHold(organizationId, "lead", leadId);

  const borrowerNotes = await db
    .select({ id: notes.id })
    .from(notes)
    .where(and(eq(notes.borrowerId, leadId), eq(notes.organizationId, organizationId)));
  if (borrowerNotes.length > 0) {
    const noteIds = borrowerNotes.map((n) => n.id);
    throw new DsarErasureRefusedError(
      "RETENTION_REQUIRED_LOAN_RECORDS",
      `This person is the borrower on note(s) ${noteIds.map((id) => `#${id}`).join(", ")} — loan, 1099-INT and 1098 records require their identity to be retained (GDPR Art. 17(3)(b)). Erasure is refused; the export is available. Borrower-erasure refusal decided — ruling S-1 stands (Tap #5, decided 2026-11-10).`,
      { noteIds },
    );
  }

  const [lead] = await db
    .select({ id: leads.id, email: leads.email })
    .from(leads)
    .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)));
  if (!lead) throw new Error(`Lead ${leadId} not found in organization ${organizationId}`);
  if (isLeadErased(lead)) {
    throw new DsarErasureRefusedError(
      "SUBJECT_ALREADY_ERASED",
      "This subject was already erased; nothing was changed.",
    );
  }

  const leadsAnonymized = await anonymizeLeadContactFields(organizationId, leadId);

  return {
    organizationId,
    leadId,
    erasedAt: clock.now().toISOString(),
    fieldsAnonymized: [...LEAD_ERASURE_FIELDS],
    leadsAnonymized,
  };
}

/** A tenant is erased when its email carries the per-id tenant erasure marker. */
export function isTenantErased(tenant: { id: string; email: string | null }): boolean {
  return tenant.email === `deleted-tenant-${tenant.id}@gdpr-deleted.invalid`;
}

/** Tenant columns erasure overwrites: identity, contact and the screening mirror. */
const TENANT_ERASURE_FIELDS = [
  "firstName",
  "lastName",
  "companyName",
  "email",
  "phone",
  "smsConsent",
  "smsConsentAt",
  "dateOfBirth",
  "governmentIdLast4",
  "screeningCompletedAt",
  "screeningCreditScore",
  "screeningHasPriorEviction",
  "screeningHasCriminalRecord",
  "screeningIncomeMonthlyCents",
  "screeningCriteriaMet",
  "notes",
] as const;

/** What `eraseTenantSubject` did. Retained rows are named by id, per table. */
export type TenantErasureReport = {
  organizationId: number;
  tenantId: string;
  erasedAt: string;
  fieldsAnonymized: string[];
  tenantsAnonymized: number;
  screeningsDeleted: number;
  retainedRecords: Record<string, string[]>;
};

/**
 * Erase a rental tenant subject in ONE organization (Cure 3; founder rulings
 * 2026-12-21, desk comment 7912382250).
 *
 * Order — every refusal happens before the first write:
 *   1. org-wide legal hold → LegalHoldViolationError naming the hold;
 *   2. already erased → SUBJECT_ALREADY_ERASED;
 *   3. any screening still inside its retention window (2 years from the
 *      decision, configurable — shared/privacy/tenantScreeningRetention.ts)
 *      → RETENTION_REQUIRED_SCREENING_RECORDS naming the screenings and the
 *      date erasure opens. A screening result on the tenant row itself is
 *      held the same way (tenantRowScreeningHeld). Nothing has to be lifted: once the last window
 *      lapses the same request succeeds (ruling 3);
 *   4. anonymize the tenant row, delete the lapsed screenings, and keep the
 *      lease, rent ledger, deposit and property-condition rows, naming each
 *      kept row by id (TENANT_LEDGER_RETAIN in shared/privacy/dsarDomains.ts).
 *
 * The write is one transaction: an anonymized tenant never coexists with
 * screenings that erasure meant to delete.
 */
async function eraseTenantSubject(subject: Extract<DsarSubject, { kind: "tenant" }>): Promise<TenantErasureReport> {
  const { organizationId, tenantId } = subject;
  await assertNotUnderLegalHold(organizationId, "tenant", tenantId);

  // The whole row: its screening result (the mirror columns) is held by the
  // same retention window as the screening rows.
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(and(eq(tenants.id, tenantId), eq(tenants.organizationId, organizationId)));
  if (!tenant) throw new Error(`Tenant ${tenantId} not found in organization ${organizationId}`);
  if (isTenantErased(tenant)) {
    throw new DsarErasureRefusedError("SUBJECT_ALREADY_ERASED", "This subject was already erased; nothing was changed.");
  }

  const [org] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  const days = tenantScreeningRetentionDays(org?.settings);
  const now = clock.now();
  const screenings = await tenantScreeningRows(subject);
  const held = screenings
    .map((r) => ({ id: r.id, until: screeningRetainedUntil(r, days) }))
    .filter((r) => r.until.getTime() > now.getTime());
  // A screening result written onto the tenant row with no screening row
  // behind it (POST /api/tenants) is held the same way.
  const mirrorUntil = tenantMirrorRetainedUntil(tenant, days);
  const mirrorHeld = mirrorUntil !== null && mirrorUntil.getTime() > now.getTime();
  if (held.length > 0 || mirrorHeld) {
    const untils = held.map((h) => h.until.getTime());
    if (mirrorHeld) untils.push(mirrorUntil.getTime());
    const opensAt = new Date(Math.max(...untils));
    throw new DsarErasureRefusedError(
      "RETENTION_REQUIRED_SCREENING_RECORDS",
      `This applicant's screening record(s) must be kept for ${days} days from the screening decision (FCRA record retention). Erasure is refused until ${opensAt.toISOString().slice(0, 10)}, when it opens on its own; the export is available now.`,
      { screeningIds: held.map((h) => h.id), tenantRowScreeningHeld: mirrorHeld, retentionDays: days, opensAt: opensAt.toISOString() },
    );
  }

  const { leaseTenantRows, leaseRows } = await tenantLeaseRows(subject);
  const { chargeRows, paymentRows } = await tenantLedgerRows(subject);
  const deposits = await tenantDepositRows(subject);
  const { ticketRows, inspectionRows } = await tenantPropertyConditionRows(subject);
  const retainedRecords: Record<string, string[]> = {
    lease_tenants: leaseTenantRows.map((r) => r.id),
    rental_leases: leaseRows.map((r) => r.id),
    rent_charges: chargeRows.map((r) => r.id),
    rent_payments: paymentRows.map((r) => r.id),
    security_deposits: deposits.map((r) => r.id),
    maintenance_tickets: ticketRows.map((r) => r.id),
    move_inspections: inspectionRows.map((r) => r.id),
  };

  const screeningIds = screenings.map((r) => r.id);
  const { tenantsAnonymized, screeningsDeleted } = await db.transaction(async (tx) => {
    const updated = await tx
      .update(tenants)
      .set({
        firstName: "[Deleted]",
        lastName: "[Tenant]",
        companyName: null,
        email: `deleted-tenant-${tenantId}@gdpr-deleted.invalid`,
        phone: null,
        smsConsent: false,
        smsConsentAt: null,
        dateOfBirth: null,
        governmentIdLast4: null,
        screeningCompletedAt: null,
        screeningCreditScore: null,
        screeningHasPriorEviction: null,
        screeningHasCriminalRecord: null,
        screeningIncomeMonthlyCents: null,
        screeningCriteriaMet: null,
        notes: null,
        updatedAt: now,
      })
      .where(and(eq(tenants.id, tenantId), eq(tenants.organizationId, organizationId)))
      .returning({ id: tenants.id });
    const deleted =
      screeningIds.length === 0
        ? []
        : await tx
            .delete(tenantScreenings)
            .where(and(eq(tenantScreenings.organizationId, organizationId), inArray(tenantScreenings.id, screeningIds)))
            .returning({ id: tenantScreenings.id });
    return { tenantsAnonymized: updated.length, screeningsDeleted: deleted.length };
  });

  return {
    organizationId,
    tenantId,
    erasedAt: now.toISOString(),
    fieldsAnonymized: [...TENANT_ERASURE_FIELDS],
    tenantsAnonymized,
    screeningsDeleted,
    retainedRecords,
  };
}

/**
 * Erase one tenant subject: the tenant half of `eraseDsarSubject`, and the
 * path DELETE /api/tenants/:id takes (founder ruling 14). Same refusals,
 * same writes, same retained domains, whichever door asked.
 */
export async function eraseTenant(subject: Extract<DsarSubject, { kind: "tenant" }>): Promise<{
  report: TenantErasureReport;
  retained: Array<{ domain: string; reason: string }>;
}> {
  const report = await eraseTenantSubject(subject);
  return { report, retained: retainedDomainsFor("tenant") };
}

/** What erasure keeps for a subject kind, and why — derived from the registry, never hand-written. */
function retainedDomainsFor(kind: DsarSubjectKind): Array<{ domain: string; reason: string }> {
  const retained: Array<{ domain: string; reason: string }> = [];
  for (const d of DSAR_DOMAINS) {
    if (d.decision === "export" && d.subjectKind === kind && (d.erasure.action === "retain" || d.erasure.reason)) {
      retained.push({ domain: d.domain, reason: d.erasure.reason ?? "" });
    }
  }
  if (kind === "user") {
    for (const { domain, reason } of DSAR_UNDECIDED_NAMED_TO_USER) retained.push({ domain, reason });
  }
  return retained;
}

/**
 * Execute a DSAR erasure for a gated subject (PKG-1 §3). Takes a DsarSubject,
 * which only gateDsarAction produces, so this cannot be reached around the
 * verification gate.
 *
 * Idempotency is proved by the SUBJECT'S OWN state (not the DSAR record), and
 * is checked first: an already-erased subject is refused by name.
 */
export async function eraseDsarSubject(subject: DsarSubject): Promise<{
  report: DeletionReport | LeadErasureReport | TenantErasureReport;
  retained: Array<{ domain: string; reason: string }>;
  operatorFollowUps: string[];
}> {
  if (subject.kind === "user") {
    if (await isUserDeleted(subject.userId)) {
      throw new DsarErasureRefusedError(
        "SUBJECT_ALREADY_ERASED",
        "This subject was already erased; nothing was changed.",
      );
    }
    const report = await anonymizeUser(subject.userId);
    const keptCustomers = (await ownedOrganizations(subject.userId)).filter((o) => o.stripeCustomerId);
    return {
      report,
      retained: retainedDomainsFor("user"),
      // S-3: the Clerk identity is an external system; this action makes no
      // external call. The founder deletes it out-of-band.
      operatorFollowUps: [
        `Delete the Clerk identity for user ${subject.userId} out-of-band — this erasure anonymized the RangeMeridian users row only; the Clerk user was not deleted (S-3).`,
        ...keptCustomers.map(
          (o) => `Organization #${o.orgId}, which this person owned, still has Stripe customer ${o.stripeCustomerId}; it holds a billing name, email and payment method. Remove them in Stripe if they are this person's.`,
        ),
      ],
    };
  }

  if (subject.kind === "tenant") {
    const { report, retained } = await eraseTenant(subject);
    return { report, retained, operatorFollowUps: [] };
  }

  const [lead] = await db
    .select({ id: leads.id, email: leads.email })
    .from(leads)
    .where(and(eq(leads.id, subject.leadId), eq(leads.organizationId, subject.organizationId)));
  if (!lead) throw new Error(`Lead ${subject.leadId} not found in organization ${subject.organizationId}`);
  if (isLeadErased(lead)) {
    throw new DsarErasureRefusedError(
      "SUBJECT_ALREADY_ERASED",
      "This subject was already erased; nothing was changed.",
    );
  }
  const report = await eraseLeadSubject(subject.organizationId, subject.leadId);
  return {
    report,
    retained: retainedDomainsFor("lead"),
    operatorFollowUps: [],
  };
}

/**
 * Check if a user has an active GDPR deletion request.
 * Returns true if the user's email matches the deletion pattern.
 */
export async function isUserDeleted(userId: string): Promise<boolean> {
  const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
  if (!user?.email) return false;
  return user.email.endsWith("@gdpr-deleted.invalid");
}
