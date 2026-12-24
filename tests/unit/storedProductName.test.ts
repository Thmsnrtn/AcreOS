/**
 * Text this app stored before a rename is shown under the current name, and
 * only that text: a sentence a person wrote or edited is theirs.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { whiteLabelConfigs } from "@shared/schema";
import { currentBrandNames, currentStoredText } from "../../server/utils/storedProductName";
import { customerFacingAgentName } from "../../server/services/customerComms/supportTicketView";

const rows = vi.hoisted(() => ({ existing: [] as unknown[], brand: null as unknown, inserted: [] as Array<Record<string, unknown>> }));
vi.mock("../../server/db", () => ({
  db: {
    // Any select, however it is narrowed, answers with the stored rows.
    select: () => {
      const query: Record<string, unknown> = { then: (ok: (v: unknown) => unknown) => Promise.resolve(rows.existing).then(ok) };
      for (const step of ["from", "where", "orderBy", "limit", "innerJoin", "leftJoin", "groupBy"]) query[step] = () => query;
      return query;
    },
    query: { brandProfiles: { findFirst: async () => rows.brand } },
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        rows.inserted.push(v);
        return { returning: async () => [{ ...v, createdAt: null, updatedAt: null }] };
      },
    }),
  },
}));

import type { Express } from "express";
import { whiteLabelService } from "../../server/services/whiteLabelService";
import { featureFlagService } from "../../server/services/featureFlags";
import { getAcreosBrandProfile, getBrandProfileBySlug } from "../../server/services/cmo/brandProfiles";
import { registerCcrTemplateRoutes } from "../../server/routes-ccr-templates";
import { registerCmoRoutes } from "../../server/routes-cmo";

/** Calls the last handler a route file registered for GET `url` and returns the JSON it sent. */
async function getJson(register: (app: Express) => void, url: string, params: Record<string, string> = {}) {
  const handlers = new Map<string, (req: unknown, res: unknown) => unknown>();
  const app = new Proxy({}, {
    get: (_t, method) => (route: string, ...chain: Array<(req: unknown, res: unknown) => unknown>) => {
      if (method === "get") handlers.set(route, chain[chain.length - 1]);
    },
  });
  register(app as Express);
  let sent: unknown;
  const res = { status: () => res, json: (body: unknown) => { sent = body; return res; } };
  const handler = handlers.get(url);
  if (!handler) throw new Error(`no GET ${url}`);
  await handler({ params, query: {}, organization: { id: 2 } }, res);
  return JSON.stringify(sent);
}

const read = (p: string) => fs.readFileSync(path.join(__dirname, "..", "..", p), "utf8");

describe("stored text from before the rename", () => {
  it("shows the database's own footer default under the current name", () => {
    const column = getTableConfig(whiteLabelConfigs).columns.find((c) => c.name === "footer_text");
    expect(typeof column?.default).toBe("string");
    expect(currentStoredText(String(column?.default))).toBe("Powered by RangeMeridian");
  });

  it("knows the exact seeded template note and flag description", () => {
    const note = /'(GENERIC TEMPLATE — review with a licensed attorney before recording\. [^']*jurisdiction\.)'/.exec(read("scripts/migrate.mjs"))?.[1];
    const flag = /'AVM™ Valuation',\s*'([^']+)'/.exec(read("migrations/0008_feature_flags_pricing_growth.sql"))?.[1];
    for (const stored of [note, flag]) {
      expect(stored, "the seed moved or changed wording").toBeTruthy();
      const shown = currentStoredText(String(stored));
      expect(shown).toContain("RangeMeridian");
      expect(shown).not.toMatch(/acreos/i);
    }
  });

  // 2026-12-24: renamed a second time. Rows written under EITHER earlier name read as the current one.
  it("shows every one of those texts under the current name, whichever earlier name it was stored with", () => {
    const written = (name: string) => [
      `Powered by ${name}`,
      `GENERIC TEMPLATE — review with a licensed attorney before recording. ${name} does not warrant fitness for any specific jurisdiction.`,
      `${name} Valuation Model – automated property AVM`,
      name,
      `Pax helps investigate records and prepare work inside ${name}`,
    ];
    for (const earlier of ["AcreOS", "Eighty Chains"]) expect(written(earlier).map(currentStoredText), earlier).toEqual(written("RangeMeridian"));
  });

  it("leaves anything a person wrote alone", () => {
    for (const own of ["Powered by AcreOS and Big Sky", "Powered by Eighty Chains and Big Sky", "powered by acreos", "Big Sky Land Desk", "", null, undefined]) {
      expect(currentStoredText(own)).toBe(own);
    }
  });

  it("brings the seeded ad brand profile up to date and keeps the founder's edits", () => {
    const shown = currentBrandNames({ id: 1, displayName: "AcreOS", usps: ["Pax helps investigate records and prepare work inside AcreOS", "Mine, about AcreOS notes"] });
    expect(shown).toEqual({ id: 1, displayName: "RangeMeridian", usps: ["Pax helps investigate records and prepare work inside RangeMeridian", "Mine, about AcreOS notes"] });
  });

  it("still credits Pax for replies signed the old way", () => {
    for (const signature of ["Pax (AcreOS Support)", "AcreOS Support (AI)", "Pax (Eighty Chains Support)", "Eighty Chains Support (AI)", "Pax (RangeMeridian Support)", "RangeMeridian Support (AI)"]) {
      expect(customerFacingAgentName(signature), signature).toBe("Pax");
    }
  });
});

