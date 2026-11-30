#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the first root file system: FreeBSD/arm64's /rescue (static) and
# the test programs (scripts/mktests.sh, in /root) as a tar image for
# tarfs, which the kernel mounts read-only from md0 (the host's initrd).
#   scripts/mkroot.sh      -> /Volumes/Optaine/fbsd-unkernel/rootfs/root.tar
# Needs dist/base.txz (FreeBSD 15.0-RELEASE arm64), checked against the
# release MANIFEST.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
REL=15.0-RELEASE
mkdir -p "$W/dist" "$W/rootfs"
cd "$W/dist"
[ -f MANIFEST ] || curl -fsSLO "https://download.freebsd.org/releases/arm64/$REL/MANIFEST"
[ -f base.txz ] || curl -fsSLO "https://download.freebsd.org/releases/arm64/$REL/base.txz"
want=$(awk '$1 == "base.txz" { print $2 }' MANIFEST)
have=$(shasum -a 256 base.txz | cut -d' ' -f1)
[ "$want" = "$have" ] || { echo "base.txz: checksum mismatch" >&2; exit 1; }

"$TOP/scripts/mktests.sh" >/dev/null

cd "$W/rootfs"
rm -rf tree
mkdir tree
tar -xf "$W/dist/base.txz" -C tree ./rescue
cd tree
mkdir -p sbin bin dev tmp etc root var mnt
ln -sf ../rescue/init sbin/init
ln -sf ../rescue/sh bin/sh
cp "$W"/tests/* root/
cd ..
tar --format=ustar -cf root.tar -C tree .
ls -l root.tar
