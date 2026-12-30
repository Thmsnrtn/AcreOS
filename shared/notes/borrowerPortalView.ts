/**
 * What a signed-in borrower is sent about their loan. An ALLOWLIST: the server
 * builds these objects field by field (server/services/borrower/portalView.ts)
 * and never spreads a row, so a new column on `notes`, `properties`, `leads`
 * or `payments` stays private until someone adds it here.
 *
 * The rows hold what the lender paid for the parcel, their private notes on
 * the loan and the ability-to-repay file. None of that is the borrower's.
 *
 * Type-only and browser-safe. Dates are ISO strings: this is the wire shape.
 */

export interface BorrowerPortalInstallment {
  paymentNumber: number;
  dueDate: string;
  payment: number;
  principal: number;
  interest: number;
  balance: number;
  status: string;
}

export interface BorrowerPortalProperty {
  county: string | null;
  state: string | null;
  apn: string | null;
  sizeAcres: string | null;
}

export interface BorrowerPortalNote {
  id: number;
  status: string;
  originalPrincipal: string;
  currentBalance: string;
  interestRate: string;
  termMonths: number;
  monthlyPayment: string;
  gracePeriodDays: number | null;
  startDate: string | null;
  nextPaymentDate: string | null;
  maturityDate: string | null;
  amortizationSchedule: BorrowerPortalInstallment[];
  autoPayEnabled: boolean;
  property: BorrowerPortalProperty | null;
}

export interface BorrowerPortalPayment {
  id: number;
  paymentDate: string | null;
  amount: string;
  principalAmount: string;
  interestAmount: string;
  paymentMethod: string | null;
  status: string;
}

export interface BorrowerPortalMessage {
  id: number;
  noteId: number;
  senderType: string;
  content: string;
  readAt: string | null;
  createdAt: string | null;
}

export type BorrowerPortalServicing =
  | { phase: "full" }
  | { phase: "wind_down" | "ended"; paymentsThroughPortalUntil: string };

/** What the portal asks for. Each amount includes the late fees owed. */
export interface BorrowerPortalAmountDue {
  /** The oldest unpaid installment, less what part payments already covered. */
  paymentCents: number;
  /** What those part payments covered. */
  alreadyPaidCents: number;
  /** Everything due through today, when that is more than one installment. */
  catchUp: { installments: number; amountCents: number } | null;
}

/** Which of the two amounts a Pay button charges. */
export type BorrowerPortalPaying = "payment" | "catch_up";

/** The refusal when what is due is no longer the amount the page showed. */
export const AMOUNT_DUE_CHANGED = "AMOUNT_DUE_CHANGED";

/**
 * `POST /api/borrower/verify-payment` could not learn from Stripe whether the
 * borrower paid. Its message is the whole answer: nothing may be added to it
 * that says a card was, or was not, charged.
 */
export const PAYMENT_UNCONFIRMED = "PAYMENT_UNCONFIRMED";

/** The one loan payload. Sign-in and the session read both send exactly this. */
export interface BorrowerPortalLoan {
  note: BorrowerPortalNote;
  payments: BorrowerPortalPayment[];
  borrower: { firstName: string; lastName: string } | null;
  /** Who collects the payment; null when the organization has no name on file. */
  lenderName: string | null;
  /** What the portal still does for this loan (founder ruling 2026-09-29 #3). */
  servicing: BorrowerPortalServicing;
  /** Late fees assessed and unpaid; the portal payment covers them (ruling #6). */
  lateFeesOwedCents: number;
  amountDue: BorrowerPortalAmountDue;
  /** The address this session signed in with. */
  signedInEmail: string;
  /** Tax years whose Form 1098 the lender has issued. Nothing else is offered. */
  form1098Years: number[];
}

/**
 * Names the loan link a page was opened with. The session cookie is one per
 * browser, so a borrower with two loans could open one link and be shown the
 * other loan; a request that names its link is refused when they differ.
 */
export const BORROWER_LINK_HEADER = "x-borrower-link";
