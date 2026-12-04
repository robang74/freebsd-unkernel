#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Distro test: boot the minimal image (scripts/mkdistro.sh; UFS in
# geom_uzip on a read-only kwblk disk) multi-user through rc to the root
# autologin, read every file on the root (clustered reads through
# geom_uzip), fetch a file from an HTTP server on the host's loopback
# (kwnet: DHCP, then TCP to the gateway 10.0.2.2), check the console's
# environment (no SDL audio driver named), /dev/dsp and kwsnd in
# /dev/sndstat (with no host audio), rc.d/kwnotice's libdrm notice (with a
# stand-in pkg-static), and power off.
# Then the writable layer (rc.d/kwdata) on a data disk, a copy of OLD, made
# by an image from before /usr/local and /var were unions (nullfs; pkg and
# /root/keep-old on it; the one in use was made with the image of commit
# e71699d): boot 1 sees its files and package through the
# unions and adds a package (indexinfo, served with pkg from
# pkgcache/repo.tar by the host) and one with a new directory, boot 2 sees
# them kept, and two image changes (the recorded id and package list
# edited on the disk) check that
# a changed database is kept with a note (boot 3, console and motd) and an
# unchanged one is dropped for the image's (boot 4).
# Passes if every expected line appears, rc reports no failures and the
# kernel exits through power-off.
#   scripts/test-distro.sh       (uses the last kernel built by kbuild.sh)
#   scripts/test-distro.sh --old-disk IMAGE
#                                (makes OLD with IMAGE, a nullfs-layout one)
# Environment: KB_NAME as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=${FBSD_ROOT:-$W/distro/minimal.uzip}
LOG=$W/logs/test-distro-${KB_NAME:-main}.log
OLD=$W/test-distro-old-layout.img
DATA=$W/test-distro-data.img
REPO=$W/pkgcache/repo.tar
mkdir -p "$W/logs"
if [ "${1:-}" = --old-disk ]; then
	IMG=$2
	rm -f "$OLD"
fi
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
[ -f "$OLD" ] || [ "${1:-}" = --old-disk ] ||
    { echo "no $OLD: make it with --old-disk and an image from before the unions" >&2; exit 1; }
[ -f "$REPO" ] || { echo "no $REPO: run scripts/mkpkgcache.sh" >&2; exit 1; }
: > "$LOG"

# A random file served on the host's loopback, for the guest to fetch.
SRV=$(mktemp -d "$W/test-distro.XXXXXX")
dd if=/dev/urandom of="$SRV/blob" bs=64k count=64 2>/dev/null
WANT=$(md5 -q "$SRV/blob")
for p in pkg indexinfo; do
	f=$(tar -tf "$REPO" | grep -m 1 "/$p-[0-9][^/]*[.]pkg\$")
	tar -xOf "$REPO" "$f" > "$SRV/$p.pkg"
done
PORT=$((20000 + $$ % 20000))
python3 -m http.server -b 127.0.0.1 -d "$SRV" "$PORT" >/dev/null 2>&1 &
SRVPID=$!
sleep 1
kill -0 $SRVPID 2>/dev/null || { echo "http server on port $PORT failed" >&2; exit 1; }
trap 'rc=$?; kill $SRVPID 2>/dev/null; wait $SRVPID 2>/dev/null || true; rm -rf "$SRV"; exit $rc' EXIT

# Wait (at most $2 seconds) until the log ($3, else LOG) has a line
# matching $1.
await() {
	i=0
	while ! grep -aq -- "$1" "${3:-$LOG}"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}

feed() {
	await 'root@freebsd-unkernel:~ # ' 300
	printf 'echo uname=$(uname -sr); mount; echo boot-ok\n'
	await '^boot-ok' 20
	printf 'echo bytes=$(find / -xdev -type f -exec cat {} + | wc -c)\n'
	await '^bytes=' 600
	printf 'echo net-md5=$(fetch -qo - http://10.0.2.2:%s/blob | md5)\n' "$PORT"
	await '^net-md5=' 120
	# rc.d/kwnotice, with a stand-in pkg-static (the image has no pkg):
	# silent for FreeBSD's libdrm, a notice for our former one (annotated
	# kwgpu-libdrm).
	printf 'p=/usr/local/sbin/pkg-static; mkdir -p ${p%%/*}; printf "#!/bin/sh\\necho \\$R\\n" > $p; chmod 755 $p\n'
	printf 'echo libdrm-freebsd=$(R=repository /etc/rc.d/kwnotice start | wc -l | tr -d " ")\n'
	await '^libdrm-freebsd=' 20
	printf 'echo sdl-audio=$SDL_AUDIODRIVER,$SDL_AUDIO_DRIVER\n'
	await '^sdl-audio=' 20
	# kwsnd: /dev/dsp with or without the host's audio (none here).
	printf 'echo dsp=$(ls /dev/dsp); grep -c "^pcm0: <kwsnd " /dev/sndstat | sed "s/^/sndstat-kwsnd=/"\n'
	await '^sndstat-kwsnd=' 20
	printf 'R=kwgpu-libdrm /etc/rc.d/kwnotice start | sed "s/^/libdrm-former: /"; grep -c "pkg install -f -r FreeBSD-ports libdrm" /var/run/motd | sed "s/^/libdrm-motd=/"; rm $p\n'
	await '^libdrm-motd=' 20
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
}

