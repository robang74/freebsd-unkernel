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
# It carries wland's Wayland relay (PLAN.md section 3.13), /usr/libexec/wlandr
# with rc.d/wlandr, cross-built in the colima container unkernel-build
# (Zig 0.16) from the wland checkout at WLAND_REV, which is recorded in
# distro/wlandr.rev for scripts/test-wlandr.sh. It carries guest Vulkan's
# ICD (section 3.14), /usr/lib/kw/libvulkan_kw.so, built against the
# world from unkernel's vk/icd at the commit checked out in unkernel/,
# with the Vulkan headers unkernel pins (unkernel/vk/pins.sh); its
# manifest is distro/usr/share/vulkan/icd.d/kw_icd.json.
#   scripts/mkdistro.sh   -> /Volumes/Optaine/fbsd-unkernel/distro/minimal.uzip
#                            and minimal.id (the image id, the uzip's SHA-256)
#   scripts/mkdistro.sh desktop
#                         -> minimal.uzip, then desktop.uzip from it
#                            (scripts/mkdesktop.sh)
# (DISTRO_OUT names another directory, for a build beside the one in use;
# runs are still one at a time: the build host's tree is shared)
# Boot it from a kwblk disk:
#   scripts/kboot.sh --disk .../minimal.uzip:ro \
#       --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip"
# pkg and makefs run as root (sudo) on the build host, in
# ~/fbsd-unkernel/world only.
set -eu
case ${1:-minimal} in
minimal|desktop) ;;
*) echo "usage: mkdistro.sh [minimal|desktop]" >&2; exit 1;;
esac
TOP=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
OUT=${DISTRO_OUT:-/Volumes/Optaine/fbsd-unkernel/distro}
LOG=/Volumes/Optaine/fbsd-unkernel/logs/mkdistro.log
# The relay's commit in the wland fork; the pin moves when the relay should.
WLAND=${WLAND:-$TOP/wland}
WLAND_REV=${WLAND_REV:-79c8cbb6c9cc572af3ea88583afc9edfe99e05d4}
mkdir -p "$OUT" "$(dirname "$LOG")"

# The relay, from the commit (not the working tree), for the guest:
# --link only (no HTTP server, no session profile), dynamically linked to
# the image's libc and libthr.
rev=$(git -C "$WLAND" rev-parse --verify "$WLAND_REV^{commit}")
if ! git -C "$WLAND" archive "$rev" |
    docker exec -i unkernel-build sh -c '
	set -e
	d=/work/wland-distro
	rm -rf $d/src $d/out
	mkdir -p $d/src
	tar -xf - -C $d/src
	cd $d/src
	zig build -Dtarget=aarch64-freebsd -Dhttp=false -Dsession=false \
	    -Doptimize=ReleaseSmall -p $d/out
	ls -l $d/out/bin/wlandr' > "$LOG" 2>&1; then
	tail -20 "$LOG"
	exit 1
fi
docker exec unkernel-build cat /work/wland-distro/out/bin/wlandr > "$OUT/wlandr"
rsync -a -e "$SSH" "$OUT/wlandr" "$HOST:fbsd-unkernel/world/wlandr"

# distro/patches holds patches to ports (scripts/mklibdrm.sh) and
# distro/desktop the desktop image's package list, not files of the image.
rsync -a --delete --delete-excluded --exclude /patches/ --exclude /desktop/ \
    -e "$SSH" \
    "$TOP/distro/" "$HOST:fbsd-unkernel/world/overlay/"
rsync -a --delete -e "$SSH" "$TOP/guest/" "$HOST:fbsd-unkernel/world/guest/"
# The ICD's sources and headers.
eval "$(git -C "$TOP/unkernel" show HEAD:vk/pins.sh)"
DL=/Volumes/Optaine/fbsd-unkernel/downloads
VKH=$DL/vulkan-headers-$VULKAN_HEADERS_VERSION.tar.gz
if [ ! -f "$VKH" ]; then
	mkdir -p "$DL"
	curl -fsSL -o "$VKH.tmp" "$VULKAN_HEADERS_URL"
	echo "$VULKAN_HEADERS_SHA256  $VKH.tmp" | shasum -a 256 -c - > /dev/null ||
	    { rm -f "$VKH.tmp"; echo "mkdistro: $VULKAN_HEADERS_URL is not the one unkernel/vk/pins.sh names" >&2; exit 1; }
	mv "$VKH.tmp" "$VKH"
fi
echo "$VULKAN_HEADERS_SHA256  $VKH" | shasum -a 256 -c - > /dev/null ||
    { echo "mkdistro: $VKH is not the one unkernel/vk/pins.sh names" >&2; exit 1; }
