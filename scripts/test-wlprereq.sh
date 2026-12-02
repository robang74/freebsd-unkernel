#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# What the Wayland relay needs from the kernel (PLAN.md section 3.13,
# part W0): boot the distro image under unkernel's SDK with tests/wltest
# (built by scripts/mktests.sh, passed as a tar on the second disk) and
# run it from tests/wlprereq-host.ts, which listens on the vsock ports it
# dials. Every check must print its PASS line: memfd and SHM_ANON pools
# shared by SCM_RIGHTS between two processes (and grown), seals, eventfd
# in poll, the relay's unix listener, pipe hangups and the non-blocking
# clipboard writer, MSG_NOSIGNAL, MSG_CMSG_CLOEXEC, fcntl flags across
# exec, flock, PROC_PDEATHSIG_CTL with EVFILT_PROC, and vsock: 1 MiB
# echoed beside an eventfd and a unix socket, a refused connect, and the
# host's close seen as POLLHUP.
#   scripts/test-wlprereq.sh  -> PASS or FAIL; log in .../logs/test-wlprereq-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
TAR=$W/wltest.tar
LOG=$W/logs/test-wlprereq-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
"$TOP/scripts/mktests.sh" > /dev/null
tar --format ustar -cf "$TAR" -C "$W/tests" wltest
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"
timeout 900 node "$TOP/tests/wlprereq-host.ts" "$W/kernel-$NAME.wasm" \
    "$IMG" "$TAR" >> "$LOG" 2>&1 || true

fail=0
for want in 'memfd shared mapping' 'SHM_ANON shared mapping' 'seals' \
    'eventfd poll' 'unix listener' 'pipe hangup' 'pipe writer' \
    'MSG_NOSIGNAL' 'MSG_CMSG_CLOEXEC' 'fcntl flags' 'flock' \
    'PROC_PDEATHSIG_CTL' 'vsock echo' 'vsock refused' 'vsock hangup'; do
	if ! grep -aq -- "^wltest: PASS $want" "$LOG"; then
		echo "FAIL: no PASS: $want"
		fail=1
	fi
done
if ! grep -aq 'wlprereq-test: PASS' "$LOG"; then
	fail=1
fi
if [ $fail -ne 0 ]; then
	grep -a 'wltest: FAIL\|wlprereq-test: FAIL' "$LOG" | head -20
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
