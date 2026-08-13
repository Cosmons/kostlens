#!/usr/bin/env bash
# Daily Postgres backup: a local dump (7 most recent) plus an offsite copy in Cloudflare
# R2. Run as root by kostlens-backup.timer.
#
# Offsite: the "r2" remote in /root/.config/rclone/rclone.conf (S3, provider Cloudflare,
# bucket kostlens-backups). With no remote configured it does the local dump only.
set -euo pipefail

DIR=/var/backups/kostlens
# With the HOUR, not just the date. The R2 bucket has a 30-day retention lock that
# prevents overwriting: reusing the day's name makes the second run come back with a 409
# ObjectLockedByBucketPolicy and the whole backup fail. Under an immutability policy the
# rule is to never reuse a key, so every run produces a new object and the lock never
# fights the process it protects.
STAMP="$(date +%F-%H%M)"
FILE="${DIR}/kostlens-${STAMP}.sql.gz"

# The backup failure warning is now the same as every other service's: systemd fires
# deploy/notify-failure.sh through OnFailure= in kostlens-backup.service. One path, and
# one that catches even an OOM-kill/SIGKILL, which the old ERR trap in here did not,
# because the signal kills bash before the trap runs.

mkdir -p "${DIR}"
sudo -u postgres pg_dump kostlens | gzip > "${FILE}"

# Local retention: 7 DAYS, not "7 files".
#
# A rule by count only equals 7 days while the script runs once a day. Someone running it
# by hand once (a test, a deploy) is enough for the 7 files to cover 2 days, and the
# privacy policy says 7. Fewer backups than promised does not become a legal problem, but
# it becomes a problem on restore day, which is the only day a backup matters.
#
# The count-based ceiling stays, looser, only so an accidental loop cannot fill the disk.
# The two together: never more than 30 files, never older than 7 days, and always at
# least the most recent one.
BACKUP_LOCAL_DAYS="${BACKUP_LOCAL_DAYS:-7}"
find "${DIR}" -maxdepth 1 -name 'kostlens-*.sql.gz' -mtime "+${BACKUP_LOCAL_DAYS}" -delete 2>/dev/null || true
ls -1t "${DIR}"/kostlens-*.sql.gz 2>/dev/null | tail -n +31 | xargs -r rm --

# Offsite (outside Contabo), the "servers are cattle, not pets" rule.
#
# --bind forces outbound traffic over IPv4, and without it NONE of this works.
#
# The R2 token is IP-restricted to the server's IPv4 address, so it is worth nothing if it
# leaks. But the machine also has IPv6, and R2's address resolves to IPv6 first: rclone
# connected over IPv6, which is not on the token's list, and every copy came back 403
# "Access Denied".
#
# The diagnosis was expensive because everything you could look at appeared correct: the
# token had the right permission, the bucket was locked, the right IPv4 was in the Include
# field. The error was in the route, not in the configuration.
# Outbound IPv4: from the environment (OUTBOUND_IPV4 in jobs.env) or detected from the
# default route. It used to be hard-coded, which broke the offsite copy SILENTLY on a VPS
# change, since --bind then pointed at an IP that was no longer the machine's.
OUTBOUND_IPV4="${OUTBOUND_IPV4:-$(grep -oP '(?<=^OUTBOUND_IPV4=).*' /etc/kostlens/jobs.env 2>/dev/null || true)}"
OUTBOUND_IPV4="${OUTBOUND_IPV4:-$(ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \K[0-9.]+' || true)}"
if command -v rclone >/dev/null 2>&1 && rclone listremotes | grep -q '^r2:'; then
  rclone ${OUTBOUND_IPV4:+--bind "${OUTBOUND_IPV4}"} copy "${FILE}" r2:kostlens-backups/

  # Offsite rotation. The local copy already keeps 7 dumps; R2 deleted NOTHING, and that
  # has two consequences: the bill grows forever and, the one that matters, a customer's
  # data after they asked for deletion lives there indefinitely.
  #
  # A backup cannot be edited from the inside, and that is the point: if it could, an
  # intruder would delete the backups along with the database. What removes deleted data
  # is the WINDOW passing. With no window, there is no window to promise in the privacy
  # policy.
  #
  # 90 days: far enough to survive damage only noticed weeks later, short enough to be an
  # honest promise.
  BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-90}"
  rclone ${OUTBOUND_IPV4:+--bind "${OUTBOUND_IPV4}"} \
    delete --min-age "${BACKUP_RETENTION_DAYS}d" r2:kostlens-backups/ || true
fi
