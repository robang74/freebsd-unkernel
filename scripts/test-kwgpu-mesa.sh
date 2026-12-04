#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Mesa's virgl driver on kwgpu's render node, part G2 of PLAN.md section
# 3.13, in headless Chromium (tests/kwgpu-mesa-browser.mjs): the page with
# ?gpu=1 boots with virtio-gpu on unkernel's renderer (virgl.wasm on
# SwiftShader's WebGL2), our package repository (scripts/mkpkgrepo.sh,
# served by the page's server as a deploy serves it) refuses a tampered
# catalog and package, the render node has the PCI identity FreeBSD's
# libdrm asks for (hw.dri.0.busid, /dev/pci), Mesa and libdrm are
# installed from the local repository of scripts/mkpkgcache.sh (FreeBSD's
# packages, unpatched), eglinfo names virgl with no GALLIUM_DRIVER (the
# surfaceless platform, through EGL's device list), tests/gl/glread.c passes (and fails
# expecting another colour), a snapshot while glread holds its context is
# refused naming virtio-gpu, with the node removed eglinfo names llvmpipe,
# and a guest with our former libdrm is told how to switch back to
# FreeBSD's, and the switch works.
# glread is built on the build host against the world's sysroot and the
# repository's libglvnd. The renderer is scripts/mkvirgl.sh's, in
# $FBSD_GL (default .../gl-wasm).
#   scripts/test-kwgpu-mesa.sh   -> PASS or FAIL; log in .../logs/test-kwgpu-mesa-*.log
# OLD_LIBDRM names our former libdrm package (libdrm-2.4.134,2, annotated
# kwgpu-libdrm) for the switch back, by default the one kept in
# .../old-libdrm/ (TODO.md); without it FreeBSD's, annotated so, stands in
# and the downgrade goes unchecked. FBSD_KERNEL naming a kernel without the node's PCI identity
# is the must-fail run, in which the identity and virgl checks fail. The kernel
# is built from the tree first (kbuild.sh, which rebuilds only what changed);
# KB_NOBUILD=1 tests kernel-$KB_NAME.wasm as it is, FBSD_KERNEL another one.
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
if [ -z "${OLD_LIBDRM:-}" ]; then
	for f in "$W"/old-libdrm/libdrm-2.4.134,2*.pkg; do
		[ ! -f "$f" ] || OLD_LIBDRM=$f
	done
fi
export OLD_LIBDRM=${OLD_LIBDRM:-}
export FBSD_GL=${FBSD_GL:-$W/gl-wasm}
mkdir -p "$W/logs" "$W/shots" "$D"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
[ -f "$REPO" ] || { echo "no $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
[ -f "$FBSD_GL/virgl.wasm" ] || { echo "no $FBSD_GL/virgl.wasm: run scripts/mkvirgl.sh" >&2; exit 1; }
OURS=$W/pkgrepo/pkg/FreeBSD:16:aarch64
[ -f "$OURS/meta.conf" ] || { echo "no $OURS: run scripts/mkpkgrepo.sh" >&2; exit 1; }
PKGFILES=$(cd "$OURS" && find . -type f | sed 's|^\./||' | tr '\n' ' ')
[ ! -f "$TOP/scripts/local.env" ] || . "$TOP/scripts/local.env"
: "${KB_HOST:?set KB_HOST (scripts/local.env)}"
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
if [ -z "${KB_NOBUILD:-}" ]; then
	"$TOP/scripts/kbuild.sh" kernel.full ||
	    { echo "FAIL: build (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
	KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
fi
K=${FBSD_KERNEL:-$W/kernel-$NAME.wasm}
[ -f "$K" ] || { echo "no $K: build it (unset KB_NOBUILD)" >&2; exit 1; }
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

FBSD_KERNEL=$K "$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-kwgpu-mesa-web.log" 2>&1 &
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
    "$D/glread" "$PKGFILES" >> "$LOG" 2>&1 || true

fail=0
for want in 'boot ok' 'render node ok' "the node's PCI identity ok" \
    'a tampered catalog is refused ok' 'a tampered package is refused ok' \
    'mesa installed ok' "is FreeBSD's ok" 'eglinfo names virgl ok' \
    'glread passes ok' 'glread renders on virgl ok' \
    'glread expecting 00ff00 fails ok' 'only the native-context probe fails ok' \
    'snapshot refused while glread holds its context ok' \
    'snapshot taken after glread exits ok' \
    'without the node eglinfo names llvmpipe ok' \
    'rc.d/kwnotice names the switch for our former libdrm ok' \
    "install -f -r FreeBSD's repository switches back ok" \
    "rc.d/kwnotice is silent for FreeBSD's ok" \
    'kwgpu-mesa-browser: PASS'; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
grep -a '^time \|^identity\|^eglinfo\|^ioctls\|^held\|^after\|^snapshot while\|^motd\|^console\|^tampered\|^libdrm \|^our repository' "$LOG" | cut -c1-300 || true
if [ $fail -ne 0 ]; then
	grep -a 'FAILED\|Error' "$LOG" | head -8 | cut -c1-400
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
