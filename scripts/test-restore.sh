#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Snapshot and restore, part 4 of PLAN.md section 3.12: the consistent
# point, the free map, kw_resume and what a restore redoes (the clock, the
# random generators, vsock connections), driven by tests/restore-host.ts
# under unkernel's SDK with tests/restoretest (built by scripts/mktests.sh)
# in a tar disk. The kernel is built from the tree first (kbuild.sh, a
# no-op when it is current); KB_NOBUILD=1 tests kernel-$KB_NAME.wasm as it
# is.
#   scripts/test-restore.sh   -> PASS or FAIL; log in .../logs/test-restore-*.log
# Environment: KB_NAME, KB_HOST, KB_SSH_KEY as for kbuild.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-restore-$NAME.log
D=$W/test-restore-$NAME
mkdir -p "$W/logs" "$D"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }

if [ -z "${KB_NOBUILD:-}" ]; then
	"$TOP/scripts/kbuild.sh" kernel.full ||
	    { echo "FAIL: build (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
	KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
fi
cp "$W/kernel-$NAME.wasm" "$D/kernel.wasm"
"$TOP/scripts/mktests.sh" > /dev/null
tar --format ustar -cf "$D/tests.tar" -C "$W/tests" restoretest
rm -f "$D/data.img" "$D/data.img.kwsnap"
mkfile -n 1g "$D/data.img"

: > "$LOG"
fail=0
timeout 1800 node "$TOP/tests/restore-host.ts" "$D/kernel.wasm" "$IMG" \
    "$D/tests.tar" "$D/data.img" >> "$LOG" 2>&1 ||
    { echo "FAIL: exit status $?"; fail=1; }
rm -f "$D/data.img" "$D/data.img.kwsnap"

for want in '200 MiB kept grows the snapshot ok' \
    '200 MiB removed does not ok' 'restore 1 file ok' 'restore 1 pattern ok' \
    'restore 1 date ok' 'restore 1 session reset ok' 'restore 2 file ok' \
    'restore 2 pattern ok' 'restore 2 date ok' '/dev/random differs ok' \
    'kern.arandom differs ok' 'arc4random differs ok' \
    'the saved value is the same ok' 'snapshots during dd ok' 'globals ok' \
    'restore-test: PASS'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
grep -a '^restore-test: \(snapshot\|restore [12]:\|during\)' "$LOG" |
    cut -c1-160
if [ $fail -ne 0 ]; then
	grep -a 'restore-test: FAIL' "$LOG" | head -12
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
