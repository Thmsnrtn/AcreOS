/**
 * §1026.41 statement delivery — the ACQUIRED book (NFSTMT-DEF-2).
 *
 * Defect (proven live on staging, run NFSTMT-RX-20261202, org 207):
 * `notifyStatementGenerated` resolved the loan behind a statement
 * UNCONDITIONALLY through the originated `notes` table, coercing the
 * loanId with Number(). An acquired-note statement's loanId is a UUID,
 * Number() is NaN, and the query threw — so the generator's catch
 * logged "notify failed" and the row sat at delivery_status="pending"
 * forever: never sent, never suppressed, never failed, never blocked.
 * The delivery leg for the entire acquired book was unreachable.
 *
 * The cure branches recipient resolution on the persisted row's
 * loanType: `acquired_note` resolves through `acquiredNotes` (UUID key,
 * no coercion), whose borrowerId feeds the SAME leads chain the
 * originated book uses. These tests pin that branch:
 *
 *   1. An acquired statement with a reachable borrower SENDS and lands
 *      `sent` — the assertion whose absence let the defect ship. (On
 *      the pre-cure code this test fails: the notes lookup keyed by
 *      Number(UUID) finds nothing and the row lands `failed`.)
 *   2. No borrower on the acquired note, or a borrower with no email,
 *      lands `suppressed` — a terminal, not a silent `pending`.
 *   3. A cross-org or missing acquired note lands the existing
 *      `failed` / note_not_found_or_cross_org terminal.
 *   4. An org-identity refusal on an acquired statement lands
 *      `blocked_no_org_identity`, and the alert's borrower count is
 *      derived through the acquired book's own rows.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmailResult } from "../emailService";

vi.mock("../../utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// ── In-memory rows the db mock reads from ──────────────────────────────
type StatementRow = {
  id: string;
  loanId: string;
  loanType: string;
  organizationId: number;
  cycleStart: string;
  cycleEnd: string;
  generatedAt: Date;
  dueDate: string;
  amountDueCents: number;
  deliveryStatus: string;
  deliveredAt: Date | null;
  deliveryMethod: string | null;
  deliveryError: string | null;
};

type NoteRow = { id: number; organizationId: number; borrowerId: number | null };
type AcquiredNoteRow = {
  id: string;
  organizationId: number;
  borrowerId: number | null;
};
type LeadRow = {
  id: number;
  organizationId: number;
  firstName: string | null;
  email: string | null;
};

const STATEMENTS = new Map<string, StatementRow>();
const NOTES = new Map<number, NoteRow>();
const ACQUIRED = new Map<string, AcquiredNoteRow>();
const LEADS = new Map<number, LeadRow>();

/** The row the notifier is operating on — the only row it ever updates. */
let updateTargetId = "stmt-1";
let lastUpdateValues: Partial<StatementRow> | null = null;

/** Result the mocked emailService returns. Each test installs its own.
 *  The EmailResult return annotation is load-bearing: without it the
 *  spy's inferred Mock type pins the success shape (messageId required),
 *  and installing a failure result (no messageId) is a TS2322 — the
 *  exact diagnostic family the tests-typecheck ratchet counts. */
let sendEmailSpy = vi.fn(
  async (_opts: unknown): Promise<EmailResult> => ({
    success: true,
    messageId: "m-1",
    attempts: 1,
  }),
);

const raiseAlertSpy = vi.fn(async (_input: unknown) => ({
  paged: false,
  findingRecorded: true,
  systemAlertWritten: true,
}));

vi.mock("../emailService", () => ({
  emailService: { sendEmail: (opts: unknown) => sendEmailSpy(opts) },
}));

vi.mock("../alertSpine", () => ({
  raiseAlert: (input: unknown) => raiseAlertSpy(input),
}));

vi.mock("../../storage", () => ({
  storage: {
    getLead: async (orgId: number, id: number) => {
      const row = LEADS.get(id);
      if (!row || row.organizationId !== orgId) return undefined;
      return row;
    },
    getOrganization: async (id: number) => ({
      id,
      name: "Ridgeline Capital",
      settings: {},
    }),
    getMailSenderIdentities: async () => [],
  },
}));

