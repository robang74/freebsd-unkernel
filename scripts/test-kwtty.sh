#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# kwtty, the host's agent in the distro image (guest/kwtty, rc.d/kwtty):
# boot the image under unkernel's SDK and drive it from tests/kwtty-host.ts
# over AF_VSOCK: vm.exec (output, exit status, stdin, stderr, the default
# user), a pty session's size (vm.spawn), a detachable session taken
# over (vm.attach), and vm.connect to a guest TCP listener.
#   scripts/test-kwtty.sh   -> PASS or FAIL; log in .../logs/test-kwtty-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
LOG=$W/logs/test-kwtty-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"
timeout 900 node "$TOP/tests/kwtty-host.ts" "$W/kernel-$NAME.wasm" "$IMG" \
    >> "$LOG" 2>&1 || true

fail=0
for want in 'exec echo ok' 'exec status ok' 'exec stdin ok' \
    'exec stderr ok' 'exec user ok' 'exec other user ok' 'pty size ok' 'detach ok' 'connect ok' \
    'kwtty-test: PASS'; do
	if ! grep -aq -- "$want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	grep -a 'kwtty-test: FAIL' "$LOG" | head -5
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
