#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Runs on the build host (sent there by scripts/mkpkgrepo.sh):
# xwayland-satellite for the image's ABI (FreeBSD:16:aarch64) with
# distro/patches/xwayland-satellite, which sets XFixes' client disconnect
# mode on satellite's X connection, so that an Xwayland run with
# -terminate exits once its last X client has gone and takes its GPU
# context with it (PLAN.md section 3.13, "X clients"), and has satellite
# exit cleanly when Xwayland closes its X connection. The program is
# cross-built from the port's distfile and patches plus ours with the build
# host's Rust (std built for the target with -Z build-std; crates as
# Cargo.lock pins them, from the registry cache only: cargo runs --frozen
# and fetches nothing, TODO.md), linked by clang against the sysroot
# of the world mkworld.sh built and the X libraries of FreeBSD's packages
# in DEPS, and replaces the program in the official package, which is
# repacked one port epoch above it with the annotation
# kw-xwayland-satellite. Its needed libraries must be
# the official one's and libxcb-xfixes (the patch's request).
#   sh mksatellite.sh OFFICIAL.pkg PATCHDIR DEPS OUTDIR
#       -> OUTDIR/xwayland-satellite-<version>.pkg
# DEPS is a directory of packages (libxcb, xcb-util-cursor and theirs).
set -eu
[ $# -eq 4 ] || { echo "usage: mksatellite.sh OFFICIAL.pkg PATCHDIR DEPS OUTDIR" >&2; exit 1; }
OFFICIAL=$1
PATCHES=$2
DEPS=$3
OUT=$4
W=$(cd "$HOME/fbsd-unkernel" && pwd -P)
B=$W/satellite/work
# mkworld.sh's WORLDTMP: the aarch64 headers and libraries of our world.
SR=$W/world/obj$W/world/src/arm64.aarch64/tmp
LLVM=/usr/local/llvm23/bin
PORT=/usr/ports/x11/xwayland-satellite
TARGET=aarch64-unknown-freebsd
ABI=FreeBSD:16:aarch64
P="pkg-static -o ABI=$ABI -o OSVERSION=1600000 -o IGNORE_OSVERSION=yes"
BIN=usr/local/bin/xwayland-satellite
[ -f "$SR/usr/lib/libc.so" ] || { echo "mksatellite: no sysroot $SR: run scripts/mkworld.sh" >&2; exit 1; }

# The official package's version is the source's: the port's distfile
# must be that version.
name=$($P query -F "$OFFICIAL" '%n')
ver=$($P query -F "$OFFICIAL" '%v')
[ "$name" = xwayland-satellite ] || { echo "mksatellite: $OFFICIAL is $name, not xwayland-satellite" >&2; exit 1; }
src=$(make -C "$PORT" -V PKGVERSION)
case $ver in "$src"|"$src",*) ;; *)
	echo "mksatellite: package $ver, port $src: update the ports tree" >&2; exit 1;;
esac
# The distfiles (the port's and its crates', which cargo does not use) go
# to a directory of ours: the ports tree's is not writable.
DD=$W/satellite/distfiles
mkdir -p "$DD"
make -C "$PORT" DISTDIR="$DD" checksum
dist=$DD/$(make -C "$PORT" -V DISTFILES | tr ' ' '\n' | grep -v '^rust/crates/' | sed 's/:.*//')
[ -f "$dist" ] || { echo "mksatellite: no distfile $dist" >&2; exit 1; }

rm -rf "$B"
mkdir -p "$B/src" "$B/pkg" "$B/sysroot" "$OUT"
tar -xf "$dist" -C "$B/src" --strip-components 1
for p in "$PORT"/files/patch-* "$PATCHES"/patch-*; do
	[ -f "$p" ] || continue
	patch -s -E -p0 -d "$B/src" < "$p"
