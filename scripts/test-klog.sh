#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Kernel log: boot the distro image, print a marker from the shell, and run
# the console output through unkernel's ConsoleRouter (tests/klog-split.ts),
# as the page does: kernel messages, stamped "[seconds.micros] ", must come
# out as kernel lines and the shell's output as user output. A second boot,
# from a root that does not exist, stops at the kernel's mountroot> prompt:
# the prompt and what is typed at it must be shown, not held as an
# unfinished kernel line.
#   scripts/test-klog.sh   -> PASS or FAIL; log in .../logs/test-klog-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-klog-${KB_NAME:-main}.log
PLOG=$W/logs/test-klog-prompt-${KB_NAME:-main}.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
: > "$LOG"

# Wait (at most $2 seconds) until the log has a line matching $1.
await() {
	i=0
	while ! grep -aq -- "$1" "$LOG"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}

{
	await 'root@.*:~ # ' 300
	printf '%s\n' 'echo klog-marker-$((40 + 2))-ok'
	await 'klog-marker-42-ok' 30
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
} | timeout 600 "$TOP/scripts/kboot.sh" --timeout 580 \
    --disk "$IMG:ro" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true

LOG=$PLOG
: > "$LOG"
{
	await 'mountroot>' 120
	printf 'klog-typed'
	sleep 2
} | timeout 200 "$TOP/scripts/kboot.sh" --timeout 30 \
    --append "vfs.root.mountfrom=ufs:/dev/nonexistent" >> "$LOG" 2>&1 || true
LOG=$W/logs/test-klog-${KB_NAME:-main}.log

if node "$TOP/tests/klog-split.ts" "$LOG" &&
    node "$TOP/tests/klog-split.ts" --prompt "$PLOG"; then
	echo "PASS ($LOG, $PLOG)"
else
	echo "FAIL ($LOG, $PLOG)"
	exit 1
fi
