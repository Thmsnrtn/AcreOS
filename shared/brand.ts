/**
 * The one place the product's name, main address and mailboxes are written.
 *
 * Every link, sender address and support contact in server/, client/src/ and
 * shared/ derives from here. tests/unit/brandSingleSource.test.ts fails when a
 * source file writes one of our domains itself, and
 * tests/unit/brandStaticFiles.test.ts holds the files that cannot import this
 * module (index.html, robots.txt, the sitemap, served JSON) to MAIN_DOMAIN.
 *
 * Deployments still override the origin with APP_URL: server code builds links
 * with appOrigin() (server/utils/appOrigin.ts), which falls back to APP_ORIGIN.
 *
 * Browser-safe and side-effect free. No secrets, nothing organization-specific.
 */

/** The product's name, in full, wherever a person reads it. */
export const PRODUCT_NAME = "RangeMeridian";

/**
 * The address the app and the public site share. There is no separate `app.`
 * host. This line changes to "rangemeridian.com" when that domain answers;
 * everything below follows it.
 */
export const MAIN_DOMAIN: string = "acreos.io";

/**
 * Earlier main domains that must keep working: cookies set there, links
 * already sent, pages already published. Remove an entry BEFORE its
 * registration lapses, because these are trusted for CORS and links.
 */
const LEGACY_DOMAINS: readonly string[] = ["acreos.io"];

/** MAIN_DOMAIN first, then every earlier one, without repeats. */
export const OWN_DOMAINS: readonly string[] = [...new Set([MAIN_DOMAIN, ...LEGACY_DOMAINS])];

/** `https://` origin of the app and the site, without a trailing slash. */
export const APP_ORIGIN = `https://${MAIN_DOMAIN}`;

/**
 * Which of our domains a host (optionally with a port) belongs to, itself or
 * as a subdomain; null for anyone else's host.
 */
export function ownDomainOf(host: string): string | null {
  const name = host.trim().toLowerCase().replace(/:\d+$/, "");
  return OWN_DOMAINS.find((d) => name === d || name.endsWith(`.${d}`)) ?? null;
}

/** The mailboxes the product publishes or sends from. */
export const BRAND_EMAIL = {
  support: `support@${MAIN_DOMAIN}`,
  privacy: `privacy@${MAIN_DOMAIN}`,
  legal: `legal@${MAIN_DOMAIN}`,
  security: `security@${MAIN_DOMAIN}`,
  sales: `sales@${MAIN_DOMAIN}`,
  alignment: `alignment@${MAIN_DOMAIN}`,
  api: `api@${MAIN_DOMAIN}`,
  alerts: `alerts@${MAIN_DOMAIN}`,
  unsubscribe: `unsubscribe@${MAIN_DOMAIN}`,
  noReply: `noreply@${MAIN_DOMAIN}`,
  /** Contact given to public-data sources that ask for one. */
  data: `data@${MAIN_DOMAIN}`,
  /** Actor recorded for actions no person took. */
  system: `system@${MAIN_DOMAIN}`,
} as const;

/** The From: name on mail the product itself sends (AWS_SES_FROM_NAME overrides it). */
export const EMAIL_SENDER_NAME = PRODUCT_NAME;
