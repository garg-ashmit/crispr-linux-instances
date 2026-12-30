#!/usr/bin/env bash
# Settings, secrets and the TLS certificate, as root, after install-host.sh. Files in /etc/crisper/linux-instances, root only. Database
# passwords are made here and never shown. Safe to repeat: what exists is kept.
#   deploy/make-env.sh <address of this machine> <image repo: localhost/linux-instances = build from this folder, or ghcr.io/...>
# Asks for OIDC_ISSUER, OIDC_JWKS_URL, BASTION_HOST and EXTRA_DENY_CIDRS unless they are in the environment. Everything else later: deploy/set-env.sh.
set -euo pipefail
ADDR="${1:?usage: make-env.sh <address of this machine> <image repo>}"
REPO="${2:?usage: make-env.sh <address of this machine> <image repo>}"
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
grep -q " $ADDR/" <<<"$(ip -o addr show)" || { echo "$ADDR is not an address of this machine" >&2; exit 1; }
DIR=/etc/crisper/linux-instances
umask 077
mkdir -p "$DIR/tls"
ask() { local v="${!1:-}"; [ -n "$v" ] || read -r -p "$1 ($2): " v; printf '%s=%s\n' "$1" "$v"; }

if [ ! -f "$DIR/app.env" ]; then
  migrate=$(openssl rand -hex 24) app=$(openssl rand -hex 24)
  {
    echo "ENV_NAME=production"
    echo "TLS_CERT_FILE=$DIR/tls/tls.crt"
    echo "TLS_KEY_FILE=$DIR/tls/tls.key"
    echo "BASTION_INSTANCE=bastion"
    printf 'IMAGES={'; c=
    for i in ubuntu-24.04 debian-13 debian-12 fedora-44 almalinux-9 opensuse-tumbleweed archlinux alpine-3.23 kali; do printf '%s"%s":{"alias":"crisper/%s"}' "$c" "$i" "$i"; c=,; done
    echo '}'
    echo "MAX_MACHINES=15"
    ask OIDC_ISSUER "https address of Crispr One, exactly as in its tokens"
    ask OIDC_JWKS_URL "where its public keys are, reachable from here"
    ask BASTION_HOST "name or address, with :port if not 22, that students type to log in"
    ask EXTRA_DENY_CIDRS "public address ranges that students must NOT reach, such as your own servers and campus, with commas; empty: none"
    echo "DATABASE_URL=postgres://linux_instances_app:$app@10.90.9.2:5432/linux_instances"
  } > "$DIR/app.env.new"
  printf 'POSTGRES_PASSWORD=%s\nMIGRATE_PASSWORD=%s\nAPP_PASSWORD=%s\nRO_PASSWORD=%s\n' "$(openssl rand -hex 24)" "$migrate" "$app" "$(openssl rand -hex 24)" > "$DIR/db.env"
  # Only the migration gets this one, never the running service.
  echo "DATABASE_MIGRATE_URL=postgres://linux_instances_migrate:$migrate@10.90.9.2:5432/linux_instances" > "$DIR/migrate.env"
  mv "$DIR/app.env.new" "$DIR/app.env"
fi
printf 'MANAGEMENT_ADDRESS=%s\nINCUS_GID=%s\n' "$ADDR" "$(stat -c %g /var/lib/incus/unix.socket)" > "$DIR/host.env"
[ -f "$DIR/image.env" ] || printf 'IMAGE_REPO=%s\nIMAGE_TAG=none\n' "$REPO" > "$DIR/image.env"
if [ ! -f "$DIR/tls/tls.key" ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 -subj /CN=linux-instances \
    -addext "subjectAltName=IP:$ADDR,DNS:linux-instances" -keyout "$DIR/tls/tls.key" -out "$DIR/tls/tls.crt" 2>/dev/null
fi
# uid 1000 is the user inside the container.
chown -R 1000:1000 "$DIR/tls"
chmod 644 "$DIR/tls/tls.crt"
echo "ready. rental-service needs $DIR/tls/tls.crt (not the key). Next: deploy/release.sh <commit> none"
