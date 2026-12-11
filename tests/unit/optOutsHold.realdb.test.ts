/**
 * Opt-outs hold — against a REAL database. SYNTHETIC data; nothing is sent.
 *
 * Sends audit (#1099):
 *  - SND-1: the counterparty email chokepoint never read the lead's own
 *    opt-out, so operator compose, Pax send_email and workflow send_email
 *    mailed a lead who had replied STOP or been marked do-not-contact.
 *  - SND-2: one inbound START cleared do-not-contact on EVERY lead at the
 *    number and stamped each `sms_double_optin` (written consent, so
 *    cold-textable) — operator do-not-contacts and never-consented leads
 *    included.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("optOutsHold.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert: vi.fn().mockResolvedValue({}) }));
vi.mock("../../server/services/systemActivityLogger", () => ({ logActivity: vi.fn().mockResolvedValue(undefined) }));

const tag = `snd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
// A 555-01xx number: reserved for fiction.
const PHONE = `+1202555${String(Math.floor(Math.random() * 90) + 10).padStart(4, "01")}`;
let orgId = 0;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}
const lead = async (name: string, extra: string, values: string) =>
  Number(
    (
      await q(
        `INSERT INTO leads (organization_id, first_name, last_name, type, status, source, phone, email${extra})
         VALUES (${orgId}, '${name}', '${tag}', 'seller', 'active', 'import', '${PHONE}', '${name.toLowerCase()}.${tag}@example.com'${values}) RETURNING id`,
      )
    )[0].id,
  );
const get = async (id: number) =>
  (await q(`SELECT do_not_contact, opt_out_date, opt_out_reason, tcpa_consent, consent_source FROM leads WHERE id = ${id}`))[0];

describe.runIf(realDbAvailable)("opt-outs hold (sends audit SND-1 / SND-2)", () => {
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    delete process.env.SIMULATION_MODE;
    orgId = Number((await q(`INSERT INTO organizations (name, slug, owner_id) VALUES ('${tag}', '${tag}', '${tag}-o') RETURNING id`))[0].id);
    ids.noSource = await lead("Ann", "", "");
    ids.website = await lead("Bo", ", tcpa_consent, consent_source", ", true, 'website'");
  }, 60_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      await q(`DELETE FROM lead_consent_events WHERE organization_id = ${orgId}`).catch(() => undefined);
      await q(`DELETE FROM activity_log WHERE organization_id = ${orgId}`).catch(() => undefined);
      await q(`DELETE FROM leads WHERE organization_id = ${orgId}`).catch(() => undefined);
      await q(`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("STOP opts out every lead at the number, as before", async () => {
    const { processOptKeyword } = await import("../../server/services/tcpaCompliance");
    await processOptKeyword(orgId, PHONE, "STOP", `SM${tag}1`);
    for (const id of [ids.noSource, ids.website]) {
      expect(await get(id)).toMatchObject({ do_not_contact: true, tcpa_consent: false });
    }
    // Then, after the STOP: an operator marks a third lead at the number
    // do-not-contact, and a fourth arrives having never consented.
    ids.operator = await lead("Cy", ", do_not_contact, opt_out_date, opt_out_reason, tcpa_consent, consent_source", ", true, now(), 'Operator: owner asked not to be contacted', true, 'website'");
    ids.fresh = await lead("Di", "", "");
  });

  it("START lifts only the STOP this number sent, restores only consent on record, and invents none", async () => {
    const { processOptKeyword } = await import("../../server/services/tcpaCompliance");
    const { hasWrittenSmsConsent } = await import("../../server/services/leadContactability");
    await processOptKeyword(orgId, PHONE, "START", `SM${tag}2`);

    // Opted out by its own STOP, no consent on record: reachable again, not consented.
    const ann = await get(ids.noSource);
    expect(ann).toMatchObject({ do_not_contact: false, opt_out_date: null, opt_out_reason: null, tcpa_consent: false, consent_source: null });

    // Opted out by its own STOP, website consent on record: that consent restored, and only that.
    const bo = await get(ids.website);
    expect(bo).toMatchObject({ do_not_contact: false, opt_out_date: null, tcpa_consent: true, consent_source: "website" });

    // The operator's do-not-contact is not lifted by a text.
    const cy = await get(ids.operator);
    expect(cy).toMatchObject({ do_not_contact: true, opt_out_reason: "Operator: owner asked not to be contacted" });
    const notApplied = await q(`SELECT 1 FROM activity_log WHERE organization_id = ${orgId} AND entity_id = ${ids.operator} AND action = 'tcpa_opt_in_not_applied'`);
    expect(notApplied).toHaveLength(1);

    // A lead that never opted out is not granted anything by a START.
    expect(await get(ids.fresh)).toMatchObject({ do_not_contact: false, tcpa_consent: false, consent_source: null });

    // No lead was stamped written consent by the keyword.
    const stamped = await q(`SELECT id FROM leads WHERE organization_id = ${orgId} AND consent_source = 'sms_double_optin'`);
    expect(stamped).toHaveLength(0);
    const cold = (await q(`SELECT tcpa_consent, consent_source FROM leads WHERE organization_id = ${orgId} AND id IN (${ids.noSource}, ${ids.fresh})`))
      .map((r) => hasWrittenSmsConsent({ tcpaConsent: r.tcpa_consent as boolean, consentSource: r.consent_source as string | null }));
    expect(cold).toEqual([false, false]);

    // The re-subscribe is recorded as what it is.
    const events = await q(`SELECT source FROM lead_consent_events WHERE organization_id = ${orgId} AND lead_id = ${ids.website} AND source = 'inbound_start'`);
    expect(events.length).toBeGreaterThan(0);
  });

  it("smsService's inbound STOP writes a reason START recognises", async () => {
    const { optOutCameFromInboundText, INBOUND_TEXT_OPT_OUT_KINDS } = await import("../../server/services/leadContactability");
    expect(optOutCameFromInboundText(`${INBOUND_TEXT_OPT_OUT_KINDS[0]}: "STOP" (MessageSid SM1)`)).toBe(true);
    expect(optOutCameFromInboundText("Operator: owner asked not to be contacted")).toBe(false);
    expect(optOutCameFromInboundText("import_dnc_flag")).toBe(false);
    expect(optOutCameFromInboundText(null)).toBe(false);
  });

  it("counterparty email to an opted-out lead is refused before anything is sent; a reachable lead gets past the check", async () => {
    const { emailService } = await import("../../server/services/emailService");
    const optedOutAddress = `cy.${tag}@example.com`; // the operator do-not-contact lead
    const refused = await emailService.sendEmail({
      to: optedOutAddress, subject: "Hello", html: "<p>hi</p>", text: "hi", organizationId: orgId, purpose: "counterparty",
    });
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/opted out/i);

    // Case and whitespace do not hide the lead.
    const upper = await emailService.sendEmail({
      to: optedOutAddress.toUpperCase(), subject: "Hello", html: "<p>hi</p>", text: "hi", organizationId: orgId, purpose: "counterparty",
    });
    expect(upper.error).toMatch(/opted out/i);

    // A reachable lead passes this check and stops later, at the org's
    // missing sending identity — never at the opt-out.
    const reachable = await emailService.sendEmail({
      to: `ann.${tag}@example.com`, subject: "Hello", html: "<p>hi</p>", text: "hi", organizationId: orgId, purpose: "counterparty",
    });
    expect(reachable.success).toBe(false);
    expect(reachable.error ?? "").not.toMatch(/opted out/i);

    // A transactional notice (servicing an existing loan) is not outreach.
    const transactional = await emailService.sendEmail({
      to: optedOutAddress, subject: "Statement", html: "<p>s</p>", text: "s", organizationId: orgId, purpose: "counterparty", transactional: true,
    });
    expect(transactional.error ?? "").not.toMatch(/opted out/i);
  });

  it("the address is read from a display name, and a hostile one cannot stall the check (CodeQL polynomial regex)", async () => {
    const { leadAtAddressHasOptedOut } = await import("../../server/services/leadEmailOptOut");
    const optedOutAddress = `cy.${tag}@example.com`;
    expect(await leadAtAddressHasOptedOut(orgId, `Cy <${optedOutAddress}>`)).toBe(true);
    expect(await leadAtAddressHasOptedOut(orgId, `"Cy <x>" <${optedOutAddress.toUpperCase()}>`)).toBe(true);
    expect(await leadAtAddressHasOptedOut(orgId, `Ann <ann.${tag}@example.com>`)).toBe(false);
    // A run of '<' with no '>' made /<([^>]+)>/ quadratic: 100,000 of them
    // took over 3 s. A linear scan answers at once.
    const started = Date.now();
    expect(await leadAtAddressHasOptedOut(orgId, "<".repeat(100_000) + "=")).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
