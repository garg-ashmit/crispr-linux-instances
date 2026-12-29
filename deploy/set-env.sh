#!/usr/bin/env bash
# Sets, changes or removes ONE setting in app.env, as root, and restarts the service. Never shows a value.
#   deploy/set-env.sh NAME            asks for the value, hidden (or takes it from standard input); empty removes the setting
set -euo pipefail
NAME="${1:?usage: set-env.sh NAME}"
[[ "$NAME" =~ ^[A-Z][A-Z0-9_]+$ ]] || { echo "not a setting: $NAME" >&2; exit 2; }
F="${CONFIG_DIR:-/etc/crisper/linux-instances}/app.env"
[ -f "$F" ] || { echo "run deploy/make-env.sh first" >&2; exit 2; }
if [ -t 0 ]; then read -r -s -p "$NAME (hidden): " v; echo >&2; else IFS= read -r v || true; fi
umask 077
t=$(mktemp "$F.XXXXXX"); trap 'rm -f "$t"' EXIT
grep -v "^$NAME=" "$F" > "$t" || true
[ -z "$v" ] || printf '%s=%s\n' "$NAME" "$v" >> "$t"
D="$(dirname "$F")"; val() { sed -n "s/^$2=//p" "$D/$1" | head -1; }
IMAGE="$(val image.env IMAGE_REPO):$(val image.env IMAGE_TAG)"
# The old file stays when the service would not start with the new one.
if podman image exists "$IMAGE"; then podman run --rm --env-file "$t" "$IMAGE" node -e "import('/app/dist/config.js').then((m) => { m.loadConfig(); }).catch((e) => { console.error(e.message); process.exit(1); })" || { echo "refused, nothing was changed" >&2; exit 1; }; fi
mv "$t" "$F"
echo "$NAME $([ -n "$v" ] && echo set || echo removed)"
if systemctl is-active -q linux-instances; then systemctl restart linux-instances; echo "service restarted"; fi
