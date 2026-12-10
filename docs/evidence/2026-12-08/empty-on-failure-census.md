# Empty-on-failure census — DEFECT-0281 (2026-12-08)

A census of every client read whose **failure path** yields a literal a caller
renders. It closes DEFECT-0281: the regex ratchet
`scripts/ratchets/empty-on-failure.json` reads one spelling of this defect
(`if (!x.ok) return <empty>` and `.ok ? .json() : <empty>`), and is at 0 over
that spelling.

## How it was taken

- **Parser.** The TypeScript compiler API, in `tests/helpers/emptyOnFailure.ts`. It never reads comments. The census
  printer is `scripts/census-empty-on-failure.ts`, and the gate is
  `tests/unit/readFailureIsNeverAnAnswer.test.ts`. All three use the same walker.
- **Population.**
  - Every `client/src/**/*.{ts,tsx}` file (`.d.ts` excluded).
  - A READ is a call to `fetch` / `<x>.fetch`, `apiRequest`, `fetchJsonArray`, `contractRequest` or `strictFetch`. A
    write is excluded: a literal non-GET method outside a queryFn.
  - Every `queryFn` body also counts as a read, whatever it calls.
- **Measured on main (9ba533a).**

  | Measure | Count |
  |---|---|
  | Files | 1,013 |
  | Reads | 547 |
  | queryFn bodies | 471 |
  | Writes (excluded) | 765 |
  | Sites | 41 |
- **Shapes.**

  | Shape | What it matches |
  |---|---|
  | `not-ok-branch` | An `if` on `!r.ok`, `r.ok === false`, `!r.ok \|\| …`, or `r.ok … else`. Its failure arm returns a literal or calls `setX(literal)`. |
  | `not-ok-ternary` | `r.ok ? … : literal` |
  | `catch-handler` | `.catch(h)` or `.then(ok, h)` on a read chain, where `h` returns a literal and the chain's value is used, or `h` calls `setX(literal)`. |
  | `try-catch` | A `try` that holds a read; its `catch` returns a literal or calls a setter with one. |
  | `unchecked-fallback` | `x ?? literal` or `x \|\| literal` over a body parsed from a read with no ok-check on its path. |
- **Excluded by structure.** A green canary proves each exclusion.
  - An error-body parse: `.json()` or `.text()` caught inside a not-ok branch, a `status >= 400` branch or a `catch` clause.
  - A checked read followed by a shape default.
  - A bare fire-and-forget `.catch(() => {})`.
- **Literal** means:
  - `[]`, `{}`, and array or object literals built only of literals;
  - `null`, `undefined`, `void 0`, booleans, numbers and strings;
  - empty `new Map()` or `new Set()`;
  - a module-level `const` bound to any of these.

**The discriminator** comes from the ratchet's own triage history: *what is the
value a claim about?*

- **KEEP:**
  - a preference or local-first sync;
  - decorative context or configuration;
  - telemetry;
  - an error-body parse;
  - a fail-closed authority or consent check;
  - an explicit "unknown" the UI renders as unknown;
  - a literal that is itself the error state.
- **CONVERT:** a read about the customer's own data that renders as "you have
  none", "not configured" or "0".

## Counts

| | Sites |
|---|---|
| Found on main | **41** |
| CONVERTED (5 converted, 1 deleted with its orphan component, 2 whose claim was converted while an action-result literal stays) | **8** |
| KEEP | **33** |
| CONVERT-PENDING | **0** |

After this change, the gate measures 35 sites. These are the 33 KEEP sites plus the 2
push-notification sites, whose literal is the "did not subscribe" result. All 35 are held
by the gate's register to their exact counts. The final tree has
1,012 files, 546 reads and 470 queryFns.

## CONVERTED (8)

