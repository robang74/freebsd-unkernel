#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Our libdrm (scripts/mklibdrm.sh, in scripts/mkpkgrepo.sh's repository)
# must stay pkg's choice after FreeBSD-ports moves to a newer libdrm. pkg
# resolves a dependency by version, not by repository priority: Mesa from
# FreeBSD-ports that needs libdrm gets the highest version either
# repository offers. On the build host, with pkg-static and a scratch
# database (nothing is installed), a stand-in for FreeBSD-ports offers
# libdrm one release above the ports tree's (same PORTEPOCH) and a
# package that depends on it; our package, unchanged, is in a repository
# with the image's distro/etc/pkg/unkernel.conf priority. Passes if a dry
# run installing the dependent package, and one installing libdrm, both
# take ours.
#   scripts/test-libdrm-pref.sh [REPO]   -> PASS or FAIL; log in .../logs/test-libdrm-pref.log
# REPO is the repository's directory (default mkpkgrepo.sh's output).
# Environment: KB_HOST, KB_SSH_KEY as for kbuild.sh. Needs mkpkgrepo.sh's
# output and the build host's /usr/ports at the catalog's libdrm version.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
ABI=FreeBSD:16:aarch64
LOG=$W/logs/test-libdrm-pref.log
[ ! -f "$TOP/scripts/local.env" ] || . "$TOP/scripts/local.env"
: "${KB_HOST:?set KB_HOST (scripts/local.env)}"
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
mkdir -p "$W/logs"
REPO=${1:-$W/pkgrepo/pkg/$ABI}
set -- "$REPO"/All/Hashed/libdrm-*.pkg
[ $# -eq 1 ] && [ -f "$1" ] || { echo "no single libdrm package in $REPO: run scripts/mkpkgrepo.sh" >&2; exit 1; }
PKGF=$1
PRIO=$(sed -n 's/^ *priority: *\([0-9]*\),*$/\1/p' "$TOP/distro/etc/pkg/unkernel.conf")
[ -n "$PRIO" ] || { echo "no priority in distro/etc/pkg/unkernel.conf" >&2; exit 1; }

T=fbsd-unkernel/libdrm-pref.$$
trap '$SSH "$KB_HOST" "rm -rf $T"' EXIT
$SSH "$KB_HOST" "mkdir -p $T/ours"
rsync -a -e "$SSH" "$PKGF" "$KB_HOST:$T/ours/libdrm.pkg"
st=0
$SSH "$KB_HOST" sh -s "$T" "$ABI" "$PRIO" > "$LOG" 2>&1 <<'EOF' || st=$?
set -eu
T=$HOME/$1 ABI=$2 PRIO=$3
PS="pkg-static -o ABI=$ABI -o OSVERSION=1600000 -o IGNORE_OSVERSION=yes"
PORT=/usr/ports/graphics/libdrm
dv=$(make -C $PORT -V DISTVERSION)
ep=$(make -C $PORT -V PORTEPOCH)
case $dv in *.*[0-9]) ;; *) echo "DISTVERSION $dv: no release number to raise"; exit 1;; esac
next=${dv%.*}.$(( ${dv##*.} + 1 ))${ep:+,$ep}
ours=$($PS query -F $T/ours/libdrm.pkg %v)
echo "ports tree: $(make -C $PORT -V PKGVERSION); FreeBSD's next: $next; ours: $ours"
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
fake libdrm "$next" ""
# Ours depends on what FreeBSD's does (libpciaccess): stand-ins for them.
$PS query -F $T/ours/libdrm.pkg '%dn %dv' | while read -r n v; do fake "$n" "$v" ""; done
fake mesa-dri 1.0 "deps: { libdrm: { origin: \"graphics/libdrm\", version: \"$next\" } }"
$PS repo -q $T/ports/repo
$PS repo -q $T/ours
cat > $T/conf/r.conf <<EOC
FreeBSD-ports: { url: "file://$T/ports/repo", signature_type: "none", priority: 0 }
unkernel: { url: "file://$T/ours", signature_type: "none", priority: $PRIO }
EOC
P="$PS -o REPOS_DIR=$T/conf -o PKG_DBDIR=$T/db -o PKG_CACHEDIR=$T/cache -o INSTALL_AS_USER=yes -o ASSUME_ALWAYS_YES=yes"
$P update -q
# A dry run's output, and the libdrm it would install.
try() {
	$P install -n $1 > $T/out 2>&1 || true
	cat $T/out
	echo "install $1: $(grep -o 'libdrm: .*' $T/out)"
}
try mesa-dri
try libdrm
EOF
cat "$LOG"
fail=0
[ $st = 0 ] || { echo "FAIL: the build host's part exited $st"; fail=1; }
for step in "install mesa-dri" "install libdrm"; do
	grep -q "^$step: libdrm: .*\[unkernel\]" "$LOG" ||
	    { echo "FAIL: $step does not take our libdrm"; fail=1; }
done
[ $fail = 0 ] && echo "PASS ($LOG)" || echo "log: $LOG"
exit $fail