done
for p in "$DEPS"/*.pkg; do
	tar -xf "$p" -C "$B/sysroot"
done
[ -f "$B/sysroot/usr/local/lib/libxcb-cursor.so" ] ||
    { echo "mksatellite: no libxcb-cursor in $DEPS" >&2; exit 1; }
cat > "$B/cc" <<EOC
#!/bin/sh
exec $LLVM/clang --target=${TARGET}16.0 --sysroot=$SR -fuse-ld=lld \
    -fstack-protector-strong -L$B/sysroot/usr/local/lib "\$@"
EOC
chmod 755 "$B/cc"
# The registry cache outlives the work directory; cargo reads it offline.
# Source paths in the program (panic messages) name no build host
# directory.
RUSTFLAGS="--remap-path-prefix=$W/satellite/cargo/registry/src=/cargo \
--remap-path-prefix=$B/src=/src \
--remap-path-prefix=$B/target=/target \
--remap-path-prefix=$(rustc --print sysroot)/lib/rustlib/src/rust=/rustc" \
CARGO_HOME=$W/satellite/cargo \
CARGO_TARGET_DIR=$B/target \
CARGO_TARGET_AARCH64_UNKNOWN_FREEBSD_LINKER=$B/cc \
CC_aarch64_unknown_freebsd=$B/cc \
PKG_CONFIG_ALLOW_CROSS=1 \
PKG_CONFIG_SYSROOT_DIR=$B/sysroot \
PKG_CONFIG_LIBDIR=$B/sysroot/usr/local/libdata/pkgconfig:$B/sysroot/usr/local/share/pkgconfig \
LIBCLANG_PATH=/usr/local/llvm23/lib \
BINDGEN_EXTRA_CLANG_ARGS="--target=${TARGET}16.0 --sysroot=$SR -I$B/sysroot/usr/local/include" \
    cargo build --manifest-path "$B/src/Cargo.toml" --release --frozen \
    -Z build-std=std,panic_unwind --target $TARGET

# Repack the official package with our program in it.
tar -xf "$OFFICIAL" -C "$B/pkg"
needed() { $LLVM/llvm-readelf -d "$1" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort; }
{ needed "$B/pkg/$BIN"; echo libxcb-xfixes.so.0; } | sort > "$B/needed.official"
$LLVM/llvm-strip -o "$B/pkg/$BIN" "$B/target/$TARGET/release/xwayland-satellite"
! grep -q "$HOME" "$B/pkg/$BIN" ||
    { echo "mksatellite: the program names $HOME" >&2; exit 1; }
needed "$B/pkg/$BIN" > "$B/needed.ours"
cmp -s "$B/needed.official" "$B/needed.ours" ||
    { echo "mksatellite: needed libraries differ:" >&2; diff "$B/needed.official" "$B/needed.ours" >&2; exit 1; }
# One port epoch above the official package, so that no FreeBSD
# xwayland-satellite of that epoch replaces it
# (scripts/test-pkgrepo-pref.sh), and REV port revisions above it, so
# that `pkg upgrade` takes a build with changed patches: 0.8.3_1 becomes
# 0.8.3_2,1. Raise REV when distro/patches/xwayland-satellite changes.
REV=1
base=${ver%%,*}
epoch=0
case $ver in *,*) epoch=${ver#*,};; esac
rev=0
case $base in *_*) rev=${base##*_}; base=${base%_*};; esac
new=${base}_$(( rev + REV )),$(( epoch + 1 ))
sed "s/\"version\":\"$ver\"/\"version\":\"$new\"/; s/\"annotations\":{/&\"kw-xwayland-satellite\":\"distro\/patches\/xwayland-satellite\",/" \
    "$B/pkg/+MANIFEST" > "$B/manifest"
grep -q "\"version\":\"$new\".*kw-xwayland-satellite" "$B/manifest" ||
    { echo "mksatellite: no version or annotations in the manifest" >&2; exit 1; }
rm -f "$B/pkg/+MANIFEST" "$B/pkg/+COMPACT_MANIFEST" "$OUT"/xwayland-satellite-*.pkg
$P create -M "$B/manifest" -r "$B/pkg" -o "$OUT"
ls "$OUT/xwayland-satellite-$new.pkg"
