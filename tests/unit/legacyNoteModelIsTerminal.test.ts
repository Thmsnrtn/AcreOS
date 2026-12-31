/**
 * Two note data models. The founder ruled which one survives.
 *
 * | | legacy | cents family |
 * |---|---|---|
 * | tables | `notes`, `payments` | `acquired_notes`, `note_payments` |
 * | money | `numeric` read with `parseFloat` | `bigint` integer cents |
 *
 * `shared/finance/cents.ts` states the house rule — *money is SUMMED and
 * COMPARED in integer cents, never in JS floats* — and names
 * `server/services/notePaymentMath.ts` as the layer that "got this right from
 * day one". The cents family follows it; the legacy family predates it.
 *
 * **Founder ruling 2026-08-13 (BLOCKERS B10): `acquired_notes` /
 * `note_payments` is the successor.** So the legacy writers are a MIGRATION
 * LIST, not a maintenance burden — and the point of this file is to keep that
 * list honest and shrinking rather than to freeze a snapshot of it.
 *
 * WHAT THIS PINS, AND WHY THAT SHAPE
 * ----------------------------------
 * The set of files that WRITE the legacy tables, derived from source and
 * strictly down-only. Not a hand-maintained list: a hand-maintained migration
 * list is exactly the artifact that goes stale between the decision and the
 * migration, and this program has now watched that happen to a deletion ledger,
 * a feature-flag catalogue and a reseller feature set in the same week.
 *
 * Down-only means two things at once, and both matter:
 *
 *   - **A NEW legacy writer fails.** Adding one deepens the model being
 *     retired, and it is the change most likely to be made by accident — the
 *     legacy tables are the ones with the familiar names.
 *   - **Migrating one to the cents family passes, and must lower the
 *     baseline in the same commit.** That is what turns the ruling into
 *     measurable progress instead of a sentence in a document.
 *
 * WHAT WAS DELETED WITH THE RULING. `POST /api/notes/:id/record-payment` in
 * `routes-elite-features.ts` — B10's named deletion candidate, and it had no
 * caller: the record-payment modal posts to `/api/notes/:id/payments`, the
 * cents route. It reimplemented the principal/interest split in floats, was not
 * transactional (a bare insert then a separate update), credited tax escrow
 * BEFORE the payment insert, updated the note WITHOUT an organization predicate,
 * and typed the update payload `any`. Under the ruling, fixing those five would
 * have been work thrown away on a model being retired.
 *
 * WHAT IS **NOT** ASSERTED HERE. That the remaining writers are correct. Three
 * of them do float math today, and that stays true until they migrate — this
 * file is about the DIRECTION of travel, not the state of the legacy code. The
 * actual data migration needs a database (BLOCKERS B1) and is not attempted.
 */

import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

// THIS FILE SWEEPS THE WHOLE REPOSITORY. Stripping comments correctly means
// parsing, ~2.7ms a file, and under the coverage run's instrumentation a
// sweep does not fit the suite's 30s default. Killing it does not make the
// suite faster — it makes this gate stop reporting. Declared, not inherited.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");

function serverFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts") && !/\.test\.|\.spec\./.test(e.name)) out.push(p);
    }
  };
  walk(path.join(ROOT, "server"));
  return out;
}

/**
 * `db.insert|update|delete(<table>)`, tolerant of the fluent line break Drizzle
 * calls are usually written with (`db\n  .update(notes)`).
 *
 * Q8 P1 WIDENING (design §1.4 item 5). The original regex could not see three
 * shapes, so a writer in any of them would have been invisible to this gate:
 *   (a) an ALIASED table identifier (`import { payments as paymentsTable }`,
 *       then `db.insert(paymentsTable)`);
 *   (b) RAW SQL (`INSERT INTO payments …`, `UPDATE "payments" …`,
 *       `DELETE FROM payments …`);
 *   (c) the `schema.`-NAMESPACED form (`db.delete(schema.payments)`).
 * All three are swept now, and each shape carries a CANARY fixture in the
 * test below: a widened regex with no canary is an unproven gate.
 */
