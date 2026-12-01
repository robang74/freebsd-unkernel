#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Memory pressure: boot the distro image with 512 MiB of RAM and a data
# disk, write 1.5 GB through the file cache onto it and read it back, so
# the page daemon has to reclaim memory again and again. The kernel takes
# its clock only at poll points; a kernel loop that never reached one
# froze time and hung the system (the page daemon waiting for ticks to
# advance, during a large pkg install).
#   scripts/test-memory.sh   -> PASS or FAIL; log in .../logs/test-memory-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=$W/distro/minimal.uzip
DATA=$W/test-memory-data.img
LOG=$W/logs/test-memory-${KB_NAME:-main}.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
rm -f "$DATA"
mkfile -n 2g "$DATA"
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

{
	await 'root@.*:~ # ' 300
	printf '%s\n' 'dd if=/dev/zero of=/data/fill bs=1m count=1500 2>&1 | tail -1; echo wrote-rc=$?; dd if=/data/fill of=/dev/null bs=1m 2>&1 | tail -1; rm /data/fill; echo mem-done'
	await '^mem-done' 900
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
} | timeout 1300 "$TOP/scripts/kboot.sh" --timeout 1280 --mem 512 \
    --disk "$IMG:ro" --disk "$DATA" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true
rm -f "$DATA"

fail=0
for want in '^1572864000 bytes transferred' '^mem-done' 'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
