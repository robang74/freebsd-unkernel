#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Part W3's exit test (PLAN.md section 3.13): real apps in the page's
# Display tab, in headless Chromium at device scale 2
# (tests/wlapps-browser.mjs). Packages come from the local repository of
# scripts/mkpkgcache.sh (made once; the test uses no network): foot with
# dejavu takes typed text, and maps a window for a user made with
# adduser(8) (group video) through `su -l`; gtk3-demo maps a window; and
# xeyes through xwayland-satellite, installed after boot with no relay
# restart, maps a window that follows the pointer; before satellite is
# installed the relay refuses X clients (they fail, not hang), and xeyes
# with DISPLAY unset fails.
# Each install and first window is timed ("time" lines in the log).
# Serves the page with scripts/web.sh on a port of its own.
#   scripts/test-wlapps.sh   -> PASS or FAIL; log in .../logs/test-wlapps-*.log
# PW names playwright-core's directory (with its cached Chromium);
# screenshots go to .../shots/wlapps-*.png.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5294}
LOG=$W/logs/test-wlapps-$NAME.log
SHOTS=$W/shots/wlapps
REPO=$W/pkgcache/repo.tar
mkdir -p "$W/logs" "$W/shots"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
[ -f "$REPO" ] || { echo "no $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"

"$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-wlapps-web.log" 2>&1 &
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
PW=$PW timeout 18000 node "$TOP/tests/wlapps-browser.mjs" \
    "http://localhost:$PORT/?net=0" "$SHOTS" "$REPO" >> "$LOG" 2>&1 || true

fail=0
for want in 'boot ok' 'repository copied' 'pkg bootstrapped' 'foot window (' 'foot typing ok' \
    'foot window of a video member (' \
    'gtk3-demo window (' 'X refused before satellite ok' \
    'no DISPLAY fails ok' 'xeyes window (' \
    'xeyes follows the pointer ok' 'wlapps-browser: PASS'; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
grep -a '^time ' "$LOG" || true
if [ $fail -ne 0 ]; then
	grep -a 'FAILED\|Error' "$LOG" | head -8
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
