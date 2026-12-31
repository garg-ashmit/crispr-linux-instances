/**
 * The last copy of a machine: what the student made, not the system around it. This script runs as root INSIDE the machine and writes the
 * archive to the machine's own disk, so neither the memory nor the disk of the host can fill up. Whoever is root in there can change
 * what it does: the reader must not trust the size or the content.
 */
export const COPY_PATH = '/var/tmp/.crisper-copy.tar.zst';

export const COPY_LIMIT = 2 * 1024 ** 3;
/** From here on the message says that the next copy may be too big. */
export const COPY_WARN = 1.5 * 1024 ** 3;

/** Can be downloaded or built again. Folders with the general names "build" and "dist" stay: they may be somebody's own work. */
const SKIP = ['.cache', 'node_modules', '__pycache__', 'venv', '.venv', '.npm', '.gradle', '.m2', '.rustup', '.cargo/registry', '.local/share/Trash', '.vscode-server', '.crisper-copy*'];

/** Exit codes with a meaning for the student; everything else is a fault. */
export const COPY_ERRORS: Record<number, string> = {
  3: 'The files are more than 2 GB after compression, too much for a copy. Delete what you do not need, or fetch large files yourself with scp or rsync.',
  4: 'The program zstd is missing in the machine. Install the package zstd, then try again.',
  5: 'The disk of the machine is too full to make a copy. Delete something, then try again.',
};

export const COPY_SCRIPT = `
set -u
umask 077
out=${COPY_PATH}
command -v zstd >/dev/null && command -v tar >/dev/null || exit 4
rm -rf "$out"
info=$(mktemp -d /var/tmp/.crisper-copy-info.XXXXXX) || exit 5
trap 'rm -rf "$info"' EXIT
mkdir "$info/machine"
{ dpkg-query -W || rpm -qa | sort || pacman -Q; } > "$info/machine/packages.txt" 2>/dev/null
# Settings changed after the first start. No keys and no password files.
mark=/var/lib/cloud/instance/boot-finished
if [ -e "$mark" ]; then
  find /etc -xdev -type f -newer "$mark" -size -1024k ! -name '*shadow*' ! -name '*key*' ! -name 'machine-id' ! -name 'ld.so.cache' ! -path '/etc/pacman.d/gnupg/*' -print0 2>/dev/null |
    tar -c --null -T - -f "$info/machine/etc.tar" 2>/dev/null
fi
tar -c --one-file-system --exclude-caches-all ${SKIP.map((s) => `--exclude='${s}'`).join(' ')} -C /home student -C "$info" machine 2>/dev/null | nice zstd -q -T1 -3 | head -c ${COPY_LIMIT + 1} > "$out"
code=("\${PIPESTATUS[@]}")
size=$(stat -c %s "$out" 2>/dev/null || echo 0)
if [ "$size" -gt ${COPY_LIMIT} ]; then rm -f "$out"; exit 3; fi
if [ "\${code[2]}" != 0 ]; then rm -f "$out"; exit 5; fi
# 1: a file changed while it was read. That is fine.
if [ "\${code[0]}" -gt 1 ] || [ "\${code[1]}" != 0 ]; then rm -f "$out"; exit 6; fi
`;

/** Where a copy lies in the new machine before it is unpacked. */
export const RESTORE_PATH = '/var/tmp/.crisper-restore.tar.zst';

/** What a machine is told on the first start must be done: it makes the user and the home folder. */
export const READY_SCRIPT = `
command -v cloud-init >/dev/null && cloud-init status --wait >/dev/null 2>&1
id student >/dev/null 2>&1 || exit 1
rm -rf ${RESTORE_PATH}
`;

export const RESTORE_ERRORS: Record<number, string> = {
  5: 'The backup does not fit on the disk of this plan. Choose a plan with more storage. The backup is still there.',
};

/**
 * Fills a new machine from a copy. Runs as root INSIDE it, so a manipulated archive hurts only the machine of the one who made it. Files
 * go home; the old settings and the list of packages are put beside them to look at, because the new machine may be another system.
 * Can be repeated.
 */
export const RESTORE_SCRIPT = `
set -u
in=${RESTORE_PATH}
info=/home/student/last-machine
trap 'rm -rf "$in"' EXIT
command -v zstd >/dev/null && command -v tar >/dev/null || exit 4
unpack() { zstd -dcq "$in" | tar -x -p -f - "$@"; local code=("\${PIPESTATUS[@]}"); [ "\${code[0]}" = 0 ] && [ "\${code[1]}" = 0 ]; }
fail() { [ "$(df -Pk /home | awk 'NR == 2 {print $4}')" -ge 20480 ] && exit 6; exit 5; }
unpack -C /home student || fail
rm -rf "$info" && mkdir -m 700 "$info" || fail
unpack -C "$info" --strip-components=1 machine || fail
chown -R student: "$info"
sync
`;