| Site (main) | Shape | What the failure said | Now |
|---|---|---|---|
| `components/research-summary-panel.tsx:163` `ResearchSummaryPanel` | try-catch → `null` | An outer `catch { return null }` swallowed the throw from `nullOn404`. The 2026-09-05 conversion was therefore void: a failed comps read rendered **"No comps data available for this parcel."** | The catch is gone, so a failure is a query error. The card renders `QueryErrorState`: "Couldn't load comps", with Retry. |
| `pages/outreach/mail/compose.tsx:149` `ComposeTab` (templates) | try-catch → `[]` | **"No templates yet. Save your first copy below to start tracking response rates."** This was shown about templates the page never read. The comment said the endpoint "doesn't exist yet"; it does (`server/routes-outreach-mail.ts`, a bare array). | It throws on failure, or on a non-array body. The card renders `QueryErrorState`: "Couldn't load templates", with Retry. |
| `pages/founder/money.tsx:860` `MoneyContent` | try-catch → `null` | A 200 whose body would not parse resolved to `null`. The CFO banner rendered that as **"Runway not yet modelable — no cash basis on the ledger."** It rendered the same line while the query was in **error** or **loading**, because the banner never saw the query state. | A parse failure throws, and the runway section's existing error and retry render it. The banner takes `summaryState` and says "Runway couldn't be read just now…" or "Reading runway…". |
| `hooks/use-is-founder.ts:26` / `:31` `useIsFounder` | try-catch + not-ok-branch → `false` | Adjudicated (below). Any failure was cached as "not a founder" for the session (`staleTime: Infinity`). | `nullOn404`: a 404 is the only "no", and any other failure is a query error with `meta.backgroundRead`, logged and not toasted. The hook still returns `false` while the answer is unknown, so the check fails closed. |
| `components/founder/DecisionQuality.tsx:37` `DecisionQuality` | not-ok-branch → an object of zeros | `{ totalDecisions: 0, approvalRate: 0, … }`, commented "if endpoint not available yet". | **Deleted.** The component had zero importers, an orphan of the retired founder dashboard. Its endpoint `/api/founder/intelligence/decision-quality` is not registered on the server, so the read could only ever fail. |
| `hooks/use-push-notifications.tsx:103` / `:105` `usePushNotifications` | try-catch + not-ok-branch → `false` | Every non-ok status (401, 500, a blip) toasted **"Push notifications are not configured on this server"** and set `isConfigured: false`. Only 503 means that (`server/routes-organization.ts`). | 503 still says "Not Configured". Any other status toasts "Couldn't check push setup" and leaves `isConfigured` alone. The `return false` stays, registered: it means "did not subscribe", which is true either way. |

### `use-is-founder.ts` — the adjudication DEFECT-0281 asked for

The rendered value **stays fail-closed (KEEP).** A hidden founder surface is not a
claim about the customer's data. Failing open would show founder UI to
customers, and `requireFounder` on the server is the boundary either way.

The defect was in the read: a 500 or a network blip became a cached `false`
that `staleTime: Infinity` kept for the whole session. That is exactly the
empty-on-failure shape, a failure stored as an answer.

The read is converted, as described in the table above.

## KEEP (33)

