#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Build the desktop image (PLAN.md section 3.15): the minimal image's tree
# with the packages of distro/desktop/packages and their dependencies in
# /usr/local and their database in /var/db/pkg.
# The packages are installed in the guest, since their post-install scripts
# and triggers (fc-cache, glib schemas) are aarch64 programs: the minimal
# image boots under Node on a blank data disk, with the pinned packages of
# scripts/mkpkgcache.sh (pkgcache/repo.tar) and our repository
# (scripts/mkpkgrepo.sh, libdrm and xwayland-satellite) on two read-only
# tarfs disks, and runs `pkg install` from them with no network. The
# repositories have the names the image's /etc/pkg gives them
# (FreeBSD-ports, unkernel), so the database's records match the guest's
# configuration and `pkg upgrade` keeps our libdrm and xwayland-satellite.
# Our catalog's signature is checked against the image's key; the
# FreeBSD-ports one is mkpkgcache.sh's local, unsigned catalog of
# packages the build host fetched with FreeBSD's signature checked.
# The guest checks that nothing changed in its /etc and /var outside what
# is baked (and the boot's own state), then writes the baked set as one tar
# stream to a blank raw disk: /usr/local, the database (checkpointed,
# without the build's repository catalogs, so the guest's first `pkg
# update` fetches the real ones), the packages' directories in /var,
# fontconfig's cache, the account files and kw-packages (the database's
# sorted `pkg query '%n-%v'`, which rc.d/kwdata compares). Everything the
# guest produces is untrusted input to root on the build host: nothing from
# its console reaches a host command, success is the emulator's exit status
# (power-off) and the stream's own check, and the host only extracts the
# stream with scripts/desktop-unpack.sh (no mount of a guest-written file
# system). The host checks that its world/minimal.uzip is the image the
# guest ran, unpacks the stream over a copy of mkdistro.sh's tree, writes
# /usr/lib/kw-distro (desktop) and kw-image (desktop- and a hash of the
# tree), and makes UFS and the uzip with mkdistro.sh's flags.
#   scripts/mkdistro.sh desktop  (builds minimal, then runs this)
#   scripts/mkdesktop.sh         -> .../distro/desktop.uzip, from the
#                                   minimal image mkdistro.sh last built,
#                                   and desktop.id (the image id, the uzip's
#                                   SHA-256, the minimal image's id), then
#                                   desktop.warm (scripts/mkwarm.sh)
# Environment: KB_HOST, KB_SSH_KEY as for kbuild.sh (scripts/local.env),
# DISTRO_OUT as for mkdistro.sh. Logs: .../logs/mkdesktop{,-guest}.log.
# scripts/test-desktop-unpack.sh tests the host's extraction.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
W=/Volumes/Optaine/fbsd-unkernel
OUT=${DISTRO_OUT:-$W/distro}
MIN=$OUT/minimal.uzip
PORTS=$W/pkgcache/repo.tar
OURS=$W/pkgrepo/pkg/FreeBSD:16:aarch64
WORK=$W/desktop-build
LOG=$W/logs/mkdesktop.log
GLOG=$W/logs/mkdesktop-guest.log
mkdir -p "$W/logs"
for f in "$MIN" "$OUT/minimal.id" "$PORTS" "$OURS/meta.conf"; do
	[ -e "$f" ] || { echo "mkdesktop: no $f (mkdistro.sh, mkpkgcache.sh, mkpkgrepo.sh)" >&2; exit 1; }
done
MINSUM=$(shasum -a 256 "$MIN" | cut -d' ' -f1)
case $MINSUM in
*[!0-9a-f]*|'') echo "mkdesktop: no hash of $MIN" >&2; exit 1;;
esac
# The minimal image's id is the desktop image's base, which deploy-pages.sh
# checks against the minimal image it publishes.
read -r MINID MINIDSUM < "$OUT/minimal.id"
[ "$MINIDSUM" = "$MINSUM" ] ||
    { echo "mkdesktop: $OUT/minimal.id is not $MIN's: run scripts/mkdistro.sh" >&2; exit 1; }
