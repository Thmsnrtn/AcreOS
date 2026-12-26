## 2026-12-21 — The product's name and address are written in one file

The product was renamed to Eighty Chains. This is the groundwork: one file holds the name, the main address and the mailboxes, and everything else reads it.

## What was wrong

- **Dead links when `APP_URL` is unset.** About 35 places fell back to an `app.` address that does not exist in DNS: the dashboard link in the welcome email, the team invitation link, unsubscribe links, printed QR codes, shared deal links. The phone app was set to open that address too.
- **The address was typed out in about 100 files**, so changing it meant finding every copy.
- **Some copies had the wrong ending** (`acreos.com` instead of `acreos.io`). A support message told customers to write to it, and the article publisher allowed links to it while refusing links to our own site.

## What changed

- `shared/brand.ts` holds `PRODUCT_NAME`, `MAIN_DOMAIN`, `APP_ORIGIN`, the mailboxes and the default sender name. `MAIN_DOMAIN` is still `acreos.io`; it becomes `eightychains.com` in one line when that domain answers.
- Server links go through `appOrigin()`, which falls back to `APP_ORIGIN`. Environment variable names and their order did not change. A shared deal link now keeps a customer's own verified domain.
- Sign-in cookies, sign-out and links in published articles accept the main domain and every earlier one. CORS does the same, but only on a deployment whose `APP_URL` is one of ours, so staging gains nothing.
- The new name shows where one place builds it at run time: the default email sender name, the email header and footer line, the borrower legend, page titles, search data and the fallback brand name.
- The sitemap and discovery-file generators read the same file.

## Proof

- Four new test files, 45 tests: `brandSingleSource` (no source file writes one of our domains; reads parsed text, not comments), `brandStaticFiles` (HTML, robots, sitemap, discovery files, email copy, phone app), `brandDomainMove` (runs the server code with the one line changed) and `dealShareLinkOrigin`.
- 14 deliberate breaks, one at a time, each turned a test red and was restored. They include the address split across two joined strings, a dead `app.` line in robots.txt, sign-out clearing one domain only, and CORS opened to every deployment.
- Neighbours: about 330 test files that touch the changed code. Five failed in the first run. Four pinned the old name or the dead address and now read the brand file, with a dated comment. One timed out on the busy machine and passed when run again.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- The address switch itself: the `MAIN_DOMAIN` line, then every file `brandStaticFiles.test.ts` lists. The terms and privacy pages are among them, so their text needs the founder's approval first.
- Hosts that did not move with this change, because they name services as they run today: the sign-in host, the inbound reply host, the desktop app's update hosts, and the GitHub workflows' health checks.
- Before the old domain's registration ends, take it out of `LEGACY_DOMAINS`. Letters already mailed carry QR codes on it, and emails already sent carry unsubscribe links on it.
- `docs.`, `api.` and `api-staging.` appear in API documentation text. They follow `MAIN_DOMAIN`, but nothing in this repository shows they are served.
- The remaining copy that says the old name is a separate change.
