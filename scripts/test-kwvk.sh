#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Guest Vulkan, PLAN.md section 3.14, in headless Chromium with WebGPU
# (tests/kwvk-browser.mjs): the image's ICD (scripts/mkdistro.sh) and
# unkernel's renderer with its translator (kwvk-naga.wasm, from
# scripts/mkvirgl.sh in $FBSD_GL), vulkan-loader and vulkan-tools from
# the local repository of scripts/mkpkgcache.sh. vulkaninfo names kwvk,
# unkernel's vk-compute passes, and a Pause while tests/vk/vkhold.c runs
# ends it at the resume, after which new programs work. vk-compute and
# vkhold are built on the build host against the world's sysroot, the
# repository's vulkan-loader and the headers unkernel pins.
#   scripts/test-kwvk.sh   -> PASS or FAIL; log in .../logs/test-kwvk-*.log
# VK=0 boots the page with ?vk=0 (the must-fail run: no kwvk device).
# Environment: KB_NAME, KB_HOST, KB_SSH_KEY as for kbuild.sh; PW names
# playwright-core's directory; FBSD_ROOT another image (web/vite.config.ts).
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
# The name passes through the build host's shell.
case $NAME in *[!A-Za-z0-9_-]*|'') echo "test-kwvk: bad KB_NAME: $NAME" >&2; exit 1;; esac
PW=${PW:-$W/pw/node_modules/playwright-core}
PORT=${PORT:-5297}
VK=${VK:-1}
LOG=$W/logs/test-kwvk-$NAME-vk$VK.log
D=$W/test-kwvk-$NAME
REPO=$W/pkgcache/repo.tar
export FBSD_GL=${FBSD_GL:-$W/gl-wasm}
export FBSD_KERNEL=${FBSD_KERNEL:-$W/kernel-$NAME.wasm}
mkdir -p "$W/logs" "$W/shots" "$D"
[ -d "$PW" ] || { echo "no $PW: install playwright-core there" >&2; exit 1; }
[ -f "$REPO" ] || { echo "no $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
[ -f "$FBSD_GL/kwvk-naga.wasm" ] || { echo "no $FBSD_GL/kwvk-naga.wasm: run scripts/mkvirgl.sh" >&2; exit 1; }
tar -tf "$REPO" | grep -q 'vulkan-loader-[0-9]' ||
    { echo "no vulkan-loader in $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
[ ! -f "$TOP/scripts/local.env" ] || . "$TOP/scripts/local.env"
: "${KB_HOST:?set KB_HOST (scripts/local.env)}"
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
. "$TOP/unkernel/vk/pins.sh"
VKH=$W/downloads/vulkan-headers-$VULKAN_HEADERS_VERSION.tar.gz
echo "$VULKAN_HEADERS_SHA256  $VKH" | shasum -a 256 -c - > /dev/null 2>&1 ||
    { echo "no $VKH as unkernel/vk/pins.sh names it: run scripts/mkdistro.sh" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"

# The programs, dynamically linked for the image (aarch64, our world's
# libc, the repository's libvulkan).
S=$D/src
rm -rf "$S"
mkdir -p "$S/inc"
tar -xzf "$VKH" -C "$S/inc" --strip-components=2 \
    "Vulkan-Headers-$VULKAN_HEADERS_VERSION/include/vulkan" \
    "Vulkan-Headers-$VULKAN_HEADERS_VERSION/include/vk_video"
G=$TOP/unkernel/test/vk/guest
cp "$G/vk-common.h" "$G/vk-compute.c" "$G/double_comp.h" "$TOP/tests/vk/vkhold.c" "$S/"
$SSH "$KB_HOST" mkdir -p fbsd-unkernel/kwvk-test-$NAME
rsync -a --delete -e "$SSH" "$S/" "$KB_HOST:fbsd-unkernel/kwvk-test-$NAME/"
if ! $SSH "$KB_HOST" sh -s "$NAME" >> "$LOG" 2>&1 <<'EOT'
set -eu
W=$(cd "$HOME/fbsd-unkernel" && pwd -P)
SR=$W/world/obj$W/world/src/arm64.aarch64/tmp
cd "$W/kwvk-test-$1"
rm -rf vk && mkdir vk
tar -xf "$(ls "$W"/pkgcache/repo/All/Hashed/vulkan-loader-[0-9]*.pkg)" -C vk 2>/dev/null
for p in vk-compute vkhold; do
	/usr/local/llvm23/bin/clang --target=aarch64-unknown-freebsd16.0 --sysroot="$SR" \
	    -fuse-ld=lld -O2 -Wall -I inc -I . -L vk/usr/local/lib \
	    -o $p $p.c -lvulkan
done
EOT
then
	tail -5 "$LOG"
	echo "FAIL: building the programs ($LOG)"
	exit 1
fi
rsync -a -e "$SSH" "$KB_HOST:fbsd-unkernel/kwvk-test-$NAME/vk-compute" \
    "$KB_HOST:fbsd-unkernel/kwvk-test-$NAME/vkhold" "$D/"

"$TOP/scripts/web.sh" --port "$PORT" --strictPort > "$W/logs/test-kwvk-web.log" 2>&1 &
WEB=$!
stop() { kill $WEB 2>/dev/null || true; pkill -P $WEB 2>/dev/null || true; }
trap stop EXIT
trap 'stop; exit 1' INT TERM
i=0
until curl -sf "http://localhost:$PORT/" > /dev/null; do
	kill -0 $WEB 2>/dev/null || { echo "FAIL: the page server exited ($W/logs/test-kwvk-web.log)" >&2; exit 1; }
	i=$((i + 1))
	[ $i -lt 60 ] || { echo "FAIL: the page server did not start" >&2; exit 1; }
	sleep 1
done
q="?net=0"
[ "$VK" = 1 ] || q="?net=0&vk=0"
VK=$VK PW=$PW timeout 7200 node "$TOP/tests/kwvk-browser.mjs" \
    "http://localhost:$PORT/$q" "$W/shots/kwvk" "$REPO" \
    "$D/vk-compute" "$D/vkhold" >> "$LOG" 2>&1 || true

fail=0
if [ "$VK" = 1 ]; then
	wants="boot ok|the image carries the ICD ok|vulkan installed ok|vulkaninfo names kwvk ok|vk-compute passes ok|vkhold runs ok|pause with vkhold running ok|vkhold ends with a Vulkan error after the resume ok|vk-compute passes after the resume ok|vulkaninfo names kwvk after the resume ok"
else
	wants="boot ok|the image carries the ICD ok|vulkan installed ok|without Vulkan vulkaninfo names no kwvk ok|without Vulkan vk-compute fails ok"
fi
IFS='|'
for want in $wants 'kwvk-browser: PASS'; do
	if ! grep -aqF -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
unset IFS
grep -a '^time \|^vulkaninfo\|^vk-compute\|^vkhold\|^vm.vk\|^resume' "$LOG" | cut -c1-300 || true
if [ $fail -ne 0 ]; then
	grep -a 'FAILED\|Error' "$LOG" | head -8 | cut -c1-400
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
