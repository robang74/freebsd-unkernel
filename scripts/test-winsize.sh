#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Console window size: boot the distro image with a 100x37 console and
# check that the console tty reports it (TIOCGWINSZ), as full-screen
# programs (mc, vi, top) read it. The host's size reaches the kernel
# through wasm_driver_console_size; a resize later takes the same path.
#   scripts/test-winsize.sh   -> PASS or FAIL; log in .../logs/test-winsize-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-winsize-${KB_NAME:-main}.log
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
	printf '%s\n' 'echo size=$(stty size)'
	await '^size=' 30
	printf 'shutdown -p now\n'
	await 'kernel exited' 120
} | timeout 600 "$TOP/scripts/kboot.sh" --timeout 580 --size 100x37 \
    --disk "$IMG:ro" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true

if grep -aq '^size=37 100' "$LOG"; then
	echo "PASS ($LOG)"
else
	echo "FAIL: $(grep -a '^size=' "$LOG" | tr -d '\r' || echo 'no size line') ($LOG)"
	exit 1
fi