T0=$(date +%s)
rm -rf "$WORK"
mkdir -p "$WORK/disk"
: > "$LOG"
: > "$GLOG"

# The guest's side, on the second tarfs disk with the package list and our
# repository.
cp "$TOP/distro/desktop/packages" "$WORK/disk/packages"
cp -R "$OURS" "$WORK/disk/unkernel"
cat > "$WORK/disk/install.sh" <<'EOS'
set -eu
set -o pipefail
step=start
trap 'rc=$?; [ $rc -eq 0 ] || echo "desktop-install: failed (rc $rc): $step"' EXIT
export ASSUME_ALWAYS_YES=yes REPOS_DIR=/tmp/kwrepos
mkdir -p "$REPOS_DIR"
cat > "$REPOS_DIR/build.conf" <<'EOR'
FreeBSD-ports: {
  url: "file:///tmp/kwports",
  mirror_type: "none",
  signature_type: "none",
  enabled: yes
}
unkernel: {
  url: "file:///tmp/kwbuild/unkernel",
  mirror_type: "none",
  signature_type: "pubkey",
  pubkey: "/usr/share/keys/unkernel/pkg.pub",
  priority: 10,
  enabled: yes
}
EOR
# pkg itself as pkg(7) bootstraps it, then again from the repository, so
# its record names one.
step="bootstrap pkg"
SIGNATURE_TYPE=none pkg add /tmp/kwports/All/Hashed/pkg-[0-9]*.pkg
pkg install -f pkg
step="install the packages"
pkg install $(grep -v '^#' /tmp/kwbuild/packages)
step="check the dependencies"
out=$(pkg check -d -n -a -q 2>&1) || :
[ -z "$out" ] || { echo "$out"; exit 1; }
# Every package recorded from one of the guest's repositories (the
# repository annotation), libdrm and xwayland-satellite from ours.
step="check the repositories"
bad=$(pkg query '%n %At %Av' | awk '$2 == "repository" { r[$1] = $3 }
    END { for (n in r) if (r[n] != "FreeBSD-ports" &&
        !((n == "libdrm" || n == "xwayland-satellite") && r[n] == "unkernel")) print n }')
[ "$(pkg query '%n' | wc -l)" -eq "$(pkg query '%n %At' | awk '$2 == "repository"' | wc -l)" ] ||
    { echo "packages without a repository"; exit 1; }
[ -z "$bad" ] || { echo "packages from elsewhere: $bad"; exit 1; }
pkg query %At libdrm | grep -qx kwgpu-libdrm
pkg query %At xwayland-satellite | grep -qx kw-xwayland-satellite
grep -q '^[[:space:]]*AUTOCLEAN' /usr/local/etc/pkg.conf
# The build changes nothing in /etc and /var (the upper, /data, against
# the image under it) but what is baked and the boot's own state: a
# package's change to another base file would be lost from the image.
# Mailboxes pw(8) made for the packages' users are not baked. The check
# sees content only: a change of mode or owner alone, a new directory or a
# whiteout passes.
step="check the changes in /etc and /var"
mkdir -p /tmp/kwlower
mount -t nullfs -o ro / /tmp/kwlower
changed=$(cd /data && find etc var \! -type d | LC_ALL=C sort |
    while read -r f; do
	case $f in
	etc/master.passwd|etc/passwd|etc/group|etc/pwd.db|etc/spwd.db|\
	etc/shells|var/db/pkg/*|var/db/fontconfig/*) continue;;
	etc/hostid|etc/machine-id|etc/motd|var/run/*|var/log/*|var/db/entropy/*|\
	var/spool/lock/*|var/msgs/*|var/tmp/*|var/mail/*) continue;;
	esac
	cmp -s "$f" "/tmp/kwlower/$f" 2>/dev/null && continue
	echo "$f"
    done)
for f in $changed; do
	case $f in
	etc/*) { diff -u "/tmp/kwlower/$f" "/data/$f" 2>&1 || :; } |
	    head -40 | sed 's/^/changed: /' || :;;
	esac
done
umount /tmp/kwlower
[ -z "$changed" ] || { echo "changed outside the baked set:" $changed; exit 1; }
# The database's write-ahead log goes into the database, so the image has
# neither -wal nor -shm.
step="checkpoint the package database"
ck=$(echo 'PRAGMA wal_checkpoint(TRUNCATE);' | pkg shell)
case $ck in 0\|*) ;; *) echo "checkpoint: $ck"; exit 1;; esac
step="write the baked set"
mkdir -p /tmp/kwstage/usr/lib
pkg query '%n-%v' | LC_ALL=C sort > /tmp/kwstage/usr/lib/kw-packages
echo "packages=$(wc -l < /tmp/kwstage/usr/lib/kw-packages)"
# The directories the packages own in /var (spools, state directories),
# without their contents.
pkg query '%D' | { grep '^/var/.' || :; } | LC_ALL=C sort -u | sed 's|^/||' \
    > /tmp/kwvardirs
tar -cf /tmp/kwvar.tar -n -C / -T /tmp/kwvardirs
fc=
[ ! -d /var/db/fontconfig ] || fc=var/db/fontconfig
tar -cf - --exclude var/db/pkg/repos --exclude 'var/db/pkg/*-wal' \
    --exclude 'var/db/pkg/*-shm' -C / usr/local var/db/pkg $fc \
    etc/master.passwd etc/passwd etc/group etc/pwd.db etc/spwd.db \
    etc/shells -C /tmp/kwstage usr/lib/kw-packages @/tmp/kwvar.tar |
    dd of=/dev/kwblk4 ibs=64k obs=1m conv=osync status=none
step=done
EOS
COPYFILE_DISABLE=1 tar --no-xattrs -cf "$WORK/build.tar" -C "$WORK/disk" .

# Wait (at most $2 seconds) until the guest's log has a line matching $1.
await() {
	i=0
	while ! grep -aq -- "$1" "$GLOG"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}
guest() {
	await 'root@freebsd-unkernel:~ # ' 600
	printf '%s\n' 'mkdir -p /tmp/kwports /tmp/kwbuild && mount -t tarfs -o ro /dev/kwblk2 /tmp/kwports && mount -t tarfs -o ro /dev/kwblk3 /tmp/kwbuild && sh /tmp/kwbuild/install.sh; echo desktop-install-rc=$?'
	await '^desktop-install-rc=' 7200
	printf 'shutdown -p now\n'
	await 'kernel exited' 300
}
# The data disk holds the build's layer; the stream disk (kwblk4) gets the
# baked set.
mkfile -n 8g "$WORK/data.img"
mkfile -n 4g "$WORK/stream.img"
rc=0
guest | timeout 8000 "$TOP/scripts/kboot.sh" --timeout 7800 \
    --disk "$MIN:ro" --disk "$WORK/data.img" --disk "$PORTS:ro" \
    --disk "$WORK/build.tar:ro" --disk "$WORK/stream.img" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$GLOG" 2>&1 ||
    rc=$?
T1=$(date +%s)
# The emulator's exit status (0: the guest powered off) is the guest's
# completion; its console lines are its own and serve only to fail early.
# The stream's check on the build host decides what is baked.
if [ $rc -ne 0 ] || ! grep -aq '^desktop-install-rc=0' "$GLOG"; then
	echo "mkdesktop: the install in the guest failed (exit $rc, $GLOG)" >&2
	exit 1
fi

# The stream disk is mostly zeros: send it compressed.
zstd -q -c "$WORK/stream.img" |
    $SSH "$HOST" 'zstd -q -d -f -o fbsd-unkernel/world/desktop-stream.img'
if ! { cat "$TOP/scripts/desktop-unpack.sh"; cat <<'EOT'
set -eu
B=$HOME/fbsd-unkernel/world
R=$B/distro-root
# The stage and the image tree hold the guest's files with the owners and
# modes it chose (setuid programs among them): they live in a directory
# only root can enter.
P=$B/desktop
S=$P/stage
D=$P/root
cd "$B"
trap 'rm -f "$B/desktop-stream.img"' EXIT
[ "$(sha256 -q minimal.uzip)" = "$1" ] ||
    { echo "world/minimal.uzip is not the image the guest ran"; exit 1; }
[ ! -d "$P" ] || sudo chflags -R noschg "$P"
sudo rm -rf "$P" desktop.ufs desktop.uzip desktop.id
sudo mkdir -m 700 "$P" "$S"
desktop_unpack desktop-stream.img "$S"
echo "packages: $(sudo cat "$S/usr/lib/kw-packages" | wc -l | tr -d ' ')"
sudo rm -rf "$S"
sudo mkdir -m 755 "$D"
sudo tar -cf - -C "$R" . | sudo tar -xpf - -C "$D"
sudo rm -rf "$D/var/db/pkg"
desktop_extract desktop-stream.img "$D"
sudo chown -h 0:0 "$D/usr/lib/kw-packages"
sudo chmod -h 444 "$D/usr/lib/kw-packages"
sudo rm -f "$D/usr/lib/kw-distro" "$D/usr/lib/kw-image"
sudo sh -c "echo desktop > '$D/usr/lib/kw-distro'"
T=$(sudo mtree -c -n -k type,mode,uid,gid,flags,link,sha256digest -p "$D")
[ -n "$T" ]
ID=desktop-$(echo "$T" | grep -v '^#' | sha256 -q | cut -c 1-16)
sudo sh -c "echo $ID > '$D/usr/lib/kw-image'"
sudo chmod 444 "$D/usr/lib/kw-distro" "$D/usr/lib/kw-image"
echo "image id: $ID"
echo "$ID" > desktop.id
sudo makefs -t ffs -B little -Z -o version=2,bsize=4096,fsize=4096 \
    -o label=kwroot,minfree=0 -b 10% desktop.ufs "$D"
sudo mkuzip -A zstd -C 9 -s 65536 -o desktop.uzip desktop.ufs
sudo chown "$(id -u)" desktop.uzip
echo "tree: $(sudo du -sk "$D" | cut -f1) KiB"
echo "ufs: $(stat -f %z desktop.ufs) bytes"
echo "uzip: $(stat -f %z desktop.uzip) bytes"
EOT
} | $SSH "$HOST" sh -s "$MINSUM" >> "$LOG" 2>&1
then
	tail -20 "$LOG"
	exit 1
fi
rsync -a -e "$SSH" "$HOST:fbsd-unkernel/world/desktop.uzip" "$OUT/"
# desktop.id: the image's id, the uzip's SHA-256 and the minimal image's
# id it was built from, for deploy-pages.sh.
ID=$($SSH "$HOST" cat fbsd-unkernel/world/desktop.id)
case ${ID#desktop-} in
"$ID"|*[!0-9a-f]*) ID= ;;
esac
[ ${#ID} -eq 24 ] || { echo "mkdesktop: bad image id from the build host" >&2; exit 1; }
echo "$ID $(shasum -a 256 "$OUT/desktop.uzip" | cut -d' ' -f1) $MINID" > "$OUT/desktop.id"
T2=$(date +%s)
echo "time: guest $((T1 - T0)) s, build host $((T2 - T1)) s, all $((T2 - T0)) s" |
    tee -a "$LOG"
grep -e '^packages:' -e '^image id' -e '^tree:' -e '^ufs:' -e '^uzip:' "$LOG"
# The warm set the page fetches up front (deploy-pages.sh needs it).
DISTRO_OUT=$OUT "$TOP/scripts/mkwarm.sh"
