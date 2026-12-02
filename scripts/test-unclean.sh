#!/bin/sh
# SPDX-License-Identifier: BSD-2-Clause
# Copyright (c) 2026 Stanislav Sedov <stas@deglitch.com>
#
# Unclean-stop test: boot the distro image (scripts/mkdistro.sh) with a
# blank writable data disk, write a file and fsync it at the first prompt,
# then kill the host (as closing a browser tab does: no shutdown, the
# guest's delayed writes lost), and boot the same disk again. Passes if
# the second boot repairs the data disk (fsck), keeps the layer on it,
# reaches multi-user with root's own prompt (root's home on the data disk
# intact, not seeded files whose data never reached the disk), finds the
# fsynced file and powers off.
#   scripts/test-unclean.sh       (uses the last kernel built by kbuild.sh)
# Environment: KB_NAME as for kbuild.sh/kboot.sh.
set -eu
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=/Volumes/Optaine/fbsd-unkernel
IMG=$W/distro/minimal.uzip
DATA=$W/test-unclean.img
FIFO=$W/test-unclean.fifo
LOG=$W/logs/test-unclean-${KB_NAME:-main}
PROMPT='root@freebsd-unkernel:~ # '
mkdir -p "$W/logs"
[ -f "$IMG" ] || { echo "no $IMG: run scripts/mkdistro.sh" >&2; exit 1; }
rm -f "$DATA" "$DATA".kwsnap "$FIFO"
dd if=/dev/zero of="$DATA" bs=1m count=256 2>/dev/null
mkfifo "$FIFO"
PID=
# A host that dies early fails the checks below, not a write to the fifo.
trap '' PIPE
trap 'rc=$?; [ -z "$PID" ] || kill -9 $PID 2>/dev/null; rm -f "$DATA" "$DATA".kwsnap "$FIFO"; exit $rc' EXIT

# Wait (at most $3 seconds) until log $1 has a line matching $2; a timeout
# is not a failure by itself (the checks at the end decide).
await() {
	i=0
	while ! grep -aq -- "$2" "$1"; do
		i=$((i + 1))
		[ $i -le $(($3 * 2)) ] || return 0
		sleep 0.5
	done
}

# Boot $1 (the log's suffix) in the background, its console input from the
# fifo (descriptor 3 here); PID is the host's (kboot.sh execs node).
start() {
	: > "$LOG-$1.log"
	"$TOP/scripts/kboot.sh" --timeout 580 --disk "$IMG:ro" --disk "$DATA" \
	    --append "vfs.root.mountfrom=ufs:/dev/kwblk0.uzip" \
	    < "$FIFO" >> "$LOG-$1.log" 2>&1 &
	PID=$!
	exec 3> "$FIFO"
}

# The first boot seeds the data disk; the host dies at its first prompt,
# which must come within the syncer's delay (kern.filedelay, 30 s) of the
# seeding, or the test could not tell the fix from luck.
start 1
await "$LOG-1.log" 'kwdata: changes persist' 300
seeded=$(date +%s)
await "$LOG-1.log" "$PROMPT" 300
printf 'echo kept > /root/kept && fsync /root/kept /root; echo wrote-rc=$?\n' >&3
await "$LOG-1.log" '^wrote-rc=' 30
kill -9 $PID
killed=$(date +%s)
wait $PID 2>/dev/null || true
PID=
exec 3>&-

start 2
await "$LOG-2.log" "$PROMPT"'\|^# \|Enter full pathname' 300
printf 'echo kept=$(cat /root/kept); echo boot2-ok\n' >&3
await "$LOG-2.log" '^boot2-ok' 30
printf 'shutdown -p now\n' >&3
await "$LOG-2.log" 'kernel exited' 120
wait $PID 2>/dev/null || true
PID=
exec 3>&-

fail=0
grep -aq '^wrote-rc=0' "$LOG-1.log" ||
    { echo "FAIL: boot 1: missing: wrote-rc=0"; fail=1; }
[ $((killed - seeded)) -le 20 ] || { echo "FAIL: boot 1: the host died" \
    "$((killed - seeded)) s after the seeding (at most 20 s)"; fail=1; }
grep -aq 'kwblk1: FILE SYSTEM CLEAN' "$LOG-2.log" &&
    { echo "FAIL: boot 2: the data disk was clean"; fail=1; }
for want in 'files, .* used, .* free' 'kwdata: changes persist on /dev/kwblk1' \
    "${PROMPT}echo kept=" '^kept=kept' 'All buffers synced' \
    'kernel exited: .*(code 0)'; do
	if ! grep -aq -- "$want" "$LOG-2.log"; then
		echo "FAIL: boot 2: missing: $want"
		fail=1
	fi
done
for f in "$LOG-1.log" "$LOG-2.log"; do
	if grep -aq -e 'panic:' -e 'wasm trap' -e 'failed to start' \
	    -e 'Enter full pathname' "$f"; then
		echo "FAIL: errors in $f:"
		grep -a -e 'panic:' -e 'wasm trap' -e 'failed to start' \
		    -e 'Enter full pathname' "$f" | sort | uniq -c | head
		fail=1
	fi
done
[ $fail = 0 ] && echo "PASS ($LOG-2.log)" || echo "logs: $LOG-1.log $LOG-2.log"
exit $fail
