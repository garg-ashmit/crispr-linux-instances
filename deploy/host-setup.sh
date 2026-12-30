#!/usr/bin/env bash
# Kernel limits that all machines on the Incus host share, as root, before the first machine. Safe to repeat.
# Containers draw on the host's own totals. With the defaults systemd in about the tenth machine finds no inotify instance and the machine
# stops without an error, and one student could use up such a total for everybody. What these objects cost in memory counts against the
# memory limit of the machine that makes them, so high totals here are safe.
#   deploy/host-setup.sh [student network, default 10.210.0.0/22] [student bridge, default crisper-stu0]
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
command -v conntrack >/dev/null || { echo "install conntrack first" >&2; exit 1; }
command -v nft >/dev/null || { echo "install nftables first, then restart incus: it picks its firewall when it starts" >&2; exit 1; }
NET="${1:-10.210.0.0/22}"
BRIDGE="${2:-crisper-stu0}"
# Open connections per machine. Far above normal use, far below what fills the host's table.
CONNECTIONS=4000

cat > /etc/sysctl.d/90-crisper-incus.conf <<CONF
# linux-instances, deploy/host-setup.sh
fs.inotify.max_user_instances = 16777216
fs.inotify.max_user_watches = 4194304
fs.inotify.max_queued_events = 65536
fs.aio-max-nr = 4194304
kernel.keys.maxkeys = 20000
kernel.keys.maxbytes = 2000000
kernel.pty.max = 262144
user.max_user_namespaces = 4194304
user.max_mnt_namespaces = 4194304
user.max_net_namespaces = 4194304
user.max_pid_namespaces = 4194304
user.max_ipc_namespaces = 4194304
user.max_uts_namespaces = 4194304
user.max_cgroup_namespaces = 4194304
user.max_time_namespaces = 4194304
net.ipv4.neigh.default.gc_thresh1 = 2048
net.ipv4.neigh.default.gc_thresh2 = 4096
net.ipv4.neigh.default.gc_thresh3 = 8192
net.netfilter.nf_conntrack_max = 1048576
vm.max_map_count = 1048576
# File data that waits for the disk: little, so that a machine with a disk limit cannot fill its memory with it. Each gets a share of this.
vm.dirty_bytes = 67108864
vm.dirty_background_bytes = 16777216
# A process in one machine must not learn about others through the kernel log.
kernel.dmesg_restrict = 1
CONF
# The conntrack setting exists only once its module is loaded.
echo nf_conntrack > /etc/modules-load.d/crisper-incus.conf
modprobe nf_conntrack
sysctl -q -p /etc/sysctl.d/90-crisper-incus.conf

# The log names user ids and key fingerprints: 30 days, not for ever.
mkdir -p /etc/crisper /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nMaxRetentionSec=30day\nMaxFileSec=1day\nSystemMaxUse=1G\n' > /etc/systemd/journald.conf.d/crisper.conf
systemctl restart systemd-journald
cat > /etc/crisper/student-connections.nft <<CONF
# linux-instances, deploy/host-setup.sh: one machine cannot fill the connection table of the host or
# occupy the DNS forwarder that all share.
table inet crisper_students
delete table inet crisper_students
table inet crisper_students {
  set open {
    type ipv4_addr
    size 65535
    flags dynamic
  }
  set dns {
    type ipv4_addr
    size 65535
    flags dynamic,timeout
    timeout 1m
  }
  chain input {
    type filter hook input priority filter - 10; policy accept;
    iifname "$BRIDGE" meta l4proto { tcp, udp } th dport 53 ct state new update @dns { ip saddr limit rate over 30/second burst 200 packets } counter drop
  }
  chain forward {
    type filter hook forward priority filter - 10; policy accept;
    iifname "$BRIDGE" ip saddr $NET ct state new add @open { ip saddr ct count over $CONNECTIONS } counter drop
  }
}
CONF
cat > /etc/systemd/system/crisper-student-connections.service <<'CONF'
[Unit]
Description=Connection limit per student machine
Before=incus.service
After=nftables.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/crisper/student-connections.nft
[Install]
WantedBy=multi-user.target
CONF
install -m 755 "$(dirname "$0")/walls.sh" /usr/local/sbin/crisper-walls
cat > /etc/systemd/system/crisper-walls.service <<CONF
[Unit]
Description=Guard of the network rules around student machines
After=incus.service crisper-student-connections.service
StartLimitIntervalSec=0
[Service]
Environment=NET=$NET BRIDGE=$BRIDGE
ExecStart=/usr/local/sbin/crisper-walls watch
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
CONF
# If this machine has a firewall of its own as a table "inet guard" that drops everything it does not know: student machines ask this
# machine for their address and for names; what else they may reach is decided by Incus and the rules above.
if grep -q 'table inet guard {' /etc/nftables.conf 2>/dev/null && ! grep -q "\"$BRIDGE\"" /etc/nftables.conf; then
  sed -i "s|^\( *\)iif lo accept|&\n\1iifname \"$BRIDGE\" udp dport { 53, 67 } accept\n\1iifname \"$BRIDGE\" tcp dport 53 accept|" /etc/nftables.conf
  nft -c -f /etc/nftables.conf && nft -f /etc/nftables.conf
fi

systemctl daemon-reload
systemctl enable -q crisper-student-connections
systemctl restart crisper-student-connections
systemctl enable -q crisper-walls
systemctl restart crisper-walls

[ -z "$(swapon --noheadings)" ] || echo "WARNING: this host has swap. The memory limit of a machine does not cover it: swapoff -a, and remove it from /etc/fstab" >&2
if [ "$(sysctl -n kernel.unprivileged_bpf_disabled)" = 0 ]; then echo "WARNING: kernel.unprivileged_bpf_disabled is 0; set it to 1 or 2" >&2; fi
echo "host limits set"
