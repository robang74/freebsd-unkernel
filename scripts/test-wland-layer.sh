#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The relay's OS layer (PLAN.md section 3.13, part W1a): in the wland/
# checkout, server/src names std.os, std.c or posix.system only under os/
# (std.os.linux only in os/linux.zig), and wland's unit tests pass on
# Linux (zig build test, in the variants its AGENTS.md names) in the colima
# container unkernel-build, from a copy of /host/wland at /work/wland-layer.
#   scripts/test-wland-layer.sh [-n]  -> PASS or FAIL; -n: the grep only
#   log in /Volumes/Optaine/fbsd-unkernel/logs/test-wland-layer.log
set -u
TOP=$(cd "$(dirname "$0")/.." && pwd)
WL=$TOP/wland
LOG=/Volumes/Optaine/fbsd-unkernel/logs/test-wland-layer.log
mkdir -p "$(dirname "$LOG")"
[ -d "$WL/server/src" ] || { echo "no $WL/server/src" >&2; exit 1; }
case "${1:-}" in ""|-n) ;; *) echo "usage: $0 [-n]" >&2; exit 2 ;; esac

fail=0
hits=$(cd "$WL" && grep -rnE --include='*.zig' \
    '\bstd\.(os|c)\b|\bposix\.system\b' server/src)
case $? in 0|1) ;; *) echo "FAIL: grep over $WL/server/src"; exit 1 ;; esac
leaks=$(printf '%s\n' "$hits" | grep -v '^server/src/os/')
if [ -n "$leaks" ]; then
	echo "$leaks" | head -5
	echo "FAIL: std.os, std.c or posix.system outside server/src/os/" \
	    "($(echo "$leaks" | wc -l | tr -d ' ') lines)"
	fail=1
fi
if [ "${1:-}" != -n ]; then
	docker exec -i unkernel-build bash -s > "$LOG" 2>&1 <<'SH'
set -u
d=/work/wland-layer
mkdir -p $d
rsync -a --delete --exclude .zig-cache --exclude zig-out \
    --exclude node_modules --exclude .git /host/wland/ $d/ ||
    { echo "rsync from /host/wland failed"; exit 1; }
cd $d || exit 1
rc=0
for a in "" -Doptimize=Debug -Dhttp=false -Dsession=false; do
	echo "=== zig build test $a"
	zig build test $a --summary all 2>&1 | tail -30
	r=${PIPESTATUS[0]}; echo "=== exit $r"; [ $r -eq 0 ] || rc=1
done
echo "=== zig build"; zig build 2>&1 | tail -20; r=${PIPESTATUS[0]}
echo "=== exit $r"; [ $r -eq 0 ] || rc=1
exit $rc
SH
	if [ $? -ne 0 ]; then
		echo "FAIL: zig build or test on Linux (see $LOG)"
		fail=1
	fi
fi
[ $fail -eq 0 ] && echo PASS
exit $fail
