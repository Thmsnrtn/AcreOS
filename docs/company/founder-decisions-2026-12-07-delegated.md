# Founder decisions, 2026-12-07: four items decided under delegation

On 2026-12-07 Tom delegated four items that were waiting on him: "Please decide on those things waiting on me use your best judgment." The cloud lane decided them as recorded below. Later the same day Tom confirmed the tar exception explicitly ("yes, push the tar exception"), created the OpenRouter key, and decided a fifth item (section 5). Each decision stays inside the standing DO-NOT-DO list in `CLAUDE.md`; none of them rescinds a hard-stop. Tom can reverse any of them.

## 1. The npm-bundled tar CVEs: accept with an expiring, scoped exception (replaces the 2026-12-02 hold)

**Decision.** Add the 20 HIGH CVEs on npm's vendored `tar` 7.5.22 to `.trivyignore`. Each line carries `exp:2027-03-07`, and the block gives the written assessment and its re-review triggers. Remove the stale CVE-2026-73566 entry, which is past its own trigger. The Security Gate and Trivy Container Scan go back to green, so a red result means something again.

**Why not upgrade.**
- No 7.x release fixes 19 of the 20: their fix floors are 8.0.0–8.0.2. The 20th, CVE-2026-140242, is fixed in 7.5.24, but npm 12.2.3 (the latest) still bundles 7.5.22, and only an npm release changes npm's own copy. Corrected after the desk audit of #1179: this record first said no 7.x fix existed for any of them.
- npm cannot run on tar 8. npm 12.2.3, the latest, declares `tar ^7.5.22`. Its extractor, pacote, pipes into `tar.x()`, which no longer returns a stream in tar 8.
- Measured 2026-12-07: with tar 8.1.4 swapped into npm 12.2.3, `npm install left-pad` fails with `TypeError: this.dest.on is not a function` (`pacote/lib/fetcher.js:408`).

**Why accepting is safe.**
- Each of these CVEs needs tar to unpack a crafted archive. At runtime, npm unpacks archives only for the server's `npx` calls (tsx, tsc, remotion) and the autopilot's `npm audit fix` (`selfPatchGitOps.ts`). All of them fetch fixed package names from the public registry.
- A crafted archive could only arrive as a malicious release of one of those packages, and npm then installs and runs that package's code. An attacker who can do that already has code execution; the tar flaw adds nothing.
- The app's own tar is 8.0.4, scans clean, and `npm audit` still gates it.

**Proof.** The same Trivy release CI uses (0.76.2), run on a mock of the image layout:

| Ignore file | Exit | Findings |
|---|---|---|
| none | 1 | 20 (the same 20 as CI run 47746843929) |
| new file | 0 | 0 |
| new file, expiry date moved into the past | 1 | 20, so the exception lapses by itself |
| new file, one ID removed | 1 | 1, so each line is load-bearing |

**Re-review.** Delete the block when an npm release vendors tar 8.0.2 or later. The expiry date forces a re-review in 90 days. Any new tar CVE is not covered and goes red on its own.

**Follow-up worth doing (not decided here).** Pin or vendor the tools the server runs through `npx`, so that production never fetches a package by name at runtime. That removes the supply-chain trust the assessment above rests on.

## 2. Table drops (H0 table count 727 → 710): approved, but only as guarded drops of empty tables

**Decision.** A table may be retired toward the H0 target only if all three hold:
- **Unused:** it has no reader and no writer in the code (the reachability lists, and the deletion ledger's verdict).
- **Empty on staging:** it holds zero rows when measured.
- **Guarded:** it is dropped with the existing guarded-drop pattern (migrations 0294–0296; see the deletion ledger). The migration checks for rows through `EXECUTE` and refuses to drop a table that holds any.

**What this means for customer data.** A drop that refuses whenever rows exist cannot delete customer data, so the hard-stop on deleting customer data is untouched, not rescinded. A table that holds rows anywhere is not dropped. It comes back as a named item with its row count, for Tom.

**Timing.** Nothing runs in production until the deploy, which stays held until everything is at the bar. At that deploy, the guard re-checks production's own rows.

## 3. The model key for the real-model Pax proof: specified here; Tom has to create it

**Decision.**
- **Provider and secret.** Use OpenRouter, the path the eval workflow already calls (`.github/workflows/eval.yml`, `evals/servedPath.ts`). The key goes in the repository Actions secret `AI_INTEGRATIONS_OPENROUTER_API_KEY`.
- **Spending cap.** The key gets a hard credit limit of $25, set on the key itself at OpenRouter. That is far below the $500 spend hard-stop.
- **Scope.** The key lives on CI only, not in production.

**Status, 2026-12-07.** Done. Tom created the key (label `acreos-staging`) and it was stored as the Actions secret `AI_INTEGRATIONS_OPENROUTER_API_KEY` at 13:02Z through his own `gh` login. The $25 limit is a setting on the key at OpenRouter; the repo cannot see it.

**Why this stayed with Tom.** The cloud lane cannot create an account key, read one, or commit spend. Tom's whole task:
1. Create an OpenRouter key with a $25 limit.
2. Paste it into the repository's Actions secrets under that name.

After that, the eval runs on the next PR, or on demand through `workflow_dispatch`.

## 4. Staging credentials: no new credential needed

**Decision.** Use the existing walkthrough account and its own walkthrough org for every signed-in staging walk. On 2026-12-06 it signed in and walked through onboarding.
- **The one manual step.** The only step it ever needed from Tom was a one-time code that Clerk sends when the account signs in from a new device. The browser profile on the Mac keeps that session, so later walks reuse it.
- **CI.** The CI smokes against real Clerk already pass with their own stored credentials.
- **Standing limits still apply.** Walks stay in the walkthrough org: no outbound sends, no payments, nothing in any other org.

## 5. The two never-started background jobs: wire them up (Tom, 2026-12-07)

**Decision (Tom's own).** `autonomousDealMachine` (overnight deal scoring and auto follow-up) and `countyAssessorIngest` are reachable only through workers nothing starts, and a scheduler comment claims the scoring runs. Tom: "Wire up those overnight jobs." They are wired in their own draft PR.

**Conditions the wiring must meet.** Auto follow-up sends only through the existing outbound gates: the org's own connected email/SMS identity (never a platform send rail), the TCPA gate and written consent for any text, the suppression list, and the org's Pax stance and autopilot pause controls (where the org's controls say ask, the job proposes instead of sending). Scoring and ingest refuse rather than fabricate when a provider or credential is missing, and stay org-scoped. Nothing reaches production before the held deploy.
