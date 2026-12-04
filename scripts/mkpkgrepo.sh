#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Our package repository (PLAN.md section 3.13, part G), served beside the
# boot page (scripts/deploy-pages.sh; the dev server for the tests) for the
# image's distro/etc/pkg/unkernel.conf, whose priority is above
# FreeBSD-ports': pkg takes libdrm and xwayland-satellite from it and
# everything else from FreeBSD's mirrors. The priority decides what `pkg
# install NAME` takes; for a dependency (Mesa's libdrm) pkg takes the
# highest version, which is why ours are one port epoch up. Either way a
# name its catalog lists comes from it, so the catalog lists those two
# alone.
# On the build host FreeBSD's current packages for the image's ABI are
# fetched, scripts/mklibdrm.sh rebuilds libdrm with distro/patches/libdrm
# and scripts/mksatellite.sh xwayland-satellite with
# distro/patches/xwayland-satellite, each one port epoch up, and `pkg repo
# --hash` makes the catalog (a package's file name carries its hash, so
# two deploys' packages never share a name).
# The catalog is signed with the RSA key at PKG_SIGNING_KEY (default
# ~/.config/freebsd-unkernel/pkg-signing.key on this machine; made here,
# mode 0600, when it and the public half are both absent; never in git).
# The key reaches the build host only as the stdin of `pkg repo` and is not
# written there; the build host is trusted with it while pkg runs (TODO.md). Its public half, distro/usr/share/keys/unkernel/pkg.pub,
# is in the image; a key whose public half differs is refused. The build
# host's pkg then checks the result as a guest would (the image's entry
# with a file:// url): the signature, the two packages, ours, fetched
# with their checksums; here scripts/pkgrepo-verify.ts checks it as
# deploy-pages.sh does before publishing it, and
# scripts/test-pkgrepo-pref.sh that pkg would take them over FreeBSD's
# next releases.
#   scripts/mkpkgrepo.sh   -> .../pkgrepo/pkg/FreeBSD:16:aarch64/
# Environment: KB_HOST, KB_SSH_KEY as for kbuild.sh, PKG_SIGNING_KEY
# (scripts/local.env). Needs mkworld.sh's world and the build host's
# /usr/ports at the catalog's versions (mklibdrm.sh, mksatellite.sh).
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
ABI=FreeBSD:16:aarch64
OUT=$W/pkgrepo/pkg/$ABI
LOG=$W/logs/mkpkgrepo.log
PUB=$TOP/distro/usr/share/keys/unkernel/pkg.pub
[ ! -f "$TOP/scripts/local.env" ] || . "$TOP/scripts/local.env"
: "${KB_HOST:?set KB_HOST (scripts/local.env)}"
KEY=${PKG_SIGNING_KEY:-$HOME/.config/freebsd-unkernel/pkg-signing.key}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
die() { echo "mkpkgrepo: $*" >&2; exit 1; }
mkdir -p "$W/logs"

if [ ! -e "$KEY" ]; then
	[ ! -e "$PUB" ] || die "no $KEY, but $PUB exists: set PKG_SIGNING_KEY to its private half"
	mkdir -p "$(dirname "$KEY")"
	(umask 077 && openssl genrsa -out "$KEY" 4096 2>/dev/null)
	chmod 600 "$KEY"
	openssl rsa -in "$KEY" -pubout -out "$PUB" 2>/dev/null
	echo "mkpkgrepo: made the signing key $KEY; commit $PUB" >&2
fi
case $(stat -f %Lp "$KEY") in 400|600) ;; *) die "$KEY is readable by others: chmod 600 it" ;; esac
[ -f "$PUB" ] || die "no $PUB, the public half of $KEY: make it with openssl rsa -pubout"
[ "$(openssl rsa -in "$KEY" -pubout 2>/dev/null)" = "$(cat "$PUB")" ] ||
    die "$KEY is not the private half of $PUB"

$SSH "$KB_HOST" mkdir -p fbsd-unkernel/libdrm fbsd-unkernel/satellite
rsync -a -e "$SSH" "$TOP/scripts/mklibdrm.sh" "$KB_HOST:fbsd-unkernel/libdrm/"
rsync -a --delete -e "$SSH" "$TOP/distro/patches/libdrm/" \
    "$KB_HOST:fbsd-unkernel/libdrm/patches/"
rsync -a -e "$SSH" "$TOP/scripts/mksatellite.sh" "$KB_HOST:fbsd-unkernel/satellite/"
rsync -a --delete -e "$SSH" "$TOP/distro/patches/xwayland-satellite/" \
    "$KB_HOST:fbsd-unkernel/satellite/patches/"

# The build host's shell is tcsh: scripts go through sh -s.
# 1. libdrm and xwayland-satellite, FreeBSD's and ours.
if ! $SSH "$KB_HOST" sh -s > "$LOG" 2>&1 <<'EOT'
set -eu
B=$HOME/fbsd-unkernel/pkgrepo
sudo rm -rf "$B"
mkdir -p "$B/repos" "$B/official" "$B/satdeps" "$B/repo/All"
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
P="sudo pkg-static -o ABI=FreeBSD:16:aarch64 -o IGNORE_OSVERSION=yes \
    -o PKG_DBDIR=$B/db -o PKG_CACHEDIR=$B/cache -o REPOS_DIR=$B/repos"
