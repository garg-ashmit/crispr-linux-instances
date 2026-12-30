#!/usr/bin/env bash
# Keeps the network rules around student machines in place. Installed as /usr/local/sbin/crisper-walls by deploy/host-setup.sh.
# Anything that reloads the host's firewall ("nft flush ruleset", systemctl restart nftables) also removes the rules of Incus: students then
# reach the host itself, and nobody reaches the jump host. Incus writes its rules again only when a setting changes, not even all of them
# when it restarts, so this changes a harmless setting and puts it back.
# This watches for removed rules and then: blocks the student bridge, restores everything, cuts connections opened in between, unblocks.
# A single machine without its address filter (made by hand, say) is cut off alone.
#   crisper-walls watch | check | restore
# No pipefail: grep -q closes its pipe early.
set -u
BRIDGE="${BRIDGE:-crisper-stu0}"
NET="${NET:-10.210.0.0/22}"
BASTION="${BASTION:-bastion}"
LIMIT=/etc/crisper/student-connections.nft
HOST_RULES=/etc/nftables.conf

ports() { ls "/sys/class/net/$BRIDGE/brif" 2>/dev/null; }

# Running and with a port: only then Incus has a rule for it.
incus_has_bastion() { [ "$(incus list "^$BASTION\$" -f csv -c s </dev/null 2>/dev/null)" = RUNNING ] && [ -n "$(incus config device get "$BASTION" ssh listen </dev/null 2>/dev/null)" ]; }

# Prints what is missing.
missing() {
  [ -d "/sys/class/net/$BRIDGE" ] || return 0 # Incus has not made the network yet: nobody is connected
  nft list table inet crisper_students >/dev/null 2>&1 || echo "connection limit"
  local rules; rules=$(nft list table inet incus 2>/dev/null)
  grep -q "iifname \"$BRIDGE\".* drop" <<<"$rules" && grep -q "chain aclfwd.$BRIDGE " <<<"$rules" && grep -q "chain aclin.$BRIDGE " <<<"$rules" || echo "network rules"
  if incus_has_bastion && ! grep -q "chain prert.$BASTION.ssh " <<<"$rules"; then echo "jump host port"; fi
  rules=$(nft list table bridge incus 2>/dev/null)
  local p
  for p in $(ports); do
    case "$p" in
      veth*|tap*) grep -q "iifname \"$p\" ip saddr != .* drop" <<<"$rules" || echo "address filter of $p" ;;
    esac
  done
}

block() {
  nft -f - <<NFT
table inet crisper_block
delete table inet crisper_block
table inet crisper_block {
  chain input { type filter hook input priority -300; policy accept; iifname "$BRIDGE" drop; }
  chain forward { type filter hook forward priority -300; policy accept; iifname "$BRIDGE" drop; oifname "$BRIDGE" drop; }
}
NFT
}

