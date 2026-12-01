#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# The unkernel side of the benchmark: boot the distro image under Node
# (scripts/kboot.sh, 1 GiB, no network) with a blank data disk on /data
# and a disk carrying scripts/bench.sh, run it on the console and record
# the boot time and its results.
#   scripts/bench-unkernel.sh
#     -> /Volumes/Optaine/fbsd-unkernel/bench/unkernel-<date>/results.txt
#        (and unkernel-latest); scripts/bench-compare.sh compares.
# Not a test: nothing here passes or fails on speed.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
. "$TOP/scripts/bench-lib.sh"
IMG=/Volumes/Optaine/fbsd-unkernel/distro/minimal.uzip
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
[ -f "$TOP/scripts/local.env" ] && . "$TOP/scripts/local.env"
HOST=${KB_HOST:?set KB_HOST (user@host of the FreeBSD build host) or scripts/local.env}
SSH="ssh -o BatchMode=yes${KB_SSH_KEY:+ -i $KB_SSH_KEY -o IdentitiesOnly=yes}"
SRC=$TOP/freebsd-src
# The kernel's source (kbuild.sh's copy) must be this tree.
DIFF=$(rsync -anc --delete -R -e "$SSH" --out-format='%n' "$SRC/./sys" \
    "$SRC/./share/mk" "$HOST:fbsd-unkernel/main/src/")
DIFF=$(echo "$DIFF" | grep -v '/$' || true)
if [ -n "$DIFF" ]; then
	echo "the kernel's source differs from $SRC (run kbuild.sh):" >&2
	echo "$DIFF" | head -20 >&2
	exit 1
fi
REV=$(git -C "$SRC" rev-parse --short=12 HEAD)
[ -z "$(git -C "$SRC" status --porcelain)" ] || REV="$REV-dirty"
# Fetch and lower the kernel first and boot it with unkernel's cli as
# kboot.sh does, so the boot time is the boot's alone.
KB_FETCH_ONLY=1 "$TOP/scripts/kboot.sh"
bench_init unkernel
echo "side unkernel node $(node --version)" > "$RES"
echo "freebsd-src $REV (kernel, world)" >> "$RES"

T0=$(bench_now)
bench_feed "$T0" /dev/kwblk2 'kernel exited' |
    timeout 4000 node "$TOP/unkernel/js/cli.ts" \
    --kernel /Volumes/Optaine/fbsd-unkernel/kernel-main.wasm --initrd none \
    --no-net --timeout 3900 --mem 1024 \
    --disk "$IMG:ro" --disk "$DATA" --disk "$SCRIPT:ro" \
    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" >> "$LOG" 2>&1 || true
bench_finish unkernel
