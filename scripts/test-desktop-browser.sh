#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The Desktop image on the page (tests/desktop-browser.mjs): the dev
# server's build.json lists both images (FBSD_DISTROS), the desktop one on
# a second origin that answers as Vercel Blob does, and headless Chromium
# boots it, opens foot, resumes it (a plain reload too) and goes back to
# Minimal.
# The image is served as deploy-pages.sh publishes it, in parts of
# PART_SIZE bytes (default 64 MiB; 0: one object), each request DELAY_MS
# later (default 150: between Blob's time to first byte from its CDN cache,
# about 100, and without it, 200-300).
# The desktop entry has the image's warm set (distro/desktop.warm,
# scripts/mkwarm.sh) unless WARM=0.
# FOOT_ONLY=1 stops after the foot window (timing runs); RANGES_OUT=FILE
# writes the image ranges served until then (tests/desktop-browser.mjs).
# AFTER_FOOT=CMD: after the foot window, time CMD in the guest.
# DISTRO_OUT: the images' directory, as for mkdistro.sh (default
# $W/distro).
# Needs the kernel (scripts/kboot.sh), distro/minimal.uzip and
# distro/desktop.uzip with their .id files (scripts/mkdistro.sh desktop),
# and playwright-core in $W/pw.
#   scripts/test-desktop-browser.sh   (log: $W/logs/test-desktop-browser-NAME.log)
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5297}
BLOB_PORT=${BLOB_PORT:-5298}
PART_SIZE=${PART_SIZE-67108864}
PART_SIZE=${PART_SIZE:-0}
DELAY_MS=${DELAY_MS-150}
D=${DISTRO_OUT:-$W/distro}
LOG=$W/logs/test-desktop-browser-$NAME.log
SHOTS=$W/shots/desktop
mkdir -p "$W/logs" "$W/shots" "$W/test-desktop"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
for f in minimal.uzip minimal.id desktop.uzip desktop.id; do
	[ -f "$D/$f" ] || { echo "no $D/$f: run scripts/mkdistro.sh desktop" >&2; exit 1; }
done
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"

# build.json's distros, as deploy-pages.sh writes them: minimal's beside the
# page, desktop's absolute, named by its hash (its parts: by the whole
# image's hash and their index).
read -r MID MSUM < "$D/minimal.id"
read -r DID DSUM DBASE < "$D/desktop.id"
DSTEM=desktop-$(echo "$DSUM" | cut -c1-16)
DNAME=$DSTEM.uzip
DSIZE=$(stat -f %z "$D/desktop.uzip")
if [ "$PART_SIZE" -gt 0 ]; then
	DLOC='"parts":['$(awk -v n="$DSIZE" -v p="$PART_SIZE" -v u="http://127.0.0.1:$BLOB_PORT/$DSTEM-$PART_SIZE" \
	    'BEGIN { for (i = 0; i * p < n; i++) printf "%s{\"url\":\"%s-%d.part\",\"size\":%d}", i ? "," : "", u, i, (n - i * p < p ? n - i * p : p) }')']'
else
	DLOC='"url":"http://127.0.0.1:'$BLOB_PORT/$DNAME'"'
fi
# The warm set (scripts/mkwarm.sh), as deploy-pages.sh lists it, unless
# WARM=0 (the image read lazily only).
DWARM=
if [ "${WARM:-1}" != 0 ]; then
	[ "$(head -1 "$D/desktop.warm" 2>/dev/null)" = "$DSUM" ] ||
	    { echo "no warm set of desktop.uzip: run scripts/mkwarm.sh (or WARM=0)" >&2; exit 1; }
	DWARM=',"prefetch":['$(tail -n +2 "$D/desktop.warm" | awk '{ printf "%s[%d,%d]", (NR > 1 ? "," : ""), $1, $2 }')']'
fi
DISTROS=$W/test-desktop/distros.json
cat > "$DISTROS" <<JSON
[{"name":"minimal","url":"minimal.uzip","size":$(stat -f %z "$D/minimal.uzip"),"sha256":"$MSUM","image":"$MID"},
 {"name":"desktop",$DLOC,"size":$DSIZE,"sha256":"$DSUM","image":"$DID"$DWARM}]
JSON

# The page takes an off-site image from FBSD_IMAGE_STORE only: here the
# second origin, as a deploy's is its Blob store.
FBSD_DISTROS=$DISTROS FBSD_ROOT=$D/minimal.uzip FBSD_IMAGE_STORE=http://127.0.0.1:$BLOB_PORT "$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-desktop-browser-web.log" 2>&1 &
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
PW=$PW PART_SIZE=$PART_SIZE DELAY_MS=$DELAY_MS FOOT_ONLY=${FOOT_ONLY:-} AFTER_FOOT=${AFTER_FOOT:-} RANGES_OUT=${RANGES_OUT:-} timeout 3600 node "$TOP/tests/desktop-browser.mjs" \
    "http://localhost:$PORT/?net=0" "$SHOTS" "$D/desktop.uzip" "$BLOB_PORT" "$DNAME" >> "$LOG" 2>&1 || true

fail=0
if [ -n "${FOOT_ONLY:-}" ]; then
	set -- 'desktop boot ok' 'pkg info foot ok' 'foot window (' \
	    'lazy reads, no preflight ok' 'desktop-browser: PASS'
else
	set -- 'desktop boot ok' 'pkg info foot ok' 'foot window (' \
	    'lazy reads, no preflight ok' \
	    'X11 GL client, Xwayland exits with it ok' 'desktop resume (' \
	    'plain load resumes desktop (' 'reboot stays on desktop ok' \
	    'minimal boots cold, data disk kept ok' \
	    'minimal setting drops a desktop session ok' 'settings desktop ok' \
	    'unknown distro boots minimal ok' 'desktop-browser: PASS'
fi
for want in "$@"; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
grep -a '^time \|^served \|^request sizes\|^after foot' "$LOG" || true
if [ $fail -ne 0 ]; then
	grep -a 'FAILED\|Error' "$LOG" | head -8
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