| Site (main) | Shape | Literal | Why it is not a claim about the customer's data |
|---|---|---|---|
| `components/mobile/FounderMobileBottomNav.tsx:108`, `:110` | catch-handler | `null` | `null` means a source was not read. The badge renders "?" (DEFECT-0129). |
| `components/mobile/FounderMobileBottomNav.tsx:109` | not-ok-branch | `null` | Same as the row above. |
| `pages/borrower-portal.tsx:667` / `:669` `BorrowerDashboard` | try-catch / not-ok-branch | `null` | The autopay switch is disabled and says "We couldn't check your autopay setup, so the switch is disabled." This was verified at the render. |
| `contexts/accessibility-context.tsx:97` | try-catch | `null` | Preference sync: local prefs are kept and the failure is logged. |
| `contexts/theme-context.tsx:136` | try-catch | `null` | Preference sync: the local theme is kept and the failure is logged. |
| `hooks/use-list-view.ts:70` | try-catch | `null` | Preference sync: local views are kept and the failure is logged. |
| `hooks/use-ui-state.ts:54` | try-catch | `null` | Preference sync: the local value is kept and the failure is logged. |
| `lib/version-check.ts:47` | try-catch | `null` | Telemetry: a missing SHA means this build check is skipped. |
| `contexts/feature-flags-context.tsx:42` / `:44` | try-catch / not-ok-branch | `{ flags: {}, loaded: true }` | Configuration, which fails closed (all flags off). |
| `contexts/tenant-theme-context.tsx:67` / `:69` | catch-handler / not-ok-ternary | default branding | Decorative. |
| `pages/outreach/mail/compose.tsx:131` `ComposeTab` (saved views) | try-catch | `[]` | The section renders only when views exist. A failure shows nothing and claims nothing. |
| `pages/sign-document.tsx:147` / `:154` | try-catch / not-ok-branch | `true` | E-SIGN consent fails closed: consent is required again. |
| `components/pax-copilot-rail.tsx:515` | catch-handler | `true` | `setSessionRestored(true)` is a flag. The failure is logged and a fresh thread opens. |
| `hooks/use-provider-status.ts:16` | catch-handler | `true` | `setFailed(true)`: callers say "couldn't check" (W10.1). |
| `components/settings/notification-quiet-hours.tsx:58` | catch-handler | `"failed"` | `setLoad("failed")`: the controls are disabled behind an alert with Retry (DEFECT-0278). |
| `hooks/useOfflineSync.ts:353` | try-catch | `'error'` | The sync status is the error. |
| `hooks/useOfflineSync.ts:381` | catch-handler | `true` | A queued-write replay; `true` classifies an HTTP error for retry. |
| `pages/blind-offer-wizard.tsx:359` | try-catch | `"error"` | The auto-load state is the error. |
| `pages/borrower-portal.tsx:888` `handleGenerateStatement` | try-catch | an error object | It is rendered as the error. |
| `pages/data-export.tsx:163` | try-catch | `"error"` | The archive state is the error. |
| `pages/finance.tsx:953` `fetchDunningData` | try-catch | `null` | The failure is toasted, and `null` tells the caller nothing was read. |
| `pages/founder/features.tsx:77` | not-ok-branch | `"Founder access required."` | An error message. |
| `pages/founder/solene-chat.tsx:320` | try-catch | `false` | A loading flag, set beside `setConvoListError(error)`. |
| `pages/property-tax.tsx:69` `lookupPortal` | try-catch | `null` | Set beside a "Couldn't look up portal" toast. |
| `pages/tools/landlocked.tsx:60` | try-catch | a sentence | `setError(...)`: an error message. |
| `pages/auction-worksheet.tsx:212` `apiPost` | catch-handler | `null` | A write helper (POST or PATCH). It parses the error body before the ok check, which throws. |
| `pages/contractor-1099-nec.tsx:79` | catch-handler | `{}` | The body is parsed before the 422 and ok checks, which render the refusal or throw. |
| `pages/tools/landlocked.tsx:63` | catch-handler | `null` | The body is parsed before the 429 and ok checks, which set an error message. |

## Residue — named, not fixed here

- **Leaving the initial state in place is not counted.** Examples are a silent `catch {}` that keeps `useState([])`, and a read with no ok-check that sets a 500 body as data with no literal involved. The defect is real, but nothing literal is yielded, so it is a different predicate. The queryFn half is already covered by `failedIsNotEmpty` (`tests/helpers/queryErrorConsumption.ts`).
- **A fallback applied in a different function is not counted.** The walker reads a fallback in the same function as the read, or in the read's own `.then` chain. A `data?.x || 500000` applied by a component to a hook's data is invisible to it.
- **Parse-before-check write helpers** return `null` or `{}` for a 200 whose body will not parse. These are writes, out of scope.
- **The `fetch` wrappers it recognises are a list:** `fetch`, `apiRequest`, `fetchJsonArray`, `contractRequest`, `strictFetch`. A new wrapper is outside the population until it is added, or until it is called inside a queryFn.
