#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The page's Display tab (web/src/wayland.ts, PLAN.md section 3.13) in
# headless Chromium (tests/display-browser.mjs): the guest's Wayland test
# client (tests/wlfixture.c, built by mktests.sh, copied in by the test)
# runs from a terminal tab; its window shows in the Display tab with the
# fixture's four colours; the keyboard follows the selected tab and the
# prefix keys work over the display; closing the window from the page ends
# the client. With the listener off (?wayland=0) there is no tab and the
# client is refused.
# Serves the page with scripts/web.sh on a port of its own; the page takes
# wland's client from the commit of the image's relay (web/vite.config.ts).
#   scripts/test-display.sh   -> PASS or FAIL; log in .../logs/test-display-*.log
# PW names playwright-core's directory (with its cached Chromium);
# screenshots go to .../shots/display-*.png.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5293}
LOG=$W/logs/test-display-$NAME.log
SHOTS=$W/shots/display
FIX=$W/display/wlfixture
STRIP=${LLVM_STRIP:-/usr/local/opt/llvm/bin/llvm-strip}
mkdir -p "$W/logs" "$W/shots" "$W/display"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
"$TOP/scripts/mktests.sh" > /dev/null
"$STRIP" -o "$FIX" "$W/tests/wlfixture"
: > "$LOG"

"$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-display-web.log" 2>&1 &
WEB=$!
stop() { kill $WEB 2>/dev/null || true; pkill -P $WEB 2>/dev/null || true; }
trap stop EXIT
trap 'stop; exit 1' INT TERM
i=0
until curl -sf "http://localhost:$PORT/" > /dev/null; do
	i=$((i + 1))
	[ $i -lt 60 ] || { echo "FAIL: the page server did not start" >&2; exit 1; }
	sleep 1
done
PW=$PW timeout 1200 node "$TOP/tests/display-browser.mjs" \
    "http://localhost:$PORT/?net=0" "$SHOTS" "$FIX" >> "$LOG" 2>&1 || true

fail=0
for want in 'boot ok' 'fixture copied ok' 'display tab ok' 'pixels ok' \
    'display focus ok' 'prefix to terminal ok' 'prefix to display ok' \
    'close ok' 'no listener ok' 'display-browser: PASS'; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	grep -a 'FAIL\|Error' "$LOG" | head -8
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
