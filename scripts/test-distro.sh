#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Distro test: boot the minimal image (scripts/mkdistro.sh; UFS in
# geom_uzip on a read-only kwblk disk) multi-user through rc to the root
# autologin, read every file on the root (clustered reads through
# geom_uzip) and power off. Passes if every expected line appears, rc
# reports no failures and the kernel exits through power-off.
#   scripts/test-distro.sh       (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-distro-${KB_NAME:-main}.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
: > "$LOG"

# Wait (at most $2 seconds) until the log has a line matching $1.
await() {
	i=0
	while ! grep -aq -- "$1" "$LOG"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}

feed() {
	await 'login on kwcons as root' 300
	await 'root@.*# ' 30
	printf 'echo uname=$(uname -sr); mount; echo boot-ok\n'
	await '^boot-ok' 20
	printf 'echo bytes=$(find / -xdev -type f -exec cat {} + | wc -c)\n'
	await '^bytes=' 600
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
}

feed | timeout 1000 "$TOP/scripts/kboot.sh" --timeout 980 \
    --disk "$IMG:ro" --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" \
    >> "$LOG" 2>&1 || true

fail=0
for want in '^uname=FreeBSD 16' '/dev/kwblk0.uzip on / (ufs, local, read-only)' \
    'tmpfs on /var' '^boot-ok' '^bytes= *[1-9]' 'All buffers synced' \
    'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if grep -aq -e 'panic:' -e 'wasm trap' -e 'g_vfs_done' -e 'failed to start' \
    "$LOG"; then
	echo "FAIL: errors:"
	grep -a -e 'panic:' -e 'wasm trap' -e 'g_vfs_done' -e 'failed to start' \
	    "$LOG" | sort | uniq -c | head
	fail=1
fi
[ $fail = 0 ] && echo "PASS ($LOG)" || echo "log: $LOG"
exit $fail
