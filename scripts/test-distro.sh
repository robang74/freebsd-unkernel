#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Distro test: boot the minimal image (scripts/mkdistro.sh; UFS in
# geom_uzip on a read-only kwblk disk) multi-user through rc to the root
# autologin, read every file on the root (clustered reads through
# geom_uzip), fetch a file from an HTTP server on the host's loopback
# (kwnet: DHCP, then TCP to the gateway 10.0.2.2), check the console's
# SDL audio driver (dummy: the guest has no sound device) and
# rc.d/kwlibdrm's reminder (with a stand-in pkg-static), and power off.
# Passes if every expected line appears, rc reports no failures and the
# kernel exits through power-off.
#   scripts/test-distro.sh       (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=${FBSD_ROOT:-$W/distro/minimal.uzip}
LOG=$W/logs/test-distro-${KB_NAME:-main}.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
: > "$LOG"

# A random file served on the host's loopback, for the guest to fetch.
SRV=$(mktemp -d "$W/test-distro.XXXXXX")
dd if=/dev/urandom of="$SRV/blob" bs=64k count=64 2>/dev/null
WANT=$(md5 -q "$SRV/blob")
PORT=$((20000 + $$ % 20000))
python3 -m http.server -b 127.0.0.1 -d "$SRV" "$PORT" >/dev/null 2>&1 &
SRVPID=$!
sleep 1
kill -0 $SRVPID 2>/dev/null || { echo "http server on port $PORT failed" >&2; exit 1; }
trap 'rc=$?; kill $SRVPID 2>/dev/null; wait $SRVPID 2>/dev/null || true; rm -rf "$SRV"; exit $rc' EXIT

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
	await 'root@freebsd-unkernel:~ # ' 300
	printf 'echo uname=$(uname -sr); mount; echo boot-ok\n'
	await '^boot-ok' 20
	printf 'echo bytes=$(find / -xdev -type f -exec cat {} + | wc -c)\n'
	await '^bytes=' 600
	printf 'echo net-md5=$(fetch -qo - http://10.0.2.2:%s/blob | md5)\n' "$PORT"
	await '^net-md5=' 120
	# rc.d/kwlibdrm, with a stand-in pkg-static (the image has no pkg):
	# silent for ours (annotated kwgpu-libdrm), a reminder for another.
	printf 'p=/usr/local/sbin/pkg-static; mkdir -p ${p%%/*}; printf "#!/bin/sh\\necho \\$R\\n" > $p; chmod 755 $p\n'
	printf 'echo libdrm-ours=$(R=kwgpu-libdrm /etc/rc.d/kwlibdrm start | wc -l | tr -d " ")\n'
	await '^libdrm-ours=' 20
	printf 'echo sdl-audio=$SDL_AUDIODRIVER,$SDL_AUDIO_DRIVER\n'
	await '^sdl-audio=' 20
	printf 'R=repository /etc/rc.d/kwlibdrm start | sed "s/^/libdrm-other: /"; grep -c "pkg install -f -r unkernel libdrm" /var/run/motd | sed "s/^/libdrm-motd=/"; rm $p\n'
	await '^libdrm-motd=' 20
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
}

feed | KB_NET=1 timeout 1000 "$TOP/scripts/kboot.sh" --timeout 980 \
    --disk "$IMG:ro" --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" \
    >> "$LOG" 2>&1 || true

fail=0
for want in '^uname=FreeBSD 16' '^Welcome to FreeBSD unkernel' '/dev/kwblk0.uzip on / (ufs, local, read-only)' \
    'tmpfs on /data' '^boot-ok' '^bytes= *[1-9]' "^net-md5=$WANT" \
    '^libdrm-ours=0' '^libdrm-other: .*pkg install -f -r unkernel libdrm' \
    '^libdrm-motd=1' '^sdl-audio=dummy,dummy' \
    'inet 10.0.2.15' 'All buffers synced' \
    'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if grep -aq -e 'panic:' -e 'wasm trap' -e 'g_vfs_done' -e 'failed to start' \
    "$LOG"; then
	echo "FAIL: errors:"
	grep -a -e 'panic:' -e 'wasm trap' -e 'g_vfs_done' -e 'failed to start' \
	    "$LOG" | sort | uniq -c | head
	fail=1
fi
[ $fail = 0 ] && echo "PASS ($LOG)" || echo "log: $LOG"
exit $fail
