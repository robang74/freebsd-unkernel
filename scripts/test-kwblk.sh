#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# kwblk test: boot single-user with the root on kwblk0 (the base root tar,
# tarfs, read-only, no initrd), read the whole disk, check that writes to
# it fail, write random data to kwblk1 (a writable scratch image) and
# compare the guest's md5 of it with the host file's.
#   scripts/test-kwblk.sh       (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME, KB_CONF as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
ROOT=$W/rootfs/root.tar
IMG=$W/scratch-kwblk.img
LOG=$W/logs/test-kwblk-${KB_NAME:-main}.log
mkdir -p "$W/logs"
"$TOP/scripts/mkroot.sh" >/dev/null
: > "$LOG"
rm -f "$IMG"
dd if=/dev/zero of="$IMG" bs=1m count=64 2>/dev/null

await() {
	i=0
	while ! grep -q -- "$1" "$LOG"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}

feed() {
	await 'Enter full pathname of shell' 60
	printf '\n'
	await '^# ' 20
	printf 'mount; echo mount-done\n'
	await '^mount-done' 20
	printf '/root/fbtest mmap; echo fbtest-rc=$?\n'
	await '^fbtest-rc=' 60
	printf 'dd if=/dev/kwblk0 of=/dev/null bs=64k; echo dd0-rc=$?\n'
	await '^dd0-rc=' 120
	printf 'dd if=/dev/zero of=/dev/kwblk0 count=1; echo ro-rc=$?\n'
	await '^ro-rc=' 20
	printf 'dd if=/dev/random of=/dev/kwblk1 bs=64k count=64; echo wr-rc=$?\n'
	await '^wr-rc=' 60
	printf 'echo guest-md5=$(dd if=/dev/kwblk1 bs=64k count=64 2>/dev/null | md5)\n'
	await '^guest-md5=' 60
	printf 'reboot\n'
	await 'kernel exited' 60
}

feed | timeout 400 "$TOP/scripts/kboot.sh" --timeout 380 \
    --disk "$ROOT:ro" --disk "$IMG" \
    --append "-s vfs.root.mountfrom=tarfs:/dev/kwblk0" >> "$LOG" 2>&1 || true

host=$(dd if="$IMG" bs=64k count=64 2>/dev/null | md5)
guest=$(grep -a '^guest-md5=' "$LOG" | tr -d '\r' | cut -d= -f2)
fail=0
for want in '/dev/kwblk0 on / (tarfs, local, read-only)' '^fbtest-rc=0' \
    '^dd0-rc=0' '^ro-rc=1' '^wr-rc=0' 'All buffers synced'; do
	grep -a -q -- "$want" "$LOG" || { echo "FAIL: missing: $want"; fail=1; }
done
[ -n "$guest" ] && [ "$guest" = "$host" ] ||
    { echo "FAIL: guest md5 '$guest' != host md5 '$host'"; fail=1; }
grep -a -q -e 'panic:' -e 'wasm trap' "$LOG" && { echo "FAIL: panic or trap"; fail=1; }
rm -f "$IMG"
[ $fail = 0 ] && echo "PASS ($LOG)" || echo "log: $LOG"
exit $fail
