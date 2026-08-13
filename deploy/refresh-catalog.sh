#!/usr/bin/env bash
# Republishes the public calculator with the catalog that is in the database.
#
# The dashboard reads prices from the database, so it updates itself the second after a
# sync. The landing page does NOT: it is static on purpose (zero JS, no database hit per
# visit, excellent for search), which means its catalog is baked at build time. Without
# this script, the daily sync updated the product and left the public page frozen on the
# day of the last manual deploy, with the site advertising 1,757 models while the
# database already had 3,045.
#
# Run right after the sync (ExecStartPost of kostlens-watch-prices).
set -euo pipefail

# Without this, corepack stops to ask whether it may download yarn and the script hangs
# on a timer nobody is watching.
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

APP=/opt/kostlens/app
DUMP="${APP}/apps/landing/src/data/prices.json"
TMP="$(mktemp)"

# ONE exit trap, that cleans up AND reports. One trap because a second `trap ... EXIT`
# silently replaces the first instead of adding to it.
#
# Reporting from in here is not extra caution, it is the only path there is. The
# ExecStartPost that runs this script carries a `-` prefix, which tells systemd to ignore
# the exit status, and that prefix is right: the sync already wrote to the database and
# must not be marked as failed because the site did not republish. What it costs is that
# the unit's OnFailure never fires for this script. So the guard below could refuse to
# publish every single day, exiting 1 into nothing, and the only symptom would be a public
# site quietly frozen on an old catalog while still printing the date it was built.
# Measured on 07/08/2026: `ignore_errors=yes`, and kostlens-notify had never once fired.
on_exit() {
  local status=$?
  rm -f "${TMP}"
  if [ "${status}" -ne 0 ]; then
    "${APP}/deploy/notify-failure.sh" kostlens-watch-prices.service refresh-catalog || true
  fi
}
trap on_exit EXIT

# This script runs as root (it needs DATABASE_URL, which only root can read), but the
# tree in /opt/kostlens/app belongs to the kostlens user, who is the one who builds on a
# manual deploy. Everything we write here has to go back to them, otherwise the next
# `yarn build` dies with EACCES trying to recreate dist, which is exactly what happened on
# 21 July 2026, with the site up the whole time hiding the damage.
give_back() {
  [ "$(id -u)" -eq 0 ] || return 0
  chown -R kostlens:kostlens "$@" 2>/dev/null || true
}

cd "${APP}"

# Running under systemd, DATABASE_URL already comes from the EnvironmentFile (read as
# root before dropping to the kostlens user). Running by hand as root, it reads the file.
# The kostlens user CANNOT read /etc/kostlens/*.env, and should not be able to.
if [ -z "${DATABASE_URL:-}" ]; then
  DATABASE_URL="$(grep -oP '(?<=^DATABASE_URL=).*' /etc/kostlens/jobs.env)"
  export DATABASE_URL
fi

yarn workspace @kostlens/db export-prices > "${TMP}"

# An empty or truncated dump would publish a page claiming we price 18 models (the
# curated fallback). Better to keep yesterday's.
# readFileSync, not require: with no .json extension, require treats the dump as
# JavaScript and spits the whole file onto the screen before failing.
COUNT="$(node -e '
  const fs = require("node:fs");
  try {
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(Array.isArray(d.models) ? d.models.length : 0));
  } catch {
    process.stdout.write("0");
  }
' "${TMP}")"
if [ "${COUNT}" -lt 100 ]; then
  echo "refresh-catalog: dump with ${COUNT} model(s), aborting without publishing" >&2
  exit 1
fi

# An explicit 644 on both: `mktemp` creates 0600 and `cp` carries that mode along, so the
# file reached dist unreadable by Caddy, which answered 200 with its HTML error page,
# looking as if it had worked.
mkdir -p "$(dirname "${DUMP}")"
cp "${TMP}" "${DUMP}"
chmod 644 "${DUMP}"
give_back "$(dirname "${DUMP}")"

# Also served raw at https://kostlens.com/prices.json, where `npx llm-wrapped` reads it
# instead of carrying hard-coded prices that go stale. It exposes nothing: this same
# catalog already goes out whole in the calculator's HTML, and the export already filters
# out customers' negotiated rates.
mkdir -p "${APP}/apps/landing/public"
cp "${TMP}" "${APP}/apps/landing/public/prices.json"
chmod 644 "${APP}/apps/landing/public/prices.json"
give_back "${APP}/apps/landing/public/prices.json"

# Build alongside and swap at the end: `astro build` clears dist before writing, so a
# failure halfway would take the site offline.
rm -rf apps/landing/dist.new
yarn workspace @kostlens/landing build --outDir dist.new
rm -rf apps/landing/dist.old || true
mv apps/landing/dist apps/landing/dist.old
mv apps/landing/dist.new apps/landing/dist
give_back apps/landing/dist
# From here on the new site is ALREADY live. Failing to delete the old folder is untidy,
# never a failure, and with `set -e` it would bring the script down after the work had
# succeeded. (It really happens: a build run by hand as root leaves files the kostlens
# user cannot remove.)
rm -rf apps/landing/dist.old || true

echo "refresh-catalog: ${COUNT} models published"
