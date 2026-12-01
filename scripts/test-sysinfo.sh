#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The page's System panel: take its samples (web/src/sysinfo.ts) from a
# booted distro image through kwtty, and check what they parse into
# (tests/sysinfo-host.ts).
#   scripts/test-sysinfo.sh   -> PASS or FAIL; log in .../logs/test-sysinfo-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-sysinfo-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"
timeout 600 node "$TOP/tests/sysinfo-host.ts" "$W/kernel-$NAME.wasm" "$IMG" \
    >> "$LOG" 2>&1 || true
grep -a 'sysinfo-test: FAIL' "$LOG" || true
if grep -aq 'sysinfo-test: PASS' "$LOG"; then
	echo "PASS ($LOG)"
else
	echo "FAIL ($LOG)"
	exit 1
fi
