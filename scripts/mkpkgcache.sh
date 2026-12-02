#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# A local package repository for the graphics apps test (test-wlapps.sh):
# the build host fetches the packages and their dependencies for the
# image's ABI (FreeBSD:16:aarch64, the repository distro/etc/pkg names)
# from pkg.FreeBSD.org, indexes them with `pkg repo` (no signature), and
# the result comes back as one tar of the repository's directory. The test
# copies it into the guest and installs from it with no network, so its
# runs are repeatable; run this again to move to the catalog's current
# packages. libdrm is ours: scripts/mklibdrm.sh rebuilds it on the build
# host with distro/patches/libdrm (Mesa's loader then finds kwgpu's node)
# and it replaces the official package in the repository.
#   scripts/mkpkgcache.sh [PACKAGE ...]  -> .../pkgcache/repo.tar
# Environment: KB_HOST, KB_SSH_KEY as for kbuild.sh (scripts/local.env).
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
OUT=$W/pkgcache
LOG=$W/logs/mkpkgcache.log
[ ! -f "$TOP/scripts/local.env" ] || . "$TOP/scripts/local.env"
: "${KB_HOST:?set KB_HOST (scripts/local.env)}"
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
[ $# -gt 0 ] || set -- pkg foot dejavu gtk3 xwayland-satellite xeyes \
    mesa-libs mesa-dri mesa-demos
for p; do
	# The names pass through the build host's shell.
	case $p in *[!A-Za-z0-9._+-]*|-*|'') echo "mkpkgcache: bad name: $p" >&2; exit 1;; esac
done
mkdir -p "$OUT" "$W/logs"
$SSH "$KB_HOST" mkdir -p fbsd-unkernel/libdrm
rsync -a -e "$SSH" "$TOP/scripts/mklibdrm.sh" "$KB_HOST:fbsd-unkernel/libdrm/"
rsync -a --delete -e "$SSH" "$TOP/distro/patches/libdrm/" \
    "$KB_HOST:fbsd-unkernel/libdrm/patches/"

# The build host's shell is tcsh: the script goes through sh -s, the
# package names as its arguments.
if ! $SSH "$KB_HOST" sh -s "$@" > "$LOG" 2>&1 <<'EOT'
set -eu
B=$HOME/fbsd-unkernel/pkgcache
sudo rm -rf "$B"
mkdir -p "$B/repos" "$B/repo"
sudo mkdir -p "$B/db" "$B/cache"
cat > "$B/repos/FreeBSD.conf" <<'EOR'
FreeBSD-ports: {
  url: "https://pkg.FreeBSD.org/${ABI}/latest",
  mirror_type: "none",
  signature_type: "fingerprints",
  fingerprints: "/usr/share/keys/pkg",
  enabled: yes
}
EOR
# pkg-static: the host's dynamic pkg may not match its newer libc.
P="sudo pkg-static -o ABI=FreeBSD:16:aarch64 -o IGNORE_OSVERSION=yes \
    -o PKG_DBDIR=$B/db -o PKG_CACHEDIR=$B/cache -o REPOS_DIR=$B/repos"
$P update -f
$P fetch -y -d -o "$B/repo" "$@"
sudo chown -R "$(id -u)" "$B/repo"
for f in "$B"/repo/All/Hashed/libdrm-[0-9]*.pkg; do
	[ -f "$f" ] || continue
	sh "$HOME/fbsd-unkernel/libdrm/mklibdrm.sh" "$f" \
	    "$HOME/fbsd-unkernel/libdrm/patches" "$B/repo/All"
	rm -f "$f"
done
# The repository's only libdrm must be ours.
f=$(find "$B/repo" -name 'libdrm-[0-9]*.pkg')
[ "$(echo "$f" | wc -w)" -eq 1 ] && pkg-static query -F "$f" '%At' | grep -qx kwgpu-libdrm ||
    { echo "mkpkgcache: the repository's libdrm is not ours: $f" >&2; exit 1; }
pkg-static repo "$B/repo"
tar -cf "$B/repo.tar" -C "$B/repo" .
EOT
then
	tail -5 "$LOG" >&2
	echo "mkpkgcache: failed ($LOG)" >&2
	exit 1
fi
rsync -a -e "$SSH" "$KB_HOST:fbsd-unkernel/pkgcache/repo.tar" "$OUT/repo.tar"
ls -l "$OUT/repo.tar"