# Cuts single machines off, by the host side of their network card. No arguments: none.
cut_off() {
  # Every change here wakes the watcher, so only when something is different.
  [ "$*" != "${cut-unknown}" ] || return 0
  cut="$*"
  nft delete table bridge crisper_cut 2>/dev/null
  [ $# -gt 0 ] || return 0
  local list; list=$(printf '"%s", ' "$@")
  nft -f - <<NFT
table bridge crisper_cut {
  chain input { type filter hook input priority -300; policy accept; iifname { ${list%, } } drop; }
  chain forward { type filter hook forward priority -300; policy accept; iifname { ${list%, } } drop; oifname { ${list%, } } drop; }
}
NFT
}

unfiltered() { sed -n 's/^address filter of //p' <<<"$1"; }

# Makes Incus write the filter of the machines behind these ports again. Only those: a change makes a machine "busy" for a moment.
filters() {
  local project name port rate
  incus list --all-projects status=running -f csv -c en,volatile.eth0.host_name </dev/null | while IFS=, read -r project name port; do
    [[ " $* " == *" $port "* ]] || continue
    rate=$(incus config device get "$name" eth0 limits.egress --project "$project" </dev/null 2>/dev/null)
    [ -n "$rate" ] || continue
    incus config device set "$name" eth0 limits.egress=9Mbit --project "$project" </dev/null >/dev/null 2>&1
    incus config device set "$name" eth0 limits.egress="$rate" --project "$project" </dev/null >/dev/null 2>&1
  done
}

restore() {
  block
  nft -f "$LIMIT"
  if grep -q "network rules" <<<"$(missing)"; then
    incus network set "$BRIDGE" ipv4.dhcp.expiry=61m </dev/null
    incus network unset "$BRIDGE" ipv4.dhcp.expiry </dev/null
  fi
  if grep -q "jump host port" <<<"$(missing)"; then
    incus config device set "$BASTION" ssh proxy_protocol=false </dev/null
    incus config device unset "$BASTION" ssh proxy_protocol </dev/null
  fi
  # Established connections are let through by the rules, so those from the gap must go.
  conntrack -D -s "$NET" >/dev/null 2>&1
  local left; left=$(missing)
  # shellcheck disable=SC2046
  cut_off $(unfiltered "$left")
  left=$(grep -v "^address filter" <<<"$left")
  if [ -n "$left" ]; then
    echo "STUDENT NETWORK STAYS BLOCKED, rules still missing: $(tr '\n' ';' <<<"$left")" >&2
    sleep 10
    return 1
  fi
  nft delete table inet crisper_block
  # Whoever flushed our rules flushed those of podman too: without them nobody reaches the service.
  if command -v podman >/dev/null; then timeout 30 podman network reload --all </dev/null >/dev/null 2>&1; fi
  return 0
}

# Without the network rules everything is open. Every other question can wait until it is shut.
shut() { if [ -d "/sys/class/net/$BRIDGE" ] && ! nft list chain inet incus "acl.$BRIDGE" >/dev/null 2>&1; then block; fi; }

# The firewall of this machine itself, when it is a table "inet guard" in /etc/nftables.conf: a flush takes that away too. Not when loading the
# file would flush everything once more. A mistake in it must not keep the students' network blocked.
host_firewall() {
  grep -q '^[[:space:]]*table inet guard {' "$HOST_RULES" 2>/dev/null && ! grep -q '^[[:space:]]*flush ruleset' "$HOST_RULES" || return 0
  nft list table inet guard >/dev/null 2>&1 && return 0
  if nft -f "$HOST_RULES"; then echo "table inet guard was gone, loaded again"; else echo "table inet guard IS MISSING and $HOST_RULES does not load" >&2; fi
}

check() {
  shut
  host_firewall
  local m; m=$(missing)
  if [ -n "$(grep -v '^address filter' <<<"$m")" ] || nft list table inet crisper_block >/dev/null 2>&1; then
    echo "missing: $(tr '\n' ';' <<<"$m")" >&2
    restore || return 0
    m=$(missing)
    echo "network rules restored"
  fi
  local ports; mapfile -t ports < <(unfiltered "$m")
  if [ ${#ports[@]} -gt 0 ]; then
    # A machine that just starts has its filter in a moment. Meanwhile it is cut off; nobody else notices.
    cut_off "${ports[@]}"
    sleep 2; mapfile -t ports < <(unfiltered "$(missing)")
    # Once per port: one that never gets a filter stays cut off.
    local new=() p
    for p in "${ports[@]}"; do [[ " ${tried:-} " == *" $p "* ]] || new+=("$p"); done
    if [ ${#new[@]} -gt 0 ]; then
      filters "${new[@]}"
      mapfile -t ports < <(unfiltered "$(missing)")
      [ ${#ports[@]} -eq 0 ] || echo "cut off, no address filter: ${ports[*]}" >&2
      tried="${ports[*]}"
    fi
    cut_off "${ports[@]}"
  elif nft list table bridge crisper_cut >/dev/null 2>&1; then
    cut_off
  fi
}

case "${1:-}" in
  check) check ;;
  restore) restore ;;
  watch)
    # Wakes at every removed chain and every change of a network port, and every 60 seconds in any case. A listener that ends is started again.
    while :; do
      check
      { ip -o monitor link & nft monitor chains 2>/dev/null | grep --line-buffered '^delete'; kill $!; } 2>/dev/null | while :; do
        read -r -t 60 _; code=$?
        shut
        while read -r -t 0.05 _; do :; done # the rest of the burst
        check
        [ "$code" -eq 0 ] || [ "$code" -gt 128 ] || break
      done
      sleep 1
    done ;;
  *) echo "usage: crisper-walls watch|check|restore" >&2; exit 2 ;;
esac
