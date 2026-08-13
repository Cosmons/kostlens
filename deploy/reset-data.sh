#!/usr/bin/env bash
# Wipes KostLens data before launch, leaving the schema standing.
#
# It exists because the alternative is typing destructive SQL in a hurry, and in this
# database a DELETE in the wrong order deletes nothing (six tables point at `projects`
# with NO ACTION, so Postgres refuses and the whole transaction rolls back). What works
# is TRUNCATE with CASCADE, all at once, and that is what this script does.
#
#   reset-data.sh              shows what would be deleted and deletes NOTHING (default)
#   reset-data.sh go           deletes for real, requiring a typed confirmation
#   reset-data.sh go --keep-catalog   preserves the public price catalog
#
# After deleting, it repopulates the catalog from the static file (instant) and triggers
# the live sync, so there is no waiting for the next day's timer.
set -euo pipefail

MODE="${1:-dry}"
KEEP_CATALOG=0
for arg in "$@"; do [ "$arg" = "--keep-catalog" ] && KEEP_CATALOG=1; done

PSQL=(sudo -u postgres psql -q -v ON_ERROR_STOP=1 kostlens)
COUNT=(sudo -u postgres psql -At kostlens -c)

# Order does not matter with CASCADE, but the list does: a table forgotten here means
# test data leaking into the launch. These are the database's tables minus the ones that
# have to survive, and the reason for each survivor is below.
#
# A forgotten table does NOT always show up as leftover rows, which is what makes this
# list worth keeping accurate rather than trusting the run. `month_closes` was missing
# until 06/08/2026 and the wipe still emptied it, through the cascade from `projects`,
# announcing itself only as a NOTICE nobody was reading. It works either way; what does
# not work is a list that stops being the inventory it claims to be.
#
# `model_prices` stays OUT of this list and is handled separately: deleting the public
# catalog leaves every incoming event unpriced (counted as $0) until the sync finishes,
# and $0 in a cost product is the worst possible state. So it goes last, only when asked
# for, and the catalog comes back in the same run.
#
# `"user"` carries its quotes as part of the VALUE, and the odd-looking '"user"' is the
# only way to do that. Written as "user" the quotes belong to bash, which strips them,
# and the SQL ends up saying `user` bare. That is a RESERVED WORD in Postgres, and it
# fails in two different directions at once: `select count(*) from user` reads it as the
# current_user function and answers 1 no matter how many accounts exist, and
# `TRUNCATE ...,user,...` is a syntax error, so with ON_ERROR_STOP the whole wipe rolls
# back having deleted nothing. Both were true here until 01/08/2026, and the second is
# the dangerous one: it happens AFTER the backup step, so the run looks like it started
# working.
TABLES=(
  # usage data
  events usage_daily user_daily imported_usage_daily
  alerts deploys budgets provider_connections api_keys subscriptions month_closes projects
  # account and team
  audit_log org_plans member invitation organization
  session account verification '"user"'
  # operations. job_runs is the jobs' heartbeat ledger: no foreign key reaches it, so
  # CASCADE leaves it standing, and the admin panel would open after the wipe showing
  # health from runs against data that no longer exists. The jobs re-register on their
  # next pass, minutes later.
  unknown_metrics pending_price_changes job_runs
)

echo "Tables and rows today:"
TOTAL=0
for t in "${TABLES[@]}"; do
  n="$("${COUNT[@]}" "select count(*) from ${t}")"
  TOTAL=$((TOTAL + n))
  [ "$n" -gt 0 ] && printf '  %-24s %s\n' "$t" "$n"
done
CATALOG="$("${COUNT[@]}" "select count(*) from model_prices where project_id is null")"
NEGOTIATED="$("${COUNT[@]}" "select count(*) from model_prices where project_id is not null")"
printf '  %-24s %s (public)\n' "model_prices" "$CATALOG"
[ "$NEGOTIATED" -gt 0 ] && printf '  %-24s %s (project negotiated rate)\n' "" "$NEGOTIATED"
echo
echo "To delete: ${TOTAL} rows, plus ${NEGOTIATED} project rate(s)."
if [ "$KEEP_CATALOG" = "1" ]; then
  echo "Public catalog: PRESERVED (${CATALOG} rows)."
else
  echo "Public catalog: deleted and rebuilt in this run."
fi

if [ "$MODE" != "go" ]; then
  echo
  echo "Nothing was deleted. For real: $0 go"
  exit 0
fi

echo
echo "THIS CANNOT BE UNDONE. A backup is taken first, but restoring is a separate"
echo "procedure (deploy/restore.sh prod)."
printf 'Type WIPE to continue: '
read -r answer
[ "$answer" = "WIPE" ] || { echo "cancelled"; exit 1; }

# Backup first, always. It is not an optional seatbelt: it is the only way back if the
# decision to delete turns out to be wrong.
echo "▸ Backup before deleting"
/opt/kostlens/app/deploy/backup.sh

echo "▸ Deleting"
LIST="$(printf '%s,' "${TABLES[@]}")"
if [ "$KEEP_CATALOG" = "1" ]; then
  # Project rates fall along with `projects` through CASCADE; the public catalog
  # (project_id null) is not reached by any cascade and stays.
  "${PSQL[@]}" -c "TRUNCATE ${LIST%,} CASCADE"
else
  "${PSQL[@]}" -c "TRUNCATE ${LIST%,},model_prices CASCADE"
fi

if [ "$KEEP_CATALOG" != "1" ]; then
  echo "▸ Base catalog (from the file, immediate)"
  cd /opt/kostlens/app
  sudo -u kostlens env DATABASE_URL="$(grep -oP '(?<=^DATABASE_URL=).*' /etc/kostlens/api.env)" \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 yarn workspace @kostlens/db db:seed

  echo "▸ Live sync (LiteLLM plus OpenRouter), without waiting for the timer"
  # Synchronous on purpose: the script only finishes when the catalog is complete,
  # otherwise whoever runs this thinks it is done and goes off to test against half a
  # database.
  systemctl start kostlens-watch-prices.service
fi

echo "▸ Checking"
# Same '"user"' quoting as the list above, and for the same reason. This loop had the
# bug too, which is worse than having it in the preview: this is the line that is
# supposed to PROVE the wipe worked, and it answered "user 1" over an empty table.
for t in projects '"user"' organization api_keys events; do
  printf '  %-16s %s\n' "$t" "$("${COUNT[@]}" "select count(*) from ${t}")"
done
printf '  %-16s %s (public)\n' "model_prices" "$("${COUNT[@]}" "select count(*) from model_prices where project_id is null")"
echo
echo "Done. The first signup after this is the customer's."