$P update -f
$P fetch -y -o "$B/official" libdrm xwayland-satellite
# What satellite links with, for mksatellite.sh.
$P fetch -y -d -o "$B/satdeps" libxcb xcb-util-cursor
sudo chown -R "$(id -u)" "$B/official" "$B/satdeps"
official() {
	f=$(find "$B/official" -name "$1-[0-9]*.pkg")
	[ "$(echo "$f" | wc -w)" -eq 1 ] || { echo "mkpkgrepo: not one $1 package: $f" >&2; exit 1; }
	echo "$f"
}
f=$(official libdrm)
sh "$HOME/fbsd-unkernel/libdrm/mklibdrm.sh" "$f" \
    "$HOME/fbsd-unkernel/libdrm/patches" "$B/repo/All"
f=$(official xwayland-satellite)
d=$(find "$B/satdeps" -name 'libxcb-[0-9]*.pkg')
[ "$(echo "$d" | wc -w)" -eq 1 ] || { echo "mkpkgrepo: not one libxcb package: $d" >&2; exit 1; }
d=$(dirname "$d")
sh "$HOME/fbsd-unkernel/satellite/mksatellite.sh" "$f" \
    "$HOME/fbsd-unkernel/satellite/patches" "$d" "$B/repo/All"
[ "$(find "$B/repo" -type f | wc -l)" -eq 2 ] ||
    { echo "mkpkgrepo: the repository is not libdrm and xwayland-satellite" >&2; exit 1; }
EOT
then
	tail -5 "$LOG" >&2
	die "building the packages failed ($LOG)"
fi
# 2. The catalog, signed: the key is pkg repo's stdin (no core file).
$SSH "$KB_HOST" sh -c "'ulimit -c 0 && exec pkg-static repo --hash fbsd-unkernel/pkgrepo/repo rsa:/dev/stdin'" \
    < "$KEY" >> "$LOG" 2>&1 || die "pkg repo failed ($LOG)"
# 3. The build host's pkg reads it through the image's entry.
rsync -a -e "$SSH" "$TOP/distro/etc/pkg/unkernel.conf" "$PUB" \
    "$KB_HOST:fbsd-unkernel/pkgrepo/"
if ! $SSH "$KB_HOST" sh -s >> "$LOG" 2>&1 <<'EOT'
set -eu
B=$HOME/fbsd-unkernel/pkgrepo
mkdir -p "$B/vrepos"
sudo mkdir -p "$B/vdb" "$B/vcache"
sed -e "s|^\( *url:\).*|\1 \"file://$B/repo\",|" \
    -e "s|^\( *pubkey:\).*|\1 \"$B/pkg.pub\",|" "$B/unkernel.conf" > "$B/vrepos/unkernel.conf"
V="sudo pkg-static -o ABI=FreeBSD:16:aarch64 -o IGNORE_OSVERSION=yes \
    -o PKG_DBDIR=$B/vdb -o PKG_CACHEDIR=$B/vcache -o REPOS_DIR=$B/vrepos"
# pkg update succeeds after dropping a repository whose signature fails:
# the catalog must be there afterwards.
$V update -f
[ "$($V rquery -r unkernel %n | sort | tr '\n' ' ')" = "libdrm xwayland-satellite " ] ||
    { echo "mkpkgrepo: the catalog is not libdrm and xwayland-satellite alone" >&2; exit 1; }
$V rquery -r unkernel %At libdrm | grep -qx kwgpu-libdrm ||
    { echo "mkpkgrepo: the catalog's libdrm is not ours" >&2; exit 1; }
$V rquery -r unkernel %At xwayland-satellite | grep -qx kw-xwayland-satellite ||
    { echo "mkpkgrepo: the catalog's xwayland-satellite is not ours" >&2; exit 1; }
$V fetch -y -r unkernel -o "$B/vout" libdrm xwayland-satellite
echo "mkpkgrepo: pkg accepts it"
EOT
then
	tail -5 "$LOG" >&2
	die "the build host's pkg refuses the repository ($LOG)"
fi
# Checked in a directory of its own, and moved to $OUT (what
# deploy-pages.sh publishes) only when both checks pass.
NEW=$OUT.new
rm -rf "$NEW"
mkdir -p "$NEW"
rsync -a --delete -e "$SSH" "$KB_HOST:fbsd-unkernel/pkgrepo/repo/" "$NEW/"
node "$TOP/scripts/pkgrepo-verify.ts" "$NEW" "$PUB"
sh "$TOP/scripts/test-pkgrepo-pref.sh" "$NEW" >> "$LOG" 2>&1 ||
    die "pkg would take FreeBSD's next release over ours ($W/logs/test-pkgrepo-pref.log)"
rm -rf "$OUT"
mv "$NEW" "$OUT"
