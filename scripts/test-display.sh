#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The page's Display tab (web/src/wayland.ts, PLAN.md section 3.13) in
# headless Chromium at device scale 2 (tests/display-browser.mjs): the
# guest's Wayland test client (tests/wlfixture.c, built by mktests.sh,
# copied in by the test) runs from a terminal tab; its window takes no
# keyboard (the tab is marked) until a click; it shows with the fixture's
# four colours at twice the pixels; the clipboard bridges both ways, but
# not while a terminal tab is shown; the prefix keys work over the
# display; closing the windows from the page ends the clients; at 390 px
# a new window fills the panel. With the listener off (?wayland=0) there
# is no tab and the client is refused.
# The GL case (part G3, tests/display-gl-browser.mjs, ?gpu=1): Mesa and
# glmark2 from scripts/mkpkgcache.sh's repository, with ours
# (scripts/mkpkgrepo.sh) configured, as in test-kwgpu-mesa.sh;
# glmark2-es2-wayland
# shows in a window by GPU resource, no pixel over the link, and with the
# relay restarted without --dmabuf its frames' bytes cross the link. Its
# frames per second are printed. NOGL=1 skips it.
# The kernel is built from the tree first (kbuild.sh, which rebuilds only
# what changed) and served as kernel-$KB_NAME.wasm; KB_NOBUILD=1 tests that
# file as it is, FBSD_KERNEL another one. Serves the page with
# scripts/web.sh on a port of its own; the page takes wland's client from
# the commit of the image's relay (web/vite.config.ts).
#   scripts/test-display.sh   -> PASS or FAIL; log in .../logs/test-display-*.log
# PW names playwright-core's directory (with its cached Chromium);
# screenshots go to .../shots/display-*.png (scale 2; -phone-* at 390 px).
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5293}
LOG=$W/logs/test-display-$NAME.log
SHOTS=$W/shots/display
FIX=$W/display/wlfixture
REPO=$W/pkgcache/repo.tar
OURS=$W/pkgrepo/pkg/FreeBSD:16:aarch64
export FBSD_GL=${FBSD_GL:-$W/gl-wasm}
STRIP=${LLVM_STRIP:-/usr/local/opt/llvm/bin/llvm-strip}
mkdir -p "$W/logs" "$W/shots" "$W/display"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
if [ -z "${NOGL:-}" ]; then
	[ -f "$REPO" ] || { echo "no $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
	[ -f "$OURS/meta.conf" ] || { echo "no $OURS: run scripts/mkpkgrepo.sh" >&2; exit 1; }
	[ -f "$FBSD_GL/virgl.wasm" ] || { echo "no $FBSD_GL/virgl.wasm: run scripts/mkvirgl.sh" >&2; exit 1; }
fi
if [ -z "${KB_NOBUILD:-}" ]; then
	"$TOP/scripts/kbuild.sh" kernel.full ||
	    { echo "FAIL: build (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
	KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
fi
K=${FBSD_KERNEL:-$W/kernel-$NAME.wasm}
[ -f "$K" ] || { echo "no $K: build it (unset KB_NOBUILD)" >&2; exit 1; }
"$TOP/scripts/mktests.sh" > /dev/null
"$STRIP" -o "$FIX" "$W/tests/wlfixture"
: > "$LOG"

FBSD_KERNEL=$K "$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-display-web.log" 2>&1 &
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
gl=
if [ -z "${NOGL:-}" ]; then
	PW=$PW timeout 7200 node "$TOP/tests/display-gl-browser.mjs" \
	    "http://localhost:$PORT/?net=0&gpu=1" "$SHOTS-gl" "$REPO" \
	    "$(cd "$OURS" && find . -type f | sed 's|^\./||' | tr '\n' ' ')" \
	    >> "$LOG" 2>&1 || true
	gl="relay with --dmabuf ok|mesa and glmark2 installed ok|glmark2 renders on virgl ok|the window shows glmark2's picture ok|every commit names a resource ok|link bytes per frame are the messages' ok|without --dmabuf each frame's bytes cross the link ok|display-gl-browser: PASS"
fi

fail=0
for want in 'boot ok' 'fixture copied ok' 'display tab ok' \
    'no focus steal ok' 'display marked ok' 'click to display ok' \
    'pixels ok' 'scale 2 ok' 'copy to page ok' 'paste to app ok' \
    'prefix to terminal ok' 'copy outside kept' 'prefix to display ok' \
    'new window marked ok' 'click focuses window ok' 'close ok' \
    'phone width' 'no listener ok' 'display-browser: PASS'; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
IFS='|'
for want in $gl; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
unset IFS
grep -a '^fps\|^link \|^picture \|^time install' "$LOG" | cut -c1-300 || true
if [ $fail -ne 0 ]; then
	grep -a 'FAIL\|Error' "$LOG" | head -8
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
