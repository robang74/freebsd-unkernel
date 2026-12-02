#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# kwgpu's render node, part G2 of PLAN.md section 3.13, without Mesa:
# tests/kwgputest (built by scripts/mktests.sh, passed as a tar on the
# second disk) driven by tests/kwgpu-host.ts under unkernel's SDK, with
# the host's virtio-gpu and a renderer core that keeps texels in memory.
# Every ioctl and each refusal's errno; nobody cannot open the node; a
# snapshot while a context is held is refused and names virtio-gpu; after
# the last close the host holds nothing, the wired total is 0 and a
# snapshot is accepted; restored without the 3D side the device is gone
# and the open file's commands fail with ENXIO. The kernel is built from
# the tree first (kbuild.sh, a no-op when it is current); KB_NOBUILD=1
# tests kernel-$KB_NAME.wasm as it is.
#   scripts/test-kwgpu.sh   -> PASS or FAIL; log in .../logs/test-kwgpu-*.log
# Environment: KB_NAME, KB_HOST, KB_SSH_KEY as for kbuild.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-kwgpu-$NAME.log
D=$W/test-kwgpu-$NAME
mkdir -p "$W/logs" "$D"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }

if [ -z "${KB_NOBUILD:-}" ]; then
	"$TOP/scripts/kbuild.sh" kernel.full ||
	    { echo "FAIL: build (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
	KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
fi
cp "$W/kernel-$NAME.wasm" "$D/kernel.wasm"
"$TOP/scripts/mktests.sh" > /dev/null
tar --format ustar -cf "$D/kwgputest.tar" -C "$W/tests" kwgputest

: > "$LOG"
fail=0
timeout 1800 node "$TOP/tests/kwgpu-host.ts" "$D/kernel.wasm" "$IMG" \
    "$D/kwgputest.tar" >> "$LOG" 2>&1 || { echo "FAIL: exit status $?"; fail=1; }

grep -a '^kwgpu-test: ' "$LOG" | cut -c1-200
if [ $fail -ne 0 ] || ! grep -aq '^kwgpu-test: PASS' "$LOG"; then
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
