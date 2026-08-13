#!/usr/bin/env bash
# KostLens - server bootstrap (Ubuntu 24.04, run as root, once).
#   bash setup.sh
# Idempotent: running it again breaks nothing.
set -euo pipefail

echo "==> Updating the system"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get -y upgrade
apt-get -y install curl git ufw unattended-upgrades gnupg ca-certificates openssl

echo "==> Node.js 22 + Yarn (corepack)"
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get -y install nodejs
fi
corepack enable

echo "==> PostgreSQL"
apt-get -y install postgresql
systemctl enable --now postgresql

echo "==> Caddy"
if ! command -v caddy >/dev/null 2>&1; then
  apt-get -y install debian-keyring debian-archive-keyring apt-transport-https
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get -y install caddy
fi

echo "==> Firewall (SSH plus HTTP plus HTTPS, everything else closed)"
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

echo "==> User and directories"
id -u kostlens >/dev/null 2>&1 || useradd -r -m -d /opt/kostlens -s /bin/bash kostlens
mkdir -p /etc/kostlens /var/backups/kostlens
chmod 750 /etc/kostlens

echo "==> Database"
DB_PASS="$(openssl rand -hex 24)"
if ! sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='kostlens'" | grep -q 1; then
  sudo -u postgres psql -c "CREATE ROLE kostlens LOGIN PASSWORD '${DB_PASS}'"
  echo
  echo "  DATABASE_URL=postgres://kostlens:${DB_PASS}@127.0.0.1:5432/kostlens"
  echo "  ^^^ KEEP THIS - it goes into the /etc/kostlens/*.env files"
  echo
else
  echo "  (role 'kostlens' already exists - password kept)"
fi
if ! sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='kostlens'" | grep -q 1; then
  sudo -u postgres createdb -O kostlens kostlens
fi

echo
echo "==> Done. Next steps (deploy/README.md):"
echo "    1. clone the repo into /opt/kostlens/app (as the kostlens user)"
echo "    2. create /etc/kostlens/{api,ingest,jobs}.env"
echo "    3. yarn install + builds + migrations"
echo "    4. install the Caddyfile and the systemd units"
