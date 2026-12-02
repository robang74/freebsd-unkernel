#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Full park cycles (PLAN.md section 3.12, part 3): boot the distro image
# multi-user with a blank data disk (kwdata formats it and mounts /data)
# and tests/parkkernel.sh passed as a tar on the third disk, and run
# $PARK_CYCLES (default 200) cycles that park the kernel threads too
# (machdep.park.kernel=1) while dd writes to /data: every cycle must reach
# the consistent point. A failed cycle names the threads that did not
# park on the console ("kwparkd: a cycle failed: ..."). It passes once
# every kernel loop of the system has its park point; until then the list
# says which still lack one.
#   scripts/test-park-kernel.sh   -> PASS or FAIL; log in
#                                    .../logs/test-park-kernel-*.log
# Environment: KB_NAME, KB_CONF as for kbuild.sh/kboot.sh (KB_CONF=
# UNKERNEL-DEBUG for the kernel's assertions).
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
CYCLES=${PARK_CYCLES:-200}
IMG=$W/distro/minimal.uzip
DATA=$W/parkkernel-data-$NAME.img
TAR=$W/parkkernel-$NAME.tar
LOG=$W/logs/test-park-kernel-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
rm -f "$DATA"
mkfile -n 1g "$DATA"
tar --format ustar -cf "$TAR" -C "$TOP/tests" parkkernel.sh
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
	printf '%s %d; %s\n' \
	    'tar xf /dev/kwblk2 -C /tmp && sh /tmp/parkkernel.sh' \
	    "$CYCLES" 'echo parkkernel-rc=$?'
	await '^parkkernel-rc=' $((CYCLES * 3 + 300))
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
} | timeout $((CYCLES * 3 + 900)) "$TOP/scripts/kboot.sh" \
    --timeout $((CYCLES * 3 + 880)) --disk "$IMG:ro" --disk "$DATA" \
    --disk "$TAR:ro" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true
rm -f "$TAR" "$DATA"

fail=0
for want in "^parkkernel: $CYCLES cycles reached the point" \
    '^parkkernel: PASS' '^parkkernel-rc=0' 'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	grep -a 'parkkernel: FAIL\|kwparkd: a cycle failed\|panic' "$LOG" |
	    head -5
	echo "FAIL ($LOG)"
	exit 1
fi
grep -a '^parkkernel: ' "$LOG" | tr -d '\r'
echo "PASS ($LOG)"
