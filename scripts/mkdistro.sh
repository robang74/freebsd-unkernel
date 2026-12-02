#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the distro image: FreeBSD-set-minimal, the shared libraries of
# FreeBSD-set-optional (packages from the ports tree are built against the
# whole base and need them: libexecinfo, libarchive, libsqlite3, ...) and a
# few of its programs (EXTRA: csh, ee; base packages cannot be added later,
# since the image's base is our own build),
# from the packages mkworld.sh built (16-CURRENT, our tree), installed on
# the build host into a root,
# configured for a read-only root on unkernel (distro/: a writable layer on
# the data disk, root autologin on the kwcons console), with kwtty (the
# host's agent, guest/kwtty), made into UFS with page-sized blocks
# (every buffer one page; docs/design-kva.md) and compressed with mkuzip
# (zstd; geom_uzip decompresses on demand).
#   scripts/mkdistro.sh   -> /Volumes/Optaine/fbsd-unkernel/distro/minimal.uzip
# Boot it from a kwblk disk:
#   scripts/kboot.sh --disk .../minimal.uzip:ro \
#       --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip"
# pkg and makefs run as root (sudo) on the build host, in
# ~/fbsd-unkernel/world only.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
OUT=/Volumes/Optaine/fbsd-unkernel/distro
LOG=/Volumes/Optaine/fbsd-unkernel/logs/mkdistro.log
mkdir -p "$OUT" "$(dirname "$LOG")"

rsync -a --delete -e "$SSH" "$TOP/distro/" "$HOST:fbsd-unkernel/world/overlay/"
rsync -a --delete -e "$SSH" "$TOP/guest/" "$HOST:fbsd-unkernel/world/guest/"
if ! $SSH "$HOST" sh -s > "$LOG" 2>&1 <<'EOT'
set -eu
B=$HOME/fbsd-unkernel/world
R=$B/distro-root
P=$B/distro-pkg
# pkgbase installs some files immutable (schg).
[ -d "$R" ] && sudo chflags -R noschg "$R"
sudo rm -rf "$R" "$P" "$B/minimal.ufs" "$B/minimal.uzip"
sudo mkdir -p "$R" "$P/repos" "$P/db" "$P/cache"
# Our own packages, from a local directory: nothing to verify against.
sudo sh -c "cat > $P/repos/local.conf" <<EOR
local: {
  url: "file://$B/repo/\${ABI}/latest",
  signature_type: "none",
  enabled: yes
}
EOR
sudo pkg -o ABI=FreeBSD:16:aarch64 -o REPOS_DIR="$P/repos" \
    -o PKG_DBDIR="$P/db" -o PKG_CACHEDIR="$P/cache" \
    -o IGNORE_OSVERSION=yes -o ASSUME_ALWAYS_YES=yes \
    -r "$R" install -r local FreeBSD-set-minimal
# The libraries of set-optional: its FreeBSD-lib* and openssl packages,
# without development files.
OPT=$(ls "$B"/repo/FreeBSD:16:aarch64/latest/FreeBSD-set-optional-[0-9]*.pkg)
LIBS=$(pkg query -F "$OPT" '%dn' |
    grep -E '^FreeBSD-(lib|openssl)' | grep -vE -- '-(dev|dbg|lib32|man)$')
# Programs of set-optional, without its daemons and their rc scripts.
EXTRA="FreeBSD-csh FreeBSD-ee"
sudo pkg -o ABI=FreeBSD:16:aarch64 -o REPOS_DIR="$P/repos" \
    -o PKG_DBDIR="$P/db" -o PKG_CACHEDIR="$P/cache" \
    -o IGNORE_OSVERSION=yes -o ASSUME_ALWAYS_YES=yes \
    -r "$R" install -r local $LIBS $EXTRA

# The configuration (distro/ in the repository): fstab, rc.conf, ttys,
# the pkg repositories, rc.d/kwdata, the writable layer, rc.d/kwtty, and
# kwfirstrun (rc.d and /usr/libexec), the instant-boot copy's new identity.
(cd "$B/overlay" && find . -type f) | while read -r f; do
	sudo install -o root -g wheel -m 644 "$B/overlay/$f" "$R/$f"
done
sudo chmod 555 "$R/etc/rc.d/kwdata" "$R/etc/rc.d/kwfirstrun" "$R/etc/rc.d/kwtty" \
    "$R/usr/libexec/kwfirstrun"
# kwtty, the host's agent (guest/kwtty), with the world's compiler and
# against its libraries (WORLDTMP, as make buildenv uses them).
W=$(cd "$B" && pwd -P)
T=$W/obj$W/src/arm64.aarch64/tmp
"$T/usr/bin/cc" -target aarch64-unknown-freebsd16.0 --sysroot="$T" \
    -B"$T/usr/bin" -O2 -Wall -Werror -o "$B/guest/kwtty/kwtty" \
    "$B/guest/kwtty/kwtty.c" -lutil
sudo install -s -o root -g wheel -m 555 "$B/guest/kwtty/kwtty" \
    "$R/usr/libexec/kwtty"
# Mount points of the writable layer.
sudo mkdir -p "$R/data" "$R/usr/local" "$R/home"
# dhclient writes resolv.conf through the link, into /var (rc.d/kwdata).
sudo ln -sf ../var/run/resolv.conf "$R/etc/resolv.conf"

cd "$B"
sudo makefs -t ffs -B little -Z -o version=2,bsize=4096,fsize=4096 \
    -o label=kwroot,minfree=0 -b 10% minimal.ufs "$R"
sudo mkuzip -A zstd -C 9 -s 65536 -o minimal.uzip minimal.ufs
sudo chown "$(id -u)" minimal.uzip
sudo du -sh "$R"
ls -l minimal.uzip
EOT
then
	tail -20 "$LOG"
	exit 1
fi
rsync -a -e "$SSH" "$HOST:fbsd-unkernel/world/minimal.uzip" "$OUT/"
tail -3 "$LOG"
