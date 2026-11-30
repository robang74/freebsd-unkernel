#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Phase 2 exit test: boot the kernel single-user on the tarfs /rescue root
# (scripts/mkroot.sh, rebuilt first so the tests are current), run commands
# in FreeBSD/arm64's /rescue/sh on kwemu, run /root/fbtest (tests/fbtest.c:
# fork, exec, pipes, the signal frame, signals, mmap, COW, threads) and
# reboot. Passes if every expected line appears and the kernel halts
# through reboot.
#   scripts/test-shell.sh        (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
ROOT=$W/rootfs/root.tar
LOG=$W/logs/test-shell-${KB_NAME:-main}.log
TESTS="fork exec pipe frame signal altstack mmap cow thread context time"
mkdir -p "$W/logs"
"$TOP/scripts/mkroot.sh" >/dev/null
: > "$LOG"

# Wait (at most $2 seconds) until the log has a line matching $1. Input
# must not be typed early: init flushes what arrives before its prompt.
await() {
	i=0
	while ! grep -q -- "$1" "$LOG"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}

feed() {
	await 'Enter full pathname of shell' 60
	printf '\n'
	await '^# ' 20
	printf 'echo shell-ok; echo os=$(sysctl -n kern.ostype); sysctl -n hw.machine; ls /rescue/sh\n'
	await '^/rescue/sh' 20
	printf 'mount; echo year=$(date +%%Y)\n'
	await '^year=' 20
	printf '/root/fbtest; echo fbtest-rc=$?\n'
	await '^fbtest-rc=' 240
	printf 'reboot\n'
	await 'kernel exited' 60
}

feed | KB_INITRD=$ROOT timeout 420 "$TOP/scripts/kboot.sh" \
    --timeout 400 --append "-s" >> "$LOG" 2>&1 || true

fail=0
for want in 'Enter full pathname of shell' '^shell-ok' '^os=FreeBSD' \
    '^arm64' '^/rescue/sh' '/dev/md0 on / (tarfs, local, read-only)' \
    '^year=20[0-9][0-9]' '^fbtest: 0 failure(s)' '^fbtest-rc=0' \
    'All buffers synced' 'kernel exited: halt'; do
	if ! grep -q -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
for t in $TESTS; do
	if ! grep -q "^ok   $t" "$LOG"; then
		echo "FAIL: test $t did not pass"
		fail=1
	fi
done
if grep -q -e 'panic:' -e 'wasm trap' "$LOG"; then
	echo "FAIL: panic or trap:"
	grep -e 'panic:' -e 'wasm trap' "$LOG"
	fail=1
fi
[ $fail = 0 ] && echo "PASS ($LOG)" || echo "log: $LOG"
exit $fail
