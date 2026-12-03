#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The Wayland relay in the distro image (PLAN.md section 3.13, part W1d):
# boot the image under unkernel's SDK with tests/wlfixture (built by
# scripts/mktests.sh, passed as a tar on the second disk) and drive it from
# tests/wlandr-host.ts, which runs wland's headless engine on vsock port
# 1023 as the page does. The engine is wland's lib/ at the commit the
# image's relay was built from (distro/wlandr.rev, written by mkdistro.sh),
# taken from the wland checkout. Checks: XDG_RUNTIME_DIR, DISPLAY and
# WAYLAND_DISPLAY in the console's and kwtty's environments, root's runtime
# directory kept across a console logout (pam_xdg), `wlandr --version` in
# the guest, the relay's and X's sockets open to group video alone (`nobody`
# is refused), adduser(8) putting a new user in video, an app refused with
# no listener (`no engine on link vsock:2:1023 (ConnectionRefused)`), and
# that user's fixture window arriving at the engine with its pixels.
#   scripts/test-wlandr.sh  -> PASS or FAIL; log in .../logs/test-wlandr-*.log
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
NAME=${KB_NAME:-main}
IMG=$W/distro/minimal.uzip
TAR=$W/wlfixture.tar
LIB=$W/wlandr-engine
LOG=$W/logs/test-wlandr-$NAME.log
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
[ -d "$TOP/wland/.git" ] || { echo "no wland checkout at $TOP/wland" >&2; exit 1; }
[ -f "$W/distro/wlandr.rev" ] ||
    { echo "no $W/distro/wlandr.rev: run scripts/mkdistro.sh" >&2; exit 1; }
REV=$(cat "$W/distro/wlandr.rev")
rm -rf "$LIB"
mkdir -p "$LIB"
git -C "$TOP/wland" archive "$REV" lib package.json | tar -xf - -C "$LIB"
"$TOP/scripts/mktests.sh" > /dev/null
tar --format ustar -cf "$TAR" -C "$W/tests" wlfixture
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
: > "$LOG"
timeout 900 node "$TOP/tests/wlandr-host.ts" "$W/kernel-$NAME.wasm" \
    "$IMG" "$TAR" "$LIB" >> "$LOG" 2>&1 || true

fail=0
for want in 'console env ok' 'console relogin ok' 'kwtty env ok' 'version ok' \
    'nobody refused ok' 'adduser video ok' 'no listener ok' 'window ok' 'close ok' \
    'PASS'; do
	if ! grep -aq -- "wlandr-test: $want" "$LOG"; then
		echo "FAIL: missing: $want"
		fail=1
	fi
done
if [ $fail -ne 0 ]; then
	grep -a 'wlandr-test: FAIL' "$LOG" | head -5
	echo "FAIL ($LOG)"
	exit 1
fi
echo "PASS ($LOG)"
