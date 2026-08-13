#!/usr/bin/env bash
#
# Deploy. Runs ON THE SERVER, after `git push vps main` from the dev machine.
#
#   ssh root@IP && /opt/kostlens/app/deploy/update.sh
#
# Why it exists: the sequence was only written down in the README, in eight steps, and
# one of them ("only when there is a new migration") depended on someone remembering.
# On 27 July 2026 a whole session of fixes was pushed with `git push` and never
# delivered: the server spent hours running old code while everything looked published.
# Nobody noticed because nothing breaks: the push works, the site stays up, and the only
# clue is the old version.
#
# The routine gains nothing from being human. It only loses.
#
# `-e` exits on the first error and `-o pipefail` makes an error mid-pipe count: without
# both, a failing build and a `| tail` that returns zero would end with "done" and the
# service would be restarted on the old code, exactly the silent failure this file
# exists to end.
set -euo pipefail

APP=/opt/kostlens/app
USER=kostlens
run() { sudo -u "$USER" -H "$@"; }
step() { printf '\n\033[1;34m▸ %s\033[0m\n' "$1"; }

# EVERYTHING inside main(), with the call on the last line.
#
# Not style. This script lives in the repository it updates, and the `git pull` below
# REWRITES THIS FILE while it is running. Bash reads a script on demand, by byte
# position: with the file swapped mid-run, it resumes at the old offset inside the new
# content and starts executing a fragment cut out of a line. The result is random: it
# can be a syntax error, it can run half a command.
#
# Bash parses a function's ENTIRE body before executing anything in it. With the whole
# routine in here, the program is already in memory when the pull happens, and the file
# can become whatever it likes.
main() {
DB_URL="$(grep -oP '(?<=^DATABASE_URL=).*' /etc/kostlens/api.env)"
cd "$APP"

# BEFORE the pull, and across the WHOLE directory, not just dist/.
#
# This script runs as root and delegates everything to the kostlens user. One git
# command run as root just once (during an investigation, in a `git log` that created a
# lock, in a hurried rescue) is enough for `.git` to gain objects owned by root. The
# kostlens user's next `git pull` dies with "insufficient permission for adding an
# object to repository database", which says "file permission" to nobody and sends the
# person looking in the wrong place. It happened, with 317 objects.
#
# An idempotent `chown -R` costs seconds and makes the deploy immune to it. node_modules
# is left out: it is most of the files, yarn manages it, and no git writes there.
step "Normalising ownership of the checkout"
find "$APP" -path "$APP/node_modules" -prune -o -not -user "$USER" -print0 2>/dev/null \
  | xargs -0 --no-run-if-empty chown "$USER:$USER"

BEFORE="$(git rev-parse --short HEAD)"

step "Pulling from the bare repo"
run git pull --ff-only

AFTER="$(git rev-parse --short HEAD)"

# BEFORE the "nothing new" exit. The Caddyfile lives in the repository but what rules is
# /etc/caddy/Caddyfile, and copying between the two was manual, noted only in the file's
# header: the same kind of human step that made this script exist. If this block sat
# further down, a Caddyfile-only fix would never be applied: the script would exit before
# reaching it and say everything was up to date.
#
# `caddy validate` before copying: an invalid config brings nothing down at the time
# (Caddy's reload refuses it and keeps the old one), but it sits on disk waiting for the
# next boot, which is when nobody is watching.
if ! cmp -s "$APP/deploy/Caddyfile" /etc/caddy/Caddyfile; then
  step "Caddyfile changed"
  caddy validate --adapter caddyfile --config "$APP/deploy/Caddyfile"
  cp "$APP/deploy/Caddyfile" /etc/caddy/Caddyfile
  systemctl reload caddy
  echo "Caddy reloaded"
fi

# Same story as the Caddyfile above, and the same reason for sitting BEFORE the
# "nothing new" exit: the units live in the repository but what systemd obeys is
# /etc/systemd/system, and the copy was a manual step written down only in
# deploy/README.md. A unit-only change (a restart limit, an OnFailure, a timer
# interval) would sit in git looking applied and never reach the server.
#
# `systemd-analyze verify` before copying, for the Caddy reason: systemd accepts a
# broken unit at daemon-reload and only fails when something tries to start it,
# which is usually a reboot with nobody watching.
#
# A failed verify skips the copy but does NOT abort the deploy. The two are
# independent: refusing to ship the application because a timer's Description is
# malformed would turn a cosmetic problem into an outage. The message is loud, and
# the units already in /etc keep running.
#
# No restart here either: the API and the ingest are restarted further down anyway,
# and the timers pick the new definition up at their next tick.
UNITS_CHANGED=0
for unit in "$APP"/deploy/systemd/*; do
  cmp -s "$unit" "/etc/systemd/system/$(basename "$unit")" || UNITS_CHANGED=1
done
if [ "$UNITS_CHANGED" = 1 ]; then
  step "systemd units changed"
  if systemd-analyze verify "$APP"/deploy/systemd/*; then
    cp "$APP"/deploy/systemd/* /etc/systemd/system/
    systemctl daemon-reload
    echo "systemd reloaded"
  else
    echo "!! systemd-analyze REFUSED the units: /etc keeps the old ones. Fix and deploy again."
  fi
fi

if [ "$BEFORE" = "$AFTER" ]; then
  echo "Nothing new ($BEFORE). Was the \`git push vps main\` missed on the dev machine?"
  exit 0
fi
echo "$BEFORE → $AFTER"

step "Dependencies"
run env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 yarn install --immutable

step "Building the dashboard"
run yarn workspace @kostlens/web build

# The landing page's calculator lists the whole catalog and reads this JSON at build
# time. Without the dump the page falls back to the curated catalog: smaller, never
# wrong, but out of date.
#
# The guard of 100 is the same as refresh-catalog.sh's, for the same reason: a
# freshly wiped database (or an export that died halfway) returns an empty dump, and
# copying that would publish the site advertising the curated catalog's 20 models.
# refresh-catalog.sh had the guard and this script did not: same dump, same consequence,
# protection in only one of the two.
#
# Here, unlike in refresh-catalog.sh, we do NOT abort. That script exists only to
# republish the landing page: with no good dump it has nothing to do. This one brings new
# code, and stalling the whole delivery because of the price table would be worse than
# publishing with yesterday's catalog. The dump comes back on its own at 11:00 UTC, when
# kostlens-watch-prices runs.
step "Price catalog for the landing page"
run mkdir -p apps/landing/src/data
run env DATABASE_URL="$DB_URL" yarn workspace @kostlens/db export-prices > /tmp/prices.json
DUMP_MODELS="$(node -e '
  const fs = require("node:fs");
  try {
    const dump = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(Array.isArray(dump.models) ? dump.models.length : 0));
  } catch {
    process.stdout.write("0");
  }
' /tmp/prices.json)"
if [ "$DUMP_MODELS" -lt 100 ]; then
  printf '\033[1;33m  ! dump with %s model(s) - keeping the previous catalog\033[0m\n' "$DUMP_MODELS"
else
  run cp /tmp/prices.json apps/landing/src/data/prices.json
  # Served raw at kostlens.com/prices.json, where `npx llm-wrapped` reads it instead of
  # carrying hard-coded prices. refresh-catalog.sh writes both; without this line a manual
  # deploy updated the calculator and left the public JSON stuck on the previous day.
  run cp /tmp/prices.json apps/landing/public/prices.json
fi

step "Building the landing page"
run yarn workspace @kostlens/landing build

# Always, not "only when there is a new migration". Drizzle skips what it has already
# applied, so running it for nothing costs a second, and the manual decision is exactly
# the step that disappears when someone is in a hurry. It comes BEFORE the restart: new
# code may depend on a new column, and a service that comes up before the migration fails
# on every write.
step "Migrations"
run env DATABASE_URL="$DB_URL" yarn workspace @kostlens/db db:migrate

step "Restarting services"
systemctl restart kostlens-api kostlens-ingest

# The API takes ~10s to answer after a restart. Without this wait the script would finish
# saying "done" before knowing whether it came up, which is half the problem it came to
# solve.
step "Checking"
for i in $(seq 1 20); do
  if curl -fsS -o /dev/null http://127.0.0.1:8788/health 2>/dev/null; then break; fi
  sleep 1
done

systemctl is-active --quiet kostlens-api    || { echo "kostlens-api did NOT come up";    journalctl -u kostlens-api -n 20 --no-pager;    exit 1; }
systemctl is-active --quiet kostlens-ingest || { echo "kostlens-ingest did NOT come up"; journalctl -u kostlens-ingest -n 20 --no-pager; exit 1; }

printf '\n\033[1;32m✓ Live: %s\033[0m\n' "$(git log --oneline -1)"
}

main "$@"
