/**
 * The SQL forms of shared/notes/countedPayment.ts: which `payments` rows are
 * money the lender has, and which are money received toward an installment. The
 * reason `status = 'completed'` alone is wrong is written there.
 */
import { and, eq, gt, sql, type SQL } from "drizzle-orm";
import { payments } from "@shared/schema";
import { ACH_RETURN_METHOD } from "@shared/notes/countedPayment";
import { EXTRA_PRINCIPAL_LIKE } from "@shared/notes/handRecordedPayment";

export const countedPayment = (): SQL =>
  and(
    eq(payments.status, "completed"),
    // The column is nullable, and `<>` is not true of a NULL.
    sql`${payments.paymentMethod} IS DISTINCT FROM ${ACH_RETURN_METHOD}`,
  ) as SQL;

/** Extra principal pays no installment, so it is never counted toward one. */
export const paidTowardInstallments = (): SQL =>
  sql`COALESCE(${payments.transactionId}, '') NOT LIKE ${EXTRA_PRINCIPAL_LIKE}`;

export const installmentReceived = (): SQL =>
  and(countedPayment(), paidTowardInstallments(), gt(payments.amount, "0")) as SQL;
