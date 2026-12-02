#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Snapshot round trip through the SDK, part 5 of PLAN.md section 3.12: a
# machine with a data disk and the network is snapshotted to a file and
# restored from it; a detachable shell attaches with its state, a sleep
# across the gap ends on guest time, a TCP connection is reset, fetch
# works without a new DHCP exchange, and restores under another build or
# after a write to the data disk are refused. Snapshot sizes are printed.
# Driven by tests/roundtrip-host.ts under unkernel's SDK. The kernel is
# built from the tree first (kbuild.sh, a no-op when it is current);
# KB_NOBUILD=1 tests kernel-$KB_NAME.wasm as it is.
#   scripts/test-roundtrip.sh  -> PASS or FAIL; log in .../logs/test-roundtrip-*.log
# Environment: KB_NAME, KB_HOST, KB_SSH_KEY as for kbuild.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-roundtrip-$NAME.log
D=$W/test-roundtrip-$NAME
mkdir -p "$W/logs" "$D"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }

if [ -z "${KB_NOBUILD:-}" ]; then
	"$TOP/scripts/kbuild.sh" kernel.full ||
	    { echo "FAIL: build (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
	KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
fi
cp "$W/kernel-$NAME.wasm" "$D/kernel.wasm"
rm -f "$D/data.img" "$D/data.img.kwsnap" "$D/vm.snap"
# The snapshot holds guest memory: remove it however the test ends.
trap 'rm -f "$D/data.img" "$D/data.img.kwsnap" "$D/vm.snap"' EXIT
mkfile -n 1g "$D/data.img"

: > "$LOG"
fail=0
timeout 1800 node "$TOP/tests/roundtrip-host.ts" "$D/kernel.wasm" "$IMG" \
    "$D/data.img" "$D/vm.snap" >> "$LOG" 2>&1 ||
    { echo "FAIL: exit status $?"; fail=1; }

for want in 'dhcp counted ok' 'fetch before ok' \
    'snapshots during traffic ok' 'traffic during the snapshots ok' \
    'stream intact ok' 'tcp before ok' 'decoded ok' \
    'another build refused ok' 'sleep on time ok' 'shell variable ok' \
    'tcp reset ok' 'fetch after ok' 'no new DHCP ok' \
    'data disk content ok' 'written disk refused ok' \
    'roundtrip-test: PASS'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
grep -a '^roundtrip-test: \(size\|idle\|during\|snapshot\|restore\|sleep\)' \
    "$LOG" | cut -c1-200
grep -a '^roundtrip-test: \(tcp after\|fetch after\|another build:\|after a write:\)' \
    "$LOG" | cut -c1-200
if [ $fail -ne 0 ]; then
	grep -a 'roundtrip-test: FAIL' "$LOG" | head -12
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
