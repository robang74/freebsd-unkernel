#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# AF_VSOCK (sys/wasm/dev/kwvsock): boot the distro image under unkernel's
# SDK with tests/vsocktest (built by scripts/mktests.sh, passed as a tar
# on the second disk; kwdata then finds no data disk and keeps the
# writable layer in memory) and drive it from tests/vsock-host.ts: 1 MiB
# echoed through a guest listener and through a host listener (more than
# the 256 KiB credit, so flow control works both ways), a close with data
# not yet taken, a shutdown(SHUT_RDWR) that ends without error, and
# refused connects in both directions.
#   scripts/test-vsock.sh   -> PASS or FAIL; log in .../logs/test-vsock-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
TAR=$W/vsocktest.tar
LOG=$W/logs/test-vsock-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
"$TOP/scripts/mktests.sh" > /dev/null
tar --format ustar -cf "$TAR" -C "$W/tests" vsocktest
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"
timeout 900 node "$TOP/tests/vsock-host.ts" "$W/kernel-$NAME.wasm" \
    "$IMG" "$TAR" >> "$LOG" 2>&1 || true

fail=0
for want in 'host-to-guest echo ok' 'orderly shutdown ok' \
    'guest-to-host echo ok' 'refused both ways ok' 'vsock-test: PASS'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if grep -aq 'vsock-test: FAIL\|vsocktest: FAIL' "$LOG"; then
	fail=1
fi
if [ $fail -ne 0 ]; then
	grep -a 'vsock-test: FAIL\|vsocktest: FAIL' "$LOG" | head -5
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
