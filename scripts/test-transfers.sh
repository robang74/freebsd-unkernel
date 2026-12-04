#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Files from the host into the guest's ~/Downloads (web/src/transfers.ts)
# and from the guest to the host (web/src/download.ts, the guest's
# `download`): serves the page with Vite and runs
# tests/transfers-browser.mjs in headless Chromium (drops, a hostile name,
# no overwrite, a paste, names the guest took, no room, the panel; the host
# commands' PATH, Save, Discard, a non-root user, a hostile name, the cap,
# `open`, the panel).
#   scripts/test-transfers.sh   (KB_NAME: the kernel build; PW: playwright-core)
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5299}
LOG=$W/logs/test-transfers-$NAME.log
SHOTS=$W/shots/transfers
mkdir -p "$W/logs" "$W/shots"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"

"$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-transfers-web.log" 2>&1 &
WEB=$!
trap 'kill $WEB 2>/dev/null || true; pkill -P $WEB 2>/dev/null || true' EXIT INT TERM
i=0
until curl -sf "http://localhost:$PORT/" > /dev/null; do
	i=$((i + 1))
	[ $i -lt 60 ] || { echo "FAIL: the page server did not start" >&2; exit 1; }
	sleep 1
done
PW=$PW timeout 900 node "$TOP/tests/transfers-browser.mjs" \
    "http://localhost:$PORT/?net=0" "$SHOTS" > "$LOG" 2>&1 || true

fail=0
for want in 'boot ok' 'drop ok' 'hostile name ok' 'no overwrite ok' 'paste ok' 'text paste ok' \
    'taken names ok' 'no room ok' 'panel ok' 'download path ok' 'download ok' 'discard ok' \
    'download user ok' 'download name ok' 'download cap ok' 'open ok' 'saved panel ok' \
    'transfers-browser: PASS'; do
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
