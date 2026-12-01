#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Phase 3 exit test: boot the minimal image (scripts/mkdistro.sh) with a
# blank data disk and the network, install python3 with pkg from
# pkg.FreeBSD.org (rc.d/kwdata formats the disk and puts /usr/local, /var
# and the /etc changes on it), set the host name with sysrc, power off,
# boot again and check that python3, its package record, the host UUID and
# the host name (rc reads the kept rc.conf) are still there. Needs the
# Internet.
#   scripts/test-pkg.sh          (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=$W/distro/minimal.uzip
DATA=$W/test-pkg-data.img
LOG=$W/logs/test-pkg-${KB_NAME:-main}
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
rm -f "$DATA"
mkfile -n 4g "$DATA"

# Wait (at most $2 seconds) until log $3 has a line matching $1.
await() {
	i=0
	while ! grep -aq -- "$1" "$3"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}

# boot N COMMANDS: boot with the data disk, run COMMANDS, power off.
boot() {
	log=$LOG-$1.log
	: > "$log"
	{
		await 'root@.*:~ # ' 300 "$log"
		printf '%s; echo cmds-done\n' "$2"
		await '^cmds-done' 1500 "$log"
		printf 'shutdown -p now\n'
		await 'kernel exited' 120 "$log"
	} | KB_NET=1 timeout 2000 "$TOP/scripts/kboot.sh" --timeout 1980 \
	    --disk "$IMG:ro" --disk "$DATA" \
	    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$log" 2>&1 ||
	    true
}

boot 1 'echo uuid1=$(cat /etc/hostid); env ASSUME_ALWAYS_YES=yes pkg install -y python3 > /dev/null 2>&1; echo install-rc=$?; python3 -c "print(\"py\", 6 * 7)"; sysrc hostname=kwtest > /dev/null'
boot 2 'echo uuid2=$(cat /etc/hostid); python3 -c "print(\"py\", 6 * 7)"; pkg info -e python3 && echo pkg-recorded; echo host=$(hostname)'

fail=0
check() {
	if ! grep -aq -- "$2" "$LOG-$1.log"; then
		echo "FAIL: boot $1: missing: $2"
		fail=1
	fi
}
check 1 'kwdata: new file system on blank /dev/kwblk1'
check 1 '^install-rc=0'
check 1 '^py 42'
check 1 'kernel exited: .*(code 0)'
check 2 'kwdata: changes persist on /dev/kwblk1'
check 2 '^py 42'
check 2 '^pkg-recorded'
check 2 '^host=kwtest'
check 2 'kernel exited: .*(code 0)'
u1=$(grep -a '^uuid1=' "$LOG-1.log" | tr -d '\r' | cut -d= -f2)
u2=$(grep -a '^uuid2=' "$LOG-2.log" | tr -d '\r' | cut -d= -f2)
if [ -z "$u1" ] || [ "$u1" != "$u2" ]; then
	echo "FAIL: host UUID not kept: '$u1' then '$u2'"
	fail=1
fi
for n in 1 2; do
	if grep -aq -e 'panic:' -e 'wasm trap' "$LOG-$n.log"; then
		echo "FAIL: boot $n: panic or trap:"
		grep -a -e 'panic:' -e 'wasm trap' "$LOG-$n.log"
		fail=1
	fi
done
[ $fail = 0 ] && rm -f "$DATA"
[ $fail = 0 ] && echo "PASS ($LOG-1.log, $LOG-2.log)" || echo "logs: $LOG-1.log $LOG-2.log"
exit $fail
