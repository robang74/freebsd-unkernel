#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Record the desktop image's warm set (PLAN.md section 3.15): boot
# desktop.uzip under Node on a blank data disk, with no network, run the
# first visit of scripts/test-desktop-browser.sh (`pkg info foot`, then
# foot), and write distro/desktop.warm: the image's SHA-256, then the
# 256 KiB chunks read until then as "OFFSET LENGTH" byte ranges in the
# order first read, at most 64 MiB (scripts/warm-record.ts; the power-off
# after it is not recorded). deploy-pages.sh puts the list in build.json's
# desktop entry (`prefetch`), and the page fetches it up front in a few
# large requests on a cold boot (web/src/distro.ts).
# Unlike the page there is no display or GPU, and the data disk is a raw
# 4 GiB file: foot stands in by what it reads with a display: its binary
# and libraries (`foot --version`), its font through fontconfig, and the
# keymap xkbcommon compiles for it.
#   scripts/mkwarm.sh          (run by scripts/mkdesktop.sh; uses the last
#                               kernel built by kbuild.sh)
# Environment: DISTRO_OUT as for mkdistro.sh; WARM_GAP as for
# warm-record.ts. Log: .../logs/mkwarm.log.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
OUT=${DISTRO_OUT:-$W/distro}
IMG=$OUT/desktop.uzip
LOG=$W/logs/mkwarm.log
DATA=$W/mkwarm-data.img
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "mkwarm: no $IMG: run scripts/mkdesktop.sh" >&2; exit 1; }
SUM=$(shasum -a 256 "$IMG" | cut -d' ' -f1)
: > "$LOG"
STOP=$W/mkwarm.stop
rm -f "$DATA" "$STOP" "$OUT/desktop.warm.new"
trap 'rm -f "$DATA" "$STOP" "$OUT/desktop.warm.new"' EXIT
trap 'exit 1' INT TERM
mkfile -n 4g "$DATA"
# Wait (at most $2 seconds) until the log has a line matching $1, or the
# kernel exited (the checks below fail then).
await() {
	i=0
	while ! grep -aq -e "$1" -e 'kernel exited' "$LOG"; do
		i=$((i + 1))
		[ $i -le $(($2 * 2)) ] || return 0
		sleep 0.5
	done
}
feed() {
	await 'root@freebsd-unkernel:~ # ' 600
	cat <<'EOS'
pkg info foot > /dev/null
foot --version
f=$(fc-match -f '%{file}' monospace) && cat "$f" > /dev/null && echo "font: $f"
xkbcli compile-keymap > /dev/null && echo keymap-ok
echo warm-done
EOS
	await '^warm-done' 600
	touch "$STOP"
	sleep 1
	printf 'shutdown -p now\n'
	await 'kernel exited' 300
}
feed | WARM_IMAGE=$IMG WARM_OUT=$OUT/desktop.warm.new WARM_SUM=$SUM WARM_STOP=$STOP \
    NODE_OPTIONS="--import=$TOP/scripts/warm-record.ts" \
    timeout 1800 "$TOP/scripts/kboot.sh" --timeout 1500 \
    --disk "$IMG:ro" --disk "$DATA" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true
for want in '^foot version: ' '^font: ' '^keymap-ok' '^warm-done' 'kernel exited: .*(code 0)'; do
	grep -aq -- "$want" "$LOG" ||
	    { echo "mkwarm: missing: $want ($LOG)" >&2; exit 1; }
done
[ "$(head -1 "$OUT/desktop.warm.new")" = "$SUM" ] ||
    { echo "mkwarm: no warm set written ($LOG)" >&2; exit 1; }
# The page takes at most 64 MiB (web/src/distro.ts MAX_PREFETCH_BYTES;
# the ranges are whole chunks).
sz=$(tail -n +2 "$OUT/desktop.warm.new" | awk 'NF == 2 { n++; b += $2 } END {
    printf "%d ranges, %.1f MiB\n", n, b / 1048576; exit n == 0 || b > 67108864 }') ||
    { echo "mkwarm: the warm set ($sz) is empty or over 64 MiB ($LOG)" >&2; exit 1; }
mv "$OUT/desktop.warm.new" "$OUT/desktop.warm"
echo "mkwarm: $sz" | tee -a "$LOG"