// db mock — dispatches on the table handed to .from() plus whether
// .limit() was called (the pattern deliveryOrgIdentityBlock.test.ts
// established; call-order dispatch would be silently wrong here, where
// the whole point is WHICH table the module queries).
//
//   periodicStatements + limit(1) → the by-id re-read
//   periodicStatements, no limit  → the blocked-scope count query
//   notes + limit(1)              → the originated note behind the stmt
//   notes, no limit               → borrower ids behind blocked rows
//   acquiredNotes + limit(1)      → the acquired note behind the stmt
//   acquiredNotes, no limit       → borrower ids behind blocked rows
vi.mock("../../db", () => {
  const db = {
    select: (_projection?: unknown) => {
      const state: { table: unknown; limited: boolean } = {
        table: null,
        limited: false,
      };
      const step: any = {
        from: (t: unknown) => {
          state.table = t;
          return step;
        },
        where: (_p: unknown) => step,
        limit: (_n: number) => {
          state.limited = true;
          return step;
        },
        then: (onFulfilled: any, onRejected: any) => {
          const name = tableName(state.table);
          const target = STATEMENTS.get(updateTargetId);
          let rows: unknown[];
          if (name === "periodic_statements") {
            rows = state.limited
              ? [target].filter(Boolean)
              : Array.from(STATEMENTS.values()).filter(
                  (s) => s.deliveryStatus === "blocked_no_org_identity",
                );
          } else if (name === "notes") {
            rows = state.limited
              ? [NOTES.get(Number(target?.loanId ?? NaN))].filter(Boolean)
              : Array.from(STATEMENTS.values())
                  .filter(
                    (s) =>
                      s.deliveryStatus === "blocked_no_org_identity" &&
                      s.loanType === "note",
                  )
                  .map((s) => NOTES.get(Number(s.loanId)))
                  .filter(Boolean);
          } else if (name === "acquired_notes") {
            rows = state.limited
              ? [ACQUIRED.get(target?.loanId ?? "")].filter(Boolean)
              : Array.from(STATEMENTS.values())
                  .filter(
                    (s) =>
                      s.deliveryStatus === "blocked_no_org_identity" &&
                      s.loanType === "acquired_note",
                  )
                  .map((s) => ACQUIRED.get(s.loanId))
                  .filter(Boolean);
          } else {
            throw new Error(`unexpected table in select(): ${String(name)}`);
          }
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return step;
    },
    update: (_table: unknown) => ({
      set: (values: Partial<StatementRow>) => ({
        where: (_pred: unknown) => {
          const row = STATEMENTS.get(updateTargetId);
          if (row) {
            STATEMENTS.set(updateTargetId, { ...row, ...values });
            lastUpdateValues = values;
          }
          return Promise.resolve();
        },
      }),
    }),
  };
  return { db };
});

/** Read a drizzle pg-table's SQL name without importing drizzle internals. */
function tableName(table: unknown): string | undefined {
  if (!table || typeof table !== "object") return undefined;
  for (const sym of Object.getOwnPropertySymbols(table)) {
    if (String(sym).includes("Name")) {
      const v = (table as Record<symbol, unknown>)[sym];
      if (typeof v === "string") return v;
    }
  }
  return undefined;
}

// Import AFTER mocks.
import { notifyStatementGenerated } from "./delivery";
import { ORG_IDENTITY_BLOCK_REASON } from "./orgIdentityBlock";
import { DELIVERY_STATUS_BLOCKED_NO_ORG_IDENTITY } from "@shared/schema/reg-z";

/** The exact shape emailService.ts returns when the org has no identity. */
const IDENTITY_REFUSAL: EmailResult = {
  success: false,
  error:
    "No connected email identity for this organization. Connect your email account or verify your sending domain (Settings → Connections) to email sellers and buyers — platform email is reserved for system notices.",
  errorType: "configuration_error",
  attempts: 0,
  retryable: false,
};

// The two acquired-note ids from the live NFSTMT-RX-20261202 exercise —
// real-shaped UUIDs, because the defect is precisely that the loanId is
// NOT a number.
const UUID_A = "5923c947-69da-4346-95e7-e06ec87e6799";
const UUID_B = "931edd2b-821c-475c-95aa-df4514a5ebb0";

function stmt(
  id: string,
  loanId: string,
  deliveryStatus: string,
): StatementRow {
  return {
    id,
    loanId,
    loanType: "acquired_note",
    organizationId: 7,
    cycleStart: "2026-11-01",
    cycleEnd: "2026-11-30",
    generatedAt: new Date("2026-07-01T09:05:00.000Z"),
    dueDate: "2026-12-15",
    amountDueCents: 71_946,
    deliveryStatus,
    deliveredAt: null,
    deliveryMethod: null,
    deliveryError: null,
  };
}

function seed(opts: {
  acquiredOrgId?: number;
  borrowerId?: number | null;
  borrowerEmail?: string | null;
  includeAcquired?: boolean;
} = {}) {
  STATEMENTS.clear();
  NOTES.clear();
  ACQUIRED.clear();
  LEADS.clear();
  updateTargetId = "stmt-1";
  lastUpdateValues = null;
  raiseAlertSpy.mockClear();
  sendEmailSpy = vi.fn(
    async (_opts: unknown): Promise<EmailResult> => ({
      success: true,
      messageId: "m-1",
      attempts: 1,
    }),
  );

  STATEMENTS.set("stmt-1", stmt("stmt-1", UUID_A, "pending"));
  if (opts.includeAcquired !== false) {
    ACQUIRED.set(UUID_A, {
      id: UUID_A,
      organizationId: opts.acquiredOrgId ?? 7,
      borrowerId: opts.borrowerId === undefined ? 99 : opts.borrowerId,
    });
  }
  LEADS.set(99, {
    id: 99,
    organizationId: 7,
    firstName: "Sam",
    email:
      opts.borrowerEmail === undefined
        ? "borrower@example.com"
        : opts.borrowerEmail,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ── The headline pin ───────────────────────────────────────────────────

describe("acquired-note statement delivery (NFSTMT-DEF-2)", () => {
  it("sends to the borrower resolved through the acquired note's lead chain and lands 'sent'", async () => {
    seed();
    const result = await notifyStatementGenerated("stmt-1");

    expect(result.attempted).toBe(true);
    expect(result.delivered).toBe(true);
    expect(sendEmailSpy).toHaveBeenCalledTimes(1);
    const call = sendEmailSpy.mock.calls[0][0] as {
      to: string;
      purpose?: string;
      organizationId?: number;
    };
    expect(call.to).toBe("borrower@example.com");
    expect(call.purpose).toBe("counterparty");
    expect(call.organizationId).toBe(7);

    const stored = STATEMENTS.get("stmt-1")!;
    expect(stored.deliveryStatus).toBe("sent");
    expect(stored.deliveryMethod).toBe("email");
    expect(stored.deliveredAt).toBeInstanceOf(Date);
    expect(stored.deliveryError).toBeNull();
  });

  it("never leaves the row 'pending' — every acquired outcome is terminal or retryable-by-design", async () => {
    // The defect's signature was a row stuck at pending with a null
    // error. Whatever the outcome, notify must WRITE a status.
    seed();
    await notifyStatementGenerated("stmt-1");
    expect(lastUpdateValues).not.toBeNull();
    expect(STATEMENTS.get("stmt-1")!.deliveryStatus).not.toBe("pending");
  });
});

// ── Suppressed: a terminal that blames the right gap ───────────────────

describe("acquired-note statement with no reachable borrower email", () => {
  it("lands 'suppressed' when the acquired note carries no borrower", async () => {
    seed({ borrowerId: null });
    const result = await notifyStatementGenerated("stmt-1");

    expect(result.delivered).toBe(false);
    expect(result.skippedNoRecipient).toBe(true);
    expect(sendEmailSpy).not.toHaveBeenCalled();
    const stored = STATEMENTS.get("stmt-1")!;
    expect(stored.deliveryStatus).toBe("suppressed");
    expect(stored.deliveryError).toBe("no_borrower_email_on_file");
  });

  it("lands 'suppressed' when the borrower's lead has no email", async () => {
    seed({ borrowerEmail: null });
    const result = await notifyStatementGenerated("stmt-1");

    expect(result.delivered).toBe(false);
    expect(result.skippedNoRecipient).toBe(true);
    expect(sendEmailSpy).not.toHaveBeenCalled();
    const stored = STATEMENTS.get("stmt-1")!;
    expect(stored.deliveryStatus).toBe("suppressed");
    expect(stored.deliveryError).toBe("no_borrower_email_on_file");
  });
});

// ── Not found: the zero-rows landing the old code could never reach ────

describe("acquired-note statement whose loan cannot be resolved", () => {
  it("lands 'failed' / note_not_found_or_cross_org when the acquired note is missing", async () => {
    seed({ includeAcquired: false });
    const result = await notifyStatementGenerated("stmt-1");

    expect(result.delivered).toBe(false);
    expect(result.skippedNoRecipient).toBe(true);
    expect(result.error).toBe("note_not_found_or_cross_org");
    expect(sendEmailSpy).not.toHaveBeenCalled();
    const stored = STATEMENTS.get("stmt-1")!;
    expect(stored.deliveryStatus).toBe("failed");
    expect(stored.deliveryError).toBe("note_not_found_or_cross_org");
  });

  it("lands 'failed' / note_not_found_or_cross_org when the acquired note belongs to another org", async () => {
    seed({ acquiredOrgId: 8 });
    const result = await notifyStatementGenerated("stmt-1");

    expect(result.delivered).toBe(false);
    expect(result.error).toBe("note_not_found_or_cross_org");
    expect(sendEmailSpy).not.toHaveBeenCalled();
    const stored = STATEMENTS.get("stmt-1")!;
    expect(stored.deliveryStatus).toBe("failed");
    expect(stored.deliveryError).toBe("note_not_found_or_cross_org");
  });
});

// ── The blocked state, now reachable from the acquired book ────────────

describe("org-identity refusal on an acquired statement", () => {
  it("lands blocked_no_org_identity and the alert counts the acquired book's borrowers", async () => {
    seed();
    // A second acquired statement, already blocked, on a DIFFERENT
    // acquired note held by the SAME borrower — the alert must report
    // 2 statements but 1 borrower, derived from acquired rows.
    STATEMENTS.set(
      "stmt-2",
      stmt("stmt-2", UUID_B, DELIVERY_STATUS_BLOCKED_NO_ORG_IDENTITY),
    );
    ACQUIRED.set(UUID_B, { id: UUID_B, organizationId: 7, borrowerId: 99 });
    sendEmailSpy = vi.fn(async (_opts: unknown) => IDENTITY_REFUSAL);

    const result = await notifyStatementGenerated("stmt-1");

    expect(result.delivered).toBe(false);
    expect(result.blockedNoOrgIdentity).toBe(true);
    const stored = STATEMENTS.get("stmt-1")!;
    expect(stored.deliveryStatus).toBe(DELIVERY_STATUS_BLOCKED_NO_ORG_IDENTITY);
    expect(stored.deliveryError).toBe(ORG_IDENTITY_BLOCK_REASON);

    expect(raiseAlertSpy).toHaveBeenCalledTimes(1);
    const alert = raiseAlertSpy.mock.calls[0][0] as {
      metadata: { statementsBlocked: unknown; borrowersAffected: unknown };
    };
    expect(alert.metadata.statementsBlocked).toBe(2);
    expect(alert.metadata.borrowersAffected).toBe(1);
  });
});
