#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# A running tab whose site was updated under it (tests/update-browser.mjs):
# the page boots on a root image that then goes away, the guest reads
# blocks it had not read, and the page must say the site was updated
# (offering a reload) and stop offering Pause.
# Serves the page with scripts/web.sh on a port of its own, its root a hard
# link to mkdistro.sh's image that the test removes.
#   scripts/test-site-update.sh   -> PASS or FAIL; log in .../logs/test-site-update-*.log
# PW names playwright-core's directory (with its cached Chromium); screenshots
# go to .../shots/update-*.png.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5293}
LOG=$W/logs/test-site-update-$NAME.log
SHOTS=$W/shots/update
ROOT=$W/site-update/minimal.uzip
mkdir -p "$W/logs" "$W/shots" "$W/site-update"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
[ -f "$W/distro/minimal.uzip" ] || { echo "no $W/distro/minimal.uzip: run scripts/mkdistro.sh" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
rm -f "$ROOT"
ln "$W/distro/minimal.uzip" "$ROOT"
: > "$LOG"

FBSD_ROOT=$ROOT "$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-site-update-web.log" 2>&1 &
WEB=$!
trap 'kill $WEB 2>/dev/null || true; pkill -P $WEB 2>/dev/null || true; rm -f "$ROOT"' EXIT INT TERM
i=0
until curl -sf "http://localhost:$PORT/" > /dev/null; do
	i=$((i + 1))
	[ $i -lt 60 ] || { echo "FAIL: the page server did not start" >&2; exit 1; }
	sleep 1
done
PW=$PW timeout 900 node "$TOP/tests/update-browser.mjs" \
    "http://localhost:$PORT/?net=0" "$ROOT" "$SHOTS" >> "$LOG" 2>&1 || true

fail=0
for want in 'boot ok' 'eio ok' 'banner ok' 'no pause ok' 'update-browser: PASS'; do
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
