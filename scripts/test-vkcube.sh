#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Vulkan windows on the Display tab (PLAN.md section 3.14), in headless
# Chromium with WebGPU on SwiftShader (tests/vkcube-browser.mjs): vkcube
# on Wayland by external buffers (the relay's --external-buffers, the
# page's resolveExternal on the Vulkan device), then by readback
# (KWVK_EXTERNAL=0, wl_shm), each showing a turning cube; vkcube on xcb
# through xwayland-satellite runs its frames. Packages come from the local
# repository of scripts/mkpkgcache.sh (the test uses no network). Each
# run's frames per second are logged ("fps" lines).
# Serves the page with scripts/web.sh on a port of its own.
#   scripts/test-vkcube.sh   -> PASS or FAIL; log in .../logs/test-vkcube-*.log
# PW names playwright-core's directory (with its cached Chromium);
# screenshots go to .../shots/vkcube-*.png.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
# The name passes through the build host's shell.
case $NAME in *[!A-Za-z0-9_-]*|'') echo "test-vkcube: bad KB_NAME: $NAME" >&2; exit 1;; esac
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5296}
LOG=$W/logs/test-vkcube-$NAME.log
SHOTS=$W/shots/vkcube
REPO=$W/pkgcache/repo.tar
mkdir -p "$W/logs" "$W/shots"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
[ -f "$REPO" ] || { echo "no $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"

"$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-vkcube-web.log" 2>&1 &
WEB=$!
stop() { kill $WEB 2>/dev/null || true; pkill -P $WEB 2>/dev/null || true; }
trap stop EXIT
trap 'stop; exit 1' INT TERM
i=0
until curl -sf "http://localhost:$PORT/" > /dev/null; do
	i=$((i + 1))
	kill -0 $WEB 2> /dev/null && [ $i -lt 60 ] ||
	    { echo "FAIL: the page server did not start" >&2; exit 1; }
	sleep 1
done
PW=$PW timeout 7200 node "$TOP/tests/vkcube-browser.mjs" \
    "http://localhost:$PORT/?net=0&vk=1" "$SHOTS" "$REPO" >> "$LOG" 2>&1 || true

fail=0
for want in 'boot ok' 'relay with --external-buffers ok' 'vulkan installed ok' \
    'vkcube external ran until stopped ok' "vkcube external's window shows a turning cube ok" \
    'every commit is an external buffer ok' 'external commits carry no pixels ok' \
    'vkcube readback ran until stopped ok' "vkcube readback's window shows a turning cube ok" \
    "with KWVK_EXTERNAL=0 each frame's pixels cross the link ok" \
    'vkcube --wsi xcb runs its frames ok' 'vkcube-browser: PASS'; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
grep -a '^time \|^fps' "$LOG" || true
if [ $fail -ne 0 ]; then
	grep -a 'FAILED\|Error' "$LOG" | head -8
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
