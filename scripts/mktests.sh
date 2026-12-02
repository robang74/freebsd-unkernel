#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the guest test programs (tests/*.c) as static FreeBSD/arm64
# binaries, with Homebrew's clang and lld against a sysroot extracted from
# base.txz (headers, crt and static libraries). tests/gl/ is not built
# here: its programs link Mesa's shared libraries, and
# test-kwgpu-mesa.sh builds them on the build host.
#   scripts/mktests.sh      -> /Volumes/Optaine/fbsd-unkernel/tests/
set -eu
W=/Volumes/Optaine/fbsd-unkernel
LLVM=${LLVM:-/usr/local/opt/llvm/bin}
TOP=$(cd "$(dirname "$0")/.." && pwd)
SR=$W/sysroot
BASE=$W/dist/base.txz
[ -f "$BASE" ] || { echo "mktests.sh: run scripts/mkroot.sh first" >&2; exit 1; }
# The sysroot is extracted whole or not at all, and again for another
# base.txz (the stamp is its checksum).
stamp=$(shasum -a 256 "$BASE" | cut -d' ' -f1)
if [ "$(cat "$SR/.stamp" 2>/dev/null)" != "$stamp" ]; then
	rm -rf "$SR.new"
	mkdir -p "$SR.new"
	tar -xf "$BASE" -C "$SR.new" ./usr/include './usr/lib/*.a' \
	    './usr/lib/*.o'
	echo "$stamp" > "$SR.new/.stamp"
	rm -rf "$SR"
	mv "$SR.new" "$SR"
fi
# Start empty, so no binary of a removed test lingers.
rm -rf "$W/tests"
mkdir -p "$W/tests"
for src in "$TOP"/tests/*.c; do
	out=$W/tests/$(basename "$src" .c)
	"$LLVM/clang" --target=aarch64-unknown-freebsd15.0 --sysroot="$SR" \
	    -fuse-ld=lld -static -O2 -pthread -Wall -Werror \
	    -o "$out" "$src"
	echo "$out"
done
