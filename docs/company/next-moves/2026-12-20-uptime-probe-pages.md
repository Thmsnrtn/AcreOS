## 2026-12-20 — The uptime probe pages on a change of state (cloud lane)

**What changed.** `uptime-probe.yml` used to record an outside-in sample every
~5 minutes and nothing else. When prod was down the run stayed green and the
samples simply stopped, so only the hourly release watchdog could reach the
founder's phone: up to an hour of silent outage. The probe logic now lives in
`scripts/uptime-probe.sh`:

- A non-200 from `/api/healthz` is checked once more after 20 s, so one dropped
  request is not an outage.
- While prod is down the run **fails red**. The run's conclusion is the probe's
  state.
- It pages `DEPLOY_ALERT_WEBHOOK` (the watchdog's secret; ntfy or Slack/Discord)
  **only on a change**. It reads the previous completed run's conclusion: up→down
  sends one DOWN page, down→up sends one "back up" page.
- If the previous run cannot be read, a down tick pages anyway.
- No webhook, or a webhook that refuses the POST: the log names it with
  `::error` and the run is still red.
- Dormancy is unchanged. Without `UPTIME_PROBE_URL` and `UPTIME_PROBE_TOKEN` the
  job no-ops green; the armed check stays inline in the yml, so the break-glass
  card's dormancy predicate still finds this workflow.

**Proof.**
- `tests/unit/uptimeProbePagesOnChange.test.ts` runs the real script under bash
  with stub `curl` and `gh`. The `gh` stub applies the script's own `--jq`
  filter with real jq over a runs fixture. 15 tests, including a pin that the
  yml runs the script with the secrets and with `actions: read`.
- 11 mutations of the script and the yml: 10 red. The green one (`page`
  returning 0 when the webhook is unset) is equivalent, because the return value
  is discarded and the run exits 1 regardless.
- `breakGlassCard.test.ts`: the probe's pinned secret set is rewritten to
  include `DEPLOY_ALERT_WEBHOOK`. The card and the Controls panel copy say the
  probe pages.

**Founder.** Nothing new to set. `DEPLOY_ALERT_WEBHOOK` already arms the
watchdog and now arms this too; `UPTIME_PROBE_URL`/`TOKEN` still arm the probe.

**Next.** Once this lands, the launch checklist's "Uptime probe does not page"
row (PR #1539) becomes "pages once armed".
