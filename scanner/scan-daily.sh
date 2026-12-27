#!/usr/bin/env bash
# Container entry point: scan at start-up (unless one ran in the last 12 hours), then daily at SCAN_TIME.
# Settings come from Home Assistant's /data/options.json if it exists, otherwise from the environment.
set -uo pipefail

DATA="${DATA_DIR:-/data}"
REPO="$DATA/repo"
STAMP="$DATA/last-scan"
REPO_URL="${REPO_URL:-https://github.com/Pinderoli/CinAlerts.git}"

option() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2]) or "")' "$DATA/options.json" "$1"; }
if [ -f "$DATA/options.json" ]; then
  GITHUB_TOKEN="$(option github_token)"
  SCAN_TIME="$(option scan_time)"
fi
SCAN_TIME="${SCAN_TIME:-09:00}"
if [ -z "${GITHUB_TOKEN:-}" ]; then
  echo "No GitHub token set. Add one in the settings, then restart." >&2
  exit 1
fi
export GITHUB_TOKEN CINALERTS_RUNNER="${CINALERTS_RUNNER:-home}"

log() { echo "$(date '+%F %T') $*"; }

scan() (
  set -e
  if [ ! -d "$REPO/.git" ]; then
    rm -rf "$REPO"
    git clone -q "$REPO_URL" "$REPO"
  fi
  cd "$REPO"
  git config user.name "CinAlerts scanner"
  git config user.email "cinalerts@localhost"
  # Git asks for the token when it needs it, so it is never written to disk or put in a URL.
  git config credential.helper '!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f'
  # This clone is only for scanning, so throw away anything a failed run left behind.
  git fetch -q origin main
  git checkout -q -f -B main origin/main
  git clean -fdq
  [ -x "$DATA/venv/bin/python" ] || python3 -m venv --clear "$DATA/venv"
  "$DATA/venv/bin/pip" install -q --disable-pip-version-check -r requirements.txt
  PYTHON="$DATA/venv/bin/python" scripts/run-and-push.sh
)

scan_with_retries() {
  for attempt in 1 2 3; do
    log "Scan starting (attempt $attempt)"
    # Not in an `if` or `||`: bash would ignore the subshell's `set -e` there.
    scan
    if [ $? -eq 0 ]; then
      date +%s > "$STAMP"
      log "Scan finished"
      return
    fi
    log "Scan failed"
    [ "$attempt" = 3 ] || sleep "${RETRY_SECONDS:-1800}"
  done
}

trap 'exit 0' TERM INT
last="$(cat "$STAMP" 2>/dev/null || echo 0)"
if [ $(($(date +%s) - last)) -gt 43200 ]; then scan_with_retries; fi
[ -z "${RUN_ONCE:-}" ] || exit 0
while true; do
  next="$(date -d "today $SCAN_TIME" +%s)"
  [ "$next" -gt "$(date +%s)" ] || next="$(date -d "tomorrow $SCAN_TIME" +%s)"
  log "Next scan: $(date -d "@$next" '+%a %F %H:%M')"
  sleep $((next - $(date +%s))) &
  wait $!
  scan_with_retries
done
