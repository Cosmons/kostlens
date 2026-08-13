#!/usr/bin/env bash
# Sends an email when a KostLens service FAILS. Fired by systemd (OnFailure=), never
# called by hand.
#
# It exists because, without it, almost everything failed silently: the backup warned,
# but the jobs (alerts, budgets, retention, sync), the API and ingest did not. If the
# budget job stopped, the customer stopped receiving spend warnings and nobody, neither
# them nor us, found out. A service that stops without saying so is discovered by the
# customer leaving, which is too late.
#
# Usage: notify-failure.sh <unit-name> [label]   (e.g. kostlens-jobs.service)
#
# The unit name is what the journal is read from. The optional label is what the email
# CALLS the failure, and exists for a step that runs inside somebody else's unit: the
# catalog republish lives in kostlens-watch-prices, and reporting it as that unit would
# claim the price sync failed when the sync is exactly the part that worked.
#
# It is the last line of defence: it NEVER fails in a way that creates another failure.
# With no email credential it exits quietly with 0, since an alert about the alert helps
# nobody.
set -uo pipefail

UNIT="${1:-unknown service}"
LABEL="${2:-${UNIT}}"

# The same variables the backup and the jobs already use. They live in jobs.env because
# that is where the Resend key lives.
#
# The ENVIRONMENT comes first, and that is not a nicety. Under systemd these are already
# in the environment, put there by EnvironmentFile and read as root before dropping
# privileges. A caller running as the kostlens user CANNOT read /etc/kostlens/*.env and
# must not be able to, so reading only the file meant the credential came back empty and
# this script exited 0 without sending anything. Silence from the thing whose whole job
# is to break silence.
ENV=/etc/kostlens/jobs.env
key="${RESEND_API_KEY:-$(grep -oP '(?<=^RESEND_API_KEY=).*' "${ENV}" 2>/dev/null || true)}"
from="${ALERT_EMAIL_FROM:-$(grep -oP '(?<=^ALERT_EMAIL_FROM=).*' "${ENV}" 2>/dev/null || true)}"
to="${ALERT_EMAIL_TO:-$(grep -oP '(?<=^ALERT_EMAIL_TO=).*' "${ENV}" 2>/dev/null || true)}"
[ -n "${key}" ] && [ -n "${from}" ] && [ -n "${to}" ] || exit 0

# The CONSEQUENCE, per service. It is what turns "kostlens-jobs failed" (which says
# nothing to whoever wakes up to the email) into "the alerts are stopped". The specific
# message the backup already had now applies to all of them.
case "${LABEL}" in
  *refresh-catalog*) consequence="The price sync itself SUCCEEDED and the dashboard is current. What failed is republishing the public site, so kostlens.com is frozen on an older catalog: every /models/ page, the calculator and /prices.json are serving stale rates while still printing the date they were built." ;;
  *api*)     consequence="The dashboard may be down for customers." ;;
  *ingest*)  consequence="SDK events may be getting refused right now: data is lost for as long as this lasts." ;;
  *jobs*)    consequence="Budget alerts, anomaly detection, retention and connection sync are STOPPED until this is fixed." ;;
  *watch-prices*) consequence="The price catalog is no longer updating; new model prices are not coming in." ;;
  *backup*)  consequence="The database has no fresh copy. Until this is fixed, a disaster now loses everything since the last backup." ;;
  *)         consequence="A KostLens service went down." ;;
esac

host="$(hostname)"
# The last lines of THAT service's log: the cause is almost always here, and it is what
# saves having to log into the server just to find out where to start.
log="$(journalctl -u "${UNIT}" -n 20 --no-pager -o short-iso 2>/dev/null || echo '(log unavailable)')"

body="${LABEL} failed on ${host}.

${consequence}

Last lines of the log:
${log}

To investigate on the server:
  journalctl -u ${UNIT} -n 100 --no-pager
  systemctl status ${UNIT}

KostLens"

# jq builds the JSON and ESCAPES the body. Without it, a quote or a line break coming
# from the log would break the payload and the alert would not go out, at exactly the
# moment it matters most.
payload="$(jq -n \
  --arg from "${from}" \
  --arg to "${to}" \
  --arg subject "KostLens: ${LABEL} failed" \
  --arg text "${body}" \
  '{from: $from, to: [$to], subject: $subject, text: $text}')"

status="$(curl -sS --max-time 20 -o /dev/null -w '%{http_code}' -X POST https://api.resend.com/emails \
  -H "authorization: Bearer ${key}" \
  -H "content-type: application/json" \
  --data-binary "${payload}" || echo 000)"

# The journal is the only place that can ever say whether the alert LEFT. Without this
# line everything was swallowed, so a refused key, an expired domain and a delivered
# email all looked identical from the outside, and the only way to find out was to wait
# for a real outage and see whether anything arrived. Never the code, never the payload:
# a status code is enough to tell sent from refused.
echo "notify-failure: ${LABEL} -> Resend HTTP ${status}" >&2

# Explicit, because the contract at the top of this file is that the notifier never
# becomes a second failure. The line above already returns 0; this says so on purpose.
exit 0
