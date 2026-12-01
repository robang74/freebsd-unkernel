#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Parking user threads (PLAN.md section 3.12, part 2a): boot the distro
# image multi-user with tests/parktest (built by scripts/mktests.sh, passed
# as a tar on the second disk; kwdata then finds no data disk and keeps the
# writable layer in memory) and run $PARK_CYCLES (default 1000)
# park-and-resume cycles under sleepers, a spinner, a pipe reader and a
# vfork loop: every cycle parks all user threads and the kernel resumes as
# many as it parked. A stopped process must fail a cycle, by name.
#   scripts/test-park.sh   -> PASS or FAIL; log in .../logs/test-park-*.log
# Environment: KB_NAME, KB_CONF as for kbuild.sh/kboot.sh (KB_CONF=
# UNKERNEL-DEBUG for the kernel's assertions).
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
CYCLES=${PARK_CYCLES:-1000}
IMG=$W/distro/minimal.uzip
TAR=$W/parktest-$NAME.tar
LOG=$W/logs/test-park-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
"$TOP/scripts/mktests.sh" > /dev/null
tar --format ustar -cf "$TAR" -C "$W/tests" parktest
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
	printf '%s %d; %s\n' 'tar xf /dev/kwblk1 -C /tmp && /tmp/parktest' \
	    "$CYCLES" 'echo parktest-rc=$?'
	await '^parktest-rc=' $((CYCLES + 300))
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
} | timeout $((CYCLES + 900)) "$TOP/scripts/kboot.sh" \
    --timeout $((CYCLES + 880)) --disk "$IMG:ro" --disk "$TAR:ro" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true
rm -f "$TAR"

fail=0
for want in "^parktest: $CYCLES cycles ok" \
    '^parktest: a stopped process fails the cycle ok' \
    '^parktest: a cycle after it passes ok' '^parktest: PASS' \
    '^parktest-rc=0' 'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	grep -a 'parktest: FAIL\|panic' "$LOG" | head -5
	echo "FAIL ($LOG)"
	exit 1
fi
grep -a '^parktest: ' "$LOG" | tr -d '\r'
echo "PASS ($LOG)"
