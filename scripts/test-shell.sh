#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Phase 2 exit test: boot the kernel single-user on the tarfs /rescue root
# (scripts/mkroot.sh), run commands in FreeBSD/arm64's /rescue/sh on kwemu
# and reboot. Passes if every expected line appears and the kernel halts
# through reboot.
#   scripts/test-shell.sh        (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME as for kbuild.sh/kboot.sh.
set -eu
W=/Volumes/Optaine/fbsd-unkernel
ROOT=$W/rootfs/root.tar
LOG=$W/logs/test-shell-${KB_NAME:-main}.log
mkdir -p "$W/logs"
[ -f "$ROOT" ] || "$(dirname "$0")/mkroot.sh"

# init asks for the shell when it is ready, so wait for its prompt
# before typing (input that arrives earlier is flushed).
feed() {
	sleep 20
	printf '\n'
	sleep 5
	printf 'echo shell-ok; sysctl -n hw.machine kern.ostype; ls /rescue/sh\n'
	sleep 5
	printf 'mount; date +%%Y\n'
	sleep 5
	printf 'reboot\n'
	sleep 15
}

feed | KB_INITRD=$ROOT timeout 120 "$(dirname "$0")/kboot.sh" \
    --timeout 90 --append "-s" > "$LOG" 2>&1 || true

fail=0
for want in 'Enter full pathname of shell' '^shell-ok' '^arm64' '^FreeBSD' \
    '^/rescue/sh' '/dev/md0 on / (tarfs, local, read-only)' '^20[0-9][0-9]' \
    'All buffers synced' 'kernel exited: halt'; do
	if ! grep -q -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if grep -q -e 'panic:' -e 'wasm trap' "$LOG"; then
	echo "FAIL: panic or trap:"
	grep -e 'panic:' -e 'wasm trap' "$LOG"
	fail=1
fi
[ $fail = 0 ] && echo "PASS ($LOG)" || echo "log: $LOG"
exit $fail
