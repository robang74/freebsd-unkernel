#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Desktop image test (PLAN.md section 3.15): boot desktop.uzip
# (scripts/mkdistro.sh desktop) under Node on a blank data disk, with no
# network, and check that the image names itself desktop and its layer is
# at /data/distros/desktop; that pkg lists the baked packages (foot,
# mesa-dri, our libdrm from the unkernel repository) and `pkg check -d`
# finds nothing; that rc.d/kwlibdrm stays silent; that libEGL loads Mesa
# (eglinfo; there is no display or GPU under Node); that foot runs; and
# that a package installs on top (SMALL, default glmark2, from pkgcache/repo.tar on a
# tarfs disk) into the layer's database. The checks run from a script on a
# second tarfs disk.
# Passes if every expected line appears, the boot shows no failure and the
# kernel exits through power-off.
#   scripts/test-desktop.sh      (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME as for kbuild.sh/kboot.sh; FBSD_ROOT another image.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=${FBSD_ROOT:-$W/distro/desktop.uzip}
SMALL=${SMALL:-glmark2}
LOG=$W/logs/test-desktop-${KB_NAME:-main}.log
DATA=$W/test-desktop-data.img
REPO=$W/pkgcache/repo.tar
T=$W/test-desktop
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh desktop" >&2; exit 1; }
[ -f "$REPO" ] || { echo "no $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
case $SMALL in *[!A-Za-z0-9._+-]*|-*|'') echo "bad SMALL: $SMALL" >&2; exit 1;; esac
: > "$LOG"
rm -rf "$T" "$DATA"
mkdir -p "$T/disk"
mkfile -n 4g "$DATA"

cat > "$T/disk/check.sh" <<EOS
SMALL=$SMALL
EOS
cat >> "$T/disk/check.sh" <<'EOS'
# The image's pkg, never pkg(7)'s bootstrap (which would ask to fetch it).
PKG=/usr/local/sbin/pkg
echo "distro=$(cat /usr/lib/kw-distro)"
mount | grep ' on /usr/local (unionfs' | sed 's/^/usrlocal: /'
$PKG info -e foot && $PKG info -e mesa-dri && echo pkg-info-ok
echo "libdrm=$($PKG query '%n-%v %At=%Av' libdrm | grep -m 1 ' repository=')"
out=$($PKG check -d -n -a -q 2>&1) && rc=0 || rc=$?
echo "pkg-check-rc=$rc lines=$(printf '%s' "$out" | grep -c .)"
echo "kwlibdrm-lines=$(/etc/rc.d/kwlibdrm start 2>&1 | grep -c .)"
echo "motd-libdrm=$(grep -c libdrm /var/run/motd)"
# No display under Node: the platforms without one (surfaceless, device).
env -u DISPLAY -u WAYLAND_DISPLAY eglinfo -B 2>&1 |
    grep -m 1 'EGL vendor string' | sed 's/^/egl: /'
foot --version 2>&1 | sed 's/^/foot: /'
mkdir -p /tmp/kwports /tmp/kwrepos
mount -t tarfs -o ro /dev/kwblk2 /tmp/kwports
echo 'FreeBSD-ports: { url: "file:///tmp/kwports", mirror_type: "none", signature_type: "none", enabled: yes }' \
    > /tmp/kwrepos/test.conf
REPOS_DIR=/tmp/kwrepos ASSUME_ALWAYS_YES=yes $PKG install "$SMALL" > /tmp/small.log 2>&1
echo "small-rc=$?"
tail -3 /tmp/small.log
$PKG info -e "$SMALL" && [ -f /data/distros/desktop/var/db/pkg/local.sqlite ] &&
    echo small-in-layer-ok
$PKG info -e foot && echo baked-still-ok
EOS
COPYFILE_DISABLE=1 tar --no-xattrs -cf "$T/check.tar" -C "$T/disk" .

# Wait (at most $2 seconds) until the log has a line matching $1.
await() {
	i=0
	while ! grep -aq -- "$1" "$LOG"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}
feed() {
	await 'root@freebsd-unkernel:~ # ' 600
	printf '%s\n' 'mkdir -p /tmp/kwcheck && mount -t tarfs -o ro /dev/kwblk3 /tmp/kwcheck && sh /tmp/kwcheck/check.sh; echo check-done'
	await '^check-done' 1800
	printf 'shutdown -p now\n'
	await 'kernel exited' 300
}
feed | timeout 3000 "$TOP/scripts/kboot.sh" --timeout 2800 \
    --disk "$IMG:ro" --disk "$DATA" --disk "$REPO:ro" --disk "$T/check.tar:ro" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true

fail=0
for want in '^distro=desktop' \
    '^usrlocal: .*/data/distros/desktop/usr/local on /usr/local (unionfs' \
    '^pkg-info-ok' '^libdrm=libdrm-2.4.134,2 repository=unkernel' \
    '^pkg-check-rc=0 lines=0' '^kwlibdrm-lines=0' '^motd-libdrm=0' \
    '^egl: EGL vendor string: Mesa Project' '^foot: foot version: ' \
    '^small-rc=0' '^small-in-layer-ok' '^baked-still-ok' \
    'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if grep -aq -e 'panic' -e 'wasm trap' -e 'Failed' -e "libdrm is not unkernel's" "$LOG"; then
	grep -a -e 'panic' -e 'wasm trap' -e 'Failed' -e "libdrm is not unkernel's" "$LOG" | head -5
	fail=1
fi
if [ $fail -ne 0 ]; then
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
