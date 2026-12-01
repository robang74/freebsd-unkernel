#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The page's terminal tabs: their kwtty sessions (web/src/sessions.ts) on
# a booting distro image, driven from tests/terminals-host.ts: opening
# before kwtty runs, typing kept while opening, two sessions at once,
# resize, close (the shell is gone) and exit.
#   scripts/test-terminals.sh   -> PASS or FAIL; log in .../logs/test-terminals-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-terminals-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"
timeout 900 node "$TOP/tests/terminals-host.ts" "$W/kernel-$NAME.wasm" "$IMG" \
    >> "$LOG" 2>&1 || true

fail=0
for want in 'open while booting ok' 'second session ok' 'resize ok' \
    'close ok' 'exit ok' 'terminals-test: PASS'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	grep -a 'terminals-test: FAIL\|Error' "$LOG" | head -5
	echo "FAIL ($LOG)"
	exit 1
fi
grep -a 'kwtty answered' "$LOG" || true
echo "PASS ($LOG)"
