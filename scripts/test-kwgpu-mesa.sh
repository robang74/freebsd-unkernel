#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Mesa's virgl driver on kwgpu's render node, part G2 of PLAN.md section
# 3.13, in headless Chromium (tests/kwgpu-mesa-browser.mjs): the page with
# ?gpu=1 boots with virtio-gpu on unkernel's renderer (virgl.wasm on
# SwiftShader's WebGL2), Mesa is installed from the local repository of
# scripts/mkpkgcache.sh (with our libdrm), eglinfo names virgl with no
# GALLIUM_DRIVER, tests/gl/glread.c passes (and fails expecting another
# colour), a snapshot while glread holds its context is refused naming
# virtio-gpu, and with the node removed eglinfo names llvmpipe.
# glread is built on the build host against the world's sysroot and the
# repository's libglvnd. The renderer is unkernel's gl/wasm/build.sh
# output, copied to $FBSD_GL (default .../gl-wasm).
#   scripts/test-kwgpu-mesa.sh   -> PASS or FAIL; log in .../logs/test-kwgpu-mesa-*.log
# LIBDRM=file runs the GL checks with that libdrm.so.2 first in the
# library path (the official library: a must-fail run).
# Environment: KB_NAME, KB_HOST, KB_SSH_KEY as for kbuild.sh; PW names
# playwright-core's directory.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5295}
LOG=$W/logs/test-kwgpu-mesa-$NAME.log
D=$W/test-kwgpu-mesa-$NAME
REPO=$W/pkgcache/repo.tar
export FBSD_GL=${FBSD_GL:-$W/gl-wasm}
mkdir -p "$W/logs" "$W/shots" "$D"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
[ -f "$REPO" ] || { echo "no $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
[ -f "$FBSD_GL/virgl.wasm" ] || { echo "no $FBSD_GL/virgl.wasm: build unkernel's gl/wasm/build.sh" >&2; exit 1; }
[ ! -f "$TOP/scripts/local.env" ] || . "$TOP/scripts/local.env"
: "${KB_HOST:?set KB_HOST (scripts/local.env)}"
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"

# glread, dynamically linked for the image (aarch64, our world's libc,
# libglvnd's libEGL and libGLESv2 from the repository mkpkgcache.sh left
# on the build host).
$SSH "$KB_HOST" mkdir -p fbsd-unkernel/glread
rsync -a -e "$SSH" "$TOP/tests/gl/glread.c" "$KB_HOST:fbsd-unkernel/glread/"
if ! $SSH "$KB_HOST" sh -s >> "$LOG" 2>&1 <<'EOT'
set -eu
W=$(cd "$HOME/fbsd-unkernel" && pwd -P)
SR=$W/world/obj$W/world/src/arm64.aarch64/tmp
cd "$W/glread"
rm -rf gl && mkdir gl
tar -xf "$(ls "$W"/pkgcache/repo/All/Hashed/libglvnd-[0-9]*.pkg)" -C gl 2>/dev/null
/usr/local/llvm23/bin/clang --target=aarch64-unknown-freebsd16.0 --sysroot="$SR" \
    -fuse-ld=lld -O2 -Wall -Werror -I gl/usr/local/include -L gl/usr/local/lib \
    -Wl,-rpath-link,gl/usr/local/lib -o glread glread.c -lEGL -lGLESv2
EOT
then
	tail -5 "$LOG"
	echo "FAIL: building glread ($LOG)"
	exit 1
fi
rsync -a -e "$SSH" "$KB_HOST:fbsd-unkernel/glread/glread" "$D/glread"

"$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-kwgpu-mesa-web.log" 2>&1 &
WEB=$!
stop() { kill $WEB 2>/dev/null || true; pkill -P $WEB 2>/dev/null || true; }
trap stop EXIT
trap 'stop; exit 1' INT TERM
i=0
until curl -sf "http://localhost:$PORT/" > /dev/null; do
	kill -0 $WEB 2>/dev/null || { echo "FAIL: the page server exited ($W/logs/test-kwgpu-mesa-web.log)" >&2; exit 1; }
	i=$((i + 1))
	[ $i -lt 60 ] || { echo "FAIL: the page server did not start" >&2; exit 1; }
	sleep 1
done
PW=$PW timeout 7200 node "$TOP/tests/kwgpu-mesa-browser.mjs" \
    "http://localhost:$PORT/?net=0&gpu=1" "$W/shots/kwgpu-mesa" "$REPO" \
    "$D/glread" ${LIBDRM:+"$LIBDRM"} >> "$LOG" 2>&1 || true

fail=0
for want in 'boot ok' 'render node ok' 'mesa installed ok' 'is ours ok' \
    'eglinfo names virgl ok' 'glread passes ok' 'glread renders on virgl ok' \
    'glread expecting 00ff00 fails ok' 'only the native-context probe fails ok' \
    'snapshot refused while glread holds its context ok' \
    'snapshot taken after glread exits ok' \
    'without the node eglinfo names llvmpipe ok' 'kwgpu-mesa-browser: PASS'; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
grep -a '^time \|^eglinfo\|^ioctls\|^held\|^after\|^snapshot while\|^motd\|^console' "$LOG" | cut -c1-300 || true
if [ $fail -ne 0 ]; then
	grep -a 'FAILED\|Error' "$LOG" | head -8 | cut -c1-400
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
