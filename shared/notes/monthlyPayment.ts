/**
 * The monthly payment on a level-payment loan, in dollars rounded to cents.
 *
 * One function for the server, which stores it, and for the screen that shows
 * it before saving, so the figure an operator agrees to is the figure kept.
 */
export function calculateMonthlyPayment(principal: number, annualRate: number, termMonths: number): number {
  const monthlyRate = annualRate / 100 / 12;
  // Both branches round to cents: a stored payment is money, and the
  // zero-rate branch previously returned the raw quotient (40000/120 =
  // 333.3333333333333), which Close & Carry then wrote verbatim as the
  // note's monthlyPayment (H-DEF-2).
  if (monthlyRate === 0) return Number((principal / termMonths).toFixed(2));
  const payment = principal * (monthlyRate * Math.pow(1 + monthlyRate, termMonths)) / (Math.pow(1 + monthlyRate, termMonths) - 1);
  return Number(payment.toFixed(2));
}

/** What the seller lends when they carry a sale: the price less the down payment, never below $0. */
export function carriedPrincipal(salePrice: number, downPayment: number): number {
  return Math.max(0, Math.round(salePrice * 100) - Math.round(downPayment * 100)) / 100;
}