function writesLegacyTable(code: string, tables: string[]): boolean {
  const handles = String.raw`(?:db|tx)`;
  // (base) direct identifier form
  const direct = new RegExp(
    String.raw`\b${handles}\s*\.\s*(?:insert|update|delete)\s*\(\s*(?:${tables.join("|")})\s*\)`,
  );
  if (direct.test(code)) return true;
  // (c) schema.-namespaced form
  const namespaced = new RegExp(
    String.raw`\b${handles}\s*\.\s*(?:insert|update|delete)\s*\(\s*schema\s*\.\s*(?:${tables.join("|")})\s*\)`,
  );
  if (namespaced.test(code)) return true;
  // (a) aliased identifiers: `payments as paymentsTable` anywhere in the file
  for (const table of tables) {
    const aliasRe = new RegExp(String.raw`\b${table}\s+as\s+([A-Za-z_$][\w$]*)`, "g");
    for (const m of code.matchAll(aliasRe)) {
      const alias = m[1];
      const aliased = new RegExp(
        String.raw`\b${handles}\s*\.\s*(?:insert|update|delete)\s*\(\s*${alias}\s*\)`,
      );
      if (aliased.test(code)) return true;
    }
  }
  // (b) raw SQL writes (quoted or bare table name)
  for (const table of tables) {
    const sqlRe = new RegExp(
      String.raw`\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["']?${table}["']?\b`,
      "i",
    );
    if (sqlRe.test(code)) return true;
  }
  return false;
}

function writersInFiles(files: string[], tables: string[]): string[] {
  return files
    .filter((abs) => writesLegacyTable(stripComments(fs.readFileSync(abs, "utf8")), tables))
    .map((abs) => path.relative(ROOT, abs))
    .sort();
}

function writersOf(tables: string[]): string[] {
  // `db` OR a transaction handle `tx`: a writer that runs inside
  // withTransaction (as the note-tape commit does, and noteRepo's payment
  // insert) writes through `tx.insert(...)`, which a db-only predicate never
  // saw — measured 2026-10-27, it hid the only acquired_notes writer added
  // since this test was written.
  return writersInFiles(serverFiles(), tables);
}

/**
 * Files that still write `notes` / `payments`, and what each is for.
 *
 * **This list may only SHRINK.** Migrating one to `acquired_notes` /
 * `note_payments` lowers it in the same commit; adding one fails.
 */
const LEGACY_WRITERS: Record<string, string> = {
  // The next entry is NOT a new writer. It writes through a transaction handle
  // (`tx.insert(payments)` / `tx.update(notes)`), which the db-only predicate
  // could not see; it predates this list and surfaced on 2026-10-27 when
  // writersOf learned `tx`.
  "server/services/borrower/portalPaymentPosting.ts":
    "THE posting kernel for the legacy book (Q8 Money Ledger P1): posts a borrower payment idempotently (the payments row and the note balance in one transaction), settles ACH debits, reverses ACH returns and card refunds, and flags disputes — dispute_* columns only. Every other former writer now delegates to it.",
  "server/routes-subdivisions.ts":
    "Creates a seller-financed note when a subdivision lot sells.",
  "server/services/achAutopay.ts":
    "Autopay state on the note itself (mandate/autopay enablement writes). Its payments posting and reversal USED to be private copies here; since Q8 P1 they delegate to the kernel in portalPaymentPosting.ts, so this entry remains for the notes writes only.",
  "server/services/atrSafeHarbor.ts":
    "Stamps the ability-to-repay safe-harbour determination onto the note.",
  // server/services/propertyTaxService.ts is no longer a writer: its monthly
  // credit writer went with the /api/property-tax escrow doors, and its
  // enable/disable/record-payment writers with the six elite-features
  // tax-escrow doors (B10 founder rulings, 2026-12-15).
  "server/storage/noteRepo.ts":
    "The legacy repository for NOTES — create, update, delete. Its payments writers (createPayment / updatePayment) were deleted in Q8 P1 (createPayment's only caller was the sunset legacy-token route, also deleted; updatePayment had zero callers), so this entry is notes-only now. This is the file a migration would replace, not amend.",
};

