#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# kwsnd, the sound(4) device on the host's audio (PLAN.md section 3.16),
# driven by tests/kwsnd-host.ts under unkernel's SDK: with host audio,
# /dev/sndstat lists kwsnd at the host's rate and `cat` to /dev/dsp
# reaches the host byte for byte in the stream's format, at the guest's
# pace; without host audio /dev/dsp is still there and drains on the
# clock. The kernel is built from the tree first (kbuild.sh, a no-op when
# it is current); KB_NOBUILD=1 tests kernel-$KB_NAME.wasm as it is.
#   scripts/test-kwsnd.sh [CASE...]  -> PASS or FAIL; log in
#                                       .../logs/test-kwsnd-*.log
# Cases: play, silent (default both). Environment: KB_NAME, KB_HOST,
# KB_SSH_KEY as for kbuild.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-kwsnd-$NAME.log
D=$W/test-kwsnd-$NAME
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
timeout 1200 node "$TOP/tests/kwsnd-host.ts" "$D/kernel.wasm" "$IMG" "$@" \
    >> "$LOG" 2>&1 || { echo "FAIL: exit status $?"; fail=1; }

grep -a '^kwsnd-test: ' "$LOG" | cut -c1-200
if [ $fail -ne 0 ] || ! grep -aq '^kwsnd-test: PASS' "$LOG"; then
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
