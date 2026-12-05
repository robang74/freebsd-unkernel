#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The page's Pause, resume and question on closing (web/src/session.ts,
# autosuspend.ts): the decisions in Node (tests/session-logic.ts), then the
# page in headless Chromium (tests/session-browser.mjs): closing asks and
# staying offers Pause; Pause, reload (no question), resume quietly with
# the terminal tabs attached and replayed; Pause and Continue in place; a
# deploy with another root image resumes on the record's own; a record
# whose image is gone, one of another kernel build, and one saved before a
# data disk write boot cold and delete the record.
# Serves the page with scripts/web.sh on a port of its own.
#   scripts/test-session.sh   -> PASS or FAIL; log in .../logs/test-session-*.log
# PW names playwright-core's directory (with its cached Chromium); screenshots
# go to .../shots/session-*.png.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5291}
LOG=$W/logs/test-session-$NAME.log
SHOTS=$W/shots/session
mkdir -p "$W/logs" "$W/shots"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"
node "$TOP/tests/session-logic.ts" >> "$LOG" 2>&1 || true

"$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-session-web.log" 2>&1 &
WEB=$!
trap 'kill $WEB 2>/dev/null || true; pkill -P $WEB 2>/dev/null || true' EXIT INT TERM
i=0
until curl -sf "http://localhost:$PORT/" > /dev/null; do
	i=$((i + 1))
	[ $i -lt 60 ] || { echo "FAIL: the page server did not start" >&2; exit 1; }
	sleep 1
done
PW=$PW timeout 1200 node "$TOP/tests/session-browser.mjs" \
    "http://localhost:$PORT/?net=0" "$SHOTS" >> "$LOG" 2>&1 || true

fail=0
for want in 'session-logic: PASS' 'leave question ok' 'pause (' 'other tab ok' \
    'paused no question ok' 'resume (' 'quiet resume ok' \
    'console screen ok' 'tab replay ok' 'tab variable ok' 'tmp file ok' \
    'pause continue (' 'key continues ok' \
    'record root ok' 'other image resumes on its own ok' 'gone image boots cold ok' \
    'another build boots cold ok' 'written disk boots cold ok' \
    'failed resume keeps the record ok' \
    'session-browser: PASS'; do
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
grep -a '^pause (\|^resume (' "$LOG" || true
echo "PASS ($LOG)"