describe("the legacy note model is terminal", () => {
  const writers = writersOf(["notes", "payments"]);

  it("finds writers at all (vacuity guard)", () => {
    // A derived ratchet that derives nothing green-lights everything. If the
    // Drizzle call shape changes, this fails first and loudly rather than
    // silently reporting a migration that never happened.
    expect(
      writers.length,
      "no legacy note writers found in server/ — has the db call shape changed?",
    ).toBeGreaterThan(0);
  });

  it("the writer set may only shrink", () => {
    const known = Object.keys(LEGACY_WRITERS).sort();
    const added = writers.filter((w) => !(w in LEGACY_WRITERS));
    const removed = known.filter((k) => !writers.includes(k));

    expect(
      added.join("\n"),
      "a NEW writer of the legacy `notes`/`payments` model appeared. The " +
        "founder ruled 2026-08-13 (B10) that `acquired_notes`/`note_payments` " +
        "is the successor, so this deepens a model being retired — and the " +
        "legacy tables are the ones with the familiar names, which is why this " +
        "is easy to do by accident. Write the cents family instead; if the new " +
        "write is genuinely required on the legacy model, add it here with the " +
        "reason and say why in B10.",
    ).toBe("");

    expect(
      removed.join("\n"),
      "a legacy writer is gone — good. Remove its LEGACY_WRITERS entry in the " +
        "SAME commit so the list keeps measuring real progress rather than " +
        "describing a repository that no longer exists.",
    ).toBe("");
  });

  it("every remaining writer says what it is for", () => {
    // A migration list whose entries are one word is a list nobody can plan
    // from. Each entry has to carry enough for the next person to sequence it.
    for (const [file, why] of Object.entries(LEGACY_WRITERS)) {
      expect(fs.existsSync(path.join(ROOT, file)), `${file} does not exist`).toBe(true);
      expect(why.length, `${file} has a stub reason`).toBeGreaterThan(40);
    }
  });

  it("the cents family is where new work goes, and it is alive", () => {
    // The other half of "terminal": if the successor had no writers, calling
    // the legacy model terminal would be declaring the feature dead rather
    // than migrating it.
    const cents = writersOf(["acquiredNotes", "notePayments"]);
    expect(
      cents.length,
      "the cents family has no writers — the successor model is not actually " +
        "carrying the feature, so 'legacy is terminal' would be a demotion, " +
        "not a migration",
    ).toBeGreaterThan(2);
    expect(cents, "the acquired-note ledger's writer is gone").toContain(
      "server/routes-notes.ts",
    );
  });
});

describe("the widened sweep catches the shapes the old regex could not see (canaries)", () => {
  // One canary fixture per widened shape (Q8 P1, design §1.4 item 5). Each
  // fixture is a file the OLD regex would have passed silently; the widened
  // writersInFiles must catch every one. A widened regex with no canary is
  // an unproven gate.
  const os = require("node:os") as typeof import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-writer-canaries-"));
  const fixture = (name: string, code: string): string => {
    const abs = path.join(dir, name);
    fs.writeFileSync(abs, code);
    return abs;
  };
  const canaries: Record<string, string> = {
    "canary-alias.ts": [
      'import { payments as paymentsTable } from "@shared/schema";',
      "export async function sneak(db: any) { await db.insert(paymentsTable).values({}); }",
    ].join("\n"),
    "canary-raw-sql-insert.ts":
      'export const q = sql`INSERT INTO payments (amount) VALUES (1)`;',
    "canary-raw-sql-update.ts":
      "export const q = sql`UPDATE \"payments\" SET status = 'failed' WHERE id = 1`;",
    "canary-raw-sql-delete.ts":
      "export const q = sql`DELETE FROM payments WHERE id = 1`;",
    "canary-schema-namespaced.ts":
      "export async function sneak(db: any, schema: any) { await db.delete(schema.payments); }",
    "canary-aliased-notes.ts": [
      'import { notes as notesAlias } from "@shared/schema";',
      "export async function sneak(tx: any) { await tx.update(notesAlias).set({}); }",
    ].join("\n"),
  };

  it("every canary shape is caught", () => {
    for (const [name, code] of Object.entries(canaries)) {
      const abs = fixture(name, code);
      expect(
        writersInFiles([abs], ["notes", "payments"]),
        `canary ${name} was NOT caught — the widened sweep has a blind shape`,
      ).toHaveLength(1);
    }
  });

  it("a read through an alias is not a writer (no false positive)", () => {
    const abs = fixture(
      "canary-read-only.ts",
      [
        'import { payments as paymentsTable } from "@shared/schema";',
        "export async function peek(db: any) { return db.select().from(paymentsTable); }",
      ].join("\n"),
    );
    expect(writersInFiles([abs], ["notes", "payments"])).toHaveLength(0);
  });
});

