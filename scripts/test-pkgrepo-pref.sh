#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Our packages (scripts/mkpkgrepo.sh's repository: libdrm from
# scripts/mklibdrm.sh, xwayland-satellite from scripts/mksatellite.sh)
# must stay pkg's choice after FreeBSD-ports moves to a newer release of
# them. pkg resolves a dependency by version, not by repository priority:
# Mesa from FreeBSD-ports that needs libdrm gets the highest version
# either repository offers. On the build host, with pkg-static and a
# scratch database (nothing is installed), a stand-in for FreeBSD-ports
# offers each package one release above the ports tree's (same
# PORTEPOCH) and a package that depends on it; ours, unchanged, are in a
# repository with the image's distro/etc/pkg/unkernel.conf priority.
# Passes if, for each, a dry run installing the dependent package and one
# installing the package itself take ours.
#   scripts/test-pkgrepo-pref.sh [REPO]   -> PASS or FAIL; log in .../logs/test-pkgrepo-pref.log
# REPO is the repository's directory (default mkpkgrepo.sh's output).
# Environment: KB_HOST, KB_SSH_KEY as for kbuild.sh. Needs mkpkgrepo.sh's
# output and the build host's /usr/ports at the catalog's versions.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
ABI=FreeBSD:16:aarch64
LOG=$W/logs/test-pkgrepo-pref.log
[ ! -f "$TOP/scripts/local.env" ] || . "$TOP/scripts/local.env"
: "${KB_HOST:?set KB_HOST (scripts/local.env)}"
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
mkdir -p "$W/logs"
REPO=${1:-$W/pkgrepo/pkg/$ABI}
# name, port
PKGS="libdrm graphics/libdrm
xwayland-satellite x11/xwayland-satellite"
PRIO=$(sed -n 's/^ *priority: *\([0-9]*\),*$/\1/p' "$TOP/distro/etc/pkg/unkernel.conf")
[ -n "$PRIO" ] || { echo "no priority in distro/etc/pkg/unkernel.conf" >&2; exit 1; }

T=fbsd-unkernel/pkgrepo-pref.$$
trap '$SSH "$KB_HOST" "rm -rf $T"' EXIT
$SSH "$KB_HOST" "mkdir -p $T/ours"
echo "$PKGS" | while read -r name port; do
	set -- "$REPO"/All/Hashed/$name-[0-9]*.pkg
	[ $# -eq 1 ] && [ -f "$1" ] || { echo "no single $name package in $REPO: run scripts/mkpkgrepo.sh" >&2; exit 1; }
	rsync -a -e "$SSH" "$1" "$KB_HOST:$T/ours/$name.pkg" < /dev/null
done
st=0
echo "$PKGS" | $SSH "$KB_HOST" sh -c "'cat > $T/pkgs'"
$SSH "$KB_HOST" sh -s "$T" "$ABI" "$PRIO" > "$LOG" 2>&1 <<'EOF' || st=$?
set -eu
T=$HOME/$1 ABI=$2 PRIO=$3
PS="pkg-static -o ABI=$ABI -o OSVERSION=1600000 -o IGNORE_OSVERSION=yes"
mkdir -p $T/ports/root $T/ports/repo $T/conf $T/db $T/cache
fake() {	# name version deps
	cat > $T/m <<EOM
name: "$1"
version: "$2"
origin: "kwtest/$1"
comment: "stand-in"
desc: "stand-in"
maintainer: "kwtest@example.org"
www: "https://example.org"
prefix: "/usr/local"
abi: "$ABI"
$3
EOM
	$PS create -M $T/m -r $T/ports/root -o $T/ports/repo
}
while read -r name port; do
	PORT=/usr/ports/$port
	dv=$(make -C $PORT -V DISTVERSION)
	ep=$(make -C $PORT -V PORTEPOCH)
	case $dv in *.*[0-9]) ;; *) echo "$name DISTVERSION $dv: no release number to raise"; exit 1;; esac
	next=${dv%.*}.$(( ${dv##*.} + 1 ))${ep:+,$ep}
	ours=$($PS query -F $T/ours/$name.pkg %v)
	echo "$name: ports tree: $(make -C $PORT -V PKGVERSION); FreeBSD's next: $next; ours: $ours"
	fake $name "$next" ""
	# Ours depends on what FreeBSD's does (libdrm's libpciaccess): stand-ins for them.
	$PS query -F $T/ours/$name.pkg '%dn %dv' | while read -r n v; do
		[ -f $T/ports/repo/$n-$v.pkg ] || fake "$n" "$v" ""
	done
	fake $name-user 1.0 "deps: { $name: { origin: \"$port\", version: \"$next\" } }"
done < $T/pkgs
$PS repo -q $T/ports/repo
$PS repo -q $T/ours
cat > $T/conf/r.conf <<EOC
FreeBSD-ports: { url: "file://$T/ports/repo", signature_type: "none", priority: 0 }
unkernel: { url: "file://$T/ours", signature_type: "none", priority: $PRIO }
EOC
P="$PS -o REPOS_DIR=$T/conf -o PKG_DBDIR=$T/db -o PKG_CACHEDIR=$T/cache -o INSTALL_AS_USER=yes -o ASSUME_ALWAYS_YES=yes"
$P update -q
# A dry run's output, and the version of $2 it would install.
try() {
	$P install -n $1 < /dev/null > $T/out 2>&1 || true
	cat $T/out
	echo "install $1: $(grep -o "$2: .*" $T/out)"
}
while read -r name port; do
	try $name-user $name
	try $name $name
done < $T/pkgs
EOF
cat "$LOG"
fail=0
[ $st = 0 ] || { echo "FAIL: the build host's part exited $st"; fail=1; }
for name in $(echo "$PKGS" | cut -d' ' -f1); do
	for step in "install $name-user" "install $name"; do
		grep -q "^$step: $name: .*\[unkernel\]" "$LOG" ||
		    { echo "FAIL: $step does not take our $name"; fail=1; }
	done
done
[ $fail = 0 ] && echo "PASS ($LOG)" || echo "log: $LOG"
exit $fail
