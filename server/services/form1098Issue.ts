/**
 * The lender's act of issuing a Form 1098, and what follows from it.
 *
 * A form is prepared by `form1098Batch.ts` and is the lender's to issue. Until
 * they do, the borrower portal has nothing to offer. Issuing writes one entry
 * per loan to the organization's `audit_log`: append-only and hash-chained, so
 * who issued which figures and when is on record. It holds the figures printed
 * on the borrower's copy and never a tax id.
 *
 * There is no `form_1098` table, and adding one is a migration. If the lender
 * purges old audit entries, a form they issued stops being offered until they
 * issue it again: it fails closed.
 */
import { and, desc, eq } from "drizzle-orm";
import { auditLog } from "@shared/schema";
import { db } from "../db";
import { storage } from "../storage";
import {
  assertTaxYearEnded,
  borrowerCopy1098,
  collectAcquiredCandidates,
  collectOriginatedCandidates,
  derive1098Batch,
  issuedFiguresOf,
  resolveLenderIdentity,
  sameIssuedFigures,
  type BorrowerCopy1098,
  type Form1098BatchResult,
  type Form1098LoanStatus,
  type Issued1098Figures,
} from "./form1098Batch";

const ACTION = "form_1098.issued";

interface Issued1098 {
  noteRef: string;
  taxYear: number;
  issuedAt: string;
  figures: Issued1098Figures;
}

/** The latest issue of each form, newest first. Narrow by loan with `noteId`. */
async function readIssued(orgId: number, noteId?: number): Promise<Issued1098[]> {
  const rows = await db
    .select({ createdAt: auditLog.createdAt, metadata: auditLog.metadata })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.organizationId, orgId),
        eq(auditLog.action, ACTION),
        ...(noteId === undefined ? [] : [eq(auditLog.entityType, "note"), eq(auditLog.entityId, noteId)]),
      ),
    )
    .orderBy(desc(auditLog.id));
  const latest = new Map<string, Issued1098>();
  for (const row of rows) {
    const m = row.metadata as { noteRef?: string; taxYear?: number; figures?: Issued1098Figures } | null;
    if (!m?.noteRef || !m.taxYear || !m.figures || !row.createdAt) continue;
    const key = `${m.noteRef}::${m.taxYear}`;
    if (latest.has(key)) continue;
    latest.set(key, {
      noteRef: m.noteRef,
      taxYear: m.taxYear,
      issuedAt: row.createdAt.toISOString(),
      figures: m.figures,
    });
  }
  return [...latest.values()];
}

/** The tax years whose form the lender has issued for one serviced loan, newest first. */
export async function issued1098Years(orgId: number, noteId: number): Promise<number[]> {
  return (await readIssued(orgId, noteId)).map((f) => f.taxYear).sort((a, b) => b - a);
}

/** The lender's list, with what they have issued. */
type Form1098LoanLine = Form1098LoanStatus & {
  issuedAt: string | null;
  /** Issued, but the records have moved since: the borrower's copy waits for a new issue. */
  changedSinceIssued: boolean;
};

export async function withIssueState(
  orgId: number,
  batch: Pick<Form1098BatchResult, "taxYear" | "loans" | "forms">,
): Promise<Form1098LoanLine[]> {
  const issued = await issued1098sForYear(orgId, batch.taxYear);
  const forms = new Map(batch.forms.map((f) => [f.noteRef, f]));
  return batch.loans.map((loan) => {
    const last = issued.get(loan.noteRef);
    const form = forms.get(loan.noteRef);
    return {
      ...loan,
      issuedAt: last?.issuedAt ?? null,
      changedSinceIssued: !!last && !(form && sameIssuedFigures(issuedFiguresOf(form), last.figures)),
    };
  });
}

/** Every issued form of one tax year, by note reference. */
async function issued1098sForYear(orgId: number, taxYear: number): Promise<Map<string, Issued1098>> {
  return new Map((await readIssued(orgId)).filter((f) => f.taxYear === taxYear).map((f) => [f.noteRef, f]));
}

type Issue1098Result =
  | { ok: true; issued: string[]; alreadyIssued: string[] }
  /** Nothing was issued: at least one named loan has no form that can be. */
  | { ok: false; notReady: string[] };

/**
 * Issue the named forms. The figures are derived again here, never taken from
 * the request, so what is recorded is what the ledger says now. All or none.
 * Issuing the same figures twice changes nothing.
 */
export async function issue1098Forms(input: {
  organizationId: number;
  taxYear: number;
  noteRefs: string[];
  userId: string | null;
}): Promise<Issue1098Result> {
  const { organizationId, taxYear, userId } = input;
  await assertTaxYearEnded(organizationId, taxYear);
  const lender = await resolveLenderIdentity(organizationId);
  const candidates = [
    ...(await collectOriginatedCandidates(organizationId)),
    ...(await collectAcquiredCandidates(organizationId)),
  ];
  const { forms } = derive1098Batch(candidates, lender, taxYear);
  const byRef = new Map(forms.map((f) => [f.noteRef, f]));
  const asked = [...new Set(input.noteRefs)];
  const notReady = asked.filter((a) => !byRef.has(a));
  if (notReady.length > 0) return { ok: false, notReady };

  const before = await issued1098sForYear(organizationId, taxYear);
  const issued: string[] = [];
  const alreadyIssued: string[] = [];
  for (const noteRef of asked) {
    const form = byRef.get(noteRef)!;
    const figures = issuedFiguresOf(form);
    const previous = before.get(noteRef);
    if (previous && sameIssuedFigures(previous.figures, figures)) {
      alreadyIssued.push(noteRef);
      continue;
    }
    const loanId = candidates.find((c) => c.noteRef === noteRef)?.loanId;
    await storage.createAuditLogEntry({
      organizationId,
      userId,
      action: ACTION,
      entityType: form.source === "originated" ? "note" : "acquired_note",
      // acquired_notes ids are uuids and this column is an integer; the note
      // reference below names the loan for both books.
      entityId: form.source === "originated" ? Number(loanId) : null,
      metadata: { noteRef, taxYear, figures },
    });
    issued.push(noteRef);
  }
  return { ok: true, issued, alreadyIssued };
}

/** Production wiring of `borrowerCopy1098` for one serviced note. */
export function borrowerCopy1098ForNote(orgId: number, noteId: number, taxYear: number): Promise<BorrowerCopy1098> {
  return borrowerCopy1098(
    {
      loadIssued: async () => (await readIssued(orgId, noteId)).find((f) => f.taxYear === taxYear)?.figures ?? null,
      loadCandidate: async () => (await collectOriginatedCandidates(orgId, [noteId]))[0],
      loadLender: () => resolveLenderIdentity(orgId),
    },
    taxYear,
  );
}
