#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# unkernel's GL renderer for the page (virgl.mjs and virgl.wasm:
# virglrenderer for WebGL2, PLAN.md section 3.13, part G) and its guest
# Vulkan translator (kwvk-naga.wasm: SPIR-V to WGSL, section 3.14), built
# by unkernel's gl/wasm/build.sh and vk/naga/build.sh from the commit
# checked out in unkernel/
# (its HEAD, not the working tree) in the colima container unkernel-build,
# in the clone /work/unkernel-gl (build.sh keeps its toolchain and sources
# under vendor/ there, so a rebuild reuses them). The two files and the
# commit (unkernel.rev; deploy-pages.sh records it and requires it to be
# the commit the page's host is built from) go to FBSD_GL (default
# .../gl-wasm), where the dev server and a build (web/vite.config.ts)
# take them. The container needs meson, ninja
# and pkg-config (apt), and cargo with the wasm32-unknown-unknown target
# (rustup).
#   scripts/mkvirgl.sh   -> .../gl-wasm/{virgl.mjs,virgl.wasm,kwvk-naga.wasm,unkernel.rev}
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
OUT=${FBSD_GL:-$W/gl-wasm}
LOG=$W/logs/mkvirgl.log
rev=$(git -C "$TOP/unkernel" rev-parse --verify 'HEAD^{commit}')
mkdir -p "$OUT" "$W/logs"
if ! docker exec -i unkernel-build sh -s "$rev" > "$LOG" 2>&1 <<'SH'
set -eu
rev=$1
d=/work/unkernel-gl
for t in meson ninja pkg-config cargo; do
	command -v $t > /dev/null || { echo "mkvirgl: no $t in the container" >&2; exit 1; }
done
[ -d $d/.git ] || git clone -q /host/unkernel $d
cd $d
git fetch -q /host/unkernel HEAD
[ "$(git rev-parse FETCH_HEAD)" = "$rev" ] ||
    { echo "mkvirgl: /host/unkernel's HEAD is not $rev" >&2; exit 1; }
git checkout -q --detach "$rev"
gl/wasm/build.sh all
vk/naga/build.sh
ls -l vendor/build/gl-wasm/virgl.mjs vendor/build/gl-wasm/virgl.wasm vendor/build/vk/kwvk-naga.wasm
SH
then
	tail -20 "$LOG" >&2
	echo "mkvirgl: failed ($LOG)" >&2
	exit 1
fi
for f in gl-wasm/virgl.mjs gl-wasm/virgl.wasm vk/kwvk-naga.wasm; do
	docker exec unkernel-build cat "/work/unkernel-gl/vendor/build/$f" > "$OUT/${f#*/}.tmp"
	[ -s "$OUT/${f#*/}.tmp" ] || { echo "mkvirgl: no $f" >&2; exit 1; }
done
# The commit last, so files without it are not taken for its build.
rm -f "$OUT/unkernel.rev"
for f in virgl.mjs virgl.wasm kwvk-naga.wasm; do
	mv "$OUT/$f.tmp" "$OUT/$f"
done
echo "$rev" > "$OUT/unkernel.rev"
ls -l "$OUT"
