/**
 * The origin every absolute AcreOS URL is built on — never the request's
 * Host or Origin header.
 *
 * A URL built from `${req.protocol}://${req.get("host")}` takes its origin
 * from whoever sent the request. Where that URL is stored, emailed, handed to
 * a third party (a Stripe Checkout success/cancel URL, an OAuth redirect URI)
 * or carries a credential (a borrower portal link), a forged Host header
 * makes AcreOS mint a link to someone else's origin. The rule (risk-auth
 * audit AUTH-8, #1099; G-1 internal review 2026-12-08) is that the origin
 * comes from configuration:
 *
 *   1. A request that arrived on an organization's VERIFIED white-label
 *      domain keeps that domain — but only for that organization. The domain
 *      is the one `whiteLabelDomainMiddleware` resolved against an ACTIVE
 *      white-label config, not the raw header, so a Host header alone can
 *      never select it.
 *   2. Otherwise `APP_URL`, falling back to the production app origin.
 *
 * `appOriginReadsNoRequestHeader.test.ts` holds every Host/Origin header read
 * in `server/` to an enumerated set of files with reasons (domain routing,
 * CORS, proxying, webhook signature checks); a URL-building site is not one
 * of them.
 */

import type { Request } from "express";

const DEFAULT_APP_ORIGIN = "https://app.acreos.io";

/** `APP_URL` without a trailing slash, or the production app origin. */
function configuredAppOrigin(): string {
  const raw = (process.env.APP_URL || "").trim();
  return (raw || DEFAULT_APP_ORIGIN).replace(/\/+$/, "");
}

/**
 * The origin for a URL that belongs to `organizationId`.
 *
 * Pass the organization whose customer the URL is for (the borrower's lender,
 * the subscribing org). Leave it out for a URL with no tenant, which then
 * always uses the configured origin.
 */
export function appOrigin(req?: Pick<Request, "whiteLabelOrg"> | null, organizationId?: number | null): string {
  const wl = req?.whiteLabelOrg;
  if (wl && wl.domain && organizationId != null && wl.orgId === organizationId) {
    return `https://${wl.domain}`;
  }
  return configuredAppOrigin();
}
