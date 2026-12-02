#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Machine snapshots, the contract of PLAN.md section 3.12 (part 1): the
# kernel's build id as the host's fingerprint (non-empty, kept by
# Binaryen's lowering, different in another link), kw_resume trapping on
# memory without a snapshot point, IRQ 8 answered with a snapshot, and a
# kernel without a build id refused. Driven by tests/snapshot-host.ts
# under unkernel's SDK; scripts/test-restore.sh tests restores.
# The kernel under test is built from the tree first (kbuild.sh, as a
# no-op when it is current); the second build is the same objects linked
# again with a new vers.c (each link numbers its version). The build host's
# $KB_NAME kernel and kernel-$KB_NAME.wasm end as that second link, so do
# not run this beside another kbuild.sh of the same KB_NAME.
#   scripts/test-snapshot.sh   -> PASS or FAIL; log in .../logs/test-snapshot-*.log
# Environment: KB_NAME, KB_CONF, KB_HOST, KB_SSH_KEY as for kbuild.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
CONF=${KB_CONF:-UNKERNEL}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-snapshot-$NAME.log
D=$W/test-snapshot-$NAME
mkdir -p "$W/logs" "$D"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }

# A: the tree's kernel; B: the same objects linked again.
"$TOP/scripts/kbuild.sh" kernel.full ||
    { echo "FAIL: build (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
cp "$W/kernel-$NAME.wasm" "$D/a.wasm"
cp "$W/kernel-$NAME.wasm64" "$D/a.wasm64"
$SSH "$HOST" rm -f "fbsd-unkernel/$NAME/obj/$CONF/vers.c"
"$TOP/scripts/kbuild.sh" kernel.full ||
    { echo "FAIL: relink (log in $W/logs/kbuild-$NAME.log)"; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
cp "$W/kernel-$NAME.wasm" "$D/b.wasm"

: > "$LOG"
fail=0
timeout 900 node "$TOP/tests/snapshot-host.ts" "$D/a.wasm" "$D/a.wasm64" \
    "$D/b.wasm" "$IMG" >> "$LOG" 2>&1 || { echo "FAIL: exit status $?"; fail=1; }

for want in 'build id ok' 'lowering ok' 'builds differ ok' \
    'fingerprint ok' 'kw_resume ok' 'restore without build id ok' \
    'snapshot without build id ok' 'snapshot 1 taken ok' \
    'snapshot 2 taken ok' 'runs on ok' 'snapshot-test: PASS'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	grep -a 'snapshot-test: FAIL' "$LOG" | head -12
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
