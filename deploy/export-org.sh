#!/usr/bin/env bash
# Exports ONE organization's data as CSV, to answer an access or portability request
# (LGPD art. 18, GDPR art. 15 and 20).
#
# It exists because the privacy policy PROMISES this within 15 days and there was no
# tool at all: answering would mean improvising SQL under a deadline, which is exactly
# how mistakes happen. Same lesson as restore.sh: a procedure that will only ever be used
# under pressure has to exist and to have been run BEFORE.
#
# Usage: export-org.sh <owner-email | organization-id> [output-folder]
#
# It does NOT export secrets: the ingest key hash and the encrypted provider key stay
# out. They are not PERSONAL data belonging to the requester, they are credentials, and
# emailing them would create a leak in order to answer a privacy request.
set -euo pipefail

TARGET="${1:-}"
[ -n "${TARGET}" ] || { echo "Usage: export-org.sh <owner-email | organization-id> [folder]"; exit 1; }

OUT="${2:-/tmp/kostlens-export-$(date +%F-%H%M)}"
PSQL=(sudo -u postgres psql -v ON_ERROR_STOP=1 -q kostlens)

# Accepts an email or an id. Whoever sends the request sends their email, never the
# internal id, and forcing a manual translation would be the first chance to pick the
# wrong organization and send one customer's data to another.
ORG="$("${PSQL[@]}" -Atc "
  SELECT o.id FROM organization o
   WHERE o.id = '${TARGET//\'/\'\'}'
      OR EXISTS (
        SELECT 1 FROM member m JOIN \"user\" u ON u.id = m.user_id
         WHERE m.organization_id = o.id AND lower(u.email) = lower('${TARGET//\'/\'\'}')
      )
   LIMIT 1")"

if [ -z "${ORG}" ]; then
  echo "No organization found for '${TARGET}'."
  exit 1
fi

# Confirm out loud BEFORE generating. Sending the wrong organization's data is a leak,
# and the only defence is the person recognising the name on screen.
NAME="$("${PSQL[@]}" -Atc "SELECT name FROM organization WHERE id = '${ORG}'")"
echo "Organization: ${NAME}  (${ORG})"
echo "Output:       ${OUT}"
echo

# 700: the folder holds a customer's personal data until it is packed and sent.
mkdir -p "${OUT}"
chmod 700 "${OUT}"

# Writes through STDOUT rather than with `\copy TO file`.
#
# `\copy` writes on the CLIENT SIDE, and the client here runs as `postgres`
# (sudo -u postgres) while the folder was created by root: it gave "Permission denied" on
# the first file. Redirecting in the shell fixes it for good, since the writer becomes the
# shell that already owns the folder, and it also leaves the files with the right owner
# without loosening permissions on a folder holding personal data.
dump() {
  local name=$1 query=$2
  "${PSQL[@]}" -c "\copy (${query}) TO STDOUT WITH CSV HEADER" > "${OUT}/${name}.csv"
  local n
  n=$(($(wc -l < "${OUT}/${name}.csv") - 1))
  printf '  %-24s %s row(s)\n' "${name}.csv" "${n}"
}

PROJECTS="SELECT id FROM projects WHERE organization_id = '${ORG}'"

dump "account" "
  SELECT u.name, u.email, m.role, u.created_at
    FROM member m JOIN \"user\" u ON u.id = m.user_id
   WHERE m.organization_id = '${ORG}' ORDER BY u.created_at"

dump "projects" "
  SELECT id, name, alert_email, created_at
    FROM projects WHERE organization_id = '${ORG}' ORDER BY created_at"

dump "plan" "
  SELECT plan, status, previous_plan, downgraded_at, updated_at
    FROM org_plans WHERE organization_id = '${ORG}'"

dump "daily-cost" "
  SELECT project_id, day, provider, model, feature, events, errors,
         input_tokens, output_tokens, cached_tokens, cost_usd
    FROM usage_daily WHERE project_id IN (${PROJECTS}) ORDER BY day, provider, model"

dump "cost-per-customer" "
  SELECT project_id, day, end_user_id, events, cost_usd
    FROM user_daily WHERE project_id IN (${PROJECTS}) ORDER BY day, end_user_id"

