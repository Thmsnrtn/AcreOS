#!/usr/bin/env bash
# Install Playwright browsers and their system packages, with a time limit on
# each try.
#
#   bash scripts/ci/install-playwright.sh chromium [webkit]
#
# `playwright install --with-deps` downloads about 90 Ubuntu packages and has no
# limit of its own. On 2026-12-22 GitHub's default mirror served them at a few
# KB a second and the step ran 44 minutes, until the job's own limit cancelled
# it before a single test had run. A normal install takes 1 to 7 minutes.
#
# Packages apt already fetched stay in its cache, so a retry carries on from
# there. Retries leave the default mirror for Ubuntu's own.
set -uo pipefail

[ $# -gt 0 ] || { echo "usage: $0 <browser>..." >&2; exit 2; }

read -r -a limits <<< "${PLAYWRIGHT_INSTALL_LIMITS:-240 300 360}"
APT_DIR="${APT_DIR:-/etc/apt}"

use_ubuntu_mirror() {
  # A killed try leaves apt running as root and holding its lock.
  sudo pkill -x apt-get || true
  sleep 2
  sudo dpkg --configure -a || true
  local f
  for f in "$APT_DIR"/apt-mirrors.txt "$APT_DIR"/sources.list "$APT_DIR"/sources.list.d/*.sources "$APT_DIR"/sources.list.d/*.list; do
    [ -f "$f" ] && sudo sed -i 's#azure\.archive\.ubuntu\.com#archive.ubuntu.com#g' "$f"
  done
  return 0
}

try=0
for limit in "${limits[@]}"; do
  try=$((try + 1))
  [ "$try" -gt 1 ] && use_ubuntu_mirror
  timeout --kill-after=15 "$limit" npx playwright install --with-deps "$@"
  rc=$?
  [ "$rc" -eq 0 ] && exit 0
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    echo "::warning::Playwright install try $try of ${#limits[@]} did not finish in ${limit}s."
  else
    echo "::warning::Playwright install try $try of ${#limits[@]} failed (exit $rc)."
  fi
done
echo "::error::Playwright browsers could not be installed. No test has run, so this says nothing about the change being tested."
exit 1