describe("the house rule the ruling follows is still written down", () => {
  it("cents.ts still states it", () => {
    // The ruling's justification. If the repo ever stops requiring integer
    // cents, B10 was decided on a premise that no longer holds and should be
    // re-argued rather than inherited.
    const cents = fs.readFileSync(path.join(ROOT, "shared/finance/cents.ts"), "utf8");
    expect(cents).toMatch(/integer cents/i);
    expect(cents).toMatch(/float/i);
  });

  it("splitPaymentCents is the shared split, and the recorders use it", () => {
    // B10 says "three of the four payment recorders use it — achAutopay,
    // routes-borrower (twice), and paymentApplication". Counted against HEAD
    // that is three CALL SITES in two files, and `paymentApplication` is not
    // one of them: it deliberately accepts a PRE-SPLIT so the module stays pure
    // and testable, with its own contract naming notePaymentMath.
    // splitPaymentCents as the upstream source. True in spirit, not a call —
    // and worth pinning as the distinction it is, so nobody "fixes"
    // paymentApplication into calling it and loses that purity.
    const math = fs.readFileSync(
      path.join(ROOT, "server/services/notePaymentMath.ts"),
      "utf8",
    );
    expect(math).toContain("export function splitPaymentCents");

    let callSites = 0;
    for (const abs of serverFiles()) {
      if (abs.endsWith("notePaymentMath.ts")) continue;
      const code = stripComments(fs.readFileSync(abs, "utf8"));
      callSites += [...code.matchAll(/(?<!import\s*\{[^}]*)\bsplitPaymentCents\s*\(/g)].length;
    }
    // Re-measured at the Q8 P1 build slot (2026-11-29): deleting the
    // legacy-token route removed routes-borrower's one call site and the
    // ACH settlement's site moved into the kernel, leaving exactly 3 call
    // sites in 2 files — portalPaymentPosting.ts x2 (the poster and the
    // ACH settlement entry) and routes-finance.ts x1 (the operator Record
    // payment guard). The pin is the measured count, not a floor: a
    // recorder going back to float math lowers it and fails here.
    //
    // Re-measured 2026-12-21: one call site. A payment that covers the payoff
    // quote has to settle the note, so the split is decided by one function,
    // allocateServicedPayment (notes/servicedPaymentAllocation.ts), which calls
    // splitPaymentCents for the ordinary installment. Both posters call it, and
    // the operator route's own copy of the guard is gone: the poster measures
    // it under the row lock.
    //
    // Re-measured 2026-12-30: two. notes/upcomingInstallments.ts, the pay-down
    // behind Finance > Portfolio and Forecast, splits each future installment
    // the way a posted one is split. It records nothing.
    const poster = stripComments(
      fs.readFileSync(path.join(ROOT, "server/services/borrower/portalPaymentPosting.ts"), "utf8"),
    );
    expect([...poster.matchAll(/\ballocateServicedPayment\s*\(/g)]).toHaveLength(2);
    expect(
      callSites,
      "the splitPaymentCents call-site count moved from the measured 2 — a " +
        "payment recorder went back to doing its own float math, or a new " +
        "recorder legitimately adopted the shared split (re-measure and " +
        "rewrite this pin in the same commit). The house rule in " +
        "shared/finance/cents.ts is that money is summed and compared in " +
        "integer cents, never in JS floats.",
    ).toBe(2);

    const application = fs.readFileSync(
      path.join(ROOT, "server/services/paymentApplication/index.ts"),
      "utf8",
    );
    expect(
      application,
      "paymentApplication stopped naming splitPaymentCents as the source of " +
        "the split it accepts — either it now computes one itself (losing the " +
        "purity that contract exists for) or the provenance of those cents is " +
        "no longer written down",
    ).toContain("splitPaymentCents");
  });
});

describe("the float-math record-payment route stays deleted", () => {
  const elite = stripComments(
    fs.readFileSync(path.join(ROOT, "server/routes-elite-features.ts"), "utf8"),
  );

  it("it is gone", () => {
    expect(
      elite.includes('app.post("/api/notes/:id/record-payment"'),
      "the elite record-payment route is back. It had no caller — the modal " +
        "posts to /api/notes/:id/payments — and it did float principal/interest " +
        "math, was not transactional, credited tax escrow before the payment " +
        "insert, updated the note with no organization predicate, and typed its " +
        "update payload `any`. Under the B10 ruling, making it correct is work " +
        "thrown away on a model being retired.",
    ).toBe(false);
  });

  it("the route that replaced it is the transactional one", () => {
    // Named explicitly: a deletion is only safe because a better path exists,
    // and if that path ever goes, the deletion needs re-examining rather than
    // leaving customers with no way to record a payment.
    const notesRoutes = stripComments(
      fs.readFileSync(path.join(ROOT, "server/routes-notes.ts"), "utf8"),
    );
    expect(notesRoutes, "the cents-family payment route is gone").toContain(
      '"/api/notes/:id/payments"',
    );
    const modal = fs.readFileSync(
      path.join(ROOT, "client/src/components/note-record-payment-modal.tsx"),
      "utf8",
    );
    expect(modal, "the modal no longer posts to the cents route").toContain(
      "/api/notes/${note.id}/payments",
    );
  });
});