KV=$OUT/kwvk
rm -rf "$KV"
mkdir -p "$KV/inc"
tar -xzf "$VKH" -C "$KV/inc" --strip-components=2 \
    "Vulkan-Headers-$VULKAN_HEADERS_VERSION/include/vulkan" \
    "Vulkan-Headers-$VULKAN_HEADERS_VERSION/include/vk_video"
git -C "$TOP/unkernel" archive "$(git -C "$TOP/unkernel" rev-parse --verify 'HEAD^{commit}')" vk/icd |
    tar -xf - -C "$KV"
rsync -a --delete -e "$SSH" "$KV/" "$HOST:fbsd-unkernel/world/kwvk/"
if ! $SSH "$HOST" sh -s >> "$LOG" 2>&1 <<'EOT'
set -eu
B=$HOME/fbsd-unkernel/world
R=$B/distro-root
P=$B/distro-pkg
# pkgbase installs some files immutable (schg).
[ -d "$R" ] && sudo chflags -R noschg "$R"
sudo rm -rf "$R" "$P" "$B/minimal.ufs" "$B/minimal.uzip" "$B/minimal.id"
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
# the pkg repositories and our repository's key, rc.d/kwdata, the writable layer, rc.d/kwtty,
# kwfirstrun (rc.d and /usr/libexec), the instant-boot copy's new identity,
# rc.d/kwlibdrm, the boot's reminder to switch to our libdrm,
# rc.d/wlandr and the program it runs for X clients (/usr/libexec/wlandr-x11,
# with the Xwayland it runs, /usr/libexec/wlandr-xwayland),
# download (the page's host command kw-download for each file),
# adduser.conf (a new user joins video, which reaches the relay and the GPU),
# and the motd template (rc.d/motd writes /var/run/motd, which login(1) shows).
(cd "$B/overlay" && find . -type f) | while read -r f; do
	sudo install -d -o root -g wheel -m 755 "$R/$(dirname "$f")"
	sudo install -o root -g wheel -m 644 "$B/overlay/$f" "$R/$f"
done
sudo chmod 555 "$R/etc/rc.d/kwdata" "$R/etc/rc.d/kwfirstrun" "$R/etc/rc.d/kwlibdrm" "$R/etc/rc.d/kwtty" \
    "$R/etc/rc.d/wlandr" "$R/usr/libexec/kwfirstrun" \
    "$R/usr/libexec/wlandr-x11" "$R/usr/libexec/wlandr-xwayland/Xwayland" \
    "$R/usr/bin/download"
sudo install -o root -g wheel -m 555 "$B/wlandr" "$R/usr/libexec/wlandr"
# The console's login (getty, login(1)) gets what kwtty gives its sessions
# (account_env()): XDG_RUNTIME_DIR, the user's own (`$` is the user's
# name), WAYLAND_DISPLAY, the path of rc.d/wlandr's socket (the same for
# every user; root and video may connect) and DISPLAY (`\c` is a colon).
# SDL finds its audio on /dev/dsp (kwsnd, there with or without the host's
# audio), so it needs no driver named.
LC=$R/etc/login.conf
grep -q '^	:setenv=BLOCKSIZE=K:\\$' "$LC"
sudo sed -i '' 's|^	:setenv=BLOCKSIZE=K:\\$|	:setenv=BLOCKSIZE=K,XDG_RUNTIME_DIR=/var/run/xdg/$,WAYLAND_DISPLAY=/var/run/wayland/wayland-0,DISPLAY=\\c0:\\|' "$LC"
grep -q 'WAYLAND_DISPLAY=/var/run/wayland/wayland-0' "$LC"
# The page's host commands (kwcmd's links in /var/run/kw/bin) come first on
# a login's PATH, as on kwtty's (kwtty.c PATH_FMT); root's .profile sets
# its own, so it gets them too (seeded into a data disk's /root once).
grep -q '^	:path=/sbin /bin /usr/sbin /usr/bin /usr/local/sbin /usr/local/bin ~/bin:\\$' "$LC"
sudo sed -i '' 's|^	:path=/sbin /bin /usr/sbin /usr/bin /usr/local/sbin /usr/local/bin ~/bin:|	:path=/var/run/kw/bin /sbin /bin /usr/sbin /usr/bin /usr/local/sbin /usr/local/bin ~/bin:|' "$LC"
grep -q '^	:path=/var/run/kw/bin /sbin /bin /usr/sbin /usr/bin /usr/local/sbin /usr/local/bin ~/bin:' "$LC"
sudo cap_mkdb "$LC"
RP=$R/root/.profile
grep -q '^PATH=/sbin:/bin:' "$RP"
sudo sed -i '' 's|^PATH=/sbin:/bin:|PATH=/var/run/kw/bin:/sbin:/bin:|' "$RP"
grep -q '^PATH=/var/run/kw/bin:/sbin:/bin:' "$RP"
# pam_xdg's `linger`: the end of the console's last session leaves
# /var/run/xdg/root while root has processes (the relay always), instead
# of removing it under root's sessions from kwtty (which has no PAM).
PS=$R/etc/pam.d/system
grep -q '^session[[:space:]]*required[[:space:]]*pam_xdg\.so$' "$PS"
sudo sed -i '' 's/^\(session[[:space:]]*required[[:space:]]*pam_xdg\.so\)$/\1 linger/' "$PS"
grep -q 'pam_xdg\.so linger$' "$PS"
# kwtty, the host's agent (guest/kwtty), with the world's compiler and
# against its libraries (WORLDTMP, as make buildenv uses them).
W=$(cd "$B" && pwd -P)
T=$W/obj$W/src/arm64.aarch64/tmp
"$T/usr/bin/cc" -target aarch64-unknown-freebsd16.0 --sysroot="$T" \
    -B"$T/usr/bin" -O2 -Wall -Werror -o "$B/guest/kwtty/kwtty" \
    "$B/guest/kwtty/kwtty.c" -lutil