dump "imported-usage" "
  SELECT project_id, day, provider, model, end_user_id,
         input_tokens, output_tokens, cached_tokens, cost_usd
    FROM imported_usage_daily WHERE project_id IN (${PROJECTS}) ORDER BY day, provider, model"

# The per-request detail is the bulky one. It goes out whole regardless: portability is
# "everything you hold about me", not "a sample".
dump "requests" "
  SELECT id, project_id, ts, provider, model, operation,
         input_tokens, output_tokens, cached_tokens, reasoning_tokens,
         latency_ms, status, error_code, stream, cost_usd, price_unknown,
         end_user_id, feature, tags
    FROM events WHERE project_id IN (${PROJECTS}) ORDER BY ts"

dump "budgets" "
  SELECT project_id, monthly_limit_usd, created_at, updated_at
    FROM budgets WHERE project_id IN (${PROJECTS})"

dump "alerts" "
  SELECT project_id, kind, title, body, sent_at
    FROM alerts WHERE project_id IN (${PROJECTS}) ORDER BY sent_at"

dump "deploy-markers" "
  SELECT project_id, ts, sha, label
    FROM deploys WHERE project_id IN (${PROJECTS}) ORDER BY ts"

dump "negotiated-rates" "
  SELECT project_id, provider, model, input_per_mtok, output_per_mtok,
         cached_input_per_mtok, effective_from, effective_to
    FROM model_prices WHERE project_id IN (${PROJECTS}) ORDER BY provider, model"

# Connections WITHOUT the key: the label and the status are the customer's data, the
# encrypted credential is not, and it does not leave here.
dump "connections" "
  SELECT project_id, provider, label, external_account_id, status,
         last_synced_at, created_at
    FROM provider_connections WHERE project_id IN (${PROJECTS}) ORDER BY created_at"

cat > "${OUT}/README.txt" <<TXT
Data export - KostLens
Organization: ${NAME} (${ORG})
Generated at: $(date -u +"%Y-%m-%d %H:%M UTC")

Each .csv file corresponds to one part of the data held about this organization.
UTF-8 encoding, comma separated, first line is the header.

  account.csv            people with access to the organization
  projects.csv           projects created
  plan.csv               plan and subscription status
  daily-cost.csv         cost per day, provider, model and feature
  cost-per-customer.csv  cost per day and per end customer
  imported-usage.csv     usage pulled from a connected provider account
  requests.csv           per-call detail, within the plan's window
  budgets.csv            monthly limits configured
  alerts.csv             alerts sent
  deploy-markers.csv     markers posted by CI/CD
  negotiated-rates.csv   own rates registered on the project
  connections.csv        provider connections (without the credential)

What is NOT here, and why:

  - Ingest keys: we keep only the hash, which cannot recover the key and is not
    personal information.
  - Provider keys: stored encrypted. They are credentials, not personal data;
    emailing them would create a leak in order to answer a privacy request.
  - Prompt and response content: never received and never stored.

Questions: privacy@kostlens.com
TXT

# Packs and DELETES the loose CSVs, without depending on anyone remembering.
#
# The previous version only printed "delete this later". A reminder is not a control:
# /tmp on this machine is only swept after 30 days, so a customer's complete history,
# every request, every end-customer id, every amount, would sit readable on the server a
# month AFTER it had been delivered. That is how a privacy request becomes a privacy
# incident.
BUNDLE="${OUT}.tar.gz"
tar -czf "${BUNDLE}" -C "$(dirname "${OUT}")" "$(basename "${OUT}")"
chmod 600 "${BUNDLE}"
rm -rf "${OUT}"

# Sweeps old exports left over from another time. The response deadline is 15 days; past
# that the file has served its purpose and is only risk sitting on disk.
find "$(dirname "${OUT}")" -maxdepth 1 -name 'kostlens-export-*.tar.gz' \
  -mtime +15 -delete 2>/dev/null || true

echo
echo "Done: ${BUNDLE}"
echo "  (the loose CSVs are already deleted; only the bundle remains, mode 600)"
echo
echo "To send it, protect it with a password and share the password over another channel:"
echo "  zip -e '${OUT}.zip' '${BUNDLE}'"
echo
echo "After sending and confirming receipt:"
echo "  rm -f '${BUNDLE}' '${OUT}.zip'"
echo "  (if forgotten, an export older than 15 days is deleted on the next run)"
