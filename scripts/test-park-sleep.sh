#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Timed sleeps across park-and-resume cycles (PLAN.md section 3.12, part
# 2b): boot the distro image multi-user with tests/parksleep (built by
# scripts/mktests.sh, passed as a tar on the second disk) and run
# $PARK_CYCLES (default 20) cycles during 3 s sleeps in nanosleep, select,
# poll, kevent and sigtimedwait and a wait in sigsuspend: each call ends
# on time and none with EINTR; SIGALRM with a handler during a cycle still
# gives EINTR.
#   scripts/test-park-sleep.sh   -> PASS or FAIL; log in
#                                   .../logs/test-park-sleep-*.log
# Environment: KB_NAME, KB_CONF as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
CYCLES=${PARK_CYCLES:-20}
IMG=$W/distro/minimal.uzip
TAR=$W/parksleep-$NAME.tar
LOG=$W/logs/test-park-sleep-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
"$TOP/scripts/mktests.sh" > /dev/null
tar --format ustar -cf "$TAR" -C "$W/tests" parksleep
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
	printf '%s %d; %s\n' 'tar xf /dev/kwblk1 -C /tmp && /tmp/parksleep' \
	    "$CYCLES" 'echo parksleep-rc=$?'
	await '^parksleep-rc=' 120
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
} | timeout 900 "$TOP/scripts/kboot.sh" --timeout 880 \
    --disk "$IMG:ro" --disk "$TAR:ro" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true
rm -f "$TAR"

fail=0
for want in "^parksleep: $CYCLES cycles during 3 s sleeps ok" \
    '^parksleep: SIGALRM during a cycle gives EINTR ok' \
    '^parksleep: PASS' '^parksleep-rc=0' 'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	grep -a 'parksleep: FAIL\|panic' "$LOG" | head -5
	echo "FAIL ($LOG)"
	exit 1
fi
grep -a '^parksleep: ' "$LOG" | tr -d '\r'
echo "PASS ($LOG)"
