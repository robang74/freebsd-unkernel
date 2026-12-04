#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Runs on the build host (sent there by scripts/mkpkgcache.sh): libdrm for
# the image's ABI (FreeBSD:16:aarch64) with distro/patches/libdrm, which
# makes a render node with no PCI bus (kwgpu's) visible to Mesa's loader
# (PLAN.md section 3.13, part G). libdrm.so.2 is cross-built from the
# port's distfile and patches plus ours, with clang against the sysroot
# of the world mkworld.sh built, and replaces the library in the official
# package, which is repacked one port epoch above it so that no official
# libdrm of the same epoch, this one or a later release, replaces it or is
# chosen over it, with the annotation kwgpu-libdrm (what the tests check).
# It is compiled with the ports' flags (the stack protector), and as only
# xf86drm.c changes, its dynamic symbols, defined
# and imported, and its needed libraries must be the official one's.
#   sh mklibdrm.sh OFFICIAL.pkg PATCHDIR OUTDIR   -> OUTDIR/libdrm-<version>.pkg
set -eu
[ $# -eq 3 ] || { echo "usage: mklibdrm.sh OFFICIAL.pkg PATCHDIR OUTDIR" >&2; exit 1; }
OFFICIAL=$1
PATCHES=$2
OUT=$3
W=$(cd "$HOME/fbsd-unkernel" && pwd -P)
B=$W/libdrm/work
# mkworld.sh's WORLDTMP: the aarch64 headers and libraries of our world.
SR=$W/world/obj$W/world/src/arm64.aarch64/tmp
LLVM=/usr/local/llvm23/bin
PORT=/usr/ports/graphics/libdrm
ABI=FreeBSD:16:aarch64
P="pkg-static -o ABI=$ABI -o IGNORE_OSVERSION=yes"
[ -f "$SR/usr/lib/libc.so" ] || { echo "mklibdrm: no sysroot $SR: run scripts/mkworld.sh" >&2; exit 1; }

# The official package's version is the source's: the port's distfile
# must be that version.
name=$($P query -F "$OFFICIAL" '%n')
ver=$($P query -F "$OFFICIAL" '%v')
[ "$name" = libdrm ] || { echo "mklibdrm: $OFFICIAL is $name, not libdrm" >&2; exit 1; }
src=$(make -C "$PORT" -V DISTVERSION)
case $ver in "$src"|"$src"_*|"$src",*|"$src"_*,*) ;; *)
	echo "mklibdrm: package $ver, port $src: update the ports tree" >&2; exit 1;;
esac
dist=$(make -C "$PORT" -V DISTDIR)/$(make -C "$PORT" -V DISTFILES)
make -C "$PORT" WRKDIRPREFIX="$W/libdrm/ports" checksum	# fetches if missing; distinfo

rm -rf "$B"
mkdir -p "$B/src" "$B/pkg" "$OUT"
tar -xf "$dist" -C "$B/src" --strip-components 1
for p in "$PORT"/files/patch-* "$PATCHES"/patch-*; do
	[ -f "$p" ] || continue
	patch -s -E -p0 -d "$B/src" < "$p"
done
cat > "$B/cross.txt" <<EOC
[binaries]
c = ['$LLVM/clang', '--target=aarch64-unknown-freebsd16.0', '--sysroot=$SR']
ar = '$LLVM/llvm-ar'
strip = '$LLVM/llvm-strip'
[built-in options]
c_args = ['-O2', '-pipe', '-fstack-protector-strong', '-fno-strict-aliasing']
c_link_args = ['-fuse-ld=lld', '-fstack-protector-strong']
[host_machine]
system = 'freebsd'
cpu_family = 'aarch64'
cpu = 'aarch64'
endian = 'little'
EOC
off=
for o in intel radeon amdgpu nouveau vmwgfx omap exynos freedreno tegra \
    vc4 etnaviv cairo-tests man-pages valgrind; do
	off="$off -D$o=disabled"
done
meson setup --cross-file "$B/cross.txt" --buildtype=plain -Dtests=false \
    $off "$B/build" "$B/src"
ninja -C "$B/build" libdrm.so.2.$(echo "$src" | cut -d. -f3).0

# Repack the official package with our library in it.
tar -xf "$OFFICIAL" -C "$B/pkg"
lib=$(cd "$B/pkg" && ls usr/local/lib/libdrm.so.2.*)
syms() {
	$LLVM/llvm-nm -D "$1" | awk '{print $NF}' | sort
	$LLVM/llvm-readelf -d "$1" | grep NEEDED
}
syms "$B/pkg/$lib" > "$B/syms.official"
$LLVM/llvm-strip -o "$B/pkg/$lib" "$B/build/$(basename "$lib")"
syms "$B/pkg/$lib" > "$B/syms.ours"
cmp -s "$B/syms.official" "$B/syms.ours" ||
    { echo "mklibdrm: symbols differ:" >&2; diff "$B/syms.official" "$B/syms.ours" >&2; exit 1; }
# One port epoch above the official package (2.4.134,1 -> 2.4.134,2):
# pkg resolves a dependency by version, not by repository priority, so
# ours must outrank every libdrm FreeBSD-ports will offer at its epoch
# (scripts/test-pkgrepo-pref.sh), not only the one it offers now.
base=${ver%%,*}
epoch=0
case $ver in *,*) epoch=${ver#*,};; esac
new=$base,$(( epoch + 1 ))
sed "s/\"version\":\"$ver\"/\"version\":\"$new\"/; s/\"annotations\":{/&\"kwgpu-libdrm\":\"distro\/patches\/libdrm\",/" \
    "$B/pkg/+MANIFEST" > "$B/manifest"
grep -q "\"version\":\"$new\".*kwgpu-libdrm" "$B/manifest" ||
    { echo "mklibdrm: no version or annotations in the manifest" >&2; exit 1; }
rm -f "$B/pkg/+MANIFEST" "$B/pkg/+COMPACT_MANIFEST" "$OUT"/libdrm-*.pkg
$P create -M "$B/manifest" -r "$B/pkg" -o "$OUT"
ls "$OUT/libdrm-$new.pkg"
