#!/usr/bin/env bash
# Outside-in uptime probe, run every ~5 minutes by .github/workflows/uptime-probe.yml.
#
# What it does:
#   1. GET $URL/api/healthz. A non-200 is checked once more after
#      UPTIME_RETRY_SECONDS (default 20), so one dropped request is not an outage.
#   2. If prod is UP, it records an uptime sample (POST /api/health/uptime-probe).
#      Gaps between samples are real downtime, which feeds the founder pulse.
#   3. If prod is DOWN, the run exits 1. The run's conclusion is the probe's
#      state: a failed run means "was down at this tick".
#   4. It pages DEPLOY_ALERT_WEBHOOK only when the state CHANGES. It reads the
#      conclusion of the previous completed run of this workflow:
#        - previous run not failed, now down → "RangeMeridian is DOWN" page;
#        - previous run failed, now up       → "RangeMeridian is back up" page;
#        - no change                          → no page.
#      If the previous run cannot be read, a down tick pages anyway: a
#      duplicate page is cheaper than a silent outage.
#
# Environment:
#   URL, TOKEN            — probe target and ingest token (dormant without both)
#   DEPLOY_ALERT_WEBHOOK  — ntfy topic URL or Slack/Discord incoming webhook
#   GITHUB_REPOSITORY, GITHUB_RUN_ID, GH_TOKEN — for the previous-run lookup
#   UPTIME_RETRY_SECONDS  — retry delay (tests set 0)
set -u

if [ -z "${URL:-}" ] || [ -z "${TOKEN:-}" ]; then
  echo "UPTIME_PROBE_URL / UPTIME_PROBE_TOKEN not set — probe dormant. Skipping."
  exit 0
fi

probe() {
  local c
  c=$(curl -s -o /dev/null -w "%{http_code}" --max-time 20 "$URL/api/healthz") || c="000"
  echo "${c:-000}"
}

# Conclusion of the most recent COMPLETED run of this workflow other than this
# one: success | failure | cancelled | … | unknown (lookup failed) | none.
previous_conclusion() {
  local out
  out=$(gh api "repos/${GITHUB_REPOSITORY:-}/actions/workflows/uptime-probe.yml/runs?status=completed&per_page=5" \
    --jq "[.workflow_runs[] | select(.id != ${GITHUB_RUN_ID:-0})][0].conclusion // \"none\"" 2>/dev/null) || out=""
  echo "${out:-unknown}"
}

page() {
  local title="$1" msg="$2" priority="$3" tags="$4"
  if [ -z "${DEPLOY_ALERT_WEBHOOK:-}" ]; then
    echo "::error title=DEPLOY_ALERT_WEBHOOK secret is NOT set::The uptime probe has a page to send (${title}) and no one to send it to. 🔑 Founder: gh secret set DEPLOY_ALERT_WEBHOOK --body \"https://ntfy.sh/<private-topic>\" (or a Slack/Discord incoming-webhook URL)."
    return 1
  fi
  # ntfy shows the raw body, so send plain text there; JSON for Slack/Discord.
  if echo "$DEPLOY_ALERT_WEBHOOK" | grep -qi "ntfy"; then
    curl --fail --silent --show-error --max-time 15 \
      -H "Title: ${title}" -H "Priority: ${priority}" -H "Tags: ${tags}" \
      -d "$msg" "$DEPLOY_ALERT_WEBHOOK" >/dev/null
  else
    curl --fail --silent --show-error --max-time 15 \
      -H "Content-Type: application/json" \
      -d "$(jq -cn --arg t "$msg" '{text:$t, message:$t, content:$t}')" \
      "$DEPLOY_ALERT_WEBHOOK" >/dev/null
  fi
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "::error title=Uptime page NOT delivered::POST to DEPLOY_ALERT_WEBHOOK failed (curl exit $rc). Message was: $msg"
    return 1
  fi
  echo "Paged: $title"
}

RUN_LINK="https://github.com/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}"

code=$(probe)
echo "healthz status: $code"
if [ "$code" != "200" ]; then
  sleep "${UPTIME_RETRY_SECONDS:-20}"
  code=$(probe)
  echo "healthz status on retry: $code"
fi

prev=$(previous_conclusion)
echo "previous run conclusion: $prev"

if [ "$code" = "200" ]; then
  ingest=$(curl -s -o /dev/null -w "%{http_code}" --max-time 20 \
    -X POST "$URL/api/health/uptime-probe" \
    -H "x-probe-token: $TOKEN" -H "content-type: application/json" -d '{}') || ingest="000"
  echo "ingest status: $ingest"
  if [ "$ingest" != "200" ]; then
    echo "::warning::prod was up but the sample ingest returned $ingest"
  fi
  if [ "$prev" = "failure" ]; then
    page "RangeMeridian is back up" "✅ RangeMeridian is back up: /api/healthz answers 200 again. ${RUN_LINK}" "default" "white_check_mark" || true
  fi
  exit 0
fi

echo "prod /api/healthz returned $code twice — recording nothing (this gap = downtime)."
if [ "$prev" = "failure" ]; then
  echo "Still down since the previous run; already paged, not paging again."
else
  page "RangeMeridian is DOWN" "🚨 RangeMeridian is DOWN: /api/healthz returned $code twice, ${UPTIME_RETRY_SECONDS:-20}s apart, from GitHub's network. ${RUN_LINK}" "urgent" "rotating_light" || true
fi
exit 1
