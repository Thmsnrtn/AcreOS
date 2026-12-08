/**
 * Sample tax rows (APN "SAMPLE-…") are not real activity. Two things must hold
 * and a green run of either one without the other would be decoration:
 *   1. the predicates select on the SAME marker the seeder writes;
 *   2. the one production reader that ACTS on certificates (the nightly
 *      redemption-clock job: alerts, calendar events) applies the predicate to
 *      the query that reads them.
 * The end-to-end behaviour (a sample cert inside 30 days raises no alert) is in
 * sampleTaxRows.realdb.test.ts, which runs where a database exists.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { realTaxCertificate } from "../../server/services/onboarding/sampleFilters";
import { SAMPLE_APN_PREFIX } from "../../server/services/onboarding/sampleSeeder";
import { buildSampleTaxFixtures } from "../../server/services/onboarding/sampleTaxFixtures";

const dialect = new PgDialect();
const render = (q: ReturnType<typeof realTaxCertificate>) => dialect.sqlToQuery(q);

describe("sample tax predicates key on the marker the seeder writes", () => {
  it("the certificate predicate excludes the seeder's APN prefix", () => {
    const { sql: text, params } = render(realTaxCertificate());
    expect(text).toContain('"tax_certificates"."apn"');
    expect(text).toContain("NOT LIKE");
    expect(params).toEqual([`${SAMPLE_APN_PREFIX}%`]);
  });

  it("every fixture row carries the marker, so every row is excluded by the predicates", () => {
    const fx = buildSampleTaxFixtures();
    const apns = [...fx.certificates.map((c) => c.apn), ...fx.lots.map((l) => l.apn)];
    expect(apns.length).toBeGreaterThan(0);
    for (const apn of apns) expect(apn.startsWith(SAMPLE_APN_PREFIX), apn).toBe(true);
  });
});

describe("the nightly redemption-clock job excludes sample certificates", () => {
  const src = stripComments(readFileSync(join(__dirname, "../../server/jobs/redemptionClockRefresh.ts"), "utf8"));
  it("applies realTaxCertificate() to the query that reads active certificates", () => {
    const from = src.indexOf(".from(taxCertificates)");
    expect(from).toBeGreaterThan(-1);
    const where = src.slice(from, src.indexOf(";", from));
    expect(where).toContain("realTaxCertificate()");
    expect(where).toContain('"active"');
  });
});
