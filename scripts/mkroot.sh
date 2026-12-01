#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the base root file system: kwbox, the base shell (one static
# crunched binary, scripts/mkworld.sh; /sbin, /usr/bin and /usr/sbin link
# to /bin), or FreeBSD/arm64's /rescue from base.txz when there is no
# kwbox.tar (or MKROOT_BASE=rescue); and the test programs
# (scripts/mktests.sh, in /root). The image is a tar for tarfs, which the
# kernel mounts read-only from md0 (the host's initrd) or a kwblk disk.
#   scripts/mkroot.sh      -> /Volumes/Optaine/fbsd-unkernel/rootfs/root.tar
# Needs dist/base.txz (FreeBSD 15.0-RELEASE arm64; the tests' sysroot and
# the rescue base), checked against the release MANIFEST.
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
BASE=${MKROOT_BASE:-kwbox}
case $BASE in
kwbox)	if [ ! -f "$W/kwbox.tar" ]; then
		echo "mkroot: no $W/kwbox.tar (scripts/mkworld.sh); using rescue" >&2
		BASE=rescue
	fi ;;
rescue)	;;
*)	echo "mkroot: MKROOT_BASE is kwbox or rescue" >&2; exit 1 ;;
esac
if [ "$BASE" = kwbox ]; then
	tar -xf "$W/kwbox.tar" -C tree
	cd tree
	mkdir -p usr
	ln -s bin sbin
	# kwbox's init is built as /rescue's (it re-roots by copying itself)
	# and looks for its shell at /rescue/sh.
	ln -s bin rescue
	ln -s ../bin usr/bin
	ln -s ../bin usr/sbin
else
	tar -xf "$W/dist/base.txz" -C tree ./rescue
	cd tree
	mkdir -p sbin bin
	ln -sf ../rescue/init sbin/init
	ln -sf ../rescue/sh bin/sh
fi
mkdir -p dev tmp etc root var mnt
chmod 1777 tmp
cp "$W"/tests/* root/
cd ..
tar --format=ustar --uid 0 --gid 0 --uname root --gname wheel \
    -cf root.tar -C tree .
ls -l root.tar
