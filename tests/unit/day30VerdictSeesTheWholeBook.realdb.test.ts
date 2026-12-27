/**
 * The day-30 activation verdict, against a REAL database. SYNTHETIC data; the
 * mail stops at sendTransactionalEmail.
 *
 * The verdict counted leads and deals only, so a customer whose book is notes
 * or rentals was "churned" on day 30: they were told "we don't see any
 * activity yet", and the founder got a card to rescue them. The email also
 * promised what nothing did (a trial extension) and linked pages the product
 * does not have.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("day30VerdictSeesTheWholeBook.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `d30${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
let mails: Array<{ to: string; subject: string; templateData: Record<string, string> }> = [];

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}

async function newOrg(name: string): Promise<{ orgId: number; journeyId: number; email: string }> {
  const slug = `${tag}-${name}`;
  const email = `${slug}@example.test`;
  await q(`INSERT INTO users (id, email) VALUES ('${slug}-o', '${email}')`);
  const orgId = Number((await q(`INSERT INTO organizations (name, slug, owner_id) VALUES ('${slug}', '${slug}', '${slug}-o') RETURNING id`))[0].id);
  orgIds.push(orgId);
  const { startJourney } = await import("../../server/services/onboardingAutonomy");
  return { orgId, journeyId: (await startJourney(orgId)).journeyId, email };
}

async function property(orgId: number): Promise<number> {
  return Number((await q(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES (${orgId}, '${tag}-1', 'Example', 'TX', 5) RETURNING id`,
  ))[0].id);
}

const originatedNote = (orgId: number, deleted = false) =>
  q(`INSERT INTO notes (organization_id, original_principal, current_balance, interest_rate, term_months, monthly_payment, start_date, first_payment_date, maturity_date, atr_exemption_code, deleted_at)
     VALUES (${orgId}, 10000, 9000, 9, 60, 207.58, now(), now(), now() + interval '60 months', 'raw_land', ${deleted ? "now()" : "NULL"})`);

const boughtNote = (orgId: number) =>
  q(`INSERT INTO acquired_notes (organization_id, note_number, payer_name, original_principal_cents, current_balance_cents, interest_rate_bps, term_months, payment_amount_cents, payment_due_day, origination_date, maturity_date, acquisition_date, acquisition_price_cents)
     VALUES (${orgId}, '${tag}-n', 'SYNTHETIC PAYER', 1000000, 900000, 900, 60, 20758, 1, '2025-01-01', '2030-01-01', '2026-01-01', 700000)`);

/** Runs the real day-30 step and returns its verdict and what it mailed. */
async function day30(o: { orgId: number; journeyId: number }) {
  const { JOURNEY_SEQUENCE } = await import("../../server/services/onboardingAutonomy");
  const step = JOURNEY_SEQUENCE.find((s) => s.key === "day30_activation_verdict")!;
  const result = await step.handler(o.journeyId, o.orgId);
  const [journey] = await q(`SELECT activation_status FROM onboarding_journeys WHERE id = ${o.journeyId}`);
  const cards = await q(`SELECT id FROM decisions_inbox_items WHERE organization_id = ${o.orgId}`);
  return { status: result.status, stored: journey.activation_status, rescueCards: cards.length, mail: mails.at(-1)! };
}

describe.runIf(realDbAvailable)("the day-30 verdict counts everything a customer can have in the book", () => {
  beforeAll(async () => {
    const { emailService } = await import("../../server/services/emailService");
    vi.spyOn(emailService, "sendTransactionalEmail").mockImplementation(async (_type: any, o: any) => {
      mails.push(o);
      return { success: true, attempts: 1 } as any;
    });
  });
  beforeEach(async () => {
    mails = [];
    // The founder's inbox takes three cards a day from this producer; without a
    // clean counter, a fourth run on the same database would raise none.
    await q(`DELETE FROM operational_state WHERE namespace = 'inbox_throttle' AND key LIKE 'inbox_throttle.day.onboarding_autonomy.%'`);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    const { pool } = await import("../../server/db");
    for (const id of orgIds) await q(`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    await q(`DELETE FROM users WHERE id LIKE '${tag}-%'`).catch(() => undefined);
    await pool.end();
  });

  it("a customer who only services bought notes is active, and is told so", async () => {
    const o = await newOrg("bought");
    await boughtNote(o.orgId);
    const r = await day30(o);
    expect([r.status, r.stored, r.rescueCards]).toEqual(["active", "active", 0]);
    expect(r.mail.to).toBe(o.email);
    expect(r.mail.templateData.alertMessage).toContain("30 days in: 1 note.");
  });

  it("so is one who only originated a note, and one who only has a lease", async () => {
    const originated = await newOrg("originated");
    await originatedNote(originated.orgId);
    expect((await day30(originated)).status).toBe("active");

    const landlord = await newOrg("landlord");
    const propertyId = await property(landlord.orgId);
    await q(`INSERT INTO rental_leases (organization_id, property_id, start_date, monthly_rent_cents, state) VALUES (${landlord.orgId}, ${propertyId}, '2026-01-01', 120000, 'TX')`);
    const r = await day30(landlord);
    expect(r.status).toBe("active");
    expect(r.mail.templateData.alertMessage).toContain("1 lease, 1 property.");
  });

  it("a property alone is some activity: at risk, not churned", async () => {
    const o = await newOrg("property");
    await property(o.orgId);
    const r = await day30(o);
    expect([r.status, r.stored, r.rescueCards]).toEqual(["at_risk", "at_risk", 1]);
    expect(r.mail.templateData.alertMessage).toContain("you have 1 property in");
  });

  it("another org's notes, and a deleted note, are not activity", async () => {
    const other = await newOrg("other");
    await boughtNote(other.orgId);
    const o = await newOrg("empty");
    await originatedNote(o.orgId, true);
    const r = await day30(o);
    expect([r.status, r.stored, r.rescueCards]).toEqual(["churned", "churned", 1]);
    expect(r.mail.templateData.alertMessage).toContain("we don't see any activity yet");
  });
});

describe("the day-30 email", () => {
  const none = { leadCount: 0, dealCount: 0, noteCount: 0, leaseCount: 0, propertyCount: 0 };

  it("names only what is in the book, with its plurals", async () => {
    const { day30BookLine } = await import("../../server/services/day30Activation");
    expect(day30BookLine({ leadCount: 1200, dealCount: 1, noteCount: 2, leaseCount: 0, propertyCount: 3 })).toBe("1,200 leads, 1 deal, 2 notes, 3 properties");
    expect(day30BookLine(none)).toBe("");
  });

  it("promises no trial change and carries no link of its own", async () => {
    const { day30Email } = await import("../../server/services/day30Activation");
    for (const verdict of ["active", "at_risk", "churned"] as const) {
      const { body } = day30Email(verdict, { ...none, leadCount: 1 });
      expect(body, verdict).not.toMatch(/trial|on us|https?:\/\//i);
      expect(body, verdict).toMatch(/Reply to this email or write to \S+@\S+/);
    }
  });
});
