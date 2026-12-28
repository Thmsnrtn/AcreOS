/**
 * Files that cannot import shared/brand.ts still carry the product's address:
 * the HTML shell, robots.txt, the sitemap, the discovery files, served JSON,
 * the legal documents and the email copy (2026-12-21). Every mention of one of
 * our domains in them must be MAIN_DOMAIN, so the one-line change in
 * shared/brand.ts turns this red until each of them follows.
 *
 * To follow it: node scripts/generate-sitemap.mjs, npx tsx
 * scripts/generate-llms-txt.mjs, the regenerate commands in
 * staticDataServedAsData.test.ts, and an edit for the rest.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { APP_ORIGIN, BRAND_EMAIL, MAIN_DOMAIN } from "../../shared/brand";
import { TRUST_SECTIONS } from "../../client/src/data/trust-content-data";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");

/** Text that is not program source, under everything the site serves or a person pastes from. */
const TEXT = /\.(html|json|xml|txt|md|js|css|svg|webmanifest)$/;
const ROOTS: Record<string, number> = { "client/public": 20, "client/src": 5, "content/emails": 1, "content/marketing": 1 };
const FILES = ["client/index.html", "client/founder.html"];

/** The sign-in service's own host (server/middleware/clerkProxy.ts): not the main address. */
const OTHER_HOSTS: Record<string, string[]> = {
  "client/index.html": ["clerk.acreos.io"],
  "client/founder.html": ["clerk.acreos.io"],
};

function textFiles(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) return textFiles(p);
    return TEXT.test(e.name) ? [p] : [];
  });
}

const TOKEN = /[\w.+-]*@?[\w.-]*(?:acreos\.(?:io|com|fly\.dev)|(?:eighty|80)chains\.com|(?<!\bcom\.)rangemeridian\.(?:com|app))(?![\w-])/gi;
const mentions = (text: string) => text.match(TOKEN) ?? [];
const follows = (token: string) => token === MAIN_DOMAIN || (token.includes("@") && token.endsWith(`@${MAIN_DOMAIN}`));

const population = [...FILES, ...Object.keys(ROOTS).flatMap(textFiles)];

describe("files that cannot import the brand module", () => {
  it("name only MAIN_DOMAIN", () => {
    const wrong = population.flatMap((f) =>
      mentions(read(f)).filter((t) => !follows(t) && !OTHER_HOSTS[f]?.includes(t)).map((t) => `${f}: ${t}`),
    );
    expect(wrong, `these must say ${MAIN_DOMAIN}`).toEqual([]);
  });

  it("are all read", () => {
    for (const [root, floor] of Object.entries(ROOTS)) {
      expect(population.filter((f) => f.startsWith(`${root}/`)).length, root).toBeGreaterThanOrEqual(floor);
    }
    // The ones known to carry the address: silence here is a file that stopped being read.
    for (const f of [
      "client/index.html", "client/public/robots.txt", "client/public/sitemap.xml",
      "client/public/.well-known/llms.txt", "client/public/.well-known/ai-plugin.json", "client/public/.well-known/security.txt",
      "client/public/trust-content.json", "client/public/external-watchdogs.json",
      "client/src/legal/privacy-policy.html", "client/src/legal/terms-of-service.html",
      "content/emails/onboarding-sequence.md", "content/marketing/referral-copy.md",
    ]) {
      expect(population, f).toContain(f);
      expect(mentions(read(f)).filter(follows).length, f).toBeGreaterThan(0);
    }
    for (const [f, hosts] of Object.entries(OTHER_HOSTS)) for (const h of hosts) expect(mentions(read(f)), f).toContain(h);
  });

  it("the shell, robots and sitemap carry the addresses crawlers read", () => {
    const html = read("client/index.html");
    expect(html).toContain(`<meta property="og:url" content="${APP_ORIGIN}/" />`);
    expect(html).toContain(`<meta property="og:image" content="${APP_ORIGIN}/`);
    const sitemaps = read("client/public/robots.txt").match(/^Sitemap: .*$/gm) ?? [];
    expect(sitemaps.length).toBeGreaterThanOrEqual(4);
    expect(sitemaps.every((l) => l.startsWith(`Sitemap: ${APP_ORIGIN}/`))).toBe(true);
    const locs = read("client/public/sitemap.xml").match(/<loc>[^<]*<\/loc>/g) ?? [];
    expect(locs.length).toBeGreaterThan(20);
    expect(locs.every((l) => l.startsWith(`<loc>${APP_ORIGIN}/`))).toBe(true);
  });

  it.each([
    ["an app. host", "https://app.acreos.io/x"],
    ["the forwarding domain", "https://80chains.com"],
    ["the hosting provider's name", "https://acreos.fly.dev/terms"],
    ["a mailbox elsewhere", "support@acreos.com"],
  ])("does not accept %s", (_n, text) => {
    expect(mentions(text)).toHaveLength(1);
    expect(mentions(text).some(follows)).toBe(false);
  });
});

describe("the other places the address is copied to", () => {
  it("the trust page's arbitration address is the legal mailbox", () => {
    const lines = TRUST_SECTIONS.flatMap((s) => s.lines).flatMap(mentions);
    expect(lines).toEqual([BRAND_EMAIL.legal]);
  });

  it("the phone app opens the main address", async () => {
    // By path, so the test type-check does not pull in a root config neither tsconfig includes.
    const file = path.join(ROOT, "capacitor.config.ts");
    const config: { default: { server?: { url?: string } } } = await import(/* @vite-ignore */ file);
    expect(config.default.server?.url).toBe(APP_ORIGIN);
  });

  it("plain-node scripts read the same values", async () => {
    const lib: { MAIN_DOMAIN: string; APP_ORIGIN: string } = await import("../../scripts/lib/brand.mjs");
    expect(lib.MAIN_DOMAIN).toBe(MAIN_DOMAIN);
    expect(lib.APP_ORIGIN).toBe(APP_ORIGIN);
  });
});