# boot N COMMANDS: boot with the data disk, run COMMANDS, power off.
boot() {
	log=$W/logs/test-distro-${KB_NAME:-main}-disk$1.log
	: > "$log"
	{
		await 'root@freebsd-unkernel:~ # ' 300 "$log"
		printf '%s; echo cmds-done\n' "$2"
		await '^cmds-done' 300 "$log"
		printf 'shutdown -p now\n'
		await 'kernel exited' 120 "$log"
	} | KB_NET=1 timeout 1000 "$TOP/scripts/kboot.sh" --timeout 980 \
	    --disk "$IMG:ro" --disk "$DATA" \
	    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$log" 2>&1 ||
	    true
}
U="http://10.0.2.2:$PORT"
PS=/usr/local/sbin/pkg-static
ST=/data/distros/minimal
ADD="env ASSUME_ALWAYS_YES=yes IGNORE_OSVERSION=yes $PS add"
# A package (made in the guest) whose directory is new to /usr/local and
# precedes its file's in the archive: pkg extracts the file into a
# temporary directory and renames that over the directory it made, a
# rename over an empty directory of the union's upper.
KWT="mkdir -p /tmp/kwt/usr/local/share/kwt && echo x > /tmp/kwt/usr/local/share/kwt/f && printf 'name: kwt\\nversion: \"1\"\\norigin: test/kwt\\ncomment: \"test\"\\ndesc: \"test\"\\nmaintainer: \"test@example.org\"\\nwww: \"https://example.org\"\\nprefix: /usr/local\\n' > /tmp/kwt.m && printf '@dir share/kwt\\nshare/kwt/f\\n' > /tmp/kwt.p && $PS create -M /tmp/kwt.m -r /tmp/kwt -p /tmp/kwt.p -o /tmp && $ADD /tmp/kwt-1.pkg; echo dir-add-rc=\$? \$(cat /usr/local/share/kwt/f)"

if [ "${1:-}" = --old-disk ]; then
	mkfile -n 1g "$DATA"
	boot 0 "fetch -qo /tmp/pkg.pkg $U/pkg.pkg && mkdir /tmp/pk && tar -xf /tmp/pkg.pkg -C /tmp/pk && env ASSUME_ALWAYS_YES=yes IGNORE_OSVERSION=yes /tmp/pk$PS add /tmp/pkg.pkg > /dev/null; echo add-rc=\$?; echo old > /root/keep-old; mount | grep -c 'on /usr/local (nullfs' | sed s/^/nullfs=/; ls -d /data/distros 2>&1 | sed 's/^/distros: /'"
	l=$W/logs/test-distro-${KB_NAME:-main}-disk0.log
	grep -aq '^add-rc=0' "$l" && grep -aq '^nullfs=1' "$l" &&
	    grep -aq '^distros: .*No such file' "$l" &&
	    grep -aq 'kernel exited: .*(code 0)' "$l" ||
	    { echo "FAIL: making $OLD: $l"; rm -f "$DATA"; exit 1; }
	mv "$DATA" "$OLD"
	echo "made $OLD"
	exit 0
fi

feed | KB_NET=1 timeout 1000 "$TOP/scripts/kboot.sh" --timeout 980 \
    --disk "$IMG:ro" --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" \
    >> "$LOG" 2>&1 || true

