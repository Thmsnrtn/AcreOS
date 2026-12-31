/**
 * How a contractor was paid, and whether that payment is added to the running
 * 1099-NEC total. The form that asks and the route that stores the answer read
 * this one list.
 *
 * Money paid by card or through a payment app is reported by the card company
 * or the app, on a 1099-K, so the payer leaves it off a 1099-NEC (IRS
 * Instructions for Forms 1099-MISC and 1099-NEC). Zelle is a bank transfer and
 * does not issue a 1099-K.
 */
export const CONTRACTOR_PAYMENT_METHODS = ["check", "cash", "ach", "wire", "card", "payment_app"] as const;

export type ContractorPaymentMethod = (typeof CONTRACTOR_PAYMENT_METHODS)[number];

const METHODS: Record<ContractorPaymentMethod, { label: string; countsToward1099Nec: boolean }> = {
  check: { label: "Check", countsToward1099Nec: true },
  cash: { label: "Cash", countsToward1099Nec: true },
  ach: { label: "Bank transfer (ACH or Zelle)", countsToward1099Nec: true },
  wire: { label: "Wire", countsToward1099Nec: true },
  card: { label: "Credit or debit card", countsToward1099Nec: false },
  payment_app: { label: "PayPal, Venmo or a similar app", countsToward1099Nec: false },
};

export function countsToward1099Nec(method: ContractorPaymentMethod): boolean {
  return METHODS[method].countsToward1099Nec;
}

/** The stored method in plain words. A row from before it was asked says so. */
export function contractorPaymentMethodLabel(method: string | null | undefined): string {
  const known = CONTRACTOR_PAYMENT_METHODS.find((m) => m === method);
  return known ? METHODS[known].label : method || "Not recorded";
}