sudo install -s -o root -g wheel -m 555 "$B/guest/kwtty/kwtty" \
    "$R/usr/libexec/kwtty"
# kwcmd (guest/kwcmd), the page's host commands, the same way, as the
# /usr/bin/kwbox the SDK runs `kwbox cmd sync` with.
"$T/usr/bin/cc" -target aarch64-unknown-freebsd16.0 --sysroot="$T" \
    -B"$T/usr/bin" -O2 -Wall -Werror -o "$B/guest/kwcmd/kwcmd" \
    "$B/guest/kwcmd/kwcmd.c"
sudo install -s -o root -g wheel -m 555 "$B/guest/kwcmd/kwcmd" \
    "$R/usr/bin/kwbox"
# Guest Vulkan's ICD, the same way, with the warnings and visibility of
# unkernel's vk/icd/build.sh; -z defs makes a source file added upstream
# fail here rather than leave an undefined symbol.
K=$B/kwvk
"$T/usr/bin/cc" -target aarch64-unknown-freebsd16.0 --sysroot="$T" \
    -B"$T/usr/bin" -O2 -Wall -Wextra -Wno-unused-parameter -fPIC \
    -fvisibility=hidden -I"$K/inc" -shared -Wl,-soname,libvulkan_kw.so \
    -Wl,-z,defs -o "$K/libvulkan_kw.so" "$K/vk/icd/icd.c" \
    "$K/vk/icd/link.c" "$K/vk/icd/wsi.c" -lpthread -lm
sudo install -d -o root -g wheel -m 755 "$R/usr/lib/kw"
sudo install -s -o root -g wheel -m 444 "$K/libvulkan_kw.so" "$R/usr/lib/kw/"
# Mount points of the writable layer.
sudo mkdir -p "$R/data" "$R/usr/local" "$R/home"
# dhclient writes resolv.conf through the link, into /var (rc.d/kwdata).
sudo ln -sf ../var/run/resolv.conf "$R/etc/resolv.conf"
# The image's name, package list (none: the image's packages are base's,
# outside pkg's local database) and id, the name and a hash of the tree,
# for rc.d/kwdata.
sudo sh -c "echo minimal > $R/usr/lib/kw-distro"
sudo install -o root -g wheel -m 444 /dev/null "$R/usr/lib/kw-packages"
M=$(sudo mtree -c -n -k type,mode,uid,gid,flags,link,sha256digest -p "$R")
[ -n "$M" ]
ID=minimal-$(echo "$M" | grep -v '^#' | sha256 -q | cut -c 1-16)
sudo sh -c "echo $ID > $R/usr/lib/kw-image"
sudo chmod 444 "$R/usr/lib/kw-distro" "$R/usr/lib/kw-image"
echo "image id: $ID"

cd "$B"
echo "$ID" > minimal.id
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
# minimal.id: the image's id and the uzip's SHA-256, for mkdesktop.sh (the
# desktop image's base) and deploy-pages.sh (build.json).
ID=$($SSH "$HOST" cat fbsd-unkernel/world/minimal.id)
case ${ID#minimal-} in
"$ID"|*[!0-9a-f]*) ID= ;;
esac
[ ${#ID} -eq 24 ] || { echo "mkdistro: bad image id from the build host" >&2; exit 1; }
echo "$ID $(shasum -a 256 "$OUT/minimal.uzip" | cut -d' ' -f1)" > "$OUT/minimal.id"
echo "$rev" > "$OUT/wlandr.rev"
tail -3 "$LOG"
[ "${1:-minimal}" = minimal ] || exec "$TOP/scripts/mkdesktop.sh"