rm -f "$DATA"
cp "$OLD" "$DATA"
chmod 644 "$DATA"
boot 1 "mount | grep unionfs | sed 's/^/mnt: /'; echo keep-old=\$(cat /root/keep-old); echo old-pkg=\$($PS query %n pkg); echo lower=\$(head -n 1 $ST/lower); ls -ld /data | sed 's/^/data: /'; fetch -qo /tmp/i.pkg $U/indexinfo.pkg && $ADD /tmp/i.pkg > /dev/null; echo add-rc=\$?; $KWT"
boot 2 "echo kept=\$($PS query %n indexinfo) \$(ls /usr/local/bin/indexinfo) \$(cat /usr/local/share/kwt/f); printf 'minimal-old\\npkg-2.9.0\\n' > $ST/lower"
boot 3 "echo still=\$($PS query %n indexinfo); echo motd-note=\$(grep -c 'pkg upgrade' /var/run/motd); ls /var/db/kwdata.notice 2>&1 | sed 's/^/notice: /'; { echo minimal-old; $PS query %n-%v | sort; } > $ST/lower"
boot 4 "echo left=\$($PS query %n-%v | wc -l | tr -d ' '); echo history=\$(wc -l < $ST/history | tr -d ' '); echo motd-note=\$(grep -c 'pkg upgrade' /var/run/motd)"

fail=0
for want in '^uname=FreeBSD 16' '^Welcome to FreeBSD unkernel' '/dev/kwblk0.uzip on / (ufs, local, read-only)' \
    'tmpfs on /data' '/data/usr/local on /usr/local (unionfs' \
    '/data/var on /var (unionfs' '^boot-ok' '^bytes= *[1-9]' "^net-md5=$WANT" \
    '^libdrm-freebsd=0' '^libdrm-former: .*pkg install -f -r FreeBSD-ports libdrm' \
    '^libdrm-motd=1' '^sdl-audio=,[[:space:]]*$' '^dsp=/dev/dsp[[:space:]]*$' '^sndstat-kwsnd=1' \
    'inet 10.0.2.15' 'All buffers synced' \
    'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
# check N PATTERN: boot N's log has a line matching PATTERN.
check() {
	if ! grep -aq -- "$2" "$W/logs/test-distro-${KB_NAME:-main}-disk$1.log"; then
		echo "FAIL: boot $1: missing: $2"
		fail=1
	fi
}
# refute N PATTERN: boot N's log has no line matching PATTERN.
refute() {
	if grep -aq -- "$2" "$W/logs/test-distro-${KB_NAME:-main}-disk$1.log"; then
		echo "FAIL: boot $1: unexpected: $2"
		fail=1
	fi
}
check 1 '^mnt: .*/data/usr/local on /usr/local (unionfs'
check 1 '^mnt: .*/data/var on /var (unionfs'
check 1 '^mnt: .*/data/etc on /etc (unionfs'
check 1 '^keep-old=old'
check 1 '^old-pkg=pkg'
check 1 '^lower=minimal-[0-9a-f]\{16\}'
check 1 '^add-rc=0'
check 1 '^dir-add-rc=0 x'
check 1 '^data: drwx------ '
refute 1 'image updated'
check 2 '^kept=indexinfo /usr/local/bin/indexinfo x'
check 3 '^minimal image updated: minimal-[0-9a-f]\{16\}'
check 3 "packages changed .*: pkg upgrade"
check 3 '^still=indexinfo'
check 3 '^motd-note=1'
check 3 '^notice: .*No such file'
check 4 '^minimal image updated: minimal-[0-9a-f]\{16\}'
check 4 "kwdata: the minimal image's package database replaces the data disk's"
check 4 '^left=0'
check 4 '^history=3'
check 4 '^motd-note=0'
for n in 1 2 3 4; do
	check $n 'kwdata: changes persist on /dev/kwblk1'
	check $n 'kernel exited: .*(code 0)'
	for e in 'cannot record the image' 'names no image' 'holds no image id' \
	    'cannot keep the note' "cannot set pkg's AUTOCLEAN"; do
		refute $n "kwdata: $e"
	done
done
if cat "$LOG" "$W/logs/test-distro-${KB_NAME:-main}"-disk[1-4].log |
    grep -aq -e 'panic:' -e 'wasm trap' -e 'g_vfs_done' -e 'failed to start'; then
	echo "FAIL: errors:"
	cat "$LOG" "$W/logs/test-distro-${KB_NAME:-main}"-disk[1-4].log |
	    grep -a -e 'panic:' -e 'wasm trap' -e 'g_vfs_done' -e 'failed to start' |
	    sort | uniq -c | head
	fail=1
fi
[ $fail = 0 ] && echo "PASS ($LOG)" || echo "logs: $LOG, $W/logs/test-distro-${KB_NAME:-main}-disk[1-4].log"
exit $fail