describe("white-label settings", () => {
  it("a new tenant is written with the current footer, not the column default", async () => {
    rows.existing = [];
    rows.inserted = [];
    const created = await whiteLabelService.createTenant(1, 2, { brandName: "Big Sky Land Desk" });
    expect(rows.inserted[0]?.footerText).toBe("Powered by RangeMeridian");
    expect(created.footerText).toBe("Powered by RangeMeridian");
  });

  it("a tenant stored with the old default reads as the current name", async () => {
    rows.existing = [{ organizationId: 2, brandName: "Big Sky Land Desk", footerText: "Powered by AcreOS", createdAt: null, updatedAt: null }];
    expect((await whiteLabelService.getConfig(2))?.footerText).toBe("Powered by RangeMeridian");
    rows.existing = [{ organizationId: 2, brandName: "Big Sky Land Desk", footerText: "Run by Big Sky", createdAt: null, updatedAt: null }];
    expect((await whiteLabelService.getConfig(2))?.footerText).toBe("Run by Big Sky");
  });
});

describe("a white-label name saved as our own", () => {
  it("reads as the current name, so screens that compare against it still show our logo", async () => {
    rows.existing = [{ organizationId: 2, brandName: "AcreOS", createdAt: null, updatedAt: null }];
    expect((await whiteLabelService.getConfig(2))?.brandName).toBe("RangeMeridian");
    rows.existing = [{ organizationId: 2, brandName: "Big Sky Land Desk", createdAt: null, updatedAt: null }];
    expect((await whiteLabelService.getConfig(2))?.brandName).toBe("Big Sky Land Desk");
  });
});

describe("every read of that stored text shows the current name", () => {
  const NOTE = "GENERIC TEMPLATE — review with a licensed attorney before recording. AcreOS does not warrant fitness for any specific jurisdiction.";
  const BRAND = { id: 1, slug: "acreos", displayName: "AcreOS", usps: ["Pax helps investigate records and prepare work inside AcreOS"] };

  it("covenant template notes, in the list and on their own", async () => {
    rows.existing = [{ id: "t1", organizationId: null, notes: NOTE }];
    for (const sent of [await getJson(registerCcrTemplateRoutes, "/api/ccr-templates"), await getJson(registerCcrTemplateRoutes, "/api/ccr-templates/:id", { id: "t1" })]) {
      expect(sent).toContain("RangeMeridian does not warrant");
      expect(sent).not.toContain("AcreOS");
    }
  });

  it("feature flag descriptions", async () => {
    rows.existing = [{ key: "feature_avm", label: "AVM", description: "AcreOS Valuation Model – automated property AVM", state: "on", audience: {}, enabled: true }];
    const wanted = "RangeMeridian Valuation Model – automated property AVM";
    expect((await featureFlagService.getAll()).map((f) => f.description)).toEqual([wanted]);
    expect((await featureFlagService.getByKey("feature_avm"))?.description).toBe(wanted);
  });

  it("the ad brand profile, from the service and from the founder's screens", async () => {
    rows.existing = [];
    rows.brand = BRAND;
    for (const sent of [
      JSON.stringify(await getAcreosBrandProfile()),
      JSON.stringify(await getBrandProfileBySlug("acreos")),
      await getJson(registerCmoRoutes, "/api/founder/cmo/brand-profile"),
      await getJson(registerCmoRoutes, "/api/founder/cmo/dashboard"),
    ]) {
      expect(sent).toContain('"displayName":"RangeMeridian"');
      expect(sent).toContain("inside RangeMeridian");
      expect(sent).not.toContain("AcreOS");
    }
  });
});
