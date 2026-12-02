#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The kwvirtio transport and kwgpu's attach, part G1 of PLAN.md section
# 3.13, driven by tests/kwvirtio-host.ts under unkernel's SDK: with the
# host's virtio-gpu and its 3D side kwgpu0 attaches on kwvirtio0 with
# VERSION_1 and VIRGL, reads both capsets' info without loading the
# renderer, and a snapshot of it restores; restored without the 3D side
# or without the device, the device is gone (reported once, a later
# snapshot is taken); without the 3D side kwgpu does not attach; without
# the device there is no kwvirtio0. The kernel is
# built from the tree first (kbuild.sh, a no-op when it is current);
# KB_NOBUILD=1 tests kernel-$KB_NAME.wasm as it is.
#   scripts/test-kwvirtio.sh [CASE...]  -> PASS or FAIL; log in
#                                          .../logs/test-kwvirtio-*.log
# Cases: gl, nogl, nogpu (default all). Environment: KB_NAME, KB_HOST,
# KB_SSH_KEY as for kbuild.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-kwvirtio-$NAME.log
D=$W/test-kwvirtio-$NAME
mkdir -p "$W/logs" "$D"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }

if [ -z "${KB_NOBUILD:-}" ]; then
	"$TOP/scripts/kbuild.sh" kernel.full ||
	    { echo "FAIL: build (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
	KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
fi
cp "$W/kernel-$NAME.wasm" "$D/kernel.wasm"

: > "$LOG"
fail=0
timeout 1800 node "$TOP/tests/kwvirtio-host.ts" "$D/kernel.wasm" "$IMG" "$@" \
    >> "$LOG" 2>&1 || { echo "FAIL: exit status $?"; fail=1; }

grep -a '^kwvirtio-test: ' "$LOG" | cut -c1-160
if [ $fail -ne 0 ] || ! grep -aq '^kwvirtio-test: PASS' "$LOG"; then
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
