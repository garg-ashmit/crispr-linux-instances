#!/usr/bin/env bash
# A throw-away machine to install and test on: Debian 13, a strict firewall of its own, a processor without AVX2 and without KVM, an empty
# second disk. Plain qemu as your own user: needs KVM, qemu, genisoimage; no root. Everything listens on 127.0.0.1 only. The same in CI.
#
#   dev/test-machine.sh create     make and start the empty machine (or start the stopped one)
#   dev/test-machine.sh install    install the last COMMIT in it with the scripts of deploy/, step by step as in RUNBOOK.txt
#   dev/test-machine.sh rehearsal  check the installed service from outside, break it and repair it (dev/rehearsal.mjs)
#   dev/test-machine.sh test       copy this folder in and run the live isolation tests (or only the files named after it)
#                             LIVE_IMAGE=debian-12, ABUSE=1 the 12 minute abuse test, LOAD=<machines>, LIVE_LOG=1
#   dev/test-machine.sh pressure   30 minutes: one big file with different settings of memory and disk, a table at the end
#   dev/test-machine.sh systems [id ...]   the tests of one machine for each operating system, one after the other, and a table at the end
#   dev/test-machine.sh ssh        log in
#   dev/test-machine.sh stop       switch it off          dev/test-machine.sh destroy    ... and delete its disks
# Only one virtual machine at a time is meant to run: create refuses a second one.
# MEMORY (MiB, default 4096) and CPUS (4) at create time.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
DIR="${XDG_CACHE_HOME:-$HOME/.cache}/crisper-incus-test"
MIRROR=https://cloud.debian.org/images/cloud/trixie/latest
IMAGE=debian-13-genericcloud-amd64.qcow2
NODE_VERSION=22.22.0
PORT=22822
KEY=$DIR/key
SSH=(-i "$KEY" -p "$PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 -o ServerAliveInterval=15)
ADDR=10.214.0.15
# What the machine reaches as 10.214.0.2 is this computer's 127.0.0.1: here the stand-in sign-in and the broker listen, like other servers would.
OUTSIDE=10.214.0.2
vm() { ssh "${SSH[@]}" crispr@127.0.0.1 "$@"; }
running() { [ -f "$DIR/pid" ] && kill -0 "$(cat "$DIR/pid")" 2>/dev/null; }
up() { for _ in $(seq 1 100); do vm true 2>/dev/null && return; sleep 3; done; echo "no answer, see $DIR/console.log" >&2; exit 1; }

create() {
  running && { echo "already running"; return; }
  # A laptop has memory for one test machine, whoever started it.
  if pgrep -r R,S,D,T -a qemu-system; then echo "another virtual machine is running; not starting a second one" >&2; exit 1; fi
  mkdir -p "$DIR/seed"
  [ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -f "$KEY"
  if [ ! -f "$DIR/$IMAGE" ]; then
    curl -fL -sS --retry 5 -o "$DIR/$IMAGE.part" "$MIRROR/$IMAGE"
    curl -fsSL --retry 5 "$MIRROR/SHA512SUMS" | awk -v f="$IMAGE" -v p="$DIR/$IMAGE.part" '$2 == f {print $1 "  " p}' | sha512sum -c -
    mv "$DIR/$IMAGE.part" "$DIR/$IMAGE"
  fi
  if [ ! -f "$DIR/disk.qcow2" ]; then
    qemu-img create -q -f qcow2 -F qcow2 -b "$DIR/$IMAGE" "$DIR/disk.qcow2" 30G
    qemu-img create -q -f qcow2 "$DIR/pool.qcow2" 30G
    cat > "$DIR/seed/user-data" <<CLOUD
#cloud-config
disable_root: true
ssh_pwauth: false
users:
  - name: crispr
    groups: [sudo]
    shell: /bin/bash
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    lock_passwd: true
    ssh_authorized_keys: ["$(cat "$KEY.pub")"]
package_update: true
packages: [nftables, unattended-upgrades, curl, ca-certificates, jq, rsync, chrony]
write_files:
  - path: /etc/nftables.conf
    permissions: "0600"
    content: |
      #!/usr/sbin/nft -f
      table inet guard
      delete table inet guard
      table inet guard {
        chain input { type filter hook input priority 0; policy drop;
          iif lo accept
          ct state established,related accept
          ct state invalid drop
          ip protocol icmp accept
          ip saddr $OUTSIDE tcp dport 22 accept
        }
      }
runcmd:
  - systemctl enable --now nftables unattended-upgrades
  - nft -f /etc/nftables.conf
CLOUD
    printf 'instance-id: instances-%s\nlocal-hostname: instances\n' "$(date +%s)" > "$DIR/seed/meta-data"
    genisoimage -quiet -output "$DIR/seed.iso" -volid cidata -joliet -rock "$DIR/seed/user-data" "$DIR/seed/meta-data"
  fi
  (cd "$DIR" && qemu-system-x86_64 -name crisper-incus-test -M q35 -accel kvm -cpu IvyBridge -smp "${CPUS:-4}" -m "${MEMORY:-4096}" -display none -daemonize -pidfile pid \
    -drive file=disk.qcow2,if=virtio,discard=unmap -drive file=pool.qcow2,if=virtio,discard=unmap -drive file=seed.iso,if=virtio,format=raw,readonly=on \
    -nic "user,model=virtio-net-pci,net=10.214.0.0/24,host=$OUTSIDE,dhcpstart=$ADDR,hostfwd=tcp:127.0.0.1:$PORT-:22,hostfwd=tcp:127.0.0.1:22843-:8443,hostfwd=tcp:127.0.0.1:22823-:2222" \
    -serial file:console.log 2>qemu.log)
  up
  vm 'cloud-init status --wait >/dev/null; . /etc/os-release; echo "up: $PRETTY_NAME, $(uname -r), $(nproc) CPUs, avx2: $(grep -cw avx2 /proc/cpuinfo || true)"'
}

install() {
  local c; c=$(git -C "$HERE" rev-parse HEAD)
  [ -z "$(git -C "$HERE" status --porcelain -- src deploy Dockerfile migrations package-lock.json)" ] || echo "NOTE: uncommitted changes are not installed" >&2
  git -C "$HERE" archive "$c" | vm 'sudo rm -rf /srv/apps/linux-instances && sudo mkdir -p /srv/apps/linux-instances && sudo tar -x --no-same-owner -C /srv/apps/linux-instances && sudo chmod -R go-w /srv/apps/linux-instances'
  vm "set -e; cd /srv/apps/linux-instances
    t=\$(date +%s); step() { echo \"== \$* (\$((\$(date +%s) - t)) s)\"; }
    step install-host; sudo deploy/install-host.sh /dev/vdb
    step make-env; sudo OIDC_ISSUER=https://one.example.test OIDC_JWKS_URL=http://$OUTSIDE:22880/jwks BASTION_HOST=127.0.0.1:22823 EXTRA_DENY_CIDRS=9.9.9.0/24 deploy/make-env.sh $ADDR localhost/linux-instances
    step release; sudo deploy/release.sh $c none
    step setup-students; sudo deploy/setup-students.sh || [ \$? = 3 ] # a system without its image fails in \"systems\"; the walls are tested all the same
    step done"
}

rehearsal() {
  vm 'sudo cat /etc/crisper/linux-instances/tls/tls.crt' > "$DIR/ca.pem"
  DIR="$DIR" node "$HERE/dev/rehearsal.mjs"
}

# Only the tests need node on the machine, and a database they may fill with rubbish. The service itself stands still meanwhile: it would
# take care of the machines of the tests as well.
prepare() {
  # The test of the network rules fills the machine's own sshd for up to two minutes.
  up
  rsync -a --delete --rsync-path "sudo rsync" --exclude node_modules --exclude dist --exclude .env --exclude .git -e "ssh ${SSH[*]}" "$HERE/" crispr@127.0.0.1:linux-instances/
  vm "set -e; sudo systemctl stop linux-instances
    command -v node >/dev/null || { cd /tmp; f=node-v$NODE_VERSION-linux-x64.tar.gz; curl -fsSLO --retry 5 https://nodejs.org/dist/v$NODE_VERSION/\$f; curl -fsSL https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt | grep \" \$f\$\" | sha256sum -c - >/dev/null; sudo tar -xzf \$f -C /usr/local --strip-components=1; cd; }
    sudo podman container exists test-pg || sudo podman run -d --name test-pg --network linux-instances:ip=10.90.9.9 --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD=test docker.io/library/postgres:17.12-alpine -c fsync=off >/dev/null
    sudo podman start test-pg >/dev/null
    ip link show flood0 >/dev/null 2>&1 || { sudo ip link add flood0 type dummy; sudo ip link set flood0 up; sudo ip route add 25.1.0.0/16 dev flood0; }
    cd linux-instances; sudo env PATH=\"\$PATH\" npm ci --no-audit --no-fund --loglevel error >/dev/null; sudo env PATH=\"\$PATH\" npm run -s build; sudo deploy/host-setup.sh
    until sudo podman exec test-pg pg_isready -q -h 10.90.9.9 -U postgres; do sleep 1; done"
}

ENVS() {
  local images; images=$(vm "sudo sed -n 's/^IMAGES=//p' /etc/crisper/linux-instances/app.env")
  echo "NO_COLOR=1 HOST_STORAGE_SHARE=3 BASTION_INSTANCE=bastion HOST_MGMT_IP=$ADDR TEST_PG_URL=postgres://postgres:test@10.90.9.9:5432/postgres LIVE_IMAGE=${LIVE_IMAGE:-ubuntu-24.04} LIVE_LOG=${LIVE_LOG:-0} IMAGES=${images@Q}"
}

run_tests() {
  prepare
  local code=0
  vm "cd linux-instances && sudo env PATH=\"\$PATH\" $(ENVS) FLOOD_NET=25.1 INCUS_LIVE=1 ABUSE=${ABUSE:-0} PRESSURE=${PRESSURE:-0} LOAD=${LOAD:-12} npm run test:live -- ${*@Q}" || code=$?
  up; vm 'sudo systemctl start linux-instances'
  return $code
}

systems() {
  prepare
  local all=("$@") s log; log=$(mktemp)
  [ $# -gt 0 ] || mapfile -t all < <(vm "sudo sed -n 's/^IMAGES=//p' /etc/crisper/linux-instances/app.env | jq -r 'keys_unsorted[]'")
  [ ${#all[@]} -gt 0 ] || { echo "no systems in IMAGES" >&2; exit 1; }
  local table=() bad=0 r
  for s in "${all[@]}"; do
    echo "== $s"
    r=passed; vm "cd linux-instances && sudo env PATH=\"\$PATH\" $(LIVE_IMAGE=$s ENVS) INCUS_LIVE=1 npm run test:live -- system" 2>&1 | tee "$log" || { r=FAILED; bad=1; }
    grep -q "^SYSTEM $s |" "$log" || { r=FAILED; bad=1; }
    table+=("$r | $(grep -m1 "^SYSTEM $s |" "$log" || echo "SYSTEM $s | did not start")")
  done
  up; vm 'sudo systemctl start linux-instances'
  echo; printf '%s\n' "${table[@]}"
  return $bad
}

stop() {
  running || return 0
  vm sudo poweroff 2>/dev/null || true
  for _ in $(seq 60); do running || return 0; sleep 1; done
  kill "$(cat "$DIR/pid")"
}

destroy() {
  if running; then kill "$(cat "$DIR/pid")"; sleep 2; fi
  # The downloaded Debian image stays for the next run.
  rm -f "${DIR:?}"/{disk.qcow2,pool.qcow2,pid,seed.iso,console.log,ca.pem}
}

case ${1:-} in
  create|install|rehearsal|stop|destroy) "$1" ;;
  test) shift; run_tests "$@" ;;
  pressure) PRESSURE=1 run_tests pressure ;;
  systems) shift; systems "$@" ;;
  ssh) shift; vm "$@" ;;
  *) sed -n '2,18p' "$0"; exit 1 ;;
esac
