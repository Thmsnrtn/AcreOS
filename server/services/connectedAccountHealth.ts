/**
 * Connected-account health — the customer's OWN connections, read from the
 * records that actually hold them.
 *
 * WHY. Support's `check_integration_health` answered a different question
 * from the one it was asked. For Stripe it checked AcreOS's platform key
 * (`process.env.STRIPE_SECRET_KEY`), which says nothing about the customer's
 * own Stripe Connect account. For Twilio it read `org.twilioAccountSid`, which
 * is not a column, so every customer was told "Missing API credentials" even
 * with their own Twilio number connected. Lob and Regrid counted AcreOS's
 * environment keys as the customer's. Mailboxes were not looked at at all.
 *
 * This reads, for one organization only:
 *   - Stripe Connect: the stored connected account and the charges flag the
 *     account.updated webhook / refresh writes (no live Stripe call here);
 *   - the customer's own keys (Twilio, Lob, Regrid, SendGrid): an active key in
 *     the BYOK vault or the legacy integration row, plus the result of the
 *     last connection test (`validation_error`);
 *   - connected mailboxes (Gmail / Outlook) that were not disconnected.
 *
 * It never decrypts or returns a credential. Each connection that needs the
 * customer comes back with the in-app place to fix it (from the pinned place
 * registry): AcreOS never re-authenticates as the customer (BYO rule), so the
 * remedy is the reconnect link, and the customer takes it.
 */
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "../db";
import { byokCredentials, connectedMailboxes, organizationIntegrations } from "@shared/schema";
import { PLACE_TEXT } from "./paxPlaces";

export type ConnectedAccountState =
  /** Present, and its last check (if any) passed. */
  | "connected"
  /** Present, but its last check failed — the customer must reconnect it. */
  | "needs_reconnect"
  /** Connected, but the provider still needs something from the customer. */
  | "finish_setup"
  /** Nothing connected. Not a fault: many accounts never connect every rail. */
  | "not_connected";

export interface ConnectedAccountRow {
  kind: "stripe_connect" | "twilio" | "lob" | "regrid" | "sendgrid" | "mailbox";
  label: string;
  state: ConnectedAccountState;
  /** Non-secret reason from the provider or the last connection test. */
  detail: string | null;
  lastVerifiedAt: string | null;
  /** Where in the app the customer fixes it; null when nothing is needed. */
  fixAt: string | null;
}

export interface ConnectedAccountHealth {
  accounts: ConnectedAccountRow[];
  needsCustomer: number;
}

type KeyKind = "twilio" | "lob" | "regrid" | "sendgrid";

const KEY_RAILS: ReadonlyArray<{ kind: KeyKind; label: string; legacyField: string }> = [
  { kind: "twilio", label: "Your Twilio number (texts)", legacyField: "authToken" },
  { kind: "lob", label: "Your Lob account (mail)", legacyField: "apiKey" },
  { kind: "regrid", label: "Your Regrid key (parcel data)", legacyField: "apiKey" },
  { kind: "sendgrid", label: "Your SendGrid account (email)", legacyField: "apiKey" },
];

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

export type ConnectedAccountFilter = "all" | "stripe" | KeyKind | "mailbox";

export async function readConnectedAccountHealth(
  organizationId: number,
  filter: ConnectedAccountFilter = "all",
): Promise<ConnectedAccountHealth> {
  if (!Number.isInteger(organizationId) || organizationId <= 0) {
    throw new Error("readConnectedAccountHealth: a real organization id is required");
  }
  const want = (k: ConnectedAccountFilter) => filter === "all" || filter === k;

  const [integrations, vaultRows, mailboxes] = await Promise.all([
    db
      .select()
      .from(organizationIntegrations)
      .where(eq(organizationIntegrations.organizationId, organizationId)),
    db
      .select({ channel: byokCredentials.channel })
      .from(byokCredentials)
      .where(and(eq(byokCredentials.organizationId, organizationId), isNull(byokCredentials.revokedAt)))
      .orderBy(desc(byokCredentials.createdAt)),
    want("mailbox")
      ? db
          .select({
            provider: connectedMailboxes.provider,
            emailAddress: connectedMailboxes.emailAddress,
            status: connectedMailboxes.status,
            lastError: connectedMailboxes.lastError,
            lastSyncedAt: connectedMailboxes.lastSyncedAt,
          })
          .from(connectedMailboxes)
          .where(and(eq(connectedMailboxes.organizationId, organizationId), isNull(connectedMailboxes.revokedAt)))
      : Promise.resolve([]),
  ]);

  const byProvider = new Map(integrations.map((r) => [r.provider, r]));
  const vaultChannels = new Set(vaultRows.map((r) => String(r.channel)));
  const accounts: ConnectedAccountRow[] = [];

  if (want("stripe")) {
    const row = byProvider.get("stripe_connect");
    const accountId = row?.credentials?.stripeConnectAccountId;
    if (!row || !accountId) {
      accounts.push({
        kind: "stripe_connect",
        label: "Your Stripe account (borrower and buyer payments)",
        state: "not_connected",
        detail: null,
        lastVerifiedAt: null,
        fixAt: PLACE_TEXT.stripeConnect,
      });
    } else {
      const charges = row.settings?.stripeConnectChargesEnabled === true;
      accounts.push({
        kind: "stripe_connect",
        label: "Your Stripe account (borrower and buyer payments)",
        state: charges ? "connected" : "finish_setup",
        detail: charges ? null : row.validationError ?? "Stripe has not enabled payments on this account yet",
        lastVerifiedAt: iso(row.lastValidatedAt),
        fixAt: charges ? null : PLACE_TEXT.stripeConnect,
      });
    }
  }

  for (const rail of KEY_RAILS) {
    if (!want(rail.kind)) continue;
    const row = byProvider.get(rail.kind);
    const creds = (row?.credentials ?? null) as Record<string, unknown> | null;
    const legacyKey = Boolean(row?.isEnabled && creds && (creds.encrypted || creds[rail.legacyField]));
    const present = vaultChannels.has(rail.kind) || legacyKey;
    const failed = present && Boolean(row?.validationError);
    accounts.push({
      kind: rail.kind,
      label: rail.label,
      state: !present ? "not_connected" : failed ? "needs_reconnect" : "connected",
      detail: failed ? row!.validationError : null,
      lastVerifiedAt: present ? iso(row?.lastValidatedAt) : null,
      fixAt: present && !failed ? null : PLACE_TEXT.byok,
    });
  }

  for (const m of mailboxes) {
    const ok = m.status === "connected";
    accounts.push({
      kind: "mailbox",
      label: `Your ${m.provider === "outlook" ? "Outlook" : "Gmail"} mailbox ${m.emailAddress}`,
      state: ok ? "connected" : "needs_reconnect",
      detail: ok ? null : m.lastError ?? `the mailbox connection is ${m.status}`,
      lastVerifiedAt: iso(m.lastSyncedAt),
      fixAt: ok ? null : PLACE_TEXT.mailbox,
    });
  }

  return {
    accounts,
    needsCustomer: accounts.filter((a) => a.state === "needs_reconnect" || a.state === "finish_setup").length,
  };
}
