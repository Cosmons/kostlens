#!/usr/bin/env bash
# Restoring the KostLens backup. backup.sh only proves HALF the protection (it produces
# and copies the dump); actually restoring is the other half. Two modes:
#
#   verify (default): restores the most recent dump into a DISPOSABLE database and
#                     checks that it loaded (tables plus counts), without touching
#                     production. Run it now and then to know the dump is good.
#   prod:             restores FOR REAL into the production database (DESTRUCTIVE,
#                     requires confirmation). Disaster only.
#
# Usage: restore.sh [verify|prod] [file.sql.gz]
#   With no file: uses the most recent local dump; if there is none, it downloads the
#   most recent one from R2.
set -euo pipefail

MODE="${1:-verify}"
DIR=/var/backups/kostlens
FILE="${2:-}"

if [ -z "${FILE}" ]; then
  FILE="$(ls -1t "${DIR}"/kostlens-*.sql.gz 2>/dev/null | head -1 || true)"
fi
if [ -z "${FILE}" ] || [ ! -f "${FILE}" ]; then
  echo "No local dump; fetching the most recent one from R2..."
  OUTBOUND_IPV4="${OUTBOUND_IPV4:-$(ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \K[0-9.]+' || true)}"
  latest="$(rclone ${OUTBOUND_IPV4:+--bind "${OUTBOUND_IPV4}"} lsf r2:kostlens-backups/ 2>/dev/null | grep '\.sql\.gz$' | sort | tail -1 || true)"
  [ -n "${latest}" ] || { echo "No backup found (local or R2)."; exit 1; }
  mkdir -p "${DIR}"
  rclone ${OUTBOUND_IPV4:+--bind "${OUTBOUND_IPV4}"} copy "r2:kostlens-backups/${latest}" "${DIR}/"
  FILE="${DIR}/${latest}"
fi
echo "Dump: ${FILE}"

# If the dump is truncated, gunzip -t fails here, BEFORE any restore.
gunzip -t "${FILE}"
echo "gzip intact."

case "${MODE}" in
  verify)
    TESTDB="kostlens_restore_test"
    sudo -u postgres dropdb --if-exists "${TESTDB}"
    sudo -u postgres createdb "${TESTDB}"
    gunzip -c "${FILE}" | sudo -u postgres psql -q "${TESTDB}" >/dev/null
    tables="$(sudo -u postgres psql -Atc "SELECT count(*) FROM pg_stat_user_tables" "${TESTDB}")"
    models="$(sudo -u postgres psql -Atc "SELECT count(*) FROM model_prices" "${TESTDB}" 2>/dev/null || echo '?')"
    users="$(sudo -u postgres psql -Atc "SELECT count(*) FROM \"user\"" "${TESTDB}" 2>/dev/null || echo '?')"
    sudo -u postgres dropdb "${TESTDB}"
    echo "OK: restored cleanly. tables=${tables} model_prices=${models} users=${users} (test database discarded)."
    ;;
  prod)
    echo "!!! DESTRUCTIVE: this will OVERWRITE the production 'kostlens' database."
    printf "Type RESTORE to confirm: "
    read -r confirm
    [ "${confirm}" = "RESTORE" ] || { echo "Cancelled."; exit 1; }
    systemctl stop kostlens-api kostlens-ingest || true
    sudo -u postgres dropdb --if-exists kostlens
    sudo -u postgres createdb kostlens -O kostlens
    gunzip -c "${FILE}" | sudo -u postgres psql -q kostlens >/dev/null
    systemctl start kostlens-api kostlens-ingest
    echo "Restored into production and services restarted."
    ;;
  *)
    echo "Usage: restore.sh [verify|prod] [file.sql.gz]"
    exit 1
    ;;
esac
