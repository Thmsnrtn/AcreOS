/**
 * The borrower portal's allowlist: rows in, named fields out. The shape and the
 * reason for it live in shared/notes/borrowerPortalView.ts.
 *
 * Every function here names each field it sends. Never spread a row.
 * `borrowerPortalAllowlist.test.ts` serves rows with every column filled in
 * through the real routes and fails on any key that is not on its list.
 */
import type { Note, Payment, Property, BorrowerMessage } from "@shared/schema";
import type {
  BorrowerPortalAmountDue,
  BorrowerPortalLoan,
  BorrowerPortalMessage,
  BorrowerPortalNote,
  BorrowerPortalPayment,
  BorrowerPortalServicing,
} from "@shared/notes/borrowerPortalView";
import { storage } from "../../storage";
import { clock } from "../../utils/clock";
import { readNotePayments } from "../../storage/wholeBookReads";
import { issued1098Years } from "../form1098Issue";
import { lenderCalendarDay } from "../notes/lenderCalendarDay";
import { installmentsDueBy } from "../notes/installmentAdvance";
import {
  assessRecentlyMissedInstallments,
  assessServicedNoteLateFee,
  outstandingServicedLateFeesCents,
} from "../notes/servicedLateFees";
import { portalAmountDue } from "./portalAmountDue";

const iso = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

function portalNote(note: Note, property: Property | null): BorrowerPortalNote {
  return {
    id: note.id,
    status: note.status,
    originalPrincipal: note.originalPrincipal,
    currentBalance: note.currentBalance,
    interestRate: note.interestRate,
    termMonths: note.termMonths,
    monthlyPayment: note.monthlyPayment,
    gracePeriodDays: note.gracePeriodDays,
    startDate: iso(note.startDate),
    nextPaymentDate: iso(note.nextPaymentDate),
    maturityDate: iso(note.maturityDate),
    amortizationSchedule: (note.amortizationSchedule ?? []).map((row) => ({
      paymentNumber: row.paymentNumber,
      dueDate: row.dueDate,
      payment: row.payment,
      principal: row.principal,
      interest: row.interest,
      balance: row.balance,
      status: row.status,
    })),
    autoPayEnabled: note.autoPayEnabled === true,
    property: property
      ? { county: property.county, state: property.state, apn: property.apn, sizeAcres: property.sizeAcres }
      : null,
  };
}

export function portalPayment(payment: Payment): BorrowerPortalPayment {
  return {
    id: payment.id,
    paymentDate: iso(payment.paymentDate),
    amount: payment.amount,
    principalAmount: payment.principalAmount,
    interestAmount: payment.interestAmount,
    paymentMethod: payment.paymentMethod,
    status: payment.status,
  };
}

export function portalMessage(message: BorrowerMessage): BorrowerPortalMessage {
  return {
    id: message.id,
    noteId: message.noteId,
    senderType: message.senderType,
    content: message.content,
    readAt: iso(message.readAt),
    createdAt: iso(message.createdAt),
  };
}

/**
 * What this loan owes now: the figures the page shows, and the ones a Pay
 * button is checked against before a card page opens.
 */
export async function borrowerAmountDueNow(
  note: Note,
): Promise<{ payments: Payment[]; lateFeesOwedCents: number; amountDue: BorrowerPortalAmountDue }> {
  const org = note.organizationId;
  const payments = await readNotePayments(org, note.id);
  const today = await lenderCalendarDay(org);
  if (installmentsDueBy(note.nextPaymentDate, today) > 0) {
    // The payoff quote's step, for its reason: the posting records a fee whose
    // grace has passed, so an amount named without it would come up short by
    // that fee and leave a payment unpaid. Both calls do nothing when the daily
    // pass has already recorded it.
    const now = clock.now();
    await assessServicedNoteLateFee(note, now);
    await assessRecentlyMissedInstallments(note, now);
  }
  const lateFeesOwedCents = await outstandingServicedLateFeesCents(org, note.id);
  return { payments, lateFeesOwedCents, amountDue: portalAmountDue(note, payments, lateFeesOwedCents, today) };
}

/** Everything the portal shows for one loan. Sign-in and the session read share it. */
export async function buildBorrowerPortalLoan(
  note: Note,
  signedInEmail: string,
  servicing: BorrowerPortalServicing,
): Promise<BorrowerPortalLoan> {
  const org = note.organizationId;
  const property = note.propertyId ? await storage.getProperty(org, note.propertyId) : undefined;
  const borrower = note.borrowerId ? await storage.getLead(org, note.borrowerId) : undefined;
  // The portal is AcreOS-branded but AcreOS collects nothing here: the lender
  // does, on the lender's own processor (founder ruling 2026-07-29). The
  // borrower is entitled to know whose money this is before they pay.
  const lender = await storage.getOrganization(org);
  const { payments, lateFeesOwedCents, amountDue } = await borrowerAmountDueNow(note);
  return {
    note: portalNote(note, property ?? null),
    payments: payments.map(portalPayment),
    borrower: borrower ? { firstName: borrower.firstName, lastName: borrower.lastName } : null,
    lenderName: lender?.name || null,
    servicing,
    lateFeesOwedCents,
    amountDue,
    signedInEmail,
    form1098Years: await issued1098Years(org, note.id),
  };
}
